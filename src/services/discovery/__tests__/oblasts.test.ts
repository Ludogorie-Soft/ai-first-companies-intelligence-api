import {
  BULGARIAN_OBLASTS,
  OBLAST_MAX_RESULTS,
  NATIONWIDE_MAX_RESULTS,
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
  test('single oblast accepts 10 / 20 / 30 / 50', () => {
    for (const n of OBLAST_MAX_RESULTS) {
      expect(parseAllowedMaxResults(n, false)).toBe(n);
      expect(parseAllowedMaxResults(String(n), false)).toBe(n);
    }
  });

  test('nationwide accepts 50 / 100 / 200 / 300 / 500', () => {
    for (const n of NATIONWIDE_MAX_RESULTS) {
      expect(parseAllowedMaxResults(n, true)).toBe(n);
    }
  });

  test('single oblast rejects nationwide-only caps', () => {
    expect(parseAllowedMaxResults(100, false)).toBeNull();
    expect(parseAllowedMaxResults(200, false)).toBeNull();
    expect(parseAllowedMaxResults(300, false)).toBeNull();
    expect(parseAllowedMaxResults(500, false)).toBeNull();
  });

  test('nationwide rejects oblast-only caps below 50', () => {
    expect(parseAllowedMaxResults(10, true)).toBeNull();
    expect(parseAllowedMaxResults(20, true)).toBeNull();
    expect(parseAllowedMaxResults(30, true)).toBeNull();
  });

  test('rejects nonsense values in either mode', () => {
    expect(parseAllowedMaxResults(60, false)).toBeNull();
    expect(parseAllowedMaxResults(60, true)).toBeNull();
    expect(parseAllowedMaxResults(undefined, false)).toBeNull();
    expect(parseAllowedMaxResults('abc', true)).toBeNull();
  });
});
