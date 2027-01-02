import { prisma } from '../lib/prisma';
import { getQueue, enqueueDiscoverJob } from '../lib/queue';
import { buildDiscoveryKey } from './discovery/discoveryKey';
import {
  BULGARIAN_OBLASTS,
  isNationwideLocation,
  findOblastById,
  findOblastByLocation,
  nationwideDisplayName,
} from './discovery/oblasts';
import { isNationwideSearchQuery, type NationwideSearchQuery, type RegionRunStatus } from '../lib/nationwideBudget';
import { parseEmailLanguage, type EmailLanguagePreference } from '../lib/emailLanguage';

export interface StartPersonaSearchParams {
  tenantId: string;
  persona: string;
  location: string;
  keywords: string;
  maxResults: number;
  templateId?: string | null;
  emailLanguage: EmailLanguagePreference;
  includeAiEmail: boolean;
  searchSocialNetworks: boolean;
  forceRecrawl: boolean;
}

export class QuotaExceededError extends Error {
  quota: number;
  used: number;
  requested: number;

  constructor(quota: number, used: number, requested: number) {
    super('Weekly quota exceeded');
    this.name = 'QuotaExceededError';
    this.quota = quota;
    this.used = used;
    this.requested = requested;
  }
}

export async function assertWeeklyQuota(tenantId: string, maxResults: number): Promise<void> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });

  const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  if (tenant.usageResetAt < oneWeekAgo) {
    await prisma.tenant.update({
      where: { id: tenantId },
      data: { weeklyUsage: 0, usageResetAt: new Date() },
    });
    tenant.weeklyUsage = 0;
  }

  if (tenant.weeklyUsage + maxResults > tenant.weeklyQuota) {
    throw new QuotaExceededError(tenant.weeklyQuota, tenant.weeklyUsage, maxResults);
  }
}

export async function resolveTemplateId(
  tenantId: string,
  rawTemplateId?: string | null,
): Promise<string | null> {
  if (rawTemplateId) {
    const tmpl = await prisma.emailTemplate.findFirst({
      where: { id: rawTemplateId, tenantId },
      select: { id: true },
    });
    return tmpl?.id ?? null;
  }

  const defaultTmpl = await prisma.emailTemplate.findFirst({
    where: { tenantId, isDefault: true },
    select: { id: true },
  });
  return defaultTmpl?.id ?? null;
}

/**
 * Creates a PERSONA_SEARCH batch and enqueues discovery jobs.
 * Used by the 24/7 search-queue scheduler — not by the HTTP form submit.
 */
