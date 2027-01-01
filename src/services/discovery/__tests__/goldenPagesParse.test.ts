import fs from 'fs';
import path from 'path';
import {
  parseGoldenPagesCategories,
  parseGoldenPagesListing,
  parseGoldenPagesProfile,
  parseGoldenPagesSitemapTowns,
} from '../directories/goldenPagesParse';
import { selectGoldenPagesTowns } from '../sources/GoldenPagesSource';
import { BULGARIAN_OBLASTS } from '../oblasts';

function fixture(name: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../directories/__fixtures__', name),
    'utf8',
  );
}

describe('Golden Pages parsers', () => {
  test('reads category slugs from both /bulgaria and plain links', () => {
    const categories = parseGoldenPagesCategories(fixture('goldenpages-classifiers.html'));
    expect(categories).toEqual([
      { id: 'advokati', name: 'Адвокати' },
      { id: 'hoteli', name: 'Хотели' },
      { id: 'apteki', name: 'Аптеки' },
    ]);
  });

  test('reads town slugs from a category sitemap and skips English and bulgaria', () => {
    expect(parseGoldenPagesSitemapTowns(fixture('goldenpages-advokati.xml'), 'advokati'))
      .toEqual(['varna', 'provadiya', 'stara+zagora']);
  });

  test('selects oblast towns from the sitemap using transliteration', () => {
    expect(selectGoldenPagesTowns(['varna', 'provadiya', 'stara+zagora'], 'област Варна'))
      .toEqual(['varna', 'provadiya']);
  });

  describe('town selection against the real Golden Pages town list', () => {
    // Town slugs from /sitemapurl/classifier/apteki.xml, one per line.
    const available = fixture('goldenpages-towns.txt').trim().split('\n');

    test.each(BULGARIAN_OBLASTS.map((o) => o.location))('%s matches at least one town', (location) => {
      expect(selectGoldenPagesTowns(available, location).length).toBeGreaterThan(0);
    });

    test('Sofia city opens only the Sofia page', () => {
      expect(selectGoldenPagesTowns(available, 'София-град')).toEqual(['sofia']);
    });

    test('Sofia province opens its own towns, not Sofia city', () => {
      const towns = selectGoldenPagesTowns(available, 'Софийска област');
      expect(towns.slice(0, 4)).toEqual(['botevgrad', 'samokov', 'ihtiman', 'svoge']);
      expect(towns).not.toContain('sofia');
    });
  });

  test('parses a listing ItemList with full and basic profiles', () => {
    const leads = parseGoldenPagesListing(
      fixture('goldenpages-listing.html'),
      'https://www.goldenpages.bg/bg/advokati/varna',
    );
    expect(leads).toHaveLength(2);
    expect(leads[0].profileUrl).toContain('/bg/o/');
    expect(leads[1].profileUrl).toContain('/bg/b/');
    expect(leads[0].settlement).toBe('Варна');
  });

  test('reads a paid listing website from the card when JSON-LD has none', () => {
    const html = `${fixture('goldenpages-listing.html')}
      <a data-gp-out="6062725" href="http://www.donkakostova.bg">Сайт</a>`;
    const leads = parseGoldenPagesListing(html, 'https://www.goldenpages.bg/bg/advokati/varna');
    expect(leads[0].website).toBe('http://www.donkakostova.bg');
    expect(leads[1].website).toBeUndefined();
  });

  test('parses a full profile with email and website', () => {
    const lead = parseGoldenPagesProfile(
      fixture('goldenpages-full-profile.html'),
      'https://www.goldenpages.bg/bg/o/advokat-donka-kostova-6062725',
      'https://www.goldenpages.bg/bg/advokati/varna',
    );
    expect(lead?.email).toBe('office@donkakostova.bg');
    expect(lead?.website).toBe('https://donkakostova.bg');
    expect(lead?.settlement).toBe('ВАРНА');
  });

  test('parses a basic profile without inventing an email', () => {
    const lead = parseGoldenPagesProfile(
      fixture('goldenpages-basic-profile.html'),
      'https://www.goldenpages.bg/bg/b/lawyer-margaritka-angelova-6047697',
      'https://www.goldenpages.bg/bg/advokati/varna',
    );
    expect(lead?.name).toContain('МАРГАРИТКА');
    expect(lead?.email).toBeUndefined();
    expect(lead?.website).toBeUndefined();
  });

  test('returns no leads for a page without JSON-LD', () => {
    expect(parseGoldenPagesListing(fixture('goldenpages-no-jsonld.html'), 'https://example')).toEqual([]);
    expect(parseGoldenPagesProfile(fixture('goldenpages-no-jsonld.html'), 'https://example', 'https://list')).toBeNull();
  });
});
