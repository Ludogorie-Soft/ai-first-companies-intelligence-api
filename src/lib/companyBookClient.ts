import { prismaDirectoryCache, type DirectoryCacheStore } from '../services/discovery/directories/directoryCache';
import { DIRECTORY_TTL_MS } from '../services/discovery/directories/types';

const BASE = 'https://api.companybook.bg';

export interface CompanyBookSearchRow {
  uic: string;
  name: string;
  legalForm?: string;
  status?: string;
  district?: string;
  vatRegistered?: boolean;
  latestRevenue?: string;
  contactPresence?: { email?: boolean; phone?: boolean; website?: boolean };
}

export interface CompanyBookDetails {
  uic: string;
  name: string;
  status?: string;
  email?: string;
  phone?: string;
  website?: string;
  settlement?: string;
  address?: string;
  description?: string;
}

export class CompanyBookError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CompanyBookError';
  }
}

export class CompanyBookDailyLimitError extends CompanyBookError {
  constructor(code: string) {
    super('CompanyBook daily limit reached', 429, code);
    this.name = 'CompanyBookDailyLimitError';
  }
}

export interface CompanyBookClientOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  cache?: DirectoryCacheStore;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRequests?: number;
}

let dailyBlockedUntil = 0;

export function _resetCompanyBookState(): void {
  dailyBlockedUntil = 0;
}

export function isCompanyBookDailyBlocked(now = Date.now()): boolean {
  return now < dailyBlockedUntil;
}

/** Next midnight in Europe/Sofia, as a UTC timestamp. */
export function nextSofiaMidnightMs(nowMs = Date.now()): number {
  const sofia = new Date(new Date(nowMs).toLocaleString('en-US', { timeZone: 'Europe/Sofia' }));
  const utc = new Date(new Date(nowMs).toLocaleString('en-US', { timeZone: 'UTC' }));
  const offsetMs = sofia.getTime() - utc.getTime();
  const sofiaNow = new Date(nowMs + offsetMs);
  const next = Date.UTC(
    sofiaNow.getUTCFullYear(),
    sofiaNow.getUTCMonth(),
    sofiaNow.getUTCDate() + 1,
    0, 0, 0, 0,
  );
  return next - offsetMs;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redact(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stripDetails(uic: string, payload: unknown): CompanyBookDetails | null {
  const root = asRecord(payload);
  const company = asRecord(root?.company) ?? root;
  if (!company) return null;

  const nameObj = asRecord(company.companyName);
  const name = text(nameObj?.name) ?? text(company.name) ?? text(company.companyName);
  if (!name) return null;

  const contacts = asRecord(company.contacts);
  const seat = asRecord(company.seat);
  const street = [text(seat?.street), text(seat?.streetNumber)].filter(Boolean).join(' ');

  // Managers, owners and history stay out of the cache and the lead.
  return {
    uic,
    name,
    status: text(company.status),
    email: text(contacts?.email),
    phone: text(contacts?.phone),
    website: text(contacts?.url),
    settlement: text(seat?.settlement),
    address: street || undefined,
    description: text(company.subjectOfActivity),
  };
}

function parseSearchRows(payload: unknown): CompanyBookSearchRow[] {
  const root = asRecord(payload);
  const rows = Array.isArray(root?.results) ? root!.results : [];
  const parsed: CompanyBookSearchRow[] = [];
  for (const row of rows) {
    const item = asRecord(row);
    const uic = text(item?.uic);
    const name = text(item?.name);
    if (!uic || !name) continue;
    const presence = asRecord(item?.contactPresence);
    parsed.push({
      uic,
      name,
      legalForm: text(item?.legalForm),
      status: text(item?.status),
      district: text(item?.district),
      vatRegistered: item?.vatRegistered === true,
      latestRevenue: text(item?.latestRevenue),
      contactPresence: {
        email: presence?.email === true,
        phone: presence?.phone === true,
        website: presence?.website === true,
      },
    });
  }
  return parsed;
}

export class CompanyBookClient {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cache: DirectoryCacheStore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxRequests: number;
  used = 0;

  constructor(options: CompanyBookClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.COMPANYBOOK_API_KEY ?? '';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cache = options.cache ?? prismaDirectoryCache;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.maxRequests = options.maxRequests
      ?? (parseInt(process.env.COMPANYBOOK_MAX_REQUESTS_PER_SEARCH || '', 10) || 40);
  }

  get remaining(): number {
    return Math.max(0, this.maxRequests - this.used);
  }

  async search(params: Record<string, string>): Promise<CompanyBookSearchRow[]> {
    const query = new URLSearchParams(params).toString();
    const cacheKey = `cb:search:${query}`;
    const cached = await this.cache.get<CompanyBookSearchRow[]>(cacheKey);
    if (cached) return cached;
    const payload = await this.request(`/api/v2/companies/search?${query}`);
    const rows = parseSearchRows(payload);
    await this.cache.set(cacheKey, rows, DIRECTORY_TTL_MS.companybook);
    return rows;
  }

  async details(uic: string): Promise<CompanyBookDetails | null> {
    const cacheKey = `cb:company:${uic}`;
    const cached = await this.cache.get<CompanyBookDetails>(cacheKey);
    if (cached) return cached;
    const payload = await this.request(`/api/companies/${encodeURIComponent(uic)}?with_data=true`);
    const details = stripDetails(uic, payload);
    if (details) await this.cache.set(cacheKey, details, DIRECTORY_TTL_MS.companybook);
    return details;
  }

  private async request(path: string, retried = false): Promise<unknown> {
    if (!this.apiKey) {
      throw new CompanyBookError('CompanyBook API key is not set', 401, 'apiKeyRequired');
    }
    if (isCompanyBookDailyBlocked(this.now())) {
      throw new CompanyBookDailyLimitError('dailyAPILimitExceeded');
    }
    if (this.used >= this.maxRequests) {
      throw new CompanyBookError('CompanyBook per-search request cap reached', 429, 'searchCap');
    }

    this.used += 1;
    let response: Response;
    try {
      response = await this.fetchImpl(`${BASE}${path}`, {
        headers: { 'X-API-Key': this.apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const message = redact(err instanceof Error ? err.message : String(err), this.apiKey);
      throw new CompanyBookError(`CompanyBook request failed: ${message}`, 0);
    }

    const bodyText = await response.text();
    let body: unknown = null;
    try { body = bodyText ? JSON.parse(bodyText) : null; } catch { body = null; }
    const record = asRecord(body);
    const code = text(record?.error);

    if (response.status === 429 && (code === 'dailyAPILimitExceeded' || code === 'dailyCompanyLimitExceeded')) {
      dailyBlockedUntil = nextSofiaMidnightMs(this.now());
      throw new CompanyBookDailyLimitError(code);
    }

    if (response.status === 429 && code === 'throttled' && !retried) {
      const retryAfter = Number(response.headers.get('Retry-After') || '1');
      const waitMs = Number.isFinite(retryAfter) ? Math.max(1, retryAfter) * 1000 : 1000;
      await this.sleep(waitMs);
      this.used -= 1;
      return this.request(path, true);
    }

    if (response.status === 401 || response.status === 403) {
      throw new CompanyBookError(`CompanyBook refused the request (${response.status})`, response.status, code);
    }

    if (response.status >= 500 && !retried) {
      await this.sleep(500);
      this.used -= 1;
      return this.request(path, true);
    }

    if (!response.ok) {
      throw new CompanyBookError(`CompanyBook HTTP ${response.status}`, response.status, code);
    }

    return body;
  }
}
