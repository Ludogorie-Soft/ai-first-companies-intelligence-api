import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BrowserContext, Page } from 'playwright';
import type { SearchOptions, SearchProvider, SearchResult } from './types';
import {
  buildGoogleHomeUrl,
  hitsToSearchResults,
  isGoogleCaptchaPage,
  isGoogleChallengePage,
  isGoogleConsentPage,
  isGoogleForbiddenPage,
  normalizeGoogleHref,
  parseGoogleSerpHits,
  urlFromCite,
  type RawGoogleHit,
} from './googleSerp';

export class PlaywrightLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaywrightLaunchError';
  }
}

export class PlaywrightSearchSkippedError extends Error {
  constructor(
    public readonly query: string,
    public readonly reason: 'captcha' | 'timeout' | 'consent' | 'parse' | 'empty' | 'forbidden',
  ) {
    super(`Playwright Google search skipped query="${query}" reason=${reason}`);
    this.name = 'PlaywrightSearchSkippedError';
  }
}

const SEARCH_TIMEOUT_MS = 30_000;
const DEFAULT_RESULT_COUNT = 10;

const CONSENT_SELECTORS = [
  'button#L2AGLb',
  'input[value="Приемане на всички"]',
  'input[value="Accept all"]',
  'button[aria-label="Accept all"]',
  'button[aria-label="Приемам всички"]',
  'button:has-text("Accept all")',
  'button:has-text("I agree")',
  'button:has-text("Приемам всички")',
  'button:has-text("Приемане на всички")',
  'form[action*="consent"] button',
];

const SEARCH_BOX_SELECTOR = 'textarea[name="q"], input[name="q"]';
const NEXT_PAGE_SELECTOR = '#pnnext, a[aria-label="Next page"], a[aria-label="Следваща"], a[aria-label="Следваща страница"]';

function delayBounds(): { min: number; max: number } {
  if (process.env.JEST_WORKER_ID) return { min: 0, max: 0 };

  const fixed = Number(process.env.GOOGLE_SEARCH_DELAY_MS);
  if (Number.isFinite(fixed) && fixed >= 0) return { min: fixed, max: fixed };

  const min = Number(process.env.GOOGLE_SEARCH_DELAY_MIN_MS);
  const max = Number(process.env.GOOGLE_SEARCH_DELAY_MAX_MS);
  return {
    min: Number.isFinite(min) && min >= 0 ? min : 5_000,
    max: Number.isFinite(max) && max >= 0 ? max : 10_000,
  };
}

