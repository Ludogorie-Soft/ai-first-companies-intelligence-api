import {
  DirectoryHttpClient,
  DirectoryHostBlockedError,
  DirectoryRequestCapError,
  DirectoryRobotsDisallowedError,
  _resetDirectoryHttpState,
} from '../directories/DirectoryHttpClient';
import { memoryDirectoryCache } from '../directories/directoryCache';

function htmlResponse(body: string, status = 200, url?: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: url ?? '',
    text: async () => body,
    headers: new Headers(),
  } as Response;
}

describe('DirectoryHttpClient', () => {
  beforeEach(() => _resetDirectoryHttpState());

  test('spaces consecutive requests to the same host by at least 2 seconds', async () => {
    const sleeps: number[] = [];
    let now = 1_000;
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).endsWith('/robots.txt')) return htmlResponse('User-agent: *\nDisallow:');
      return htmlResponse('ok');
    }) as unknown as typeof fetch;

    const client = new DirectoryHttpClient({
      fetchImpl,
      cache: memoryDirectoryCache(),
      now: () => now,
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
    });

    await client.getText('https://www.goldenpages.bg/bg/apteki/varna');
    await client.getText('https://www.goldenpages.bg/bg/apteki/varna/page/2');

    expect(sleeps.some((ms) => ms >= 2_000)).toBe(true);
  });

  test('honours robots.txt disallow rules and does not fetch the blocked path', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).endsWith('/robots.txt')) {
        return htmlResponse('User-agent: *\nDisallow: /bg/search/\nCrawl-delay: 2\n');
      }
      return htmlResponse('should not be reached');
    });

    const client = new DirectoryHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cache: memoryDirectoryCache(),
      sleep: async () => {},
    });

    await expect(client.getText('https://www.goldenpages.bg/bg/search/?q=advokati'))
      .rejects.toBeInstanceOf(DirectoryRobotsDisallowedError);

    const fetched = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(fetched.some((url) => url.includes('/bg/search/'))).toBe(false);
  });

  test('stops at the per-search request cap', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).endsWith('/robots.txt')) return htmlResponse('User-agent: *\nDisallow:');
      return htmlResponse('ok');
    }) as unknown as typeof fetch;

    const client = new DirectoryHttpClient({
      maxRequests: 2,
      fetchImpl,
      cache: memoryDirectoryCache(),
      sleep: async () => {},
    });

    await client.getText('https://www.goldenpages.bg/bg/apteki/varna');
    await expect(client.getText('https://www.goldenpages.bg/bg/apteki/varna/page/2'))
      .rejects.toBeInstanceOf(DirectoryRequestCapError);
  });

  test('does not treat a later bot\'s Disallow: / as applying to User-agent: *', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).endsWith('/robots.txt')) {
        return htmlResponse(
          'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /bg/search/\nCrawl-delay: 2\n',
        );
      }
      return htmlResponse('ok');
    }) as unknown as typeof fetch;

    const client = new DirectoryHttpClient({
      fetchImpl,
      cache: memoryDirectoryCache(),
      sleep: async () => {},
    });

    await expect(client.getText('https://www.goldenpages.bg/bg/classifiers'))
      .resolves.toMatchObject({ status: 200, body: 'ok' });
  });

  test('stops using a host for the rest of the search after HTTP 403', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).endsWith('/robots.txt')) return htmlResponse('User-agent: *\nDisallow:');
      return htmlResponse('blocked', 403);
    });

    const client = new DirectoryHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      cache: memoryDirectoryCache(),
      sleep: async () => {},
    });

    await expect(client.getText('https://www.goldenpages.bg/bg/apteki/varna'))
      .rejects.toBeInstanceOf(DirectoryHostBlockedError);
    await expect(client.getText('https://www.goldenpages.bg/bg/apteki/varna/page/2'))
      .rejects.toBeInstanceOf(DirectoryHostBlockedError);

    const pageFetches = fetchImpl.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => !url.endsWith('/robots.txt'));
    expect(pageFetches).toHaveLength(1);
  });
});
