// Search abstraction used by enrichment and discovery flows.
// Primary: Playwright Google (google.bg). Serper and Brave are used only when
// Chromium cannot launch. Use cachedSearch() to avoid redundant lookups;
// rawSearch() bypasses the cache.

import { prisma } from './prisma';
import type { Prisma } from '@prisma/client';
import { BraveSearchProvider } from './searchProviders/BraveSearchProvider';
import { SerperSearchProvider } from './searchProviders/SerperSearchProvider';
import {
  getPlaywrightGoogleSearchProvider,
  PlaywrightLaunchError,
  PlaywrightSearchSkippedError,
} from './searchProviders/PlaywrightGoogleSearchProvider';
import type { SearchOptions, SearchResult } from './searchProviders/types';

export type { SearchResult } from './searchProviders/types';
export { PlaywrightLaunchError, PlaywrightSearchSkippedError };

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function apiFallbackSearch(query: string, options?: SearchOptions): Promise<{ results: SearchResult[]; providerUsed: string }> {
  const errors: string[] = [];

  if (process.env.SERPER_API_KEY) {
    try {
      console.log(`[search] fallback_to=serper query="${query}"`);
      const results = await new SerperSearchProvider().search(query, options);
      return { results, providerUsed: 'serper' };
    } catch (err) {
      errors.push(`serper: ${(err as Error).message}`);
      console.warn(`[search] provider=serper failed: ${(err as Error).message}`);
    }
  }

  if (process.env.BRAVE_SEARCH_API_KEY || process.env.BRAVE_API_KEY) {
    try {
      console.log(`[search] fallback_to=brave query="${query}"`);
      const results = await new BraveSearchProvider().search(query, options);
      return { results, providerUsed: 'brave' };
    } catch (err) {
      errors.push(`brave: ${(err as Error).message}`);
      console.warn(`[search] provider=brave failed: ${(err as Error).message}`);
    }
  }

  throw new Error(
    errors.length > 0
      ? `Playwright unavailable and API fallback failed (${errors.join('; ')})`
      : 'Playwright unavailable and no Serper/Brave API keys configured',
  );
}

async function searchWithFallback(
  query: string,
  options?: SearchOptions,
): Promise<{ results: SearchResult[]; providerUsed: string }> {
  try {
    const results = await getPlaywrightGoogleSearchProvider().search(query, options);
    return { results, providerUsed: 'playwright-google' };
  } catch (err) {
    if (err instanceof PlaywrightLaunchError) {
      console.warn(`[search] ${err.message} — falling back to Serper/Brave`);
      return apiFallbackSearch(query, options);
    }
    throw err;
  }
}

/**
 * Cache-aware search. Checks SearchCache before hitting any external provider.
 * Freshness window: 7 days. On miss or stale, searches Google via Playwright.
 */
export async function cachedSearch(query: string, options?: SearchOptions): Promise<SearchResult[]> {
  const normalizedQuery = normalizeQuery(query);

  try {
    const cached = await prisma.searchCache.findUnique({ where: { normalizedQuery } });

    if (cached) {
      const ageMs = Date.now() - cached.lastSearchedAt.getTime();
      const ageDays = Math.round(ageMs / (24 * 60 * 60 * 1000));

      if (ageMs <= SEVEN_DAYS_MS) {
        console.log(`[cache] hit query="${normalizedQuery}" age=${ageDays}d provider=${cached.providerUsed ?? 'unknown'}`);
        return cached.results as unknown as SearchResult[];
      }

      console.log(`[cache] stale query="${normalizedQuery}" age=${ageDays}d refreshing`);
      const { results, providerUsed } = await searchWithFallback(query, options);
      await prisma.searchCache.update({
        where: { normalizedQuery },
        data: {
          results: results as unknown as Prisma.InputJsonValue,
          lastSearchedAt: new Date(),
          providerUsed,
        },
      });
      console.log(`[cache] updated query="${normalizedQuery}" provider=${providerUsed}`);
      return results;
    }

    console.log(`[cache] miss query="${normalizedQuery}"`);
    const { results, providerUsed } = await searchWithFallback(query, options);
    await prisma.searchCache.create({
      data: {
        normalizedQuery,
        results: results as unknown as Prisma.InputJsonValue,
        providerUsed,
      },
    });
    return results;
  } catch (err) {
    if (err instanceof PlaywrightSearchSkippedError) {
      console.warn(`[cache] skip query="${normalizedQuery}" reason=${err.reason}`);
      return [];
    }
    console.warn(`[cache] error, falling back to rawSearch: ${(err as Error).message}`);
    return rawSearch(query, options);
  }
}

export async function rawSearch(query: string, options?: SearchOptions): Promise<SearchResult[]> {
  const { results } = await searchWithFallback(query, options);
  return results;
}
