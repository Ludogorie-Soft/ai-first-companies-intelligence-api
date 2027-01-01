import { OBLAST_SEATS, normalizeLocationName } from '../locationMatch';
import { prismaDirectoryCache, type DirectoryCacheStore } from '../directories/directoryCache';
import { DirectoryHttpClient, DirectoryHostBlockedError, DirectoryRequestCapError } from '../directories/DirectoryHttpClient';
import {
  listingHasNextNgoPage,
  ngoRegionName,
  parseNgoListing,
  parseNgoProfile,
} from '../directories/ngoParse';
import { resolveLeadWebsite } from '../directories/websiteResolver';
import { toCandidate } from '../directories/toCandidate';
import { DIRECTORY_TTL_MS } from '../directories/types';
import type { DirectoryLead } from '../directories/types';
import type { DiscoverySource, DiscoverySourceResult, PersonaSearchInput } from '../types';

const BASE = 'https://www.ngobg.info';

const NGO_MARKERS = ['нпо', 'неправителств', 'фондаци', 'сдружени', 'читалищ', 'асоциаци', 'ngo'];

const ORG_TYPE_RULES: Array<{ needle: string; orgType: string }> = [
  { needle: 'фондаци', orgType: '1' },
  { needle: 'читалищ', orgType: '6' },
  { needle: 'сдружени', orgType: '2' },
  { needle: 'асоциаци', orgType: '2' },
];

const SCOPE_RULES: Array<{ needle: string; scope: string }> = [
  { needle: 'здраве', scope: '5' },
  { needle: 'култур', scope: '7' },
  { needle: 'младеж', scope: '10' },
  { needle: 'образован', scope: '13' },
  { needle: 'училищ', scope: '13' },
  { needle: 'околна', scope: '14' },
  { needle: 'еколог', scope: '14' },
  { needle: 'деца', scope: '15' },
  { needle: 'детск', scope: '15' },
  { needle: 'жени', scope: '16' },
  { needle: 'социалн', scope: '19' },
  { needle: 'софтуер', scope: '20' },
  { needle: 'it ', scope: '20' },
  { needle: 'спорт', scope: '23' },
  { needle: 'читалищ', scope: '22' },
];

export function isNgoPersona(persona: string): boolean {
  const text = persona.toLowerCase();
  return NGO_MARKERS.some((marker) => text.includes(marker));
}

export function ngoSearchFilters(persona: string): { orgType: string; scope: string } {
  const text = persona.toLowerCase();
  const orgType = ORG_TYPE_RULES.find((rule) => text.includes(rule.needle))?.orgType ?? '0';
  const scope = SCOPE_RULES.find((rule) => text.includes(rule.needle))?.scope ?? '0';
  return { orgType, scope };
}

function listingUrl(region: string, orgType: string, scope: string, lastUpdate: boolean, page: number): string {
  const params = new URLSearchParams({
    ScopeOfActivity: scope,
    Region: region,
    OrgType: orgType,
  });
  if (lastUpdate) params.set('LastUpdate', '1');
  const query = params.toString();
  if (page <= 1) return `${BASE}/bg/organizations.html?${query}`;
  return `${BASE}/bg/organizations/page_${page}.html?${query}`;
}

function sofiaKind(location: string): 'capital' | 'province' | null {
  const key = normalizeLocationName(location);
  if (key === 'софия' || location.toLowerCase().includes('софия-град')) return 'capital';
  if (key.includes('софия област') || location.toLowerCase().includes('софийска')) return 'province';
  return null;
}

export class NgoPortalSource implements DiscoverySource {
  readonly name = 'NgoPortalSource';
  readonly stage = 'directory' as const;
  get requestsUsed(): number { return this.http.requestsUsed; }

  constructor(
    private readonly http = new DirectoryHttpClient({ cache: prismaDirectoryCache }),
    private readonly cache: DirectoryCacheStore = prismaDirectoryCache,
  ) {}

  canHandle(input: PersonaSearchInput): boolean {
    return process.env.DIRECTORY_SEARCH_ENABLED === 'true' && isNgoPersona(input.persona);
  }

  async discover(input: PersonaSearchInput): Promise<DiscoverySourceResult[]> {
    const limit = input.maxResults ?? 50;
    const region = ngoRegionName(input.location);
    const { orgType, scope } = ngoSearchFilters(input.persona);
    const leads: DirectoryLead[] = [];
    const seen = new Set<string>();

    try {
      await this.collect(region, orgType, scope, true, leads, seen, limit, input);
      if (this.crawlableCount(leads) < limit) {
        await this.collect(region, orgType, scope, false, leads, seen, limit, input);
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

  private async collect(
    region: string,
    orgType: string,
    scope: string,
    lastUpdate: boolean,
    leads: DirectoryLead[],
    seen: Set<string>,
    limit: number,
    input: PersonaSearchInput,
  ): Promise<void> {
    let page = 1;
    while (page <= 10) {
      const listUrl = listingUrl(region, orgType, scope, lastUpdate, page);
      const cacheKey = `ngo:listing:${listUrl}`;
      let rows = await this.cache.get<ReturnType<typeof parseNgoListing>>(cacheKey);
      let html = '';
      if (!rows) {
        const response = await this.http.getText(listUrl);
        html = response.body;
        rows = parseNgoListing(html);
        await this.cache.set(cacheKey, rows, DIRECTORY_TTL_MS.listings);
      }
      if (rows.length === 0) break;

      for (const row of rows) {
        if (seen.has(row.profileUrl)) continue;
        seen.add(row.profileUrl);
        const lead = await this.loadProfile(row.profileUrl, listUrl);
        if (!lead) continue;
        if (!this.matchesSofiaSplit(lead, row.oblast, input.location)) continue;
        leads.push(lead);
        if (this.crawlableCount(leads) >= limit) return;
      }

      const nextPath = `/bg/organizations/page_${page + 1}.html`;
      if (html && !listingHasNextNgoPage(html, nextPath)) break;
      if (!html && rows.length < 20) break;
      page += 1;
    }
  }

  private matchesSofiaSplit(lead: DirectoryLead, oblast: string | undefined, location: string): boolean {
    const kind = sofiaKind(location);
    if (!kind) return true;
    const settlement = (lead.settlement ?? '').toLowerCase();
    const region = (oblast ?? '').toLowerCase();
    const inCapital = settlement.includes('софия') && !settlement.includes('област');
    if (kind === 'capital') return inCapital || region.includes('софия') && settlement.includes('софия');
    const provinceTowns = (OBLAST_SEATS['софия област'] ?? []).map((town) => town.toLowerCase());
    return provinceTowns.some((town) => settlement.includes(town));
  }

  private async loadProfile(profileUrl: string, listUrl: string): Promise<DirectoryLead | null> {
    const cacheKey = `ngo:profile:${profileUrl}`;
    const cached = await this.cache.get<DirectoryLead>(cacheKey);
    if (cached) return cached;
    const response = await this.http.getText(profileUrl);
    const parsed = parseNgoProfile(response.body, profileUrl, listUrl);
    if (parsed) await this.cache.set(cacheKey, parsed, DIRECTORY_TTL_MS.profiles);
    return parsed;
  }
}
