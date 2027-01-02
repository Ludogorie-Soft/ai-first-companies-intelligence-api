import { prisma } from './prisma';
import {
  claimRegionShare,
  countFinishedRegions,
  remainingAfterClaim,
  allRegionsFailed,
  formatRegionErrorsNote,
  isNationwideSearchQuery,
  type NationwideSearchQuery,
  type RegionRunStatus,
} from './nationwideBudget';
import { BULGARIAN_OBLASTS } from '../services/discovery/oblasts';

const OBLAST_LABELS = new Map(BULGARIAN_OBLASTS.map((o) => [o.id, o.labelBg]));

export interface ClaimResult {
  /** Region already finished or aborted — skip discovery. */
  skip: boolean;
  /** Fair-share cap for this region (0 if skip or no budget). */
  share: number;
  /** Provider abort already recorded — remaining regions should not spend search calls. */
  providerAbort: boolean;
  /** Google failed in an earlier region; remaining regions run directories only. */
  searchDisabled: boolean;
}

/**
 * Atomically marks a region as running and claims its fair share of the
 * remaining country-wide budget. Safe to retry: a region already in a terminal
 * state returns skip=true without changing the budget.
 */
export async function claimNationwideRegion(
  batchId: string,
  regionId: string,
): Promise<ClaimResult> {
  return prisma.$transaction(async (tx) => {
    const batch = await tx.crawlBatch.findUnique({
      where: { id: batchId },
      select: { searchQuery: true, status: true },
    });

    if (!batch || !isNationwideSearchQuery(batch.searchQuery)) {
      return { skip: true, share: 0, providerAbort: false, searchDisabled: false };
    }

    const sq = { ...(batch.searchQuery as NationwideSearchQuery) };
    const current = sq.regionStatus[regionId];

    if (current === 'done' || current === 'failed' || current === 'aborted') {
      return {
        skip: true,
        share: 0,
        providerAbort: Boolean(sq.providerAbort),
        searchDisabled: Boolean(sq.searchDisabled),
      };
    }

    if (sq.providerAbort) {
      sq.regionStatus[regionId] = 'aborted';
      sq.regionsFinished = countFinishedRegions(sq.regionStatus);
      await tx.crawlBatch.update({
        where: { id: batchId },
        data: { searchQuery: sq },
      });
      return { skip: true, share: 0, providerAbort: true, searchDisabled: Boolean(sq.searchDisabled) };
    }

    const stillToRun = Object.values(sq.regionStatus).filter(
      (s) => s === 'pending' || s === 'running',
    ).length;
    // Treat this region as still-to-run even if somehow already 'running' (retry).
    const regionsStillToRun = Math.max(1, stillToRun);

    const share = claimRegionShare(sq.budgetRemaining, regionsStillToRun);
    sq.regionStatus[regionId] = 'running';

    await tx.crawlBatch.update({
      where: { id: batchId },
      data: { searchQuery: sq },
    });

    return { skip: false, share, providerAbort: false, searchDisabled: Boolean(sq.searchDisabled) };
  });
}

export interface FinishRegionInput {
  status: Extract<RegionRunStatus, 'done' | 'failed' | 'aborted'>;
  /** How many crawl jobs this region actually enqueued. */
  used: number;
  /** Share claimed at start — used to compute leftover. */
  claimed: number;
  error?: string;
  /** Search-provider billing/quota — abort remaining pending regions. */
  providerAbort?: boolean;
  /** Google failed; remaining regions should skip search instead of aborting. */
  searchDisabled?: boolean;
}

export interface FinishRegionResult {
  regionsFinished: number;
  regionsTotal: number;
  allDone: boolean;
  allFailed: boolean;
  providerAbort: boolean;
}

/**
 * Records a region's outcome, returns unused budget to the pool, and optionally
 * aborts pending regions after a provider billing/quota failure.
 */
export async function finishNationwideRegion(
  batchId: string,
  regionId: string,
  input: FinishRegionInput,
): Promise<FinishRegionResult> {
  return prisma.$transaction(async (tx) => {
    const batch = await tx.crawlBatch.findUnique({
      where: { id: batchId },
      select: { searchQuery: true },
    });

    if (!batch || !isNationwideSearchQuery(batch.searchQuery)) {
      return {
        regionsFinished: 0,
        regionsTotal: 0,
        allDone: true,
        allFailed: false,
        providerAbort: false,
      };
    }

    const sq = { ...(batch.searchQuery as NationwideSearchQuery) };
    const prev = sq.regionStatus[regionId];

    // Idempotent: do not double-spend budget if we already finished this region.
    if (prev === 'done' || prev === 'failed' || prev === 'aborted') {
      const finished = countFinishedRegions(sq.regionStatus);
      return {
        regionsFinished: finished,
        regionsTotal: sq.regionsTotal,
        allDone: finished >= sq.regionsTotal,
        allFailed: allRegionsFailed(sq.regionStatus),
        providerAbort: Boolean(sq.providerAbort),
      };
    }

    sq.regionStatus[regionId] = input.status;
    if (sq.currentRegionId === regionId) {
      sq.currentRegionId = null;
    }
    if (input.error) {
      sq.regionErrors = { ...(sq.regionErrors ?? {}), [regionId]: input.error };
    }

    if (input.status === 'done') {
      sq.budgetRemaining = remainingAfterClaim(
        sq.budgetRemaining,
        input.claimed,
        input.used,
      );
    }
    // On failure/abort we do not deduct — the claimed share stays available for
    // regions that have not started yet (unless providerAbort kills them).

    if (input.providerAbort) {
      sq.providerAbort = true;
      for (const [id, status] of Object.entries(sq.regionStatus)) {
        if (status === 'pending') {
          sq.regionStatus[id] = 'aborted';
        }
      }
      const note =
        input.error ??
        'Search provider quota/billing error — remaining regions aborted.';
      sq._errorNote = note;
    }

    if (input.searchDisabled) {
      sq.searchDisabled = true;
    }

    sq.regionsFinished = countFinishedRegions(sq.regionStatus);
    const errorNote = formatRegionErrorsNote(sq.regionErrors, OBLAST_LABELS);
    if (errorNote && !sq.providerAbort) {
      sq._errorNote = errorNote;
    }

    await tx.crawlBatch.update({
      where: { id: batchId },
      data: { searchQuery: sq },
    });

    return {
      regionsFinished: sq.regionsFinished,
      regionsTotal: sq.regionsTotal,
      allDone: sq.regionsFinished >= sq.regionsTotal,
      allFailed: allRegionsFailed(sq.regionStatus),
      providerAbort: Boolean(sq.providerAbort),
    };
  });
}

/** True when a nationwide batch still has regions that have not checked in. */
export function nationwideDiscoveryPending(searchQuery: unknown): boolean {
  if (!isNationwideSearchQuery(searchQuery)) return false;
  return searchQuery.regionsFinished < searchQuery.regionsTotal;
}
