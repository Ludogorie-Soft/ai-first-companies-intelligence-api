import {
  CompanyBookClient,
  CompanyBookDailyLimitError,
  _resetCompanyBookState,
} from '../../../lib/companyBookClient';
import { memoryDirectoryCache } from '../directories/directoryCache';
import { CompanyBookSource, rankContactRows } from '../sources/CompanyBookSource';
import { districtForLocation } from '../directories/companyBookDistricts';

jest.mock('../directories/CategoryMatcher', () => ({
  matchCategories: jest.fn(async () => [{ id: '69.10', name: 'Юридически дейности', fit: 'exact' }]),
}));

jest.mock('../directories/websiteResolver', () => ({
  resolveLeadWebsite: jest.fn(async (lead: { website?: string }) => {
    if (lead.website) {
      return { status: 'open', domain: 'kantora.bg', websiteUrl: lead.website };
    }
    return { status: 'none' };
  }),
}));

const TEST_KEY = 'test-companybook-key-do-not-leak';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => JSON.stringify(body),
  } as Response;
}

function searchRow(overrides: Record<string, unknown> = {}) {
  return {
    uic: '111111111',
    name: 'КАНТОРА ЕООД',
    status: 'N',
    vatRegistered: false,
    contactPresence: { email: true, phone: true, website: true },
    ...overrides,
  };
}

function detailsBody(overrides: Record<string, unknown> = {}) {
  return {
    company: {
      uic: '111111111',
      companyName: { name: 'КАНТОРА ЕООД' },
      status: 'N',
      contacts: { email: 'office@kantora.bg', phone: '052000000', url: 'https://kantora.bg' },
      seat: { settlement: 'гр. Варна', street: 'ул. Примерна', streetNumber: '1' },
      subjectOfActivity: 'Юридически дейности',
      managers: [{ name: 'Иван Иванов' }],
      ...overrides,
    },
  };
}

describe('CompanyBook districts', () => {
  test('maps област Варна to VAR', () => {
    expect(districtForLocation('област Варна')).toBe('VAR');
    expect(districtForLocation('София-град')).toBe('SOF');
    expect(districtForLocation('Софийска област')).toBe('SFO');
  });
});

describe('CompanyBookClient', () => {
  beforeEach(() => _resetCompanyBookState());

  test('never puts the API key in error messages', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: 'invalidAPIKey' }, 401));
    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cache: memoryDirectoryCache(),
    });

    await expect(client.search({ nkid: '69.10' })).rejects.toThrow(/CompanyBook/);
    try {
      await client.details('111111111');
    } catch (err) {
      expect(String(err)).not.toContain(TEST_KEY);
    }
    const requested = (fetchImpl.mock.calls as unknown as Array<[string]>)
      .map((call) => String(call[0]))
      .join('\n');
    expect(requested).not.toContain(TEST_KEY);
  });

  test('does not retry 403', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: 'subscriptionRequired' }, 403)) as unknown as typeof fetch;
    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
      sleep: async () => {},
    });
    await expect(client.search({ nkid: '69.10' })).rejects.toMatchObject({ status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('stops until Sofia midnight after a daily limit', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: 'dailyAPILimitExceeded' }, 429)) as unknown as typeof fetch;
    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
      now: () => Date.parse('2026-12-31T10:00:00Z'),
    });
    await expect(client.search({ nkid: '69.10' })).rejects.toBeInstanceOf(CompanyBookDailyLimitError);
    await expect(client.details('111111111')).rejects.toBeInstanceOf(CompanyBookDailyLimitError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('waits for Retry-After when throttled', async () => {
    const sleeps: number[] = [];
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'throttled' }, 429, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(jsonResponse({ results: [searchRow()] })) as unknown as typeof fetch;
    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    await expect(client.search({ nkid: '69.10' })).resolves.toHaveLength(1);
    expect(sleeps).toEqual([2000]);
  });

  test('strips managers from cached details', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(detailsBody())) as unknown as typeof fetch;
    const cache = memoryDirectoryCache();
    const client = new CompanyBookClient({ apiKey: TEST_KEY, fetchImpl, cache });
    const details = await client.details('111111111');
    expect(details?.email).toBe('office@kantora.bg');
    expect(JSON.stringify(details)).not.toContain('Иван Иванов');
    expect(JSON.stringify(await cache.get('cb:company:111111111'))).not.toContain('managers');
  });
});

