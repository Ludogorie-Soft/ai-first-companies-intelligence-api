import { DIRECTORY_TTL_MS } from './types';
import type { DirectoryCacheStore } from './directoryCache';
import { memoryDirectoryCache } from './directoryCache';

export const DIRECTORY_USER_AGENT =
  'Mozilla/5.0 (compatible; BizDevBot/1.0; +https://ludogoriesoft.com)';

const DEFAULT_MIN_DELAY_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REQUESTS = 60;

export class DirectoryHostBlockedError extends Error {
  constructor(public readonly host: string, public readonly status: number) {
    super(`Directory host ${host} returned HTTP ${status}; stopping for this search`);
    this.name = 'DirectoryHostBlockedError';
  }
}

export class DirectoryRequestCapError extends Error {
  constructor(public readonly maxRequests: number) {
    super(`Directory request cap of ${maxRequests} reached`);
    this.name = 'DirectoryRequestCapError';
  }
}

export class DirectoryRobotsDisallowedError extends Error {
  constructor(public readonly url: string) {
    super(`robots.txt disallows ${url}`);
    this.name = 'DirectoryRobotsDisallowedError';
  }
}

interface RobotsRules {
  crawlDelayMs: number;
  disallowed: string[];
}

export interface DirectoryHttpResponse {
  status: number;
  body: string;
  url: string;
}

export interface DirectoryHttpClientOptions {
  maxRequests?: number;
  minDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  cache?: DirectoryCacheStore;
}

// One chain per host for the whole process, so two overlapping searches still
// wait their turn instead of hitting Golden Pages twice in the same second.
const hostTail = new Map<string, Promise<void>>();
const hostLastAt = new Map<string, number>();

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRobots(body: string, userAgent: string): RobotsRules {
  const lines = body.split(/\r?\n/).map((line) => line.replace(/#.*$/, '').trim());
  const groups: Array<{ agents: string[]; delay?: number; disallow: string[]; startedRules: boolean }> = [];
  let current: { agents: string[]; delay?: number; disallow: string[]; startedRules: boolean } | null = null;

  for (const line of lines) {
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      // Consecutive User-agent lines share a group. A User-agent after Allow,
      // Disallow or Crawl-delay starts a new one — otherwise Cloudflare's
      // "User-agent: * / Allow: /" block would absorb the next bot's Disallow: /.
      if (!current || current.startedRules) {
        current = { agents: [value.toLowerCase()], disallow: [], startedRules: false };
        groups.push(current);
      } else {
        current.agents.push(value.toLowerCase());
      }
      continue;
    }
    if (!current) continue;
    current.startedRules = true;
    if (field === 'disallow' && value) current.disallow.push(value);
    if (field === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) current.delay = seconds * 1000;
    }
  }

  const ua = userAgent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && ua.includes(a)));
  const stars = groups.filter((g) => g.agents.includes('*'));
  const chosen = specific.length > 0 ? specific : stars;

  return {
    crawlDelayMs: Math.max(0, ...chosen.map((g) => g.delay ?? 0)),
    disallowed: chosen.flatMap((g) => g.disallow),
  };
}

function pathIsDisallowed(url: URL, rules: RobotsRules): boolean {
  const path = `${url.pathname}${url.search}`;
  return rules.disallowed.some((rule) => path.startsWith(rule));
}

