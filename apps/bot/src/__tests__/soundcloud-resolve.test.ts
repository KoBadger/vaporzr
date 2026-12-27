import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expandSoundcloudUrl, resolveSoundcloudVideo } from '@vaporzr/core/soundcloud';
import { searchAndResolveYoutube } from '@vaporzr/core/youtube';

vi.mock('../../../../packages/core/src/youtube.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../packages/core/src/youtube.js')>();
  return { ...actual, searchAndResolveYoutube: vi.fn() };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import { execFile } from 'node:child_process';

const SHORT_URL = 'https://on.soundcloud.com/qAaE46fqJABOMIstVP';
const CANONICAL_TRACK = 'https://soundcloud.com/someartist/real-song';

describe('SoundCloud link resolution & DRM fallback', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const cb = args[args.length - 1] as (err: Error | null, stdout: string, stderr: string) => void;
      const err = new Error('Command failed') as Error & { stderr?: string };
      err.stderr = 'ERROR: [soundcloud] 123: This video is DRM protected';
      cb(err, '', err.stderr);
      return {} as never;
    }) as never);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('expands a SoundCloud short link to its canonical target (e.g. a set URL)', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      url: 'https://soundcloud.com/soundwaives/sets/breakbeats?si=tracking123',
      body: { cancel: async () => {} },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const expanded = await expandSoundcloudUrl(SHORT_URL);
    expect(expanded).toBe('https://soundcloud.com/soundwaives/sets/breakbeats');
  });

  it('DRM fallback searches YouTube by real page title + artist, never the short-link code', async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.startsWith('https://on.soundcloud.com/')) {
        return { ok: true, url: `${CANONICAL_TRACK}?si=x`, body: { cancel: async () => {} } };
      }
      return {
        ok: true,
        text: async () => '<html><head><meta property="og:title" content="Real Song (Club Mix)"></head></html>',
      };
    }) as unknown as typeof fetch;

    const ytTrack = { uri: 'youtube:abc', videoId: 'abc', name: 'Real Song (Club Mix)', source: 'youtube' };
    vi.mocked(searchAndResolveYoutube).mockResolvedValueOnce(ytTrack as never);

    const out = await resolveSoundcloudVideo(SHORT_URL);
    expect(out.videoId).toBe('abc');
    expect(out.uri).toBe('youtube:abc');
    expect(searchAndResolveYoutube).toHaveBeenCalledTimes(1);
    const [query, opts] = vi.mocked(searchAndResolveYoutube).mock.calls[0] as [
      string,
      { name?: string; artists?: string[] },
    ];
    expect(query).not.toContain('qAaE46fqJABOMIstVP');
    expect(query).toContain('Real Song (Club Mix)');
    expect(opts?.name).toBe('Real Song (Club Mix)');
  });

  it('refuses to search YouTube for an opaque code when page metadata is unavailable', async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.startsWith('https://on.soundcloud.com/')) {
        return { ok: true, url: `${CANONICAL_TRACK}?si=x`, body: { cancel: async () => {} } };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch;

    // Force canonical URL to be an opaque-looking path slug with no page title.
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes('qAaE46fqJABOMIstVP')) {
        return { ok: true, url: 'https://soundcloud.com/qAaE46fqJABOMIstVP', body: { cancel: async () => {} } };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch;

    await expect(resolveSoundcloudVideo(SHORT_URL)).rejects.toThrow(/title could not be read/i);
    expect(searchAndResolveYoutube).not.toHaveBeenCalled();
  });
});
