import { SearchQueueItem, SearchQueueStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { parseEmailLanguage } from '../lib/emailLanguage';
import {
  BULGARIAN_OBLASTS,
  isNationwideLocation,
  isValidOblastLocation,
  parseAllowedMaxResults,
} from './discovery/oblasts';
import { assertWeeklyQuota, QuotaExceededError, resolveTemplateId } from './startPersonaSearch';
import type { PersonaSearchInput } from './personaSearchInput';
import { parsePriority } from './personaSearchInput';
import { isNationwideSearchQuery } from '../lib/nationwideBudget';

export { QuotaExceededError };

export type SearchQueueItemDto = {
  id: string;
  persona: string;
  location: string;
  keywords: string;
  maxResults: number;
  templateId: string | null;
  emailLanguage: string;
  includeAiEmail: boolean;
  searchSocialNetworks: boolean;
  forceRecrawl: boolean;
  priority: number;
  status: SearchQueueStatus;
  batchId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  regionsFinished: number | null;
  regionsTotal: number | null;
  paused: boolean;
};

export function toSearchQueueDto(
  item: SearchQueueItem,
  progress?: { regionsFinished: number | null; regionsTotal: number | null },
): SearchQueueItemDto {
  const nationwide = isNationwideLocation(item.location);
  return {
    id: item.id,
    persona: item.persona,
    location: item.location,
    keywords: item.keywords,
    maxResults: item.maxResults,
    templateId: item.templateId,
    emailLanguage: item.emailLanguage,
    includeAiEmail: item.includeAiEmail,
    searchSocialNetworks: item.searchSocialNetworks,
    forceRecrawl: item.forceRecrawl,
    priority: item.priority,
    status: item.status,
    batchId: item.batchId,
    errorMessage: item.errorMessage,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    startedAt: item.startedAt?.toISOString() ?? null,
    finishedAt: item.finishedAt?.toISOString() ?? null,
    regionsFinished: progress?.regionsFinished ?? (nationwide ? 0 : null),
    regionsTotal: progress?.regionsTotal ?? (nationwide ? BULGARIAN_OBLASTS.length : null),
    paused: item.status === 'QUEUED' && Boolean(item.batchId),
  };
}

function isUnfinished(status: SearchQueueStatus): boolean {
  return status === 'QUEUED' || status === 'RUNNING';
}

/**
 * Unfinished searches first, highest priority at the top — that is the next
 * item the scheduler will run (or the one currently running if it still has
 * the highest remaining priority). Finished searches follow, newest first.
 */
export function sortSearchQueueItems<T extends {
  status: SearchQueueStatus;
  priority: number;
  createdAt: Date;
  finishedAt: Date | null;
  updatedAt: Date;
}>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aUnfinished = isUnfinished(a.status);
    const bUnfinished = isUnfinished(b.status);
    if (aUnfinished !== bUnfinished) return aUnfinished ? -1 : 1;

    if (aUnfinished) {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.createdAt.getTime() - b.createdAt.getTime();
    }

    const aTime = (a.finishedAt ?? a.updatedAt).getTime();
    const bTime = (b.finishedAt ?? b.updatedAt).getTime();
    return bTime - aTime;
  });
}

export async function listSearchQueue(tenantId: string): Promise<SearchQueueItemDto[]> {
  const items = await prisma.searchQueueItem.findMany({
    where: { tenantId },
  });

  const batchIds = items.map((item) => item.batchId).filter((id): id is string => Boolean(id));
  const batches = batchIds.length === 0
    ? []
    : await prisma.crawlBatch.findMany({
      where: { id: { in: batchIds } },
      select: { id: true, searchQuery: true },
    });
  const batchById = new Map(batches.map((batch) => [batch.id, batch]));

  return sortSearchQueueItems(items).map((item) => {
    const batch = item.batchId ? batchById.get(item.batchId) : undefined;
    if (batch && isNationwideSearchQuery(batch.searchQuery)) {
      return toSearchQueueDto(item, {
        regionsFinished: batch.searchQuery.regionsFinished,
        regionsTotal: batch.searchQuery.regionsTotal,
      });
    }
    return toSearchQueueDto(item);
  });
}

export async function enqueueSearchQueueItem(
  tenantId: string,
  input: PersonaSearchInput,
): Promise<SearchQueueItemDto> {
  await assertWeeklyQuota(tenantId, input.maxResults);
  const templateId = await resolveTemplateId(tenantId, input.templateId);

  const item = await prisma.searchQueueItem.create({
    data: {
      tenantId,
      persona: input.persona,
      location: input.location,
      keywords: input.keywords,
      maxResults: input.maxResults,
      templateId,
      emailLanguage: input.emailLanguage,
      includeAiEmail: input.includeAiEmail,
      searchSocialNetworks: input.searchSocialNetworks,
      forceRecrawl: input.forceRecrawl,
      priority: input.priority,
      status: 'QUEUED',
    },
  });

  return toSearchQueueDto(item);
}

export class SearchQueueMutationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SearchQueueMutationError';
    this.status = status;
  }
}

async function getTenantItem(tenantId: string, id: string): Promise<SearchQueueItem> {
  const item = await prisma.searchQueueItem.findFirst({ where: { id, tenantId } });
  if (!item) throw new SearchQueueMutationError(404, 'Search queue item not found');
  return item;
}

