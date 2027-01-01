import { groqHeavyModel, reasoningParams } from '../../../lib/groqModels';
import { DIRECTORY_TTL_MS } from './types';
import type { CategoryEntry, CategoryMatch } from './types';
import type { DirectoryCacheStore } from './directoryCache';
import { memoryDirectoryCache } from './directoryCache';

const TOP_N = 40;
const MAX_PICKS = 3;

export interface GroqJsonClient {
  complete(prompt: string): Promise<unknown>;
}

export interface MatchCategoriesInput {
  persona: string;
  keywords?: string;
  listName: string;
  entries: CategoryEntry[];
  groq?: GroqJsonClient | null;
  cache?: DirectoryCacheStore;
}

function cacheKey(input: MatchCategoriesInput): string {
  const persona = input.persona.trim().toLowerCase();
  const keywords = (input.keywords ?? '').trim().toLowerCase();
  return `match:${input.listName}:${persona}:${keywords}`;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-zа-я0-9]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3);
}

/** Light Bulgarian stemming so "адвокати" still overlaps "адвокатски". */
function stem(token: string): string {
  return token.replace(
    /(ията|ият|ите|ата|ото|ете|ски|ска|ско|ски|ове|еве|ища|ция|ции|ия|ии|ът|ят|та|то|те)$/u,
    '',
  );
}

function stemsOf(text: string): Set<string> {
  return new Set(tokenize(text).map(stem).filter((s) => s.length >= 3));
}

export function rankEntries(terms: string[], entries: CategoryEntry[]): CategoryEntry[] {
  const query = new Set(terms.flatMap((term) => [...stemsOf(term)]));
  if (query.size === 0) return [];

  return entries
    .map((entry) => {
      const entryStems = stemsOf(`${entry.id} ${entry.name}`);
      let score = 0;
      for (const stemValue of query) {
        if (entryStems.has(stemValue)) score += 2;
        else if ([...entryStems].some((s) => s.startsWith(stemValue) || stemValue.startsWith(s))) {
          score += 1;
        }
      }
      return { entry, score };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name, 'bg'))
    .slice(0, TOP_N)
    .map((row) => row.entry);
}

function clearLocalMatch(persona: string, ranked: CategoryEntry[]): CategoryMatch[] {
  if (ranked.length === 0) return [];
  const personaStems = stemsOf(persona);
  const top = ranked[0];
  const topStems = stemsOf(top.name);
  const overlap = [...personaStems].filter((s) => topStems.has(s) || [...topStems].some((t) => t.startsWith(s) || s.startsWith(t)));
  if (overlap.length === 0) return [];
  // A clear match is one whose name shares a stem with the persona and beats
  // the runner-up, so "хотели" does not silently pick a neighbouring category.
  if (ranked.length > 1) {
    const second = ranked[1];
    const secondOverlap = [...personaStems].filter((s) => stemsOf(second.name).has(s));
    if (secondOverlap.length >= overlap.length) return [];
  }
  return [{ id: top.id, name: top.name, fit: 'exact' }];
}

async function defaultGroqComplete(prompt: string): Promise<unknown> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');

  const model = groqHeavyModel();
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_tokens: 800,
      response_format: { type: 'json_object' },
      ...reasoningParams(model),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Groq returned HTTP ${response.status}`);
  }

  const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  const content = body.choices?.[0]?.message?.content;
  if (!content) throw new Error('Groq returned an empty completion');
  return JSON.parse(content);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export async function matchCategories(input: MatchCategoriesInput): Promise<CategoryMatch[]> {
  const cache = input.cache ?? memoryDirectoryCache();
  const key = cacheKey(input);
  const cached = await cache.get<CategoryMatch[]>(key);
  if (cached) return cached;

  const groq = input.groq === undefined
    ? (process.env.GROQ_API_KEY ? { complete: defaultGroqComplete } : null)
    : input.groq;

  let terms = [input.persona, input.keywords].filter((v): v is string => !!v && v.trim().length > 0);

  if (groq) {
    try {
      const expanded = await groq.complete(
        `Ти си помощник за български фирмени указатели.
Превърни търсенето в 5–10 български термина, включително официалната формулировка.
Персона: ${input.persona}
Ключови думи: ${input.keywords ?? ''}
Върни само JSON: {"terms":["..."]}`,
      ) as { terms?: unknown };
      const groqTerms = asStringArray(expanded?.terms).slice(0, 10);
      if (groqTerms.length > 0) terms = groqTerms;
    } catch {
      // Fall through to local ranking with the raw persona.
    }
  }

  const ranked = rankEntries(terms, input.entries);
  if (ranked.length === 0) {
    await cache.set(key, [], DIRECTORY_TTL_MS.matches);
    return [];
  }

  let matches: CategoryMatch[] = [];

  if (groq) {
    try {
      const picked = await groq.complete(
        `Избери 0–3 записа от списъка, които отговарят на търсенето.
Персона: ${input.persona}
Ключови думи: ${input.keywords ?? ''}
За всеки запис кажи дали е "exact" или "broader" спрямо персоната.
Използвай само id от списъка.
Списък:
${ranked.map((entry) => `- ${entry.id}: ${entry.name}`).join('\n')}
Върни само JSON: {"matches":[{"id":"...","fit":"exact"}]}`,
      ) as { matches?: Array<{ id?: unknown; fit?: unknown }> };

      const allowed = new Map(ranked.map((entry) => [entry.id, entry]));
      matches = (picked.matches ?? [])
        .filter((row) => typeof row.id === 'string' && allowed.has(row.id))
        .slice(0, MAX_PICKS)
        .map((row) => ({
          id: row.id as string,
          name: allowed.get(row.id as string)!.name,
          fit: row.fit === 'broader' ? 'broader' : 'exact',
        }));
    } catch {
      matches = clearLocalMatch(input.persona, ranked);
    }
  } else {
    matches = clearLocalMatch(input.persona, ranked);
  }

  await cache.set(key, matches, DIRECTORY_TTL_MS.matches);
  return matches;
}