async function withHostLock<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const previous = hostTail.get(host) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => { release = resolve; });
  hostTail.set(host, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

export class DirectoryHttpClient {
  private readonly maxRequests: number;
  private readonly minDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly cache: DirectoryCacheStore;
  private readonly blockedHosts = new Set<string>();
  private readonly robotsMemo = new Map<string, RobotsRules>();
  private used = 0;

  constructor(options: DirectoryHttpClientOptions = {}) {
    this.maxRequests = options.maxRequests
      ?? (parseInt(process.env.DIRECTORY_MAX_REQUESTS_PER_SEARCH || '', 10) || DEFAULT_MAX_REQUESTS);
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.cache = options.cache ?? memoryDirectoryCache();
  }

  get requestsUsed(): number {
    return this.used;
  }

  isHostBlocked(host: string): boolean {
    return this.blockedHosts.has(host.toLowerCase());
  }

  async getText(url: string): Promise<DirectoryHttpResponse> {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();

    if (this.blockedHosts.has(host)) {
      throw new DirectoryHostBlockedError(host, 403);
    }

    return withHostLock(host, async () => {
      if (this.blockedHosts.has(host)) {
        throw new DirectoryHostBlockedError(host, 403);
      }

      const robots = await this.loadRobots(parsed);
      if (pathIsDisallowed(parsed, robots)) {
        throw new DirectoryRobotsDisallowedError(url);
      }

      return this.requestWithRetry(parsed, robots.crawlDelayMs);
    });
  }

  private async loadRobots(pageUrl: URL): Promise<RobotsRules> {
    const host = pageUrl.hostname.toLowerCase();
    const memo = this.robotsMemo.get(host);
    if (memo) return memo;

    const cacheKey = `robots:${host}`;
    const cached = await this.cache.get<RobotsRules>(cacheKey);
    if (cached) {
      this.robotsMemo.set(host, cached);
      return cached;
    }

    const robotsUrl = `${pageUrl.protocol}//${pageUrl.host}/robots.txt`;
    let rules: RobotsRules = { crawlDelayMs: 0, disallowed: [] };
    try {
      const response = await this.requestWithRetry(new URL(robotsUrl), 0, true);
      if (response.status >= 200 && response.status < 300) {
        rules = parseRobots(response.body, DIRECTORY_USER_AGENT);
      }
    } catch (err) {
      if (err instanceof DirectoryHostBlockedError || err instanceof DirectoryRequestCapError) {
        throw err;
      }
      // A missing robots.txt means no extra rules, not a blocked host.
    }

    this.robotsMemo.set(host, rules);
    await this.cache.set(cacheKey, rules, DIRECTORY_TTL_MS.robots);
    return rules;
  }

  private async requestWithRetry(
    url: URL,
    crawlDelayMs: number,
    skipRobots = false,
  ): Promise<DirectoryHttpResponse> {
    try {
      return await this.requestOnce(url, crawlDelayMs, skipRobots);
    } catch (err) {
      if (err instanceof DirectoryHostBlockedError || err instanceof DirectoryRequestCapError) {
        throw err;
      }
      const retryable = err instanceof Error && (
        err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        /HTTP 5\d\d/.test(err.message)
      );
      if (!retryable) throw err;
      return this.requestOnce(url, crawlDelayMs, skipRobots);
    }
  }

  private async requestOnce(
    url: URL,
    crawlDelayMs: number,
    _skipRobots: boolean,
  ): Promise<DirectoryHttpResponse> {
    if (this.used >= this.maxRequests) {
      throw new DirectoryRequestCapError(this.maxRequests);
    }

    const host = url.hostname.toLowerCase();
    const delay = Math.max(this.minDelayMs, crawlDelayMs);
    const last = hostLastAt.get(host);
    if (last !== undefined) {
      const wait = delay - (this.now() - last);
      if (wait > 0) await this.sleep(wait);
    }

    this.used += 1;
    hostLastAt.set(host, this.now());

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        headers: { 'User-Agent': DIRECTORY_USER_AGENT, Accept: 'text/html,application/xml,text/plain,*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (timeout) {
        const timeoutErr = new Error(`Timeout fetching ${url.host}`);
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    }

    if (response.status === 403 || response.status === 429) {
      this.blockedHosts.add(host);
      throw new DirectoryHostBlockedError(host, response.status);
    }

    if (response.status >= 500) {
      throw new Error(`HTTP ${response.status} fetching ${url.host}`);
    }

    return {
      status: response.status,
      body: await response.text(),
      url: response.url || url.toString(),
    };
  }
}

/** Test seam — clears process-wide host spacing between cases. */
export function _resetDirectoryHttpState(): void {
  hostTail.clear();
  hostLastAt.clear();
}
