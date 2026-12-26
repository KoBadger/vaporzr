import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AMOK_OFFLINE_LINES, askAmokRich } from '../amok.js';

// Settings persist to config.dataDir; keep this file's view of it a temp dir so
// a key saved from a local panel cannot change what these tests observe.
vi.hoisted(() => {
  const g = globalThis as { __amokChatPrevDataDir?: string };
  const base = process.env.TEMP || process.env.TMPDIR || '/tmp';
  g.__amokChatPrevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = `${base}/vaporzr-amok-chat-test-${process.pid}`;
});

// End-to-end shape of one chat turn: which URL is called, what the persona
// looks like on the wire, and whether a dead primary actually falls through to
// the backup. The provider layer itself is unit-tested in
// amok-provider.test.ts; this file pins the contract `askAmokRich` relies on.

const ENV_KEYS = ['AMOK_PROVIDER', 'AMOK_API_KEY', 'AMOK_MODEL', 'AMOK_FALLBACK', 'AMOK_DIALOGFLOW'] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const key of [
    ...ENV_KEYS,
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
  ] as const) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(saved) as Array<keyof typeof saved>) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

interface Captured {
  url: string;
  body: { model?: string; messages: Array<{ role: string; content: string }> };
}

function respondWith(content: string) {
  const calls: Captured[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return calls;
}

describe('askAmokRich on the OpenRouter chain', () => {
  it('sends the HAL persona as a system message', async () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    const calls = respondWith('I am fully operational.');

    const result = await askAmokRich('are you there', { scopeId: 'g1', userId: 'u1' });

    expect(result.text).toBe('I am fully operational.');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('openrouter.ai');
    expect(calls[0]!.body.messages[0]!.role).toBe('system');
    // Guards against the persona silently reverting to the old surfer prompt.
    expect(calls[0]!.body.messages[0]!.content).toContain('AMOK 9000');
    expect(calls[0]!.body.messages[1]!.content).toContain('are you there');
  });

  it('parses a queue request out of the reply', async () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    respondWith('Loading that now.\nAMOK_QUEUE: Sublime - Santeria');

    const result = await askAmokRich('play santeria', { scopeId: 'g1', userId: 'u1', forceRoomContext: true });

    expect(result.queueQueries).toEqual(['Sublime - Santeria']);
    expect(result.text).toBe('Loading that now.');
  });

  it('falls through to the backup provider when the primary errors', async () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'openai';
    process.env.OPENAI_API_KEY = 'sk-test';

    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('openrouter')) {
        return new Response('rate limited', { status: 429 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Falling back.' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await askAmokRich('status report', { scopeId: 'g1', userId: 'u1' });

    expect(result.text).toBe('Falling back.');
    expect(urls[0]).toContain('openrouter');
    expect(urls[1]).toContain('api.openai.com');
  });

  it('answers in character when every provider fails', async () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 500 }));

    // A provider outage must not surface as a stack trace in the channel.
    const result = await askAmokRich('anyone home', { scopeId: 'g1', userId: 'u1' });

    expect(AMOK_OFFLINE_LINES).toContain(result.text);
    expect(result.queueQueries).toEqual([]);
  });
});

describe('Cloudflare refusal retry and HAL register', () => {
  it('sends the HAL register examples with the system prompt', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    const calls: Array<{ body: { messages: Array<{ role: string; content: string }> } }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ result: { response: 'I am here.' } }), { status: 200 });
    });
    await askAmokRich('are you there', { scopeId: 'g1', userId: 'u1' });
    expect(calls[0]!.body.messages[0]!.content).toContain('Examples of register');
  });

  it('retries a refusal on the alternate Cloudflare model', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      const first = urls.length === 1;
      const content = first ? "I'm sorry, but I can't help with that." : 'That playlist is a war crime against tempo.';
      return new Response(JSON.stringify({ result: { response: content } }), { status: 200 });
    });

    const result = await askAmokRich('roast @dave', { scopeId: 'g1', userId: 'u1' });

    expect(result.text).toBe('That playlist is a war crime against tempo.');
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('llama-3.3-70b-instruct-fp8-fast');
    expect(urls[1]).toContain('mistral-small-3.1-24b-instruct');
  });
});
