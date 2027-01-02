import { prisma } from '../lib/prisma';
import { parseEmailLanguage } from '../lib/emailLanguage';
import { getBatchCounts } from '../lib/batchProgress';
import { isNationwideSearchQuery, type NationwideSearchQuery } from '../lib/nationwideBudget';
import {
  enqueueNextNationwideRegion,
  startPersonaSearch,
  QuotaExceededError,
} from '../services/startPersonaSearch';
import { isNationwideLocation } from '../services/discovery/oblasts';

const CLAIM_STALE_MS = 2 * 60 * 1000;

export interface SchedulerTickResult {
  action: 'idle' | 'waiting' | 'started' | 'synced' | 'recovered' | 'paused';
  itemId?: string;
  batchId?: string;
}

async function recoverOrphanedRunning(): Promise<number> {
  const running = await prisma.searchQueueItem.findMany({
    where: { status: 'RUNNING' },
  });

  let recovered = 0;
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS);

  for (const item of running) {
    if (item.batchId) continue;
    if (item.startedAt && item.startedAt > staleBefore) continue;

    await prisma.searchQueueItem.updateMany({
      where: { id: item.id, status: 'RUNNING', batchId: null },
      data: {
        status: 'QUEUED',
        startedAt: null,
        errorMessage: null,
      },
    });
    recovered++;
    console.log(`[search-queue] recovered orphaned item ${item.id} back to QUEUED`);
  }

  return recovered;
}

async function batchCrawlsPending(tenantId: string, batchId: string): Promise<boolean> {
  const counts = await getBatchCounts(tenantId, batchId);
  return counts.total > 0 && counts.done < counts.total;
}

async function higherPriorityQueued(priority: number): Promise<boolean> {
  const next = await prisma.searchQueueItem.findFirst({
    where: { status: 'QUEUED', priority: { gt: priority } },
    select: { id: true },
  });
  return Boolean(next);
}

async function pauseRunningItem(itemId: string, batchId: string): Promise<void> {
  await prisma.searchQueueItem.update({
    where: { id: itemId },
    data: { status: 'QUEUED' },
  });
  console.log(`[search-queue] paused item ${itemId} after current region (batch ${batchId})`);
}

async function markItemFromBatch(
  itemId: string,
  batchId: string,
  status: 'COMPLETED' | 'FAILED',
): Promise<void> {
  await prisma.searchQueueItem.update({
    where: { id: itemId },
    data: {
      status,
      errorMessage: status === 'FAILED' ? 'Search batch failed' : null,
      finishedAt: new Date(),
    },
  });
  console.log(`[search-queue] item ${itemId} → ${status} (batch ${batchId})`);
}

async function syncSequentialNationwide(
  item: {
    id: string;
    tenantId: string;
    persona: string;
    keywords: string;
    maxResults: number;
    templateId: string | null;
    emailLanguage: string;
    includeAiEmail: boolean;
    searchSocialNetworks: boolean;
    forceRecrawl: boolean;
    priority: number;
    batchId: string;
  },
  batch: { status: string; searchQuery: unknown },
): Promise<SchedulerTickResult> {
  const sq = batch.searchQuery as NationwideSearchQuery;

  if (batch.status === 'FAILED') {
    await markItemFromBatch(item.id, item.batchId, 'FAILED');
    return { action: 'synced', itemId: item.id, batchId: item.batchId };
  }

  const currentId = sq.currentRegionId ?? null;
  if (currentId) {
    const regionState = sq.regionStatus[currentId];
    if (regionState === 'pending' || regionState === 'running') {
      return { action: 'waiting', itemId: item.id, batchId: item.batchId };
    }
  }

  if (await batchCrawlsPending(item.tenantId, item.batchId)) {
    return { action: 'waiting', itemId: item.id, batchId: item.batchId };
  }

  if (sq.regionsFinished >= sq.regionsTotal) {
    if (batch.status === 'COMPLETED') {
      await markItemFromBatch(item.id, item.batchId, 'COMPLETED');
      return { action: 'synced', itemId: item.id, batchId: item.batchId };
    }
    return { action: 'waiting', itemId: item.id, batchId: item.batchId };
  }

  if (await higherPriorityQueued(item.priority)) {
    await pauseRunningItem(item.id, item.batchId);
    return { action: 'paused', itemId: item.id, batchId: item.batchId };
  }

  await enqueueNextNationwideRegion(item.batchId, item);
  return { action: 'waiting', itemId: item.id, batchId: item.batchId };
}

async function syncRunningItems(): Promise<SchedulerTickResult | null> {
  const running = await prisma.searchQueueItem.findMany({
    where: { status: 'RUNNING' },
    orderBy: { startedAt: 'asc' },
  });

  if (running.length === 0) return null;

  for (const item of running) {
    if (!item.batchId) {
      return { action: 'waiting', itemId: item.id };
    }

    const batch = await prisma.crawlBatch.findUnique({
      where: { id: item.batchId },
      select: { status: true, searchQuery: true },
    });

    if (!batch) {
      await prisma.searchQueueItem.update({
        where: { id: item.id },
        data: {
          status: 'FAILED',
          errorMessage: 'Search batch was not found',
          finishedAt: new Date(),
        },
      });
      console.log(`[search-queue] item ${item.id} failed — batch ${item.batchId} missing`);
      continue;
    }

    if (isNationwideSearchQuery(batch.searchQuery) && batch.searchQuery.sequentialRegions) {
      const result = await syncSequentialNationwide(
        { ...item, batchId: item.batchId },
        batch,
      );
      if (result.action === 'waiting') return result;
      continue;
    }

    if (batch.status === 'COMPLETED' || batch.status === 'FAILED') {
      await markItemFromBatch(
        item.id,
        item.batchId,
        batch.status === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
      );
      continue;
    }

    return { action: 'waiting', itemId: item.id, batchId: item.batchId };
  }

  return { action: 'synced' };
}