function randomDelayMs(): number {
  const { min, max } = delayBounds();
  if (max <= min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
}

function headlessMode(): boolean {
  return (process.env.GOOGLE_SEARCH_HEADLESS ?? '').toLowerCase() === 'true';
}

function profileDir(): string {
  return process.env.GOOGLE_SEARCH_PROFILE_DIR
    || path.join(os.tmpdir(), 'ai-first-google-search-profile');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PlaywrightGoogleSearchProvider implements SearchProvider {
  readonly name = 'playwright-google';

  private context: BrowserContext | null = null;
  private launchFailed: PlaywrightLaunchError | null = null;
  private lastSearchAt = 0;
  private chain: Promise<unknown> = Promise.resolve();

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    return this.enqueue(() => this.searchWithRecovery(query, options));
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = null;
    if (context) await context.close().catch(() => {});
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async searchWithRecovery(query: string, options: SearchOptions): Promise<SearchResult[]> {
    try {
      return await this.searchExclusive(query, options);
    } catch (err) {
      if (!(err instanceof PlaywrightSearchSkippedError) || err.reason !== 'forbidden') throw err;

      console.warn(`[search] playwright-google 403 for query="${query}" — resetting browser profile and retrying`);
      await this.resetProfile();
      return this.searchExclusive(query, options);
    }
  }

  private async searchExclusive(query: string, options: SearchOptions): Promise<SearchResult[]> {
    await this.waitForDelay();

    const context = await this.getContext();
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(SEARCH_TIMEOUT_MS);

    try {
      const wanted = Math.max(1, options.num ?? DEFAULT_RESULT_COUNT);
      const collected: SearchResult[] = [];
      const seen = new Set<string>();

      const firstPage = await this.loadFirstResultPage(page, query);
      this.collect(firstPage, collected, seen, wanted);

      if (collected.length < wanted) {
        const secondPage = await this.loadNextResultPage(page, query);
        this.collect(secondPage, collected, seen, wanted);
      }

      if (collected.length === 0) {
        throw new PlaywrightSearchSkippedError(query, 'empty');
      }

      console.log(`[search] playwright-google query="${query}" results=${collected.length}`);
      return collected;
    } catch (err) {
      if (err instanceof PlaywrightSearchSkippedError || err instanceof PlaywrightLaunchError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const reason = /timeout/i.test(message) ? 'timeout' : 'parse';
      console.warn(`[search] playwright skip query="${query}" reason=${reason} error=${message}`);
      throw new PlaywrightSearchSkippedError(query, reason);
    } finally {
      this.lastSearchAt = Date.now();
    }
  }

  private collect(
    pageResults: SearchResult[],
    collected: SearchResult[],
    seen: Set<string>,
    wanted: number,
  ): void {
    for (const result of pageResults) {
      if (seen.has(result.url)) continue;
      seen.add(result.url);
      collected.push(result);
      if (collected.length >= wanted) break;
    }
  }

  private async loadFirstResultPage(page: Page, query: string): Promise<SearchResult[]> {
    const response = await page.goto(buildGoogleHomeUrl(), {
      waitUntil: 'domcontentloaded',
      timeout: SEARCH_TIMEOUT_MS,
    });
    await this.acceptConsentIfPresent(page);
    await this.assertNotBlocked(page, query, response?.status());

    const box = page.locator(SEARCH_BOX_SELECTOR).first();
    await box.waitFor({ state: 'visible', timeout: 10_000 });
    await box.click();
    await box.fill('');
    await box.fill(query);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: SEARCH_TIMEOUT_MS }).catch(() => {}),
      box.press('Enter'),
    ]);

    return this.readResultPage(page, query);
  }

  private async loadNextResultPage(page: Page, query: string): Promise<SearchResult[]> {
    const next = page.locator(NEXT_PAGE_SELECTOR).first();
    if (!(await next.isVisible().catch(() => false))) return [];

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: SEARCH_TIMEOUT_MS }).catch(() => {}),
      next.click(),
    ]);
    return this.readResultPage(page, query);
  }

  private async readResultPage(page: Page, query: string): Promise<SearchResult[]> {
    await this.acceptConsentIfPresent(page);
    await this.waitForChallengeIfPresent(page);
    await this.assertNotBlocked(page, query);

    try {
      await page.waitForSelector('#rso h3, #search h3, a h3', { timeout: 8_000 });
    } catch {
      await this.assertNotBlocked(page, query);
    }

    const html = await page.content();
    const title = await page.title().catch(() => '');
    if (isGoogleCaptchaPage(page.url(), html, title)) {
      console.warn(`[search] playwright skip query="${query}" reason=captcha`);
      throw new PlaywrightSearchSkippedError(query, 'captcha');
    }

    const hits = parseGoogleSerpHits(html);
    const resolved: Array<RawGoogleHit & { url: string }> = [];
    for (const hit of hits) {
      const dest = normalizeGoogleHref(hit.href) ?? urlFromCite(hit.cite);
      if (dest) resolved.push({ ...hit, url: dest });
    }
    return hitsToSearchResults(resolved);
  }

  private async acceptConsentIfPresent(page: Page): Promise<void> {
    const title = await page.title().catch(() => '');
    const overlayVisible = await page.locator('button#L2AGLb').isVisible().catch(() => false);
    if (!isGoogleConsentPage(page.url(), '', title) && !overlayVisible) return;

    for (const selector of CONSENT_SELECTORS) {
      const button = page.locator(selector).first();
      const visible = await button.isVisible().catch(() => false);
      if (!visible) continue;
      try {
        await Promise.all([
          page.waitForNavigation({ timeout: 8_000 }).catch(() => {}),
          button.click({ timeout: 3_000 }),
        ]);
        await page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => {});
        return;
      } catch {
        // Try the next consent selector.
      }
    }
  }

  private async waitForChallengeIfPresent(page: Page): Promise<void> {
    const html = await page.content().catch(() => '');
    const title = await page.title().catch(() => '');
    if (!isGoogleChallengePage(html, title)) return;

    console.log('[search] playwright-google waiting for Google challenge page');
    await page.waitForSelector('#rso h3, #search h3, a h3', { timeout: 15_000 }).catch(() => {});
  }

  private async assertNotBlocked(page: Page, query: string, status?: number): Promise<void> {
    const html = await page.content().catch(() => '');
    const title = await page.title().catch(() => '');
    if (isGoogleCaptchaPage(page.url(), html, title)) {
      console.warn(`[search] playwright skip query="${query}" reason=captcha`);
      throw new PlaywrightSearchSkippedError(query, 'captcha');
    }
    if (isGoogleForbiddenPage(status, html, title)) {
      console.warn(`[search] playwright skip query="${query}" reason=forbidden`);
      throw new PlaywrightSearchSkippedError(query, 'forbidden');
    }
    if (isGoogleConsentPage(page.url(), html, title)) {
      console.warn(`[search] playwright skip query="${query}" reason=consent`);
      throw new PlaywrightSearchSkippedError(query, 'consent');
    }
  }

  private async waitForDelay(): Promise<void> {
    if (this.lastSearchAt === 0) return;
    const waitMs = randomDelayMs() - (Date.now() - this.lastSearchAt);
    if (waitMs > 0) await sleep(waitMs);
  }

  private async resetProfile(): Promise<void> {
    await this.close();
    fs.rmSync(profileDir(), { recursive: true, force: true });
    this.launchFailed = null;
  }

  private async getContext(): Promise<BrowserContext> {
    if (this.launchFailed) throw this.launchFailed;
    if (this.context) return this.context;

    try {
      const { chromium } = await import('playwright');
      const dir = profileDir();
      fs.mkdirSync(dir, { recursive: true });

      const launchOptions = {
        headless: headlessMode(),
        locale: 'bg-BG',
        viewport: { width: 1280, height: 900 },
        ignoreDefaultArgs: ['--enable-automation'],
        args: ['--disable-blink-features=AutomationControlled'],
      };

      try {
        this.context = await chromium.launchPersistentContext(dir, {
          ...launchOptions,
          channel: 'chrome',
        });
        console.log(`[search] playwright-google browser launched channel=chrome headless=${headlessMode()}`);
      } catch (chromeErr) {
        console.warn(`[search] Chrome channel unavailable, falling back to Chromium: ${(chromeErr as Error).message}`);
        this.context = await chromium.launchPersistentContext(dir, launchOptions);
        console.log(`[search] playwright-google browser launched channel=chromium headless=${headlessMode()}`);
      }

      await this.context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });
      return this.context;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.launchFailed = new PlaywrightLaunchError(`Playwright Chromium failed to launch: ${message}`);
      console.error(`[search] ${this.launchFailed.message}`);
      throw this.launchFailed;
    }
  }
}

let sharedProvider: PlaywrightGoogleSearchProvider | null = null;

export function getPlaywrightGoogleSearchProvider(): PlaywrightGoogleSearchProvider {
  if (!sharedProvider) sharedProvider = new PlaywrightGoogleSearchProvider();
  return sharedProvider;
}

export async function closePlaywrightGoogleSearch(): Promise<void> {
  if (!sharedProvider) return;
  await sharedProvider.close();
  sharedProvider = null;
}
