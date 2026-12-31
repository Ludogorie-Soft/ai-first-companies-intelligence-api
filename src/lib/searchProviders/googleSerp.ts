import * as cheerio from 'cheerio';
import type { SearchResult } from './types';

const GOOGLE_HOST_RE = /(^|\.)google\.[a-z.]+$/i;
const SKIP_HOST_RE = /(^|\.)(google|gstatic|googleusercontent|youtube|blogger)\.[a-z.]+$/i;

export interface RawGoogleHit {
  href: string;
  title?: string;
  snippet?: string;
  cite?: string;
}

export function isGoogleCaptchaPage(url: string, html: string, title = ''): boolean {
  const haystack = `${url}\n${title}\n${html}`.toLowerCase();
  return (
    url.includes('/sorry/') ||
    haystack.includes('unusual traffic') ||
    haystack.includes('detected unusual traffic') ||
    haystack.includes('recaptcha') ||
    haystack.includes('captcha-form') ||
    haystack.includes('id="captcha"') ||
    haystack.includes('our systems have detected')
  );
}

export function isGoogleConsentPage(url: string, _html: string, title = ''): boolean {
  if (url.includes('consent.google.')) return true;
  const heading = title.toLowerCase();
  return heading.includes('before you continue') || heading.includes('преди да продължите');
}

export function isGoogleForbiddenPage(status: number | undefined, html: string, title = ''): boolean {
  if (status === 403) return true;
  const haystack = `${title}\n${html}`.toLowerCase();
  return (
    haystack.includes('error 403') ||
    haystack.includes('does not have permission to get url') ||
    (haystack.includes("that's an error") && haystack.includes('/search?q='))
  );
}

export function isGoogleChallengePage(html: string, title = ''): boolean {
  const haystack = `${title}\n${html}`.toLowerCase();
  return (
    haystack.includes('заявката ви се потвърждава') ||
    haystack.includes('не опреснявайте тази страница') ||
    haystack.includes('our systems are checking') ||
    haystack.includes('please wait while we verify')
  );
}

function hostnameOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** Turns a Google result href into a destination URL, or null when it is not organic. */
export function normalizeGoogleHref(href: string | undefined | null): string | null {
  if (!href) return null;

  let raw = href.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('javascript:')) return null;

  if (raw.startsWith('/url?') || (raw.includes('google.') && raw.includes('/url?'))) {
    try {
      const parsed = new URL(raw, 'https://www.google.bg');
      raw = parsed.searchParams.get('q') ?? parsed.searchParams.get('url') ?? '';
    } catch {
      return null;
    }
  }

  if (!/^https?:\/\//i.test(raw)) return null;

  const host = hostnameOf(raw);
  if (!host) return null;
  if (GOOGLE_HOST_RE.test(host) || SKIP_HOST_RE.test(host)) return null;
  if (raw.includes('/aclk?') || raw.includes('googleadservices.com')) return null;

  return raw;
}

export function isGoogleRedirectHref(href: string | undefined | null): boolean {
  if (!href) return false;
  return href.includes('/goto?url=') || href.startsWith('/url?') || (href.includes('google.') && href.includes('/url?'));
}

/** Best-effort destination from a visible cite line such as `https://example.bg › path`. */
export function urlFromCite(cite: string | undefined | null): string | null {
  if (!cite) return null;
  const parts = cite.split('›').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const hostPart = parts[0].replace(/\s+/g, '');
  const origin = /^https?:\/\//i.test(hostPart) ? hostPart : `https://${hostPart}`;
  try {
    const url = new URL(origin);
    if (!url.hostname.includes('.')) return null;
    const path = parts.slice(1)
      .map((part) => part.replace(/\.\.\.$/, '').replace(/\s+/g, ''))
      .filter(Boolean)
      .join('/');
    if (path) url.pathname = `/${path.replace(/^\/+/, '')}`;
    return url.toString();
  } catch {
    return null;
  }
}

function snippetFromBlock($: cheerio.CheerioAPI, block: cheerio.Cheerio<any>): string | undefined {
  const snippetNode = block.find('div.VwiC3b, span.aCOpRe, div[data-sncf], div.IsZvec').first();
  const text = snippetNode.text().replace(/\s+/g, ' ').trim();
  if (text) return text;

  const clone = block.clone();
  clone.find('h3, cite, a').remove();
  const fallback = clone.text().replace(/\s+/g, ' ').trim();
  return fallback.length > 20 ? fallback.slice(0, 280) : undefined;
}

/**
 * Extracts organic result cards from a Google SERP HTML document.
 * Destination URLs may still be Google `/goto?url=` redirects; the provider resolves those.
 */
export function parseGoogleSerpHits(html: string): RawGoogleHit[] {
  const $ = cheerio.load(html);
  const hits: RawGoogleHit[] = [];
  const seen = new Set<string>();
  const headings = $('#rso').length ? $('#rso h3') : $('h3');

  headings.each((_, heading) => {
    const h3 = $(heading);
    const anchor = h3.closest('a[href]');
    if (anchor.length === 0) return;

    const block = h3.closest('div.g, div[data-hveid], div.MjjYud');
    const scope = block.length ? block : anchor.parent();
    const href = anchor.attr('href') ?? '';
    const title = h3.text().replace(/\s+/g, ' ').trim() || undefined;
    const cite = scope.find('cite').first().text().replace(/\s+/g, ' ').trim() || undefined;
    if (!href && !cite) return;

    const key = `${href}|${cite}|${title}`;
    if (seen.has(key)) return;
    seen.add(key);

    hits.push({
      href,
      title: title === 'Неозаглавена' ? undefined : title,
      snippet: snippetFromBlock($, scope),
      cite,
    });
  });

  return hits;
}

export function hitsToSearchResults(hits: Array<RawGoogleHit & { url: string }>): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const url = normalizeGoogleHref(hit.url) ?? urlFromCite(hit.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    results.push({
      url,
      title: hit.title,
      snippet: hit.snippet,
    });
  }
  return results;
}

/** Fixture-friendly parser: keeps classic absolute result links and cite fallbacks. */
export function parseGoogleSerp(html: string): SearchResult[] {
  return hitsToSearchResults(
    parseGoogleSerpHits(html)
      .map((hit) => {
        const url = normalizeGoogleHref(hit.href) ?? urlFromCite(hit.cite);
        return url ? { ...hit, url } : null;
      })
      .filter((hit): hit is RawGoogleHit & { url: string } => hit !== null),
  );
}

export function buildGoogleHomeUrl(): string {
  return 'https://www.google.bg/?hl=bg&gl=bg';
}

export function buildGoogleSearchUrl(query: string, start = 0): string {
  const params = new URLSearchParams({
    q: query,
    hl: 'bg',
    gl: 'bg',
  });
  if (start > 0) params.set('start', String(start));
  return `https://www.google.bg/search?${params.toString()}`;
}
