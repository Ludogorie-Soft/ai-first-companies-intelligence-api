import {
  CompanyBookClient,
  CompanyBookDailyLimitError,
  CompanyBookError,
  type CompanyBookDetails,
  type CompanyBookSearchRow,
} from '../../../lib/companyBookClient';
import { matchCategories } from '../directories/CategoryMatcher';
import { prismaDirectoryCache, type DirectoryCacheStore } from '../directories/directoryCache';
import { districtForLocation } from '../directories/companyBookDistricts';
import { KID2025_CLASSES } from '../directories/kid2025';
import { resolveLeadWebsite } from '../directories/websiteResolver';
import { toCandidate } from '../directories/toCandidate';
import type { CategoryEntry, DirectoryLead } from '../directories/types';
import type { DiscoverySource, DiscoverySourceResult, PersonaSearchInput } from '../types';

const KID_ENTRIES: CategoryEntry[] = KID2025_CLASSES.map((row) => ({
  id: row.code,
  name: row.name,
}));

export function rankContactRows(rows: CompanyBookSearchRow[]): CompanyBookSearchRow[] {
  return [...rows].sort((a, b) => scoreContact(b) - scoreContact(a));
}

function scoreContact(row: CompanyBookSearchRow): number {
  let score = 0;
  if (row.contactPresence?.email && row.contactPresence?.phone) score += 4;
  if (row.latestRevenue) score += 2;
  if (row.vatRegistered) score += 1;
  return score;
}

function leadFromDetails(details: CompanyBookDetails, listUrl: string): DirectoryLead {
  return {
    source: 'companybook',
    name: details.name,
    profileUrl: `https://companybook.bg/companies/${details.uic}`,
    listUrl,
    email: details.email,
    phone: details.phone,
    website: details.website,
    address: details.address,
    settlement: details.settlement,
    description: details.description,
    registryActive: details.status === 'N' || details.status === 'E',
  };
}

export class CompanyBookSource implements DiscoverySource {
  readonly name = 'CompanyBookSource';
  readonly stage = 'directory' as const;
  get requestsUsed(): number { return this.client.used; }
  private warnings: Array<'companybook_limit'> = [];

  constructor(
    private readonly client = new CompanyBookClient(),
    private readonly cache: DirectoryCacheStore = prismaDirectoryCache,
  ) {}

  canHandle(_input: PersonaSearchInput): boolean {
    return process.env.COMPANYBOOK_ENABLED === 'true' && !!process.env.COMPANYBOOK_API_KEY;
  }

  consumeWarnings(): Array<'companybook_limit'> {
    const warnings = this.warnings;
    this.warnings = [];
    return warnings;
  }

  async discover(input: PersonaSearchInput): Promise<DiscoverySourceResult[]> {
    this.warnings = [];
    const district = districtForLocation(input.location);
    if (!district) return [];

    const matches = await matchCategories({
      persona: input.persona,
      keywords: input.keywords,
      listName: 'kid2025',
      entries: KID_ENTRIES,
      cache: this.cache,
    });
    if (matches.length === 0) return [];

    const limit = input.maxResults ?? 50;
    const contactCap = parseInt(process.env.COMPANYBOOK_MAX_CONTACT_ONLY || '', 10) || 20;
    const leads: DirectoryLead[] = [];
    const seen = new Set<string>();

    try {
      for (const match of matches) {
        await this.collectWebsiteLeads(match.id, district, leads, seen, limit);
        if (this.crawlableCount(leads) >= limit) break;
      }

      if (this.crawlableCount(leads) < limit) {
        for (const match of matches) {
          await this.collectContactLeads(match.id, district, leads, seen, contactCap);
          if (leads.filter((lead) => !lead.website && lead.email).length >= contactCap) break;
        }
      }
    } catch (err) {
      if (err instanceof CompanyBookDailyLimitError) {
        this.warnings.push('companybook_limit');
      } else if (!(err instanceof CompanyBookError && err.code === 'searchCap')) {
        throw err;
      }
    }

    const crawlable: DiscoverySourceResult[] = [];
    const contactOnly: DiscoverySourceResult[] = [];

    for (const lead of leads) {
      if (!lead.registryActive) continue;
      // Name + email is enough; missing website, phone and address is fine.
      if (!lead.email && !lead.website && !lead.phone) continue;
      const resolution = await resolveLeadWebsite(lead);
      const candidate = toCandidate(lead, input, resolution);
      if (!candidate) continue;
      if (candidate.domain) crawlable.push(candidate);
      else if (lead.email || lead.registryActive) contactOnly.push(candidate);
    }

    return [...crawlable, ...contactOnly.slice(0, Math.max(limit, contactCap))];
  }

  private crawlableCount(leads: DirectoryLead[]): number {
    return leads.filter((lead) => !!lead.website).length;
  }

  private async collectWebsiteLeads(
    nkid: string,
    district: string,
    leads: DirectoryLead[],
    seen: Set<string>,
    limit: number,
  ): Promise<void> {
    const params = {
      nkid,
      district,
      status: 'true',
      has_website: 'true',
      limit: '1000',
    };
    const listUrl = `https://api.companybook.bg/api/v2/companies/search?${new URLSearchParams(params)}`;
    const rows = await this.client.search(params);

    for (const row of rows) {
      if (seen.has(row.uic)) continue;
      if (this.client.remaining <= 0) break;
      const details = await this.client.details(row.uic);
      if (!details) continue;
      seen.add(row.uic);
      if (details.status !== 'N' && details.status !== 'E') continue;
      leads.push(leadFromDetails(details, listUrl));
      if (this.crawlableCount(leads) >= limit) return;
    }
  }

  private async collectContactLeads(
    nkid: string,
    district: string,
    leads: DirectoryLead[],
    seen: Set<string>,
    contactCap: number,
  ): Promise<void> {
    const params = {
      nkid,
      district,
      status: 'true',
      has_contact_data: 'true',
      limit: '1000',
    };
    const listUrl = `https://api.companybook.bg/api/v2/companies/search?${new URLSearchParams(params)}`;
    const rows = rankContactRows(
      (await this.client.search(params)).filter((row) => row.contactPresence?.email),
    );

    let fetched = 0;
    for (const row of rows) {
      if (seen.has(row.uic)) continue;
      if (fetched >= contactCap || this.client.remaining <= 0) break;
      const details = await this.client.details(row.uic);
      fetched += 1;
      if (!details) continue;
      seen.add(row.uic);
      if (details.status !== 'N' && details.status !== 'E') continue;
      if (!details.email) continue;
      leads.push(leadFromDetails(details, listUrl));
    }
  }
}
