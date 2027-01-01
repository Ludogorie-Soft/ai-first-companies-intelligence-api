import { PageClassifier, DEFAULT_MIN_SCORE, LLM_APPROVED_MIN_SCORE } from './PageClassifier';
import { OrganizationExtractor } from './OrganizationExtractor';
import { CandidateNormalizer } from './CandidateNormalizer';
import { CandidateQualifier } from './CandidateQualifier';
import { SearchDiscoverySource } from './sources/SearchDiscoverySource';
import { EducationRegistrySource } from './sources/EducationRegistrySource';
import { GoldenPagesSource } from './sources/GoldenPagesSource';
import { CompanyBookSource } from './sources/CompanyBookSource';
import { NgoPortalSource } from './sources/NgoPortalSource';
import { signal } from './types';
import type {
  DiscoverySource,
  DiscoverySourceResult,
  OrchestrationResult,
  PageType,
  PersonaSearchInput,
  ReasonCode,
  Verdict,
} from './types';
import { SearchProviderError } from '../discovery';
import { isNonCrawlablePlatform } from '../nonCrawlablePlatforms';

export type {
  PersonaSearchInput,
  DiscoverySourceResult,
  OrchestrationResult,
  FilterDecision,
  DecisionSignal,
  ReasonCode,
  Verdict,
} from './types';
export { SearchProviderError };

/**
 * How a page type argues, and under which reason code, when the classifier
 * reports it. Types absent from this map carry no weight on their own.
 */
const PAGE_TYPE_SIGNAL: Partial<Record<PageType, { code: ReasonCode; effect: Verdict }>> = {
  MUNICIPALITY_PAGE:   { code: 'MUNICIPALITY_PAGE',           effect: 'REJECT' },
  DIRECTORY_OR_PORTAL: { code: 'DIRECTORY_OR_PORTAL',         effect: 'REJECT' },
  NEWS_ARTICLE:        { code: 'NEWS_ARTICLE',                effect: 'REJECT' },
  OFFICIAL_REGISTRY:   { code: 'OFFICIAL_REGISTRY',           effect: 'REJECT' },
  SOCIAL_PAGE:         { code: 'SOCIAL_PLATFORM',             effect: 'REJECT' },
  IRRELEVANT:          { code: 'NOT_TARGET_ORGANIZATION',     effect: 'REJECT' },
  TARGET_ORGANIZATION: { code: 'MATCHES_PERSONA_AND_LOCATION', effect: 'ACCEPT' },
};

const PAGE_FETCH_TIMEOUT_MS = 10_000;
// Max number of suspected municipality/directory pages to fetch HTML for per run.
// Avoids excessive latency when many search results look like list pages.
const MAX_PAGES_TO_FETCH = 5;

/** Directory hosts have their own 2-second client; fetching them here would skip that delay. */
const DIRECTORY_LIST_HOSTS = ['goldenpages.bg', 'ngobg.info', 'companybook.bg'];

export interface DiscoverOptions {
  skipSearch?: boolean;
  onBeforeSearch?: () => Promise<void>;
}

function isDirectoryListHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return DIRECTORY_LIST_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function sourceStage(source: DiscoverySource): 'directory' | 'search' {
  return source.stage ?? 'search';
}