async function claimNextQueued(): Promise<{ id: string } | null> {
  const alreadyRunning = await prisma.searchQueueItem.findFirst({
    where: { status: 'RUNNING' },
    select: { id: true },
  });
  if (alreadyRunning) return null;

  const next = await prisma.searchQueueItem.findFirst({
    where: { status: 'QUEUED' },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    select: { id: true },
  });
  if (!next) return null;

  const claimed = await prisma.searchQueueItem.updateMany({
    where: { id: next.id, status: 'QUEUED' },
    data: { status: 'RUNNING', startedAt: new Date(), errorMessage: null },
  });

  if (claimed.count !== 1) return null;

  const running = await prisma.searchQueueItem.findMany({
    where: { status: 'RUNNING' },
    orderBy: { startedAt: 'asc' },
    select: { id: true },
  });
  if (running.length > 1 && running[0].id !== next.id) {
    await prisma.searchQueueItem.updateMany({
      where: { id: next.id, status: 'RUNNING', batchId: null },
      data: { status: 'QUEUED', startedAt: null },
    });
    return null;
  }

  return next;
}

async function startClaimedItem(itemId: string): Promise<SchedulerTickResult> {
  const item = await prisma.searchQueueItem.findUnique({ where: { id: itemId } });
  if (!item || item.status !== 'RUNNING') {
    return { action: 'idle' };
  }

  try {
    if (item.batchId && isNationwideLocation(item.location)) {
      await enqueueNextNationwideRegion(item.batchId, item);
      console.log(
        `[search-queue] resumed item ${item.id} priority=${item.priority} ` +
        `"${item.persona}" batch=${item.batchId}`,
      );
      return { action: 'started', itemId: item.id, batchId: item.batchId };
    }

    const { batchId } = await startPersonaSearch({
      tenantId: item.tenantId,
      persona: item.persona,
      location: item.location,
      keywords: item.keywords,
      maxResults: item.maxResults,
      templateId: item.templateId,
      emailLanguage: parseEmailLanguage(item.emailLanguage),
      includeAiEmail: item.includeAiEmail,
      searchSocialNetworks: item.searchSocialNetworks,
      forceRecrawl: item.forceRecrawl,
    });

    await prisma.searchQueueItem.update({
      where: { id: item.id },
      data: { batchId },
    });

    if (isNationwideLocation(item.location)) {
      await enqueueNextNationwideRegion(batchId, item);
    }

    console.log(
      `[search-queue] started item ${item.id} priority=${item.priority} ` +
      `"${item.persona}" in "${item.location}" batch=${batchId}`,
    );
    return { action: 'started', itemId: item.id, batchId };
  } catch (err) {
    const message = err instanceof QuotaExceededError
      ? `Weekly quota exceeded (used ${err.used}/${err.quota}, requested ${err.requested})`
      : err instanceof Error ? err.message : String(err);

    await prisma.searchQueueItem.update({
      where: { id: item.id },
      data: {
        status: 'FAILED',
        errorMessage: message,
        finishedAt: new Date(),
      },
    });
    console.error(`[search-queue] failed to start item ${item.id}:`, err);
    return { action: 'synced', itemId: item.id };
  }
}

/**
 * One scheduler pass:
 * recover crashed claims → finish completed runs / region waves → start the
 * highest-priority queued item. Nationwide searches run one oblast at a time
 * so a higher-priority job can start between regions.
 */
export async function tickSearchQueue(): Promise<SchedulerTickResult> {
  const recovered = await recoverOrphanedRunning();
  const synced = await syncRunningItems();
  if (synced?.action === 'waiting') return synced;

  const claimed = await claimNextQueued();
  if (!claimed) {
    if (recovered > 0) return { action: 'recovered' };
    if (synced?.action === 'paused' || synced?.action === 'synced') return synced;
    return { action: 'idle' };
  }

  return startClaimedItem(claimed.id);
}

export interface SearchQueueScheduler {
  stop: () => void;
}

export function startSearchQueueScheduler(intervalMs: number): SearchQueueScheduler {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inTick = false;

  const loop = async () => {
    if (stopped) return;
    if (!inTick) {
      inTick = true;
      try {
        await tickSearchQueue();
      } catch (err) {
        console.error('[search-queue] scheduler tick failed:', err);
      } finally {
        inTick = false;
      }
    }
    if (!stopped) {
      timer = setTimeout(loop, intervalMs);
    }
  };

  console.log(`[search-queue] scheduler started (every ${intervalMs / 1000}s, 24/7)`);
  void loop();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
