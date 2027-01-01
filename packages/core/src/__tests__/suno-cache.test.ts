import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import { cacheSunoAudio } from '@vaporzr/core/suno';

// probePlayable shells out to ffprobe. Stub spawn so validation is synchronous
// and these tests never depend on a local ffmpeg install.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    spawn: vi.fn(() => {
      const e = new EventEmitter();
      setImmediate(() => e.emit('exit', 0));
      return e;
    }),
  };
});

describe('cacheSunoAudio retry/backoff', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;
  const originalProxy = config.sunoProxy;
  const url = 'https://cdn1.suno.ai/205f6987-94f7-4b52-a060-cea2d6b9d200.mp4';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vzr-suno-cache-'));
    config.dataDir = tmpDir;
    config.sunoProxy = ''; // exercise the safeFetch path (global fetch is stubbed)
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    config.dataDir = originalDataDir;
    config.sunoProxy = originalProxy;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('retries a transient network failure three times before giving up', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockRejectedValue(new Error('fetch failed'));
    await expect(cacheSunoAudio('clip-1', url)).rejects.toThrow('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a terminal 403', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockResolvedValue(new Response('', { status: 403 }));
    await expect(cacheSunoAudio('clip-2', url)).rejects.toThrow('HTTP 403');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('succeeds on the third attempt and leaves a cached file', async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(new Response(Buffer.alloc(60_000), { status: 200 }));
    const file = await cacheSunoAudio('clip-3', url);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).size).toBeGreaterThan(50_000);
  });
});
