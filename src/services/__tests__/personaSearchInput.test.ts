import { parsePersonaSearchInput, parsePriority } from '../personaSearchInput';

describe('parsePriority', () => {
  it('defaults to 0 and accepts integers including negatives', () => {
    expect(parsePriority(undefined)).toBe(0);
    expect(parsePriority(12)).toBe(12);
    expect(parsePriority('7')).toBe(7);
    expect(parsePriority(-3)).toBe(-3);
  });

  it('rejects non-integers', () => {
    expect(parsePriority(1.5)).toBeNull();
    expect(parsePriority('abc')).toBeNull();
  });
});

describe('parsePersonaSearchInput', () => {
  it('parses a valid oblast search', () => {
    const parsed = parsePersonaSearchInput({
      persona: '  детски градини ',
      location: 'област Ловеч',
      keywords: ' частни ',
      maxResults: 20,
      includeAiEmail: true,
      force_recrawl: true,
      priority: 5,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toMatchObject({
      persona: 'детски градини',
      location: 'област Ловеч',
      keywords: 'частни',
      maxResults: 20,
      includeAiEmail: true,
      forceRecrawl: true,
      priority: 5,
    });
  });

  it('rejects a missing persona', () => {
    const parsed = parsePersonaSearchInput({ location: 'област Ловеч' });
    expect(parsed.ok).toBe(false);
  });

  it('rejects an invalid nationwide maxResults', () => {
    const parsed = parsePersonaSearchInput({
      persona: 'училища',
      location: 'all',
      maxResults: 20,
    });
    expect(parsed.ok).toBe(false);
  });
});
