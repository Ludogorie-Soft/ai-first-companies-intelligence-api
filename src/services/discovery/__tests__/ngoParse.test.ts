import fs from 'fs';
import path from 'path';
import { parseNgoListing, parseNgoProfile, ngoRegionName } from '../directories/ngoParse';
import { isNgoPersona, ngoSearchFilters } from '../sources/NgoPortalSource';

function fixture(name: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../directories/__fixtures__', name),
    'utf8',
  );
}

describe('ngobg parsers', () => {
  test('reads listing rows with oblast and town', () => {
    const rows = parseNgoListing(fixture('ngobg-listing.html'));
    expect(rows).toHaveLength(2);
    expect(rows[0].name).toContain('Моят град');
    expect(rows[0].settlement).toBe('Варна');
    expect(rows[0].profileUrl).toContain('/bg/organizations/112761');
  });

  test('reads profile contacts and never stores the contact person', () => {
    const lead = parseNgoProfile(
      fixture('ngobg-profile.html'),
      'https://www.ngobg.info/bg/organizations/112761-sdruzhenie-moyat-grad.html',
      'https://www.ngobg.info/bg/organizations.html?Region=Варна',
    );
    expect(lead?.email).toBe('office@moiat-grad.com');
    expect(lead?.website).toBe('http://www.moiat-grad.com');
    expect(lead?.phone).toBe('0879294498');
    expect(JSON.stringify(lead)).not.toContain('Анна Радева');
    expect(JSON.stringify(lead)).not.toContain('Лице за контакт');
  });

  test('maps Sofia searches onto the single Region=София option', () => {
    expect(ngoRegionName('София-град')).toBe('София');
    expect(ngoRegionName('Софийска област')).toBe('София');
    expect(ngoRegionName('област Варна')).toBe('Варна');
  });

  test('handles NGO personas and picks OrgType from keywords', () => {
    expect(isNgoPersona('адвокати')).toBe(false);
    expect(isNgoPersona('фондации за деца')).toBe(true);
    expect(ngoSearchFilters('читалища')).toEqual({ orgType: '6', scope: '22' });
  });
});
