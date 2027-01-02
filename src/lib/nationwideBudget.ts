/**
 * Fair-share budget for nationwide (28-oblast) persona searches.
 *
 * A single country-wide cap is split across remaining regions. Unused share from
 * an empty/thin region rolls forward so later regions can claim more.
 */

export type RegionRunStatus = 'pending' | 'running' | 'done' | 'failed' | 'aborted';

export interface NationwideSearchQuery {
  persona: string;
  location: string;
  keywords?: string;
  maxResults?: number;
  emailLanguage?: string;
  includeAiEmail?: boolean;
  searchSocialNetworks?: boolean;
  nationwide: true;
  budgetRemaining: number;
  regionsTotal: number;
  regionsFinished: number;
  regionStatus: Record<string, RegionRunStatus>;
  regionErrors?: Record<string, string>;
  _errorNote?: string;
  /** Set when a search-provider billing/quota error aborts remaining regions. */
  providerAbort?: boolean;
  /** Directories found leads but Google failed — later regions skip Google. */
  searchDisabled?: boolean;
  _warningNote?: string;
  /**
   * When true, the search-queue scheduler enqueues one oblast at a time so a
   * higher-priority job can start between regions.
   */
  sequentialRegions?: boolean;
  /** Region currently enqueued or running under sequential scheduling. */
  currentRegionId?: string | null;
}

export function isNationwideSearchQuery(sq: unknown): sq is NationwideSearchQuery {
  return (
    typeof sq === 'object' &&
    sq !== null &&
    (sq as { nationwide?: unknown }).nationwide === true
  );
}

/**
 * How many results this region may enqueue, given budget still left and regions
 * still waiting (including the one about to claim).
 *
 * Uses ceil so early regions can take a slightly larger share; leftover always
 * stays with budgetRemaining for later regions.
 */
export function claimRegionShare(budgetRemaining: number, regionsStillToRun: number): number {
  if (budgetRemaining <= 0 || regionsStillToRun <= 0) return 0;
  return Math.ceil(budgetRemaining / regionsStillToRun);
}

/**
 * After a region finishes discovery/enqueue, reduce the shared budget by how
 * many crawl slots were actually used (not the claimed share).
 */
export function remainingAfterClaim(
  budgetRemaining: number,
  claimed: number,
  used: number,
): number {
  const spent = Math.min(Math.max(0, used), Math.max(0, claimed));
  return Math.max(0, budgetRemaining - spent);
}

export function countFinishedRegions(regionStatus: Record<string, RegionRunStatus>): number {
  let n = 0;
  for (const s of Object.values(regionStatus)) {
    if (s === 'done' || s === 'failed' || s === 'aborted') n++;
  }
  return n;
}

export function allRegionsFailed(regionStatus: Record<string, RegionRunStatus>): boolean {
  const values = Object.values(regionStatus);
  if (values.length === 0) return false;
  return values.every((s) => s === 'failed' || s === 'aborted');
}

export function formatRegionErrorsNote(
  regionErrors: Record<string, string> | undefined,
  oblastLabels: Map<string, string>,
): string | undefined {
  if (!regionErrors) return undefined;
  const entries = Object.entries(regionErrors);
  if (entries.length === 0) return undefined;
  const names = entries.map(([id]) => oblastLabels.get(id) ?? id);
  return `Failed regions: ${names.join(', ')}`;
}