export async function updateSearchQueueItem(
  tenantId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<SearchQueueItemDto> {
  const item = await getTenantItem(tenantId, id);
  if (item.status !== 'QUEUED') {
    throw new SearchQueueMutationError(409, 'Only queued items can be updated');
  }
  if (item.batchId) {
    throw new SearchQueueMutationError(409, 'A paused nationwide search can only be reordered or deleted');
  }

  const nextPersona = typeof patch.persona === 'string' ? patch.persona.trim() : item.persona;
  const nextLocation = typeof patch.location === 'string' ? patch.location.trim() : item.location;
  if (!nextPersona || !nextLocation) {
    throw new SearchQueueMutationError(400, 'persona and location are required');
  }

  const nationwide = isNationwideLocation(nextLocation);
  if (!nationwide && !isValidOblastLocation(nextLocation)) {
    throw new SearchQueueMutationError(400, 'location must be one of the 28 Bulgarian oblasts or "all"');
  }
  const rawMax = patch.maxResults ?? item.maxResults;
  const maxResults = parseAllowedMaxResults(rawMax, nationwide);
  if (maxResults === null) {
    throw new SearchQueueMutationError(400, 'Invalid maxResults for the selected location');
  }

  const priority = patch.priority === undefined ? item.priority : parsePriority(patch.priority, item.priority);
  if (priority === null) {
    throw new SearchQueueMutationError(400, 'priority must be an integer');
  }

  const templateId = patch.templateId === undefined
    ? item.templateId
    : await resolveTemplateId(tenantId, typeof patch.templateId === 'string' ? patch.templateId : null);

  await assertWeeklyQuota(tenantId, maxResults);

  const updated = await prisma.searchQueueItem.update({
    where: { id: item.id },
    data: {
      persona: nextPersona,
      location: nextLocation,
      keywords: typeof patch.keywords === 'string' ? patch.keywords.trim() : item.keywords,
      maxResults,
      templateId,
      emailLanguage: patch.emailLanguage === undefined
        ? item.emailLanguage
        : parseEmailLanguage(patch.emailLanguage),
      includeAiEmail: patch.includeAiEmail === undefined ? item.includeAiEmail : Boolean(patch.includeAiEmail),
      searchSocialNetworks: patch.searchSocialNetworks === undefined
        ? item.searchSocialNetworks
        : Boolean(patch.searchSocialNetworks),
      forceRecrawl: patch.forceRecrawl === undefined && patch.force_recrawl === undefined
        ? item.forceRecrawl
        : Boolean(patch.force_recrawl ?? patch.forceRecrawl),
      priority,
    },
  });

  return toSearchQueueDto(updated);
}

export async function deleteSearchQueueItem(tenantId: string, id: string): Promise<void> {
  const item = await getTenantItem(tenantId, id);
  if (item.status === 'RUNNING') {
    throw new SearchQueueMutationError(409, 'A running search cannot be deleted');
  }
  await prisma.searchQueueItem.delete({ where: { id: item.id } });
}

/**
 * Reorder queued items. `orderedIds` is highest-priority first.
 * Assigned priorities: n, n-1, …, 1 so the first id gets the highest number.
 */
export async function reorderSearchQueue(
  tenantId: string,
  orderedIds: string[],
): Promise<SearchQueueItemDto[]> {
  if (!Array.isArray(orderedIds) || orderedIds.some((id) => typeof id !== 'string')) {
    throw new SearchQueueMutationError(400, 'orderedIds must be an array of ids');
  }

  const queued = await prisma.searchQueueItem.findMany({
    where: { tenantId, status: 'QUEUED' },
    select: { id: true },
  });
  const queuedIds = new Set(queued.map((row) => row.id));

  if (orderedIds.length !== queuedIds.size || orderedIds.some((id) => !queuedIds.has(id))) {
    throw new SearchQueueMutationError(400, 'orderedIds must include every queued item exactly once');
  }
  if (new Set(orderedIds).size !== orderedIds.length) {
    throw new SearchQueueMutationError(400, 'orderedIds must include every queued item exactly once');
  }

  const top = orderedIds.length;
  await prisma.$transaction(
    orderedIds.map((id, index) =>
      prisma.searchQueueItem.update({
        where: { id },
        data: { priority: top - index },
      }),
    ),
  );

  return listSearchQueue(tenantId);
}

export async function moveSearchQueueItem(
  tenantId: string,
  id: string,
  direction: 'up' | 'down',
): Promise<SearchQueueItemDto[]> {
  const queued = await prisma.searchQueueItem.findMany({
    where: { tenantId, status: 'QUEUED' },
  });
  queued.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });

  const index = queued.findIndex((item) => item.id === id);
  if (index === -1) {
    const item = await getTenantItem(tenantId, id);
    if (item.status !== 'QUEUED') {
      throw new SearchQueueMutationError(409, 'Only queued items can be reordered');
    }
    throw new SearchQueueMutationError(404, 'Search queue item not found');
  }

  const swapWith = direction === 'up' ? index - 1 : index + 1;
  if (swapWith < 0 || swapWith >= queued.length) {
    return listSearchQueue(tenantId);
  }

  const orderedIds = queued.map((row) => row.id);
  [orderedIds[index], orderedIds[swapWith]] = [orderedIds[swapWith], orderedIds[index]];
  return reorderSearchQueue(tenantId, orderedIds);
}
