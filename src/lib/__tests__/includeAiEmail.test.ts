import { includeAiEmailFromSearchQuery, parseIncludeAiEmail } from '../includeAiEmail';

describe('parseIncludeAiEmail', () => {
  test('defaults to skip unless the flag is explicitly true', () => {
    expect(parseIncludeAiEmail(undefined)).toBe(false);
    expect(parseIncludeAiEmail(null)).toBe(false);
    expect(parseIncludeAiEmail(false)).toBe(false);
    expect(parseIncludeAiEmail('false')).toBe(false);
    expect(parseIncludeAiEmail('')).toBe(false);
    expect(parseIncludeAiEmail(0)).toBe(false);
  });

  test('accepts boolean true and common form encodings', () => {
    expect(parseIncludeAiEmail(true)).toBe(true);
    expect(parseIncludeAiEmail('true')).toBe(true);
    expect(parseIncludeAiEmail('1')).toBe(true);
  });
});

describe('includeAiEmailFromSearchQuery', () => {
  test('skips when the batch has no stored preference', () => {
    expect(includeAiEmailFromSearchQuery(null)).toBe(false);
    expect(includeAiEmailFromSearchQuery({})).toBe(false);
    expect(includeAiEmailFromSearchQuery({ emailLanguage: 'bg' })).toBe(false);
  });

  test('reads the stored crawl preference', () => {
    expect(includeAiEmailFromSearchQuery({ includeAiEmail: true })).toBe(true);
    expect(includeAiEmailFromSearchQuery({ includeAiEmail: false })).toBe(false);
  });
});
