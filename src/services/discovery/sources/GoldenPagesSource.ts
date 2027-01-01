import { OBLAST_TOWNS } from '../../discovery';
import { OBLAST_SEATS, canonicalLocationKey, transliterate } from '../locationMatch';
import { matchCategories } from '../directories/CategoryMatcher';
import { prismaDirectoryCache, type DirectoryCacheStore } from '../directories/directoryCache';
import { DirectoryHttpClient, DirectoryHostBlockedError, DirectoryRequestCapError } from '../directories/DirectoryHttpClient';
import {
  isFullGoldenPagesProfile,
  listingHasNextPage,
  parseGoldenPagesCategories,
  parseGoldenPagesListing,
  parseGoldenPagesProfile,
  parseGoldenPagesSitemapTowns,
} from '../directories/goldenPagesParse';
import { resolveLeadWebsite } from '../directories/websiteResolver';
import { toCandidate } from '../directories/toCandidate';
import { DIRECTORY_TTL_MS } from '../directories/types';
import type { CategoryEntry, DirectoryLead } from '../directories/types';
import type { DiscoverySource, DiscoverySourceResult, PersonaSearchInput } from '../types';

const BASE = 'https://www.goldenpages.bg';

/** Towns whose Golden Pages address differs from the standard transliteration. */
const TOWN_SLUG_OVERRIDES: Record<string, string> = {
  'София': 'sofia', // transliterate() gives "sofiya"
};

function townSlug(town: string): string {
  return TOWN_SLUG_OVERRIDES[town] ?? transliterate(town).replace(/\s+/g, '+');
}

export function selectGoldenPagesTowns(available: string[], location: string): string[] {
  const key = canonicalLocationKey(location);
  const preferred = [
    ...(OBLAST_TOWNS[key] ?? []),
    ...(OBLAST_SEATS[key] ?? []),
  ];
  const availableSet = new Set(available);
  const selected: string[] = [];
  const seen = new Set<string>();

  for (const town of preferred) {
    const slug = townSlug(town);
    if (!availableSet.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    selected.push(slug);
  }
  return selected;
}

export class GoldenPagesSource implements DiscoverySource {
  readonly name = 'GoldenPagesSource';
  readonly stage = 'directory' as const;
  get requestsUsed(): number { return this.http.requestsUsed; }

  constructor(
    private readonly http = new DirectoryHttpClient({ cache: prismaDirectoryCache }),
    private readonly cache: DirectoryCacheStore = prismaDirectoryCache,
  ) {}

  canHandle(_input: PersonaSearchInput): boolean {
    return process.env.DIRECTORY_SEARCH_ENABLED === 'true';
  }

  async discover(input: PersonaSearchInput): Promise<DiscoverySourceResult[]> {
    const limit = input.maxResults ?? 50;
    const categories = await this.loadCategories();
    const matches = await matchCategories({
      persona: input.persona,
      keywords: input.keywords,
      listName: 'goldenpages',
      entries: categories,
      cache: this.cache,
    });
    if (matches.length === 0) return [];

    const leads: DirectoryLead[] = [];
    const seenProfiles = new Set<string>();

    try {
      for (const match of matches) {
        const towns = await this.loadTowns(match.id, input.location);
        for (const town of towns) {
          await this.readTown(match.id, town, leads, seenProfiles, limit, input);
          if (this.crawlableCount(leads) >= limit) break;
        }
        if (this.crawlableCount(leads) >= limit) break;
      }
    } catch (err) {
      if (!(err instanceof DirectoryRequestCapError) && !(err instanceof DirectoryHostBlockedError)) {
        throw err;
      }
    }

    const crawlable: DiscoverySourceResult[] = [];
    const contactOnly: DiscoverySourceResult[] = [];

    for (const lead of leads) {
      const resolution = await resolveLeadWebsite(lead);
      const candidate = toCandidate(lead, input, resolution);
      if (!candidate) continue;
      if (candidate.domain) crawlable.push(candidate);
      else contactOnly.push(candidate);
    }

    return [...crawlable, ...contactOnly.slice(0, limit)];
  }

  private crawlableCount(leads: DirectoryLead[]): number {
    return leads.filter((lead) => !!lead.website).length;
  }

  private async loadCategories(): Promise<CategoryEntry[]> {
    const cacheKey = 'gp:categories';
    const cached = await this.cache.get<CategoryEntry[]>(cacheKey);
    if (cached) return cached;
    const page = await this.http.getText(`${BASE}/bg/classifiers`);
    const categories = parseGoldenPagesCategories(page.body);
    await this.cache.set(cacheKey, categories, DIRECTORY_TTL_MS.categories);
    return categories;
  }

  private async loadTowns(slug: string, location: string): Promise<string[]> {
    const cacheKey = `gp:sitemap:${slug}`;
    let towns = await this.cache.get<string[]>(cacheKey);
    if (!towns) {
      const xml = await this.http.getText(`${BASE}/sitemapurl/classifier/${slug}.xml`);
      towns = parseGoldenPagesSitemapTowns(xml.body, slug);
      await this.cache.set(cacheKey, towns, DIRECTORY_TTL_MS.sitemaps);
    }
    return selectGoldenPagesTowns(towns, location);
  }

  private async readTown(
    slug: string,
    town: string,
    leads: DirectoryLead[],
    seenProfiles: Set<string>,
    limit: number,
    _input: PersonaSearchInput,
  ): Promise<void> {
    let page = 1;
    while (true) {
      const listUrl = page === 1
        ? `${BASE}/bg/${slug}/${town}`
        : `${BASE}/bg/${slug}/${town}/page/${page}`;
      const cacheKey = `gp:listing:${slug}:${town}:${page}`;
      let listing = await this.cache.get<DirectoryLead[]>(cacheKey);
      let html = '';
      if (!listing) {
        const response = await this.http.getText(listUrl);
        html = response.body;
        listing = parseGoldenPagesListing(html, listUrl);
        await this.cache.set(cacheKey, listing, DIRECTORY_TTL_MS.listings);
      }

      if (listing.length === 0) break;

      for (const row of listing) {
        if (seenProfiles.has(row.profileUrl)) continue;
        seenProfiles.add(row.profileUrl);

        let lead = row;
        if (isFullGoldenPagesProfile(row.profileUrl)) {
          const profile = await this.loadProfile(row, listUrl);
          lead = profile
            ? { ...row, ...profile, website: profile.website ?? row.website, email: profile.email ?? row.email }
            : row;
        }
        leads.push(lead);
        if (this.crawlableCount(leads) >= limit) return;
      }

      const nextPath = `/bg/${slug}/${town}/page/${page + 1}`;
      if (html && !listingHasNextPage(html, nextPath)) break;
      if (!html) {
        // Cached listing: stop after a short run of pages rather than guessing.
        if (listing.length < 10) break;
      }
      page += 1;
      if (page > 20) break;
    }
  }

  private async loadProfile(row: DirectoryLead, listUrl: string): Promise<DirectoryLead | null> {
    const cacheKey = `gp:profile:${row.profileUrl}`;
    const cached = await this.cache.get<DirectoryLead>(cacheKey);
    if (cached) return cached;
    const response = await this.http.getText(row.profileUrl);
    const parsed = parseGoldenPagesProfile(response.body, row.profileUrl, listUrl);
    if (parsed) await this.cache.set(cacheKey, parsed, DIRECTORY_TTL_MS.profiles);
    return parsed;
  }
}
