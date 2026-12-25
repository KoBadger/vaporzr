import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  amokChat,
  amokConfigured,
  amokGroundedFacts,
  amokProviderAttempts,
  amokProviderChain,
  amokTranscribe,
} from '../amokProvider.js';

import { rmSync } from 'node:fs';

// The provider settings live in config.dataDir/amok-ai.json. Point DATA_DIR at a
// throwaway directory BEFORE the config module is evaluated, otherwise a key
// saved from a dev panel would make "nothing configured" tests pass or fail
// depending on whose machine they run on.
vi.hoisted(() => {
  const g = globalThis as { __amokProviderPrevDataDir?: string };
  const base = process.env.TEMP || process.env.TMPDIR || '/tmp';
  g.__amokProviderPrevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = `${base}/vaporzr-amok-provider-test-${process.pid}`;
});

// The chain is pure configuration logic: which providers exist and what order
// they are tried in. No network here - these tests pin the decisions that
// decide whether AMOK works at all after someone edits an .env file at 2am.

const KEYS = [
  'AMOK_PROVIDER',
  'AMOK_API_KEY',
  'AMOK_MODEL',
  'AMOK_FALLBACK',
  'AMOK_TIMEOUT_MS',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_AI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CF_API_TOKEN',
  'CF_ACCOUNT_ID',
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('amokProviderChain', () => {
  it('is empty when nothing is configured', () => {
    expect(amokProviderChain()).toEqual([]);
    expect(amokConfigured()).toBe(false);
  });

  it('picks the explicit provider when its key is present', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    expect(amokProviderChain()).toEqual(['openrouter']);
  });

  it('drops an explicitly chosen provider that has no key', () => {
    process.env.AMOK_PROVIDER = 'anthropic';
    expect(amokProviderChain()).toEqual([]);
  });

  it('defaults to OpenRouter when only that key is set', () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    expect(amokProviderChain()).toEqual(['openrouter']);
  });

  it('accepts AMOK_API_KEY as the key for the chosen provider', () => {
    process.env.AMOK_PROVIDER = 'groq';
    process.env.AMOK_API_KEY = 'gsk-test';
    expect(amokProviderChain()).toEqual(['groq']);
  });

  it('walks the fallback list in order and de-duplicates', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'openai, openai , groq';
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.GROQ_API_KEY = 'gsk-test';
    expect(amokProviderChain()).toEqual(['openrouter', 'openai', 'groq']);
  });

  it('skips providers named in the fallback list that have no key', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'anthropic,google';
    expect(amokProviderChain()).toEqual(['openrouter']);
  });

  it('ignores a provider it has never heard of', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'myspace';
    expect(amokProviderChain()).toEqual(['openrouter']);
  });

  it('does not register Vertex without Google credentials', () => {
    // `amokProvider.ts` never registers Vertex itself; `amok.ts` does, and only
    // when ADC credentials load. Importing the provider module directly must
    // therefore never offer a Google route that cannot work.
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'vertex';
    expect(amokProviderChain()).not.toContain('vertex');
  });

  it('accepts Cloudflare Workers AI as a non-Google fallback', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    expect(amokProviderChain()).toEqual(['openrouter', 'cloudflare']);
  });

  it('skips Cloudflare without an account id or token', () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.AMOK_FALLBACK = 'cloudflare';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    expect(amokProviderChain()).toEqual(['openrouter']);
    delete process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    expect(amokProviderChain()).toEqual(['openrouter']);
  });

  it('defaults to Cloudflare when that is the only configured vendor', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    expect(amokProviderChain()).toEqual(['cloudflare']);
  });

  it('puts Cloudflare ahead of OpenRouter when both are configured', () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    expect(amokProviderChain()).toEqual(['cloudflare', 'openrouter']);
  });

  it('uses the env token for Cloudflare even when the panel holds a stale key', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.AMOK_API_KEY = 'sk-or-stale-from-another-provider';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-real';
    const auth: Array<string | null> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      auth.push((init.headers as Record<string, string>).Authorization ?? null);
      return new Response(JSON.stringify({ result: { response: 'Operational.' } }), { status: 200 });
    });
    try {
      expect(await amokChat({ messages: [{ role: 'user', content: 'hi' }] })).toBe('Operational.');
      expect(auth[0]).toBe('Bearer cf-real');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('cloudflare adapter', () => {
  it('calls Workers AI and unwraps result.response', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ url: String(url), auth: headers.Authorization, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ success: true, result: { response: 'Operational.' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    try {
      const reply = await amokChat({ messages: [{ role: 'user', content: 'status?' }] });
      expect(reply).toBe('Operational.');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain('/accounts/acct-test/ai/run/');
      // The slash in the model id must stay literal: Cloudflare routes on the
      // raw path, and `%2F` answers 7000 "No route for ...".
      expect(calls[0]!.url).toContain('/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast');
      expect(calls[0]!.auth).toBe('Bearer cf-test');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('records failed providers so /health stops reporting ready while blind', async () => {
    process.env.AMOK_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    vi.stubGlobal('fetch', async () => new Response('bad key', { status: 401 }));
    try {
      await expect(amokChat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/HTTP 401/);
      const attempts = amokProviderAttempts();
      expect(attempts.find((a) => a.provider === 'openrouter')).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('transcribes speech through Workers AI whisper', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: init.body });
      return new Response(JSON.stringify({ result: { text: 'hey amok, play some sublime' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    // Not a real WAV: ffmpeg (when present) refuses it and the adapter falls
    // back to the original bytes, which is exactly the resilience under test.
    try {
      const transcript = await amokTranscribe(Buffer.alloc(48_000 * 2, 1));
      expect(transcript).toBe('hey amok, play some sublime');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain('/ai/run/@cf/openai/whisper');
      expect(calls[0]!.body).toBeInstanceOf(Uint8Array);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns null for silence instead of throwing', async () => {
    process.env.AMOK_PROVIDER = 'cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-test';
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ result: { text: 'NONE' } }), { status: 200 }));
    try {
      await expect(amokTranscribe(Buffer.alloc(48_000 * 2, 1))).resolves.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('amokChat with no provider', () => {
  it('fails with an actionable message instead of a network error', async () => {
    await expect(amokChat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      /No AI provider is configured/,
    );
  });
});

describe('amokGroundedFacts with no provider', () => {
  it('returns null so the caller answers from model knowledge', async () => {
    await expect(amokGroundedFacts('what is the weather')).resolves.toBeNull();
  });
});

afterAll(() => {
  const g = globalThis as { __amokProviderPrevDataDir?: string };
  try {
    rmSync(process.env.DATA_DIR ?? '', { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  if (g.__amokProviderPrevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = g.__amokProviderPrevDataDir;
});
