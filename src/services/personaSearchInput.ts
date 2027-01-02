import { parseEmailLanguage } from '../lib/emailLanguage';
import type { EmailLanguagePreference } from '../lib/emailLanguage';
import { parseIncludeAiEmail } from '../lib/includeAiEmail';
import { parseSearchSocialNetworks } from '../lib/searchSocialNetworks';
import {
  BULGARIAN_OBLASTS,
  OBLAST_MAX_RESULTS,
  NATIONWIDE_MAX_RESULTS,
  allowedMaxResultsFor,
  isNationwideLocation,
  isValidOblastLocation,
  parseAllowedMaxResults,
} from './discovery/oblasts';

export interface PersonaSearchInput {
  persona: string;
  location: string;
  keywords: string;
  maxResults: number;
  templateId?: string;
  emailLanguage: EmailLanguagePreference;
  includeAiEmail: boolean;
  searchSocialNetworks: boolean;
  forceRecrawl: boolean;
  priority: number;
}

export interface PersonaSearchInputError {
  status: number;
  body: Record<string, unknown>;
}

export function parsePriority(value: unknown, fallback = 0): number | null {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : parseInt(String(value), 10);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < -1_000_000 || n > 1_000_000) return null;
  return n;
}

export function parsePersonaSearchInput(
  body: Record<string, unknown>,
  options: { requirePersonaLocation?: boolean } = {},
): { ok: true; value: PersonaSearchInput } | { ok: false; error: PersonaSearchInputError } {
  const requirePersonaLocation = options.requirePersonaLocation !== false;
  const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
  const locationRaw = typeof body.location === 'string' ? body.location.trim() : '';

  if (requirePersonaLocation && (!persona || !locationRaw)) {
    return { ok: false, error: { status: 400, body: { error: 'persona and location are required' } } };
  }

  if (locationRaw) {
    const nationwide = isNationwideLocation(locationRaw);
    if (!nationwide && !isValidOblastLocation(locationRaw)) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            error: 'location must be one of the 28 Bulgarian oblasts or "all"',
            allowed: BULGARIAN_OBLASTS.map((o) => o.location),
          },
        },
      };
    }
  }

  const nationwide = locationRaw ? isNationwideLocation(locationRaw) : false;
  const defaultMax = nationwide ? 50 : 20;
  const allowedCaps = locationRaw ? allowedMaxResultsFor(nationwide) : OBLAST_MAX_RESULTS;
  const rawMax = body.maxResults ?? defaultMax;
  const maxResults = locationRaw
    ? parseAllowedMaxResults(rawMax, nationwide)
    : parseAllowedMaxResults(rawMax, false) ?? parseAllowedMaxResults(rawMax, true);

  if (locationRaw && maxResults === null) {
    return {
      ok: false,
      error: {
        status: 400,
        body: {
          error: `maxResults must be one of: ${allowedCaps.join(', ')}`,
          allowed: [...allowedCaps],
          nationwide,
          oblastAllowed: [...OBLAST_MAX_RESULTS],
          nationwideAllowed: [...NATIONWIDE_MAX_RESULTS],
        },
      },
    };
  }

  const priority = parsePriority(body.priority, 0);
  if (priority === null) {
    return { ok: false, error: { status: 400, body: { error: 'priority must be an integer' } } };
  }

  return {
    ok: true,
    value: {
      persona,
      location: locationRaw,
      keywords: typeof body.keywords === 'string' ? body.keywords.trim() : '',
      maxResults: maxResults ?? defaultMax,
      templateId: typeof body.templateId === 'string' && body.templateId ? body.templateId : undefined,
      emailLanguage: parseEmailLanguage(body.emailLanguage),
      includeAiEmail: parseIncludeAiEmail(body.includeAiEmail),
      searchSocialNetworks: parseSearchSocialNetworks(body.searchSocialNetworks),
      forceRecrawl: Boolean(body.force_recrawl ?? body.forceRecrawl),
      priority,
    },
  };
}
