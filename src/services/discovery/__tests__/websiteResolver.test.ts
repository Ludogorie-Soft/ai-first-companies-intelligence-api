import {
  checkWebsite,
  cleanWebsiteUrl,
  emailDomainFallback,
  resolveLeadWebsite,
} from '../directories/websiteResolver';
import { toCandidate } from '../directories/toCandidate';
import type { DirectoryLead } from '../directories/types';

function lead(overrides: Partial<DirectoryLead> = {}): DirectoryLead {
  return {
    source: 'goldenpages',
    name: 'Адвокатска кантора',
    profileUrl: 'https://www.goldenpages.bg/bg/o/kantora',
    listUrl: 'https://www.goldenpages.bg/bg/advokati/varna',
    settlement: 'Варна',
    ...overrides,
  };
}

function htmlResponse(body: string, status = 200, url = 'https://example.bg/'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    text: async () => body,
    headers: new Headers(),
  } as Response;
}

describe('cleanWebsiteUrl — CompanyBook URL cases', () => {
  test('rejects a literal dash', () => {
    expect(cleanWebsiteUrl('-')).toBeUndefined();
  });

  test('takes the first address when two are stored in one field', () => {
    expect(cleanWebsiteUrl('www.a.com; www.b.com')).toBe('https://www.a.com/');
  });

  test('adds https when the scheme is missing', () => {
    expect(cleanWebsiteUrl('example.bg')).toBe('https://example.bg/');
  });

  test('treats a Facebook page as no website', () => {
    expect(cleanWebsiteUrl('https://facebook.com/some-firm')).toBeUndefined();
  });
});

describe('emailDomainFallback', () => {
  test('uses a company domain and ignores free providers', () => {
    expect(emailDomainFallback('office@kantora.bg')).toBe('https://kantora.bg');
    expect(emailDomainFallback('ivan@gmail.com')).toBeUndefined();
    expect(emailDomainFallback('office@abv.bg')).toBeUndefined();
  });
});

describe('websiteResolver checks', () => {
  test('dead domain is unreachable', async () => {
    const result = await checkWebsite('https://dead.example', {
      resolvesInDns: async () => false,
      fetchImpl: jest.fn() as unknown as typeof fetch,
    });
    expect(result.status).toBe('unreachable');
  });

  test('certificate or network failure is unreachable', async () => {
    const result = await checkWebsite('https://wrong-cert.example', {
      resolvesInDns: async () => true,
      fetchImpl: jest.fn(async () => { throw new Error('unable to verify the first certificate'); }) as unknown as typeof fetch,
    });
    expect(result.status).toBe('unreachable');
  });

  test('HTTP 403 still counts as an opening site', async () => {
    const result = await checkWebsite('https://blocked.example', {
      resolvesInDns: async () => true,
      fetchImpl: jest.fn(async () => htmlResponse('nope', 403, 'https://blocked.example/')) as unknown as typeof fetch,
    });
    expect(result.status).toBe('open');
    expect(result.domain).toBe('blocked.example');
  });

  test('parked page is detected from a sale phrase', async () => {
    const result = await checkWebsite('https://sale.example', {
      resolvesInDns: async () => true,
      fetchImpl: jest.fn(async () => htmlResponse(
        '<title>domain is for sale</title><p>buy this domain</p>',
        200,
        'https://sale.example/',
      )) as unknown as typeof fetch,
    });
    expect(result.status).toBe('parked');
  });
});

describe('toCandidate — table in plan section 5.4', () => {
  const input = { persona: 'адвокати', location: 'област Варна' };

  test('CompanyBook lead whose site opens is crawlable', () => {
    const candidate = toCandidate(
      lead({ source: 'companybook', website: 'https://kantora.bg', registryActive: true }),
      input,
      { status: 'open', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.domain).toBe('kantora.bg');
    expect(candidate?.signals?.some((s) => s.criterion === 'ACTIVE_IN_REGISTRY')).toBe(true);
  });

  test('CompanyBook lead with a dead site stays contact-only', () => {
    const candidate = toCandidate(
      lead({ source: 'companybook', email: 'office@kantora.bg', registryActive: true }),
      input,
      { status: 'unreachable', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.domain).toBeUndefined();
    expect(candidate?.signals?.[0].criterion).toBe('NO_WEBSITE');
  });

  test('CompanyBook lead with a parked site stays contact-only', () => {
    const candidate = toCandidate(
      lead({ source: 'companybook', registryActive: true }),
      input,
      { status: 'parked', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.domain).toBeUndefined();
    expect(candidate?.signals?.[0].criterion).toBe('NO_WEBSITE');
  });

  test('CompanyBook lead with only an email is kept as contact-only', () => {
    const candidate = toCandidate(
      lead({
        source: 'companybook',
        email: 'office@abv.bg',
        website: undefined,
        phone: undefined,
        address: undefined,
        registryActive: true,
      }),
      input,
      { status: 'none' },
    );
    expect(candidate?.email).toBe('office@abv.bg');
    expect(candidate?.domain).toBeUndefined();
    expect(candidate?.signals?.[0].criterion).toBe('NO_WEBSITE');
  });

  test('Golden Pages lead whose site opens is crawlable', () => {
    const candidate = toCandidate(
      lead({ website: 'https://kantora.bg' }),
      input,
      { status: 'open', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.domain).toBe('kantora.bg');
  });

  test('Golden Pages lead with a dead site goes to review', () => {
    const candidate = toCandidate(
      lead({ website: 'https://kantora.bg' }),
      input,
      { status: 'unreachable', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.signals?.some((s) => s.criterion === 'WEBSITE_UNREACHABLE')).toBe(true);
  });

  test('Golden Pages lead with a parked site goes to review', () => {
    const candidate = toCandidate(
      lead({ website: 'https://kantora.bg' }),
      input,
      { status: 'parked', domain: 'kantora.bg', websiteUrl: 'https://kantora.bg/' },
    );
    expect(candidate?.signals?.some((s) => s.criterion === 'WEBSITE_PARKED')).toBe(true);
  });

  test('Golden Pages lead with no website is contact-only and activity is unverified', () => {
    const candidate = toCandidate(
      lead({ email: 'office@kantora.bg' }),
      input,
      { status: 'none' },
    );
    expect(candidate?.signals?.[0].criterion).toBe('NO_WEBSITE');
    expect(candidate?.signals?.[0].detail).toMatch(/не е проверена/);
  });

  test('drops a lead whose directory settlement is in another oblast', () => {
    const candidate = toCandidate(
      lead({ settlement: 'ПЛОВДИВ' }),
      input,
      { status: 'none' },
    );
    expect(candidate).toBeNull();
  });
});

describe('resolveLeadWebsite', () => {
  test('falls back to the email domain when no website is listed', async () => {
    const result = await resolveLeadWebsite(
      lead({ website: undefined, email: 'office@kantora.bg' }),
      {
        resolvesInDns: async () => true,
        fetchImpl: jest.fn(async () => htmlResponse('<title>Кантора</title>', 200, 'https://kantora.bg/')) as unknown as typeof fetch,
      },
    );
    expect(result.status).toBe('open');
    expect(result.usedEmailDomain).toBe(true);
    expect(result.domain).toBe('kantora.bg');
  });
});
