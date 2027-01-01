import { locationSignal } from '../locationMatch';
import { signal } from '../types';
import type { DecisionSignal, DiscoverySourceResult, PersonaSearchInput } from '../types';
import type { DirectoryLead, ResolvedWebsite } from './types';

function titleCaseSettlement(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/(^|[\s-])(\S)/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

function firstPhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const first = raw.split(/[;,/]| или /i)[0]?.trim();
  return first || undefined;
}

function contactOnlyDetail(lead: DirectoryLead): string {
  if (lead.source === 'companybook') {
    return lead.email
      ? 'активна фирма в регистъра с имейл, без работещ сайт'
      : 'активна фирма в регистъра без работещ сайт';
  }
  return 'няма работещ сайт — активността не е проверена';
}

/**
 * Maps a directory lead onto the shared candidate shape.
 * Returns null when the directory itself places the company in another region.
 */
export function toCandidate(
  lead: DirectoryLead,
  input: PersonaSearchInput,
  resolution: ResolvedWebsite,
): DiscoverySourceResult | null {
  const signals: DecisionSignal[] = [];
  const settlement = lead.settlement ? titleCaseSettlement(lead.settlement) : undefined;

  if (settlement) {
    const loc = locationSignal(`гр. ${settlement}`, input.location, { source: 'address' });
    if (loc.kind === 'conflict') return null;
    if (loc.kind === 'match') {
      signals.push(signal('MATCHES_PERSONA_AND_LOCATION', 'ACCEPT', 'location', loc.detail, 15));
    }
  }

  const crawlable = resolution.status === 'open' && !!resolution.domain;
  const contactOnly = !crawlable && (
    resolution.status === 'none' ||
    lead.source === 'companybook'
  );

  if (contactOnly) {
    // First ACCEPT signal becomes the primary reason in the UI.
    signals.unshift(signal('NO_WEBSITE', 'ACCEPT', 'directory', contactOnlyDetail(lead)));
  } else if (resolution.status === 'unreachable') {
    signals.push(signal(
      'WEBSITE_UNREACHABLE', 'REVIEW', 'directory',
      'сайтът от указателя не се отваря',
    ));
  } else if (resolution.status === 'parked') {
    signals.push(signal(
      'WEBSITE_PARKED', 'REVIEW', 'directory',
      'домейнът изглежда паркиран или обявен за продажба',
    ));
  }

  if (lead.registryActive) {
    signals.push(signal(
      'ACTIVE_IN_REGISTRY', 'ACCEPT', 'directory',
      'фирмата е активна в Търговския регистър',
    ));
  }

  const candidate: DiscoverySourceResult = {
    name: lead.name,
    sourceUrl: lead.profileUrl,
    extractedFromUrl: lead.listUrl,
    sourceType: 'directory',
    pageType: 'TARGET_ORGANIZATION',
    confidence: 60,
    email: lead.email,
    phone: firstPhone(lead.phone),
    address: lead.address,
    title: lead.name,
    snippet: lead.description,
    signals,
  };

  // Social "websites" must leave both fields empty — the qualifier rejects them.
  // CompanyBook dead/parked sites stay contact-only: the registry already
  // marks the company active, and a fake crawl target would be worse than none.
  if (crawlable) {
    candidate.domain = resolution.domain;
    candidate.websiteUrl = resolution.websiteUrl;
  } else if (
    lead.source !== 'companybook' &&
    (resolution.status === 'unreachable' || resolution.status === 'parked')
  ) {
    candidate.domain = resolution.domain;
    candidate.websiteUrl = resolution.websiteUrl;
  }

  return candidate;
}
