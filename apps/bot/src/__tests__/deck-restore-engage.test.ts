import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ResolvedTrack } from '@vaporzr/core/spotify';

/*
 * A restored deck used to engage the decks on load. Engaging takes the voice
 * stream over (pauses the queue, tears the queued audio down, arms
 * "expecting PCM"), but restoreSaved cues the deck PAUSED — so no PCM ever
 * arrives and the room stays silent. Stall recovery cannot help, because it is
 * skipped while decks own the feed. Production logs on 2026-12-12 showed the
 * pattern after every restart: "[deck] restored 1 deck(s)" followed by minutes
 * of "expected audio but no chunks received".
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vzr-deck-restore-'));

/** Minimal 0.2 s silent 48 kHz stereo WAV, so the mixer has a real file to cue. */
function writeWav(name: string): string {
  const sampleRate = 48_000;
  const channels = 2;
  const frames = Math.round(sampleRate * 0.2);
  const dataBytes = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  const file = path.join(tmp, name);
  fs.writeFileSync(file, buf);
  return file;
}

let DeckController: typeof import('../decks.js').DeckController;
let config: typeof import('@vaporzr/core/config').config;
let wav = '';

beforeAll(async () => {
  process.env.DATA_DIR = tmp;
  ({ config } = await import('@vaporzr/core/config'));
  config.dataDir = tmp;
  ({ DeckController } = await import('../decks.js'));
  wav = writeWav('demo.wav');
});

afterAll(() => {
  // A background decoder may still hold the cue file open on Windows; the temp
  // directory is disposable either way.
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* locked by a spawned ffmpeg - leave it for the OS */
  }
});

function makeVoice(): Record<string, ReturnType<typeof vi.fn>> {
  return {
    startStream: vi.fn(),
    stopStream: vi.fn(),
    setExpectingPcm: vi.fn(),
    setStreamDrain: vi.fn(),
    setDeckEngaged: vi.fn(),
    isJoined: vi.fn(() => true),
    isDeckEngaged: vi.fn(() => true),
    hasLiveStream: vi.fn(() => true),
    isPlayerLive: vi.fn(() => true),
    feedPcm: vi.fn(() => true),
    cancelIdleLeave: vi.fn(),
    isConnectionReady: vi.fn(() => false),
  };
}

function makeController(guildId: string) {
  const voice = makeVoice();
  const pauseQueue = vi.fn();
  const track = {
    name: 'Demo',
    artists: ['Tester'],
    uri: 'test:demo',
    durationMs: 200,
    streamUrl: wav,
  } as ResolvedTrack;
  const ctl = new DeckController({
    guildId,
    voice: voice as unknown as ConstructorParameters<typeof DeckController>[0]['voice'],
    resolve: async () => [track],
    resolveStream: async () => undefined,
    pauseQueue,
    onState: () => {},
  });
  return { ctl, voice, pauseQueue };
}

function saveDeck(guildId: string, query: string): void {
  const dir = path.join(tmp, 'decks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${guildId}.json`), JSON.stringify({ a: { query } }));
}

describe('restoring saved decks', () => {
  it('cues the deck without taking the voice stream over', async () => {
    saveDeck('restore-quiet', 'Demo');
    const { ctl, voice, pauseQueue } = makeController('restore-quiet');

    const restored = await ctl.restoreSaved();

    expect(restored).toBe(1);
    // The track is back in the slot…
    expect(ctl.state().a.source?.title).toBe('Demo');
    // …but the queue was not paused, no stream was started, and nothing expects
    // deck PCM that a paused deck will never produce.
    expect(ctl.isEngaged()).toBe(false);
    expect(pauseQueue).not.toHaveBeenCalled();
    expect(voice.startStream).not.toHaveBeenCalled();
    expect(voice.setExpectingPcm).not.toHaveBeenCalled();
    expect(voice.setDeckEngaged).not.toHaveBeenCalled();
  }, 20_000);

  it('engages the restored deck when play is pressed', async () => {
    saveDeck('restore-play', 'Demo');
    const { ctl, voice, pauseQueue } = makeController('restore-play');
    await ctl.restoreSaved();

    const res = ctl.play('a');

    expect(res.ok).toBe(true);
    expect(ctl.isEngaged()).toBe(true);
    expect(pauseQueue).toHaveBeenCalledTimes(1);
    expect(voice.startStream).toHaveBeenCalledTimes(1);
    expect(voice.setDeckEngaged).toHaveBeenCalledWith(true);
  }, 20_000);

  it('still rejects play when no deck has anything cued', () => {
    const { ctl, voice } = makeController('restore-empty');

    const res = ctl.play('a');

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/load a deck first/i);
    expect(voice.startStream).not.toHaveBeenCalled();
  }, 20_000);

  it('keeps the normal load path engaging the decks', async () => {
    const { ctl, voice, pauseQueue } = makeController('restore-manual');

    const res = await ctl.load('b', 'Demo');

    expect(res.ok).toBe(true);
    expect(ctl.isEngaged()).toBe(true);
    expect(pauseQueue).toHaveBeenCalledTimes(1);
    expect(voice.startStream).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('rebuilds the feed when play is pressed after the stream died', async () => {
    const { ctl, voice, pauseQueue } = makeController('dead-play');
    await ctl.load('a', 'Demo');
    expect(voice.startStream).toHaveBeenCalledTimes(1);

    // The player went Idle while both decks were paused: voice.stream is gone
    // and isDeckEngaged() still says true, so the old guard treated the feed
    // as live and play wrote PCM into a null stream forever.
    voice.hasLiveStream.mockReturnValue(false);
    voice.isPlayerLive.mockReturnValue(false);

    const res = ctl.play('a');

    expect(res.ok).toBe(true);
    expect(ctl.isEngaged()).toBe(true);
    expect(pauseQueue).toHaveBeenCalledTimes(2);
    expect(voice.startStream).toHaveBeenCalledTimes(2);
    expect(voice.setExpectingPcm).toHaveBeenLastCalledWith(true);
    expect(voice.setDeckEngaged).toHaveBeenLastCalledWith(true);
    ctl.dispose();
  }, 20_000);

  it('rebuilds the feed from the mixer sink when it dies mid-track', async () => {
    const { ctl, voice, pauseQueue } = makeController('dead-mid-track');
    await ctl.load('a', 'Demo');
    ctl.play('a');
    expect(voice.startStream).toHaveBeenCalledTimes(1);

    voice.hasLiveStream.mockReturnValue(false);
    voice.isPlayerLive.mockReturnValue(false);
    // Wait for a mixer tick to write PCM and trigger the in-place rebuild.
    const deadline = Date.now() + 10_000;
    while (voice.startStream.mock.calls.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(voice.startStream).toHaveBeenCalledTimes(2);
    expect(pauseQueue).toHaveBeenCalledTimes(2);
    ctl.dispose();
  }, 20_000);
});
