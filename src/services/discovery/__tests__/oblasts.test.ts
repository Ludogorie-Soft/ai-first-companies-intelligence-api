import {
  BULGARIAN_OBLASTS,
  ALLOWED_MAX_RESULTS,
  isNationwideLocation,
  isValidOblastLocation,
  findOblastByLocation,
  parseAllowedMaxResults,
  NATIONWIDE_LOCATION,
} from '../oblasts';
import { OBLAST_SEATS } from '../locationMatch';

describe('BULGARIAN_OBLASTS catalog', () => {
  test('has exactly 28 oblasts matching the gazetteer keys', () => {
    expect(BULGARIAN_OBLASTS).toHaveLength(28);
    for (const oblast of BULGARIAN_OBLASTS) {
      expect(OBLAST_SEATS[oblast.id]).toBeDefined();
    }
  });

  test('location strings are unique and accepted by isValidOblastLocation', () => {
    const locations = BULGARIAN_OBLASTS.map((o) => o.location);
    expect(new Set(locations).size).toBe(28);
    for (const loc of locations) {
      expect(isValidOblastLocation(loc)).toBe(true);
      expect(findOblastByLocation(loc)?.location).toBe(loc);
    }
  });

  test('rejects free-text locations', () => {
    expect(isValidOblastLocation('гр. Варна')).toBe(false);
    expect(isValidOblastLocation('Lovech')).toBe(false);
    expect(isValidOblastLocation('')).toBe(false);
  });
});

describe('nationwide location', () => {
  test('recognises "all" case-insensitively', () => {
    expect(isNationwideLocation(NATIONWIDE_LOCATION)).toBe(true);
    expect(isNationwideLocation('ALL')).toBe(true);
    expect(isNationwideLocation(' all ')).toBe(true);
    expect(isNationwideLocation('област Ловеч')).toBe(false);
  });
});

describe('parseAllowedMaxResults', () => {
  test('accepts only the five allowed caps', () => {
    for (const n of ALLOWED_MAX_RESULTS) {
      expect(parseAllowedMaxResults(n)).toBe(n);
      expect(parseAllowedMaxResults(String(n))).toBe(n);
    }
  });

  test('rejects values outside the allow-list (including the old 10/20/30/60)', () => {
    expect(parseAllowedMaxResults(10)).toBeNull();
    expect(parseAllowedMaxResults(20)).toBeNull();
    expect(parseAllowedMaxResults(30)).toBeNull();
    expect(parseAllowedMaxResults(60)).toBeNull();
    expect(parseAllowedMaxResults(75)).toBeNull();
    expect(parseAllowedMaxResults(undefined)).toBeNull();
    expect(parseAllowedMaxResults('abc')).toBeNull();
  });
});
