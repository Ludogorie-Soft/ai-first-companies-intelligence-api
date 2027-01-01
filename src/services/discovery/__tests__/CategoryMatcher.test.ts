import { matchCategories, rankEntries } from '../directories/CategoryMatcher';
import { KID2025_CLASSES } from '../directories/kid2025';
import { memoryDirectoryCache } from '../directories/directoryCache';
import type { CategoryEntry } from '../directories/types';

const KID_ENTRIES: CategoryEntry[] = KID2025_CLASSES.map((row) => ({
  id: row.code,
  name: row.name,
}));

const GOLDEN_PAGES_ENTRIES: CategoryEntry[] = [
  { id: 'advokati', name: 'Адвокати' },
  { id: 'schetovodni-kashti', name: 'Счетоводни къщи' },
  { id: 'hoteli', name: 'Хотели' },
  { id: 'zabolekari', name: 'Зъболекари' },
  { id: 'avtoservizi', name: 'Автосервизи' },
  { id: 'softuerni-firmi', name: 'Софтуерни фирми' },
  { id: 'apteki', name: 'Аптеки' },
  { id: 'restoranti', name: 'Ресторанти' },
];

const CASES: Array<{ persona: string; kid: string; golden: string; terms: string[] }> = [
  { persona: 'адвокати', kid: '69.10', golden: 'advokati', terms: ['адвокати', 'юридически дейности'] },
  { persona: 'счетоводни къщи', kid: '69.20', golden: 'schetovodni-kashti', terms: ['счетоводни къщи', 'счетоводни дейности'] },
  { persona: 'хотели', kid: '55.10', golden: 'hoteli', terms: ['хотели', 'места за настаняване'] },
  { persona: 'зъболекари', kid: '86.23', golden: 'zabolekari', terms: ['зъболекари', 'дентална медицина'] },
  { persona: 'автосервизи', kid: '95.31', golden: 'avtoservizi', terms: ['автосервизи', 'ремонт на автомобили'] },
  { persona: 'софтуерни фирми', kid: '62.10', golden: 'softuerni-firmi', terms: ['софтуерни фирми', 'компютърно програмиране'] },
];

function mockGroq(pickId: string, terms: string[]) {
  return {
    complete: jest.fn(async (prompt: string) => {
      if (prompt.includes('5–10 български термина') || prompt.includes('български термина')) {
        return { terms };
      }
      return { matches: [{ id: pickId, fit: 'exact' }] };
    }),
  };
}

describe('CategoryMatcher', () => {
  test('kid2025.ts contains the 651 class codes', () => {
    expect(KID2025_CLASSES).toHaveLength(651);
    expect(KID2025_CLASSES.find((row) => row.code === '69.10')?.name).toBe('Юридически дейности');
  });

  test.each(CASES)('ranks $persona onto the expected KID and Golden Pages entries', ({ persona, kid, golden, terms }) => {
    const kidRanked = rankEntries(terms, KID_ENTRIES);
    const gpRanked = rankEntries(terms, GOLDEN_PAGES_ENTRIES);
    expect(kidRanked.some((entry) => entry.id === kid)).toBe(true);
    expect(gpRanked.some((entry) => entry.id === golden)).toBe(true);
  });

  test.each(CASES)('picks $persona with Groq mocked', async ({ persona, kid, golden, terms }) => {
    const kidMatches = await matchCategories({
      persona,
      listName: 'kid2025',
      entries: KID_ENTRIES,
      groq: mockGroq(kid, terms),
      cache: memoryDirectoryCache(),
    });
    const gpMatches = await matchCategories({
      persona,
      listName: 'goldenpages',
      entries: GOLDEN_PAGES_ENTRIES,
      groq: mockGroq(golden, terms),
      cache: memoryDirectoryCache(),
    });

    expect(kidMatches).toEqual([{ id: kid, name: expect.any(String), fit: 'exact' }]);
    expect(gpMatches).toEqual([{ id: golden, name: expect.any(String), fit: 'exact' }]);
  });

  test('discards a Groq pick that was not in the top 40', async () => {
    const matches = await matchCategories({
      persona: 'адвокати',
      listName: 'goldenpages',
      entries: GOLDEN_PAGES_ENTRIES,
      groq: mockGroq('not-in-the-list', ['адвокати', 'юридически дейности']),
      cache: memoryDirectoryCache(),
    });
    expect(matches).toEqual([]);
  });

  test('without Groq, accepts only a clear local match', async () => {
    const matches = await matchCategories({
      persona: 'хотели',
      listName: 'goldenpages',
      entries: GOLDEN_PAGES_ENTRIES,
      groq: null,
      cache: memoryDirectoryCache(),
    });
    expect(matches).toEqual([{ id: 'hoteli', name: 'Хотели', fit: 'exact' }]);
  });
});
