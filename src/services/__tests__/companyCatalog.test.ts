import { isCatalogItemId, isYellowPagesUrl, parseCatalogFilters } from '../companyCatalog';

describe('isYellowPagesUrl', () => {
  it('detects Golden Pages URLs', () => {
    expect(isYellowPagesUrl('https://www.goldenpages.bg/bg/advokati/varna')).toBe(true);
    expect(isYellowPagesUrl('https://GOLDENPAGES.BG/bg/o/kantora')).toBe(true);
  });

  it('treats other sources as not yellow pages', () => {
    expect(isYellowPagesUrl('https://companybook.bg/companies/1')).toBe(false);
    expect(isYellowPagesUrl('https://example.com')).toBe(false);
    expect(isYellowPagesUrl(null)).toBe(false);
    expect(isYellowPagesUrl(undefined)).toBe(false);
  });
});

describe('parseCatalogFilters', () => {
  it('defaults to page 1 with no filters', () => {
    expect(parseCatalogFilters({})).toEqual({
      page: 1,
      keywords: undefined,
      q: undefined,
      hasEmail: undefined,
      hasWebsite: undefined,
      dateFrom: undefined,
      dateTo: undefined,
      region: undefined,
      statuses: ['approved'],
      sortBy: 'fetchedAt',
      sortOrder: 'desc',
    });
  });

  it('parses keywords, search, checkboxes, and dates', () => {
    const parsed = parseCatalogFilters({
      page: '3',
      keywords: '  адвокат  ',
      q: ' firma.bg ',
      hasEmail: 'true',
      hasWebsite: '1',
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      sortBy: 'name',
      sortOrder: 'asc',
    });

    expect(parsed).toMatchObject({
      page: 3,
      keywords: 'адвокат',
      q: 'firma.bg',
      hasEmail: true,
      hasWebsite: true,
      sortBy: 'name',
      sortOrder: 'asc',
    });
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.dateFrom?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(parsed.dateTo?.toISOString()).toBe('2026-01-31T23:59:59.999Z');
  });

  it('rejects invalid page, dates, and booleans', () => {
    expect(parseCatalogFilters({ page: '0' })).toEqual({ error: 'page must be a positive integer' });
    expect(parseCatalogFilters({ dateFrom: '01-01-2026' })).toEqual({ error: 'dateFrom must be YYYY-MM-DD' });
    expect(parseCatalogFilters({ dateTo: '2026/01/31' })).toEqual({ error: 'dateTo must be YYYY-MM-DD' });
    expect(parseCatalogFilters({ hasEmail: 'yes' })).toEqual({ error: 'hasEmail must be true or false' });
    expect(parseCatalogFilters({ dateFrom: '2026-02-01', dateTo: '2026-01-01' })).toEqual({
      error: 'dateFrom must be on or before dateTo',
    });
    expect(parseCatalogFilters({ sortBy: 'location' })).toEqual({
      error: 'sortBy must be name, website, source, fetchedAt, keywords, hasEmail, or hasSocial',
    });
    expect(parseCatalogFilters({ sortOrder: 'up' })).toEqual({
      error: 'sortOrder must be asc or desc',
    });
    expect(parseCatalogFilters({ region: 'atlantis' })).toEqual({
      error: 'region must be all or a Bulgarian oblast',
    });
  });

  it('treats whole Bulgaria as no region filter', () => {
    expect(parseCatalogFilters({ region: 'all' })).toMatchObject({ region: undefined });
    expect(parseCatalogFilters({ region: 'област Варна' })).toMatchObject({ region: 'варна' });
  });

  it('defaults status to approved and accepts a multiselect list', () => {
    expect(parseCatalogFilters({})).toMatchObject({ statuses: ['approved'] });
    expect(parseCatalogFilters({ status: 'approved,review,rejected' })).toMatchObject({
      statuses: ['approved', 'review', 'rejected'],
    });
    expect(parseCatalogFilters({ status: 'pending' })).toEqual({
      error: 'status must be approved, review, or rejected',
    });
  });
});

describe('isCatalogItemId', () => {
  it('accepts catalog UUIDs and rejects domains', () => {
    expect(isCatalogItemId('3fffe8ab-31be-4b2e-aa14-c92ec6bec0ce')).toBe(true);
    expect(isCatalogItemId('igg.bg')).toBe(false);
    expect(isCatalogItemId('item')).toBe(false);
  });
});
