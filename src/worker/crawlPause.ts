/**
 * Discovery Google searches and crawl jobs both need Chromium. Crawls are paused
 * while a discovery search is running so the visible Google browser is not
 * competing with Crawlee's Playwright pool.
 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let paused = false;
let crawlInFlight = (): number => 0;
let wakePoller: (() => void) | null = null;

export function bindCrawlPause(opts: {
  crawlInFlight: () => number;
  wakePoller: () => void;
}): void {
  crawlInFlight = opts.crawlInFlight;
  wakePoller = opts.wakePoller;
}

export function isCrawlPaused(): boolean {
  return paused;
}

export async function pauseCrawlsForDiscovery(): Promise<void> {
  paused = true;
  console.log('[worker] pausing crawl jobs while discovery search runs');
  while (crawlInFlight() > 0) await sleep(150);
}

export function resumeCrawlsAfterDiscovery(): void {
  if (!paused) return;
  paused = false;
  console.log('[worker] resuming crawl jobs');
  wakePoller?.();
}
