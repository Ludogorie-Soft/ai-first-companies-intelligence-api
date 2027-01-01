import { isSocialPlatform } from '../../../lib/isSocialPlatform';
import { isNonCrawlablePlatform } from '../../nonCrawlablePlatforms';
import { resolvesInDns } from '../../../worker/crawlErrors';
import type { DirectoryLead, ResolvedWebsite } from './types';

const FREE_EMAIL_PROVIDERS = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com',
  'live.com', 'msn.com', 'icloud.com', 'abv.bg', 'mail.bg', 'dir.bg',
  'gbg.bg', 'mail.ru', 'yandex.ru', 'yandex.com', 'proton.me', 'protonmail.com',
];

const PARKED_PHRASES = [
  'domain is for sale',
  'buy this domain',
  'домейнът се продава',
  'parked',
];

const PARKING_HOSTS = [
  'sedoparking.com',
  'parkingcrew.net',
  'godaddy.com',
  'hugedomains.com',
  'dan.com',
  'afternic.com',
];

const CHECK_TIMEOUT_MS = 10_000;
const CHECK_CONCURRENCY = 5;

export interface WebsiteResolverDeps {
  fetchImpl?: typeof fetch;
  resolvesInDns?: (hostname: string) => Promise<boolean>;
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_PROVIDERS.some((provider) =>
    domain === provider || domain.endsWith(`.${provider}`),
  );
}

function isRejectedHost(host: string): boolean {
  return isSocialPlatform(host) || isNonCrawlablePlatform(host);
}

/**
 * Turns a raw directory website field into one absolute URL, or undefined
 * when the value is not a usable site. CompanyBook sometimes stores `-` or
 * two addresses in one field (`www.a.com; www.b.com`).
 */
export function cleanWebsiteUrl(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const parts = raw.split(/[;,\s]+/).map((part) => part.trim()).filter(Boolean);

  for (const part of parts) {
    if (!part.includes('.')) continue;
    const withScheme = /^https?:\/\//i.test(part) ? part : `https://${part}`;
    let parsed: URL;
    try {
      parsed = new URL(withScheme);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    if (!host.includes('.')) continue;
    if (isRejectedHost(host) || isRejectedHost(parsed.href)) continue;
    return parsed.href;
  }

  return undefined;
}

export function emailDomainFallback(email: string | undefined | null): string | undefined {
  if (!email || !email.includes('@')) return undefined;
  const domain = email.split('@')[1]?.trim().toLowerCase();
  if (!domain || !domain.includes('.')) return undefined;
  if (isFreeEmailDomain(domain) || isRejectedHost(domain)) return undefined;
  return `https://${domain}`;
}

function candidateUrls(startUrl: string): string[] {
  const parsed = new URL(startUrl);
  const host = parsed.hostname.replace(/^www\./, '');
  const hosts = [host, `www.${host}`];
  const urls: string[] = [];
  for (const scheme of ['https:', 'http:']) {
    for (const h of hosts) {
      urls.push(`${scheme}//${h}${parsed.pathname === '/' ? '' : parsed.pathname}`);
    }
  }
  // Prefer the cleaned URL first when it already has a scheme/host variant.
  return [startUrl, ...urls.filter((u) => u !== startUrl)];
}

function looksParked(finalUrl: string, title: string, text: string): boolean {
  const host = hostnameOf(finalUrl) ?? '';
  if (PARKING_HOSTS.some((park) => host === park || host.endsWith(`.${park}`))) {
    return true;
  }
  const haystack = `${title}\n${text}`.toLowerCase();
  return PARKED_PHRASES.some((phrase) => haystack.includes(phrase));
}

function extractTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

async function fetchOnce(
  url: string,
  fetchImpl: typeof fetch,
): Promise<{ status: number; finalUrl: string; body: string } | { error: 'timeout' | 'network' }> {
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      headers: { Accept: 'text/html,*/*' },
    });
    const body = await response.text();
    return { status: response.status, finalUrl: response.url || url, body };
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return { error: timeout ? 'timeout' : 'network' };
  }
}

export async function checkWebsite(
  startUrl: string,
  deps: WebsiteResolverDeps = {},
): Promise<ResolvedWebsite> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const dnsCheck = deps.resolvesInDns ?? resolvesInDns;
  const host = hostnameOf(startUrl);
  if (!host) return { status: 'none' };

  if (!(await dnsCheck(host))) {
    return { status: 'unreachable', domain: host, websiteUrl: startUrl };
  }

  for (const url of candidateUrls(startUrl)) {
    const result = await fetchOnce(url, fetchImpl);
    if ('error' in result) continue;

    // 401/403/429 mean the site exists but blocks bots — still an opening site.
    if (result.status === 401 || result.status === 403 || result.status === 429) {
      const domain = hostnameOf(result.finalUrl) ?? host;
      return { status: 'open', domain, websiteUrl: result.finalUrl };
    }

    if (result.status >= 500) continue;
    if (result.status >= 400) continue;

    if (looksParked(result.finalUrl, extractTitle(result.body), result.body.slice(0, 4_000))) {
      return {
        status: 'parked',
        domain: hostnameOf(result.finalUrl) ?? host,
        websiteUrl: result.finalUrl,
      };
    }

    const domain = hostnameOf(result.finalUrl) ?? host;
    return { status: 'open', domain, websiteUrl: result.finalUrl };
  }

  return { status: 'unreachable', domain: host, websiteUrl: startUrl };
}

export async function resolveLeadWebsite(
  lead: DirectoryLead,
  deps: WebsiteResolverDeps = {},
): Promise<ResolvedWebsite> {
  const cleaned = cleanWebsiteUrl(lead.website);
  if (cleaned) {
    return checkWebsite(cleaned, deps);
  }

  const fallback = emailDomainFallback(lead.email);
  if (!fallback) return { status: 'none' };

  const checked = await checkWebsite(fallback, deps);
  if (checked.status === 'open') {
    return { ...checked, usedEmailDomain: true };
  }
  // A lead whose email domain does not open becomes contact-only.
  return { status: 'none', usedEmailDomain: true };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function resolveLeadWebsites(
  leads: DirectoryLead[],
  deps: WebsiteResolverDeps = {},
): Promise<ResolvedWebsite[]> {
  return mapWithConcurrency(leads, CHECK_CONCURRENCY, (lead) => resolveLeadWebsite(lead, deps));
}