async function fetchPageHtml(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAGE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BizDevBot/1.0; +https://ludogoriesoft.com)' },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Coordinates the full discovery pipeline for a persona search.
 *
 * Flow:
 *  1. Collect raw candidates from all applicable DiscoverySources
 *  2. Meta-classify each UNKNOWN candidate (URL + title + snippet, no HTTP)
 *  3. Fetch HTML for suspected municipality/directory pages (up to MAX_PAGES_TO_FETCH)
 *  4. Deep-classify fetched pages and extract organization candidates from them
 *  5. Merge all candidates (direct + extracted)
 *  6. Normalize (deduplicate by domain / email / normalized name)
 *  7. Qualify (accept/reject each candidate)
 *  8. Return OrchestrationResult
 */
export class DiscoveryOrchestrator {
  private readonly sources: DiscoverySource[];
  private readonly classifier: PageClassifier;
  private readonly extractor: OrganizationExtractor;
  private readonly normalizer: CandidateNormalizer;
  private readonly qualifier: CandidateQualifier;

  constructor(sources?: DiscoverySource[]) {
    this.classifier = new PageClassifier();
    this.extractor  = new OrganizationExtractor();
    this.normalizer = new CandidateNormalizer();
    this.qualifier  = new CandidateQualifier();
    this.sources = sources ?? [
      ...(process.env.DIRECTORY_SEARCH_ENABLED === 'true'
        ? [
            ...(process.env.COMPANYBOOK_ENABLED === 'true' && process.env.COMPANYBOOK_API_KEY
              ? [new CompanyBookSource()]
              : []),
            new NgoPortalSource(),
            new GoldenPagesSource(),
          ]
        : []),
      new SearchDiscoverySource(),
      new EducationRegistrySource(),
    ];
  }

  /**
   * Counts ACCEPT candidates that have a real crawlable domain.
   * Calls decide() without writing the result back — trap 3: qualifying twice
   * would add the extracted-lead bonus a second time.
   */
  private countCrawlable(candidates: DiscoverySourceResult[], input: PersonaSearchInput): number {
    const normalized = this.normalizer.normalize(candidates);
    let count = 0;
    for (const candidate of normalized) {
      const decision = this.qualifier.decide(candidate, input);
      if (decision.verdict !== 'ACCEPT') continue;
      if (!candidate.domain || candidate.domain.endsWith('.local')) continue;
      if (isNonCrawlablePlatform(candidate.domain)) continue;
      count++;
    }
    return count;
  }

  private countAccepted(candidates: DiscoverySourceResult[], input: PersonaSearchInput): number {
    const normalized = this.normalizer.normalize(candidates);
    return normalized.filter((candidate) => this.qualifier.decide(candidate, input).verdict === 'ACCEPT').length;
  }

  async discover(input: PersonaSearchInput, options: DiscoverOptions = {}): Promise<OrchestrationResult> {
    console.log(
      `[discovery] input category="${input.persona}" location="${input.location}"` +
      (input.keywords ? ` keywords="${input.keywords}"` : ''),
    );

    const limit = input.maxResults ?? 50;
    if (limit <= 0) {
      return { accepted: [], review: [], rejected: [], allCandidates: [], warnings: [] };
    }

    // ── Step 1: Collect raw candidates ──────────────────────────────────────
    const rawCandidates: DiscoverySourceResult[] = [];
    const warnings: Array<'google_failed' | 'companybook_limit'> = [];
    const sourceStats: string[] = [];

    const applicableSources = this.sources.filter(s => s.canHandle(input));
    const directorySources = applicableSources.filter(s => sourceStage(s) === 'directory');
    const searchSources = applicableSources.filter(s => sourceStage(s) === 'search');
    console.log(`[discovery] using sources: ${applicableSources.map(s => s.name).join(', ')}`);

    for (const source of directorySources) {
      try {
        console.log(`[discovery] source=${source.name}`);
        const results = await source.discover(input);
        rawCandidates.push(...results);
        warnings.push(...(source.consumeWarnings?.() ?? []));
        const crawlable = results.filter((c) => c.domain && !c.domain.endsWith('.local')).length;
        const contactOnly = results.length - crawlable;
        sourceStats.push(
          `${source.name}:leads=${results.length},crawlable=${crawlable},contactOnly=${contactOnly},requests=${source.requestsUsed ?? 0}`,
        );
        console.log(`[discovery] source=${source.name} returned ${results.length} candidates`);
      } catch (err) {
        warnings.push(...(source.consumeWarnings?.() ?? []));
        console.error(`[discovery] source ${source.name} failed — skipping:`, err);
      }
      if (this.countCrawlable(rawCandidates, input) >= limit) break;
    }

    let googleRan = false;
    if (this.countCrawlable(rawCandidates, input) < limit && !options.skipSearch) {
      googleRan = true;
      await options.onBeforeSearch?.();
      for (const source of searchSources) {
        try {
          console.log(`[discovery] source=${source.name}`);
          const results = await source.discover(input);
          rawCandidates.push(...results);
          console.log(`[discovery] source=${source.name} returned ${results.length} candidates`);
        } catch (err) {
          if (err instanceof SearchProviderError) {
            if (this.countAccepted(rawCandidates, input) > 0) {
              warnings.push('google_failed');
              console.error(`[discovery] Google failed after directory leads — continuing with a warning`);
              break;
            }
            throw err;
          }
          console.error(`[discovery] source ${source.name} failed — skipping:`, err);
        }
      }
    }

    // ── Step 2: Meta-classify UNKNOWN candidates; try to upgrade IRRELEVANT ones ─
    // IRRELEVANT candidates from SKIP_DOMAINS may still be useful list pages (e.g.
    // registarnadetskitegradini.com, детскиградини.бг). We detect those by hostname
    // signals and upgrade them to DIRECTORY_OR_PORTAL / OFFICIAL_REGISTRY so the
    // orchestrator fetches them and extracts real organizations. We never upgrade to
    // TARGET_ORGANIZATION and never leave them as UNKNOWN (which would let them pass QA).
    const LIST_PAGE_TYPES: PageType[] = ['DIRECTORY_OR_PORTAL', 'OFFICIAL_REGISTRY', 'MUNICIPALITY_PAGE'];

    const metaClassified = rawCandidates.map(c => {
      if (c.pageType !== 'UNKNOWN' && c.pageType !== 'IRRELEVANT') return c;

      // The classifier reads the same title and snippet the LLM already judged, so
      // an LLM-approved candidate needs two independent signals (or a decisive
      // hostname signal) before it can be reclassified — not one stray keyword.
      const minScore = c.llmApproved ? LLM_APPROVED_MIN_SCORE : DEFAULT_MIN_SCORE;
      const { type: pageType, score, evidence } = this.classifier.classifyFromMeta(
        c.sourceUrl, c.title ?? '', c.snippet ?? '', input, minScore,
      );

      if (c.pageType === 'IRRELEVANT') {
        if (LIST_PAGE_TYPES.includes(pageType)) {
          console.log(`[discovery] upgraded IRRELEVANT url=${c.sourceUrl} → ${pageType} (hostname signals)`);
          return { ...c, pageType };
        }
        return c; // stay IRRELEVANT — genuinely not useful
      }

      // UNKNOWN candidate
      if (pageType !== 'UNKNOWN') {
        console.log(
          `[discovery] classified url=${c.sourceUrl} type=${pageType} score=${score} ` +
          `(meta, bar=${minScore}${c.llmApproved ? ', overrode LLM approval' : ''})`,
        );
        const spec = PAGE_TYPE_SIGNAL[pageType];
        const signals = [...(c.signals ?? [])];
        if (spec) {
          // Top three evidence lines: enough to explain the call without turning
          // the expanded criteria list into a wall of keyword hits.
          for (const why of evidence.slice(0, 3)) {
            signals.push(signal(spec.code, spec.effect, 'classifier', why));
          }
        }
        return { ...c, pageType, signals };
      }
      return { ...c, pageType };
    });

    // ── Step 3: Fetch HTML for suspected list pages ──────────────────────────

    // Deduplicate suspects by URL and limit to MAX_PAGES_TO_FETCH
    const suspectUrls = new Set<string>();
    const suspects = metaClassified
      .filter(c => LIST_PAGE_TYPES.includes(c.pageType))
      .filter(c => !isDirectoryListHost(c.sourceUrl))
      .filter(c => {
        if (suspectUrls.has(c.sourceUrl)) return false;
        suspectUrls.add(c.sourceUrl);
        return true;
      })
      .slice(0, MAX_PAGES_TO_FETCH);

    const extractedOrgs: DiscoverySourceResult[] = [];
    const confirmedPageTypes = new Map<string, PageType>();

    if (suspects.length > 0) {
      console.log(`[discovery] fetching HTML for ${suspects.length} suspected list pages`);

      await Promise.all(suspects.map(async (candidate) => {
        const html = await fetchPageHtml(candidate.sourceUrl);
        if (!html) return;

        const { type: contentType, score } =
          this.classifier.classifyFromContent(html, candidate.sourceUrl, input);
        confirmedPageTypes.set(candidate.sourceUrl, contentType);
        console.log(
          `[discovery] classified url=${candidate.sourceUrl} type=${contentType} score=${score} (content)`,
        );

        if (LIST_PAGE_TYPES.includes(contentType)) {
          console.log(`[discovery] rejected ${candidate.sourceUrl} as lead — is a ${contentType}`);
          const orgs = await this.extractor.extractOrganizations(html, candidate.sourceUrl, input);
          console.log(
            `[discovery] extracted ${orgs.length} organizations from ${contentType.toLowerCase()} page ${candidate.sourceUrl}`,
          );
          for (const org of orgs) {
            console.log(
              `[discovery] accepted candidate name="${org.name}" confidence=${org.confidence}` +
              (org.email ? ` email=${org.email}` : '') +
              (org.phone ? ` phone=${org.phone}` : ''),
            );
          }
          extractedOrgs.push(...orgs);
        }
      }));
    }

    // Update confirmed page types on original candidates
    const withConfirmedTypes = metaClassified.map(c => {
      const confirmed = confirmedPageTypes.get(c.sourceUrl);
      return confirmed ? { ...c, pageType: confirmed } : c;
    });

    // ── Step 4: Merge all candidates ─────────────────────────────────────────
    const allRaw = [...withConfirmedTypes, ...extractedOrgs];

    // ── Step 5: Normalize (deduplicate) ──────────────────────────────────────
    const normalized = this.normalizer.normalize(allRaw);
    console.log(
      `[discovery] normalized: ${allRaw.length} raw candidates → ${normalized.length} after deduplication`,
    );

    // ── Step 6: Qualify ───────────────────────────────────────────────────────
    const accepted: DiscoverySourceResult[] = [];
    const review:   DiscoverySourceResult[] = [];
    const rejected: DiscoverySourceResult[] = [];

    for (const candidate of normalized) {
      // The decision is assigned onto the candidate itself, not onto a copy. The
      // worker persists `normalized` — these very objects — so a decision written
      // to a copy never reached the database: every qualifier-stage reason was
      // stored as NULL, which is what made the bad list impossible to diagnose.
      const decision = this.qualifier.decide(candidate, input);
      candidate.decision   = decision;
      candidate.confidence = decision.confidence;

      const label = candidate.name ?? candidate.domain ?? candidate.sourceUrl;

      if (decision.verdict === 'ACCEPT') {
        accepted.push(candidate);
        console.log(
          `[discovery] accepted candidate name="${label}" ` +
          `confidence=${decision.confidence} reason=${decision.primaryReason}`,
        );
      } else if (decision.verdict === 'REVIEW') {
        review.push(candidate);
        console.log(
          `[discovery] review candidate name="${label}" ` +
          `confidence=${decision.confidence} reason=${decision.primaryReason}`,
        );
      } else {
        rejected.push(candidate);
        console.log(
          `[discovery] rejected candidate url=${candidate.sourceUrl} reason=${decision.primaryReason}`,
        );
      }
    }

    console.log(
      `[discovery] result: ${accepted.length} accepted, ${review.length} for review, ` +
      `${rejected.length} rejected (${extractedOrgs.length} extracted from list pages)`,
    );

    const directoryLeads = normalized.filter((c) => c.sourceType === 'directory');
    const crawlableDirectory = directoryLeads.filter((c) => c.domain && !c.domain.endsWith('.local')).length;
    const contactOnlyDirectory = directoryLeads.filter((c) => !c.domain || c.domain.endsWith('.local')).length;
    console.log(
      `[discovery] summary leads=${normalized.length} directory=${directoryLeads.length} ` +
      `crawlable=${crawlableDirectory} contactOnly=${contactOnlyDirectory} ` +
      `googleRan=${googleRan} warnings=${warnings.join(',') || 'none'} ` +
      `sources=[${sourceStats.join('; ')}]`,
    );

    return { accepted, review, rejected, allCandidates: normalized, warnings };
  }
}