describe('CompanyBookSource', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.COMPANYBOOK_ENABLED = 'true';
    process.env.COMPANYBOOK_API_KEY = TEST_KEY;
    process.env.COMPANYBOOK_MAX_CONTACT_ONLY = '2';
    _resetCompanyBookState();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test('ranks email+phone, then revenue, then VAT', () => {
    const ranked = rankContactRows([
      searchRow({ uic: '1', vatRegistered: true, contactPresence: { email: true, phone: false } }),
      searchRow({ uic: '2', latestRevenue: '1M', contactPresence: { email: true, phone: false } }),
      searchRow({ uic: '3', contactPresence: { email: true, phone: true } }),
    ]);
    expect(ranked.map((row) => row.uic)).toEqual(['3', '2', '1']);
  });

  test('runs the website search, then keeps an email-only company with no other fields', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      const href = String(url);
      if (href.includes('has_website=true')) {
        return jsonResponse({ results: [searchRow({ uic: '111111111', contactPresence: { email: true, phone: true, website: true } })] });
      }
      if (href.includes('has_contact_data=true')) {
        return jsonResponse({
          results: [
            searchRow({
              uic: '222222222',
              name: 'САМО ИМЕЙЛ ЕООД',
              contactPresence: { email: true, phone: false, website: false },
            }),
          ],
        });
      }
      if (href.includes('/api/companies/111111111')) return jsonResponse(detailsBody());
      if (href.includes('/api/companies/222222222')) {
        return jsonResponse({
          company: {
            companyName: { name: 'САМО ИМЕЙЛ ЕООД' },
            status: 'N',
            contacts: { email: 'only@abv.bg' },
          },
        });
      }
      return jsonResponse({ results: [] });
    }) as unknown as typeof fetch;

    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
      maxRequests: 40,
    });
    const source = new CompanyBookSource(client, memoryDirectoryCache());
    const results = await source.discover({ persona: 'адвокати', location: 'област Варна', maxResults: 20 });

    expect(results.some((row) => row.domain === 'kantora.bg')).toBe(true);
    const emailOnly = results.find((row) => row.email === 'only@abv.bg');
    expect(emailOnly).toBeTruthy();
    expect(emailOnly?.domain).toBeUndefined();
    expect(emailOnly?.name).toBe('САМО ИМЕЙЛ ЕООД');
  });

  test('honours the per-search request cap', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).includes('/search')) {
        return jsonResponse({
          results: [
            searchRow({ uic: '111111111' }),
            searchRow({ uic: '222222222' }),
            searchRow({ uic: '333333333' }),
          ],
        });
      }
      return jsonResponse(detailsBody());
    }) as unknown as typeof fetch;

    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
      maxRequests: 2,
    });
    const source = new CompanyBookSource(client, memoryDirectoryCache());
    const results = await source.discover({ persona: 'адвокати', location: 'област Варна', maxResults: 20 });
    expect(client.used).toBeLessThanOrEqual(2);
    expect(results.length).toBeGreaterThan(0);
  });

  test('records companybook_limit and keeps leads found so far', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).includes('has_website=true')) {
        return jsonResponse({ results: [searchRow()] });
      }
      if (String(url).includes('/api/companies/')) return jsonResponse(detailsBody());
      return jsonResponse({ error: 'dailyCompanyLimitExceeded' }, 429);
    }) as unknown as typeof fetch;

    const client = new CompanyBookClient({
      apiKey: TEST_KEY,
      fetchImpl,
      cache: memoryDirectoryCache(),
    });
    const source = new CompanyBookSource(client, memoryDirectoryCache());
    const results = await source.discover({ persona: 'адвокати', location: 'област Варна', maxResults: 20 });
    expect(results.length).toBeGreaterThan(0);
    expect(source.consumeWarnings()).toEqual(['companybook_limit']);
  });
});
