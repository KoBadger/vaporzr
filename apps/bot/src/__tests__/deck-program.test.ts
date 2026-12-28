import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ResolvedTrack } from '@vaporzr/core/spotify';

/*
 * LOOP / PROG / Program 1–6: tap LOOP once for the loop-start, tap again to
 * close and start looping (PROG lights), press a Program key to store it and
 * hear `prog N set` back, then recall the stored loop from that key.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vzr-deck-program-'));

/** Minimal 1 s silent 48 kHz stereo WAV, so loops have room to move around. */
function writeWav(name: string): string {
  const sampleRate = 48_000;
  const channels = 2;
  const frames = sampleRate;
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
    feedPcm: vi.fn(() => true),
    cancelIdleLeave: vi.fn(),
    isConnectionReady: vi.fn(() => false),
  };
}

function makeController(guildId: string) {
  const voice = makeVoice();
  const track = {
    name: 'Demo',
    artists: ['Tester'],
    uri: 'test:demo',
    durationMs: 1000,
    streamUrl: wav,
  } as ResolvedTrack;
  const ctl = new DeckController({
    guildId,
    voice: voice as unknown as ConstructorParameters<typeof DeckController>[0]['voice'],
    resolve: async () => [track],
    resolveStream: async () => undefined,
    pauseQueue: vi.fn(),
    onState: () => {},
  });
  return { ctl, voice };
}

describe('LOOP / PROG / Program keys', () => {
  it('tap-to-loop, store on Program 1 with `prog 1 set`, then recall it', async () => {
    const { ctl } = makeController('program-flow');
    expect((await ctl.load('a', 'Demo')).ok).toBe(true);

    const pending = ctl.loopTap('a', 100);
    expect(pending.ok).toBe(true);
    expect(pending.message).toMatch(/loop in at/);
    expect(ctl.state().a.loopInMs).toBe(100);
    expect(ctl.state().a.loop).toBeNull();

    const armed = ctl.loopTap('a', 400);
    expect(armed.ok).toBe(true);
    expect(armed.message).toMatch(/looping/);
    expect(ctl.state().a.loop).toMatchObject({ inMs: 100, outMs: 400 });
    expect(ctl.state().a.looping).toBe(true);
    expect(ctl.state().a.progArmed).toBe(true);

    const saved = ctl.program('a', 1);
    expect(saved).toEqual({ ok: true, message: 'prog 1 set' });
    expect(ctl.state().a.progArmed).toBe(false);
    expect(ctl.state().a.programs[0]).toMatchObject({ inMs: 100, outMs: 400 });
    expect(ctl.state().a.activeProgram).toBe(0);

    // Exit the loop; the stored program survives and can be recalled.
    expect(ctl.loopTap('a', 500).ok).toBe(true);
    expect(ctl.state().a.loop).toBeNull();
    const recalled = ctl.program('a', 1);
    expect(recalled.ok).toBe(true);
    expect(recalled.message).toMatch(/program 1 looping/);
    expect(ctl.state().a.loop).toMatchObject({ inMs: 100, outMs: 400 });
    expect(ctl.state().a.looping).toBe(true);
    expect(ctl.state().a.progArmed).toBe(false);
    expect(ctl.state().a.activeProgram).toBe(0);
  }, 20_000);

  it('reports a too-short loop and an empty program slot instead of faking success', async () => {
    const { ctl } = makeController('program-errors');
    await ctl.load('a', 'Demo');

    expect(ctl.loopTap('a', 100).ok).toBe(true);
    const short = ctl.loopTap('a', 120);
    expect(short.ok).toBe(false);
    expect(short.message).toMatch(/at least 50 ms/);
    expect(ctl.state().a.loop).toBeNull();

    const empty = ctl.program('a', 2);
    expect(empty.ok).toBe(false);
    expect(empty.message).toMatch(/Program 2 is empty/);
  }, 20_000);
});
