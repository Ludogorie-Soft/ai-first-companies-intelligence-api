import type { CategoryEntry, DirectoryLead } from './types';

const SKIP_SLUGS = new Set([
  'classifiers', 'search', 'o', 'b', 'bulgaria', 'login', 'register',
]);

export function parseJsonLdBlocks(html: string): unknown[] {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const parsed: unknown[] = [];
  for (const block of blocks) {
    try {
      parsed.push(JSON.parse(block[1]));
    } catch {
      // A broken block must not discard the rest of the page.
    }
  }
  return parsed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Categories appear as `/bg/<slug>` and sometimes `/bg/<slug>/bulgaria`. */
export function parseGoldenPagesCategories(html: string): CategoryEntry[] {
  const seen = new Set<string>();
  const entries: CategoryEntry[] = [];
  const pattern = /<a\s+href="\/bg\/([a-z0-9_+-]+)(?:\/bulgaria)?"[^>]*>([^<]+)<\/a>/gi;

  for (const match of html.matchAll(pattern)) {
    const slug = match[1];
    const name = match[2].replace(/\s+/g, ' ').trim();
    if (!slug || !name || SKIP_SLUGS.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    entries.push({ id: slug, name });
  }
  return entries;
}

export function parseGoldenPagesSitemapTowns(xml: string, slug: string): string[] {
  const towns: string[] = [];
  const seen = new Set<string>();
  const pattern = new RegExp(`/bg/${slug}/([^/<\\s]+)`, 'gi');
  for (const match of xml.matchAll(pattern)) {
    const town = match[1];
    if (!town || town === 'bulgaria' || town.startsWith('page') || seen.has(town)) continue;
    seen.add(town);
    towns.push(town);
  }
  return towns;
}

function leadFromBusiness(
  item: Record<string, unknown>,
  listUrl: string,
): DirectoryLead | null {
  const name = text(item.name);
  const url = text(item.url);
  if (!name || !url) return null;

  const address = asRecord(item.address);
  return {
    source: 'goldenpages',
    name,
    profileUrl: url,
    listUrl,
    phone: text(item.telephone),
    email: text(item.email),
    website: websiteFromProfile(item),
    address: text(address?.streetAddress),
    settlement: text(address?.addressLocality),
    description: text(item.description),
  };
}

function websiteFromProfile(item: Record<string, unknown>): string | undefined {
  const url = text(item.url);
  if (url && !url.includes('goldenpages.bg')) return url;
  return undefined;
}

function companyIdFromProfile(url: string): string | undefined {
  return url.match(/-(\d+)\/?$/)?.[1];
}

/** Paid listings put the company website on the card, not in JSON-LD. */
function listingWebsitesByCompanyId(html: string): Map<string, string> {
  const websites = new Map<string, string>();
  const pattern = /data-gp-out="(\d+)"[^>]*href="(https?:\/\/[^"]+)"|href="(https?:\/\/[^"]+)"[^>]*data-gp-out="(\d+)"/gi;
  for (const match of html.matchAll(pattern)) {
    const id = match[1] || match[4];
    const href = match[2] || match[3];
    if (id && href && !href.includes('goldenpages.bg')) websites.set(id, href);
  }
  return websites;
}

function websiteFromHtml(html: string): string | undefined {
  const match = html.match(/data-gp-out="\d+"[^>]*href="(https?:\/\/[^"]+)"|href="(https?:\/\/[^"]+)"[^>]*data-gp-out="\d+"/i);
  const href = match?.[1] || match?.[2];
  if (href && !href.includes('goldenpages.bg')) return href;
  return undefined;
}

export function parseGoldenPagesListing(html: string, listUrl: string): DirectoryLead[] {
  const leads: DirectoryLead[] = [];
  for (const block of parseJsonLdBlocks(html)) {
    const obj = asRecord(block);
    if (!obj || obj['@type'] !== 'ItemList') continue;
    const items = Array.isArray(obj.itemListElement) ? obj.itemListElement : [];
    for (const entry of items) {
      const row = asRecord(entry);
      const item = asRecord(row?.item) ?? row;
      if (!item) continue;
      const lead = leadFromBusiness(item, listUrl);
      if (!lead) continue;
      lead.website = websiteFromProfile(item);
      leads.push(lead);
    }
  }

  const websites = listingWebsitesByCompanyId(html);
  for (const lead of leads) {
    if (lead.website) continue;
    const id = companyIdFromProfile(lead.profileUrl);
    const website = id ? websites.get(id) : undefined;
    if (website) lead.website = website;
  }
  return leads;
}

export function parseGoldenPagesProfile(html: string, profileUrl: string, listUrl: string): DirectoryLead | null {
  for (const block of parseJsonLdBlocks(html)) {
    const item = asRecord(block);
    if (!item || item['@type'] !== 'LocalBusiness') continue;
    const lead = leadFromBusiness({ ...item, url: profileUrl }, listUrl);
    if (!lead) continue;
    lead.profileUrl = profileUrl;
    lead.website = websiteFromProfile(item) ?? websiteFromHtml(html);
    lead.email = text(item.email);
    return lead;
  }
  return null;
}

export function isFullGoldenPagesProfile(url: string): boolean {
  return /\/bg\/o\//.test(url);
}

export function listingHasNextPage(html: string, nextPath: string): boolean {
  return html.includes(nextPath);
}