export async function startPersonaSearch(params: StartPersonaSearchParams): Promise<{ batchId: string }> {
  const {
    tenantId,
    persona,
    location,
    keywords,
    maxResults,
    emailLanguage,
    includeAiEmail,
    searchSocialNetworks,
    forceRecrawl,
  } = params;

  await assertWeeklyQuota(tenantId, maxResults);

  const resolvedTemplateId = await resolveTemplateId(tenantId, params.templateId);
  const queue = await getQueue();
  const keywordsTrimmed = keywords.trim();
  const nationwide = isNationwideLocation(location);

  if (nationwide) {
    const displayLocation = nationwideDisplayName();
    const displayName = `${persona} – ${displayLocation}`;
    const discoveryKey = buildDiscoveryKey(persona, 'цяла българия', keywordsTrimmed);

    const regionStatus: Record<string, RegionRunStatus> = {};
    for (const o of BULGARIAN_OBLASTS) {
      regionStatus[o.id] = 'pending';
    }

    const searchQuery: NationwideSearchQuery = {
      persona,
      location: displayLocation,
      keywords: keywordsTrimmed,
      maxResults,
      emailLanguage,
      includeAiEmail,
      searchSocialNetworks,
      nationwide: true,
      budgetRemaining: maxResults,
      regionsTotal: BULGARIAN_OBLASTS.length,
      regionsFinished: 0,
      regionStatus,
      regionErrors: {},
      sequentialRegions: true,
      currentRegionId: null,
    };

    const batch = await prisma.crawlBatch.create({
      data: {
        tenantId,
        fileName: displayName,
        sourceType: 'PERSONA_SEARCH',
        searchQuery: searchQuery as object,
        discoveryKey,
        status: 'PROCESSING',
        totalCompanies: 0,
        ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
      },
    });

    // Regions are enqueued one at a time by the search-queue scheduler so a
    // higher-priority job can start after the current oblast finishes.
    return { batchId: batch.id };
  }

  const oblast = findOblastByLocation(location);
  if (!oblast) {
    throw new Error(`Invalid oblast location: ${location}`);
  }

  const displayName = `${persona} – ${oblast.labelBg}`;
  const discoveryKey = buildDiscoveryKey(persona, oblast.location, keywordsTrimmed);

  const batch = await prisma.crawlBatch.create({
    data: {
      tenantId,
      fileName: displayName,
      sourceType: 'PERSONA_SEARCH',
      searchQuery: {
        persona,
        location: oblast.location,
        keywords: keywordsTrimmed,
        maxResults,
        emailLanguage,
        includeAiEmail,
        searchSocialNetworks,
      },
      discoveryKey,
      status: 'PROCESSING',
      totalCompanies: 0,
      ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
    },
  });

  await enqueueDiscoverJob(
    {
      batchId: batch.id,
      tenantId,
      persona,
      location: oblast.location,
      keywords: keywordsTrimmed || undefined,
      maxResults,
      forceRecrawl,
      templateId: resolvedTemplateId ?? undefined,
      emailLanguage,
      includeAiEmail,
      searchSocialNetworks,
    },
    queue,
  );

  return { batchId: batch.id };
}

export interface NationwideRegionJobSource {
  tenantId: string;
  persona: string;
  keywords: string;
  maxResults: number;
  templateId: string | null;
  emailLanguage: string;
  includeAiEmail: boolean;
  searchSocialNetworks: boolean;
  forceRecrawl: boolean;
}

/**
 * Enqueue the next pending oblast for a sequential nationwide batch.
 * Returns the region id, or null when every region is already finished or one
 * is already in flight.
 */
export async function enqueueNextNationwideRegion(
  batchId: string,
  source: NationwideRegionJobSource,
): Promise<string | null> {
  const batch = await prisma.crawlBatch.findUnique({
    where: { id: batchId },
    select: { searchQuery: true, status: true },
  });
  if (!batch || !isNationwideSearchQuery(batch.searchQuery)) return null;
  if (batch.status === 'COMPLETED' || batch.status === 'FAILED') return null;

  const sq = { ...(batch.searchQuery as NationwideSearchQuery) };
  if (sq.currentRegionId) {
    const current = sq.regionStatus[sq.currentRegionId];
    if (current === 'pending' || current === 'running') return sq.currentRegionId;
  }

  const next = BULGARIAN_OBLASTS.find((oblast) => sq.regionStatus[oblast.id] === 'pending');
  if (!next) return null;

  sq.sequentialRegions = true;
  sq.currentRegionId = next.id;
  await prisma.crawlBatch.update({
    where: { id: batchId },
    data: { searchQuery: sq as object },
  });

  const oblast = findOblastById(next.id) ?? next;
  const queue = await getQueue();
  await enqueueDiscoverJob(
    {
      batchId,
      tenantId: source.tenantId,
      persona: source.persona,
      location: oblast.location,
      keywords: source.keywords.trim() || undefined,
      maxResults: source.maxResults,
      forceRecrawl: source.forceRecrawl,
      templateId: source.templateId ?? undefined,
      emailLanguage: parseEmailLanguage(source.emailLanguage),
      includeAiEmail: source.includeAiEmail,
      searchSocialNetworks: source.searchSocialNetworks,
      regionId: oblast.id,
      nationwide: true,
    },
    queue,
  );

  console.log(`[search-queue] enqueued nationwide region ${oblast.id} for batch ${batchId}`);
  return oblast.id;
}
