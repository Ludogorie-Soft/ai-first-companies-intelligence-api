import {
  completeLlm,
  llmChunkConcurrency,
  llmConfigured,
  LlmConfigError,
  localLlmConfigured,
  resetLocalLlmCooldown,
} from '../llmClient';

type FetchMock = jest.Mock<Promise<unknown>, [string, RequestInit?]>;

const LOCAL_URL = 'http://text-worker.test';
const GROQ_HOST = 'api.groq.com';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('llmClient', () => {
  let fetchMock: FetchMock;
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    resetLocalLlmCooldown();
    process.env.TEXT_WORKER_URL = LOCAL_URL;
    process.env.TEXT_WORKER_API_KEY = 'local-key';
    process.env.TEXT_WORKER_MODEL = 'qwen3.6:35b-a3b';
    process.env.GROQ_API_KEY = 'groq-key';
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
    resetLocalLlmCooldown();
    jest.restoreAllMocks();
  });

  test('uses the local worker first and does not call Groq on success', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ text: '{"ok":true}' }));

    const text = await completeLlm({
      user: 'extract',
      json: true,
      label: 'test',
    });

    expect(text).toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${LOCAL_URL}/generate`);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.model).toBe('qwen3.6:35b-a3b');
    expect(body.format).toBe('json');
    expect(body.prompt).toBe('extract');
  });

  test('concatenates system and user into the local prompt', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ text: 'done' }));

    await completeLlm({ system: 'You are helpful.', user: 'Say hi', label: 'test' });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.prompt).toBe('You are helpful.\n\nSay hi');
    expect(body.format).toBeUndefined();
  });

  test('falls back to Groq when the local worker is unreachable', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/generate')) throw new Error('fetch failed');
      return jsonResponse({ choices: [{ message: { content: '{"from":"groq"}' } }] });
    });

    const text = await completeLlm({ user: 'extract', json: true, tier: 'heavy', label: 'test' });

    expect(text).toBe('{"from":"groq"}');
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes(GROQ_HOST))).toBe(true);
  });

  test('falls back to Groq when local JSON is unparseable', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/generate')) return jsonResponse({ text: 'sorry, no json' });
      return jsonResponse({ choices: [{ message: { content: '{"from":"groq"}' } }] });
    });

    const text = await completeLlm({ user: 'extract', json: true, label: 'test' });
    expect(text).toBe('{"from":"groq"}');
  });

  test('after a local outage, later calls skip straight to Groq during cooldown', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/generate')) throw new Error('ECONNREFUSED');
      return jsonResponse({ choices: [{ message: { content: 'groq-ok' } }] });
    });

    await completeLlm({ user: 'one', label: 'test' });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/generate')) throw new Error('local should be skipped');
      return jsonResponse({ choices: [{ message: { content: 'groq-again' } }] });
    });

    const text = await completeLlm({ user: 'two', label: 'test' });
    expect(text).toBe('groq-again');
    expect(fetchMock.mock.calls.every(c => String(c[0]).includes(GROQ_HOST))).toBe(true);
  });

  test('retries Groq on 429 and then succeeds', async () => {
    delete process.env.TEXT_WORKER_URL;
    delete process.env.TEXT_WORKER_API_KEY;
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 429, headers: { get: () => '0' }, text: async () => 'rate limited' };
      }
      return jsonResponse({ choices: [{ message: { content: 'after-wait' } }] });
    });

    const text = await completeLlm({ user: 'extract', label: 'test' });
    expect(text).toBe('after-wait');
    expect(calls).toBe(2);
  });

  test('a Groq 404 is a config error when local is not configured', async () => {
    delete process.env.TEXT_WORKER_URL;
    delete process.env.TEXT_WORKER_API_KEY;
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      headers: { get: () => null },
      text: async () => 'missing model',
    });

    await expect(completeLlm({ user: 'extract', groqModel: 'nope', label: 'test' }))
      .rejects.toBeInstanceOf(LlmConfigError);
  });

  test('a Groq 404 is a normal error when local is configured', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/generate')) throw new Error('fetch failed');
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        text: async () => 'missing model',
      };
    });

    await expect(completeLlm({ user: 'extract', label: 'test' }))
      .rejects.toThrow(/Groq HTTP 404/);
    await expect(completeLlm({ user: 'extract', label: 'test' }))
      .rejects.not.toBeInstanceOf(LlmConfigError);
  });

  test('llmConfigured is true when only the local worker is set', () => {
    delete process.env.GROQ_API_KEY;
    expect(localLlmConfigured()).toBe(true);
    expect(llmConfigured()).toBe(true);
  });

  test('chunk concurrency drops to 1 when the local worker is configured', () => {
    expect(llmChunkConcurrency(2)).toBe(1);
    delete process.env.TEXT_WORKER_URL;
    expect(llmChunkConcurrency(2)).toBe(2);
  });
});
