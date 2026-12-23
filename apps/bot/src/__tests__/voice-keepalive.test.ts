import { AudioPlayerStatus } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceManager } from '../voice.js';

/**
 * At a track hand-off the outgoing PCM can stop a beat or two before the end
 * timer fires (go-librespot re-loads the track right before its end). The
 * player stops after 100 ms without a readable packet, which used to tear the
 * mix stream down mid-crossfade and drop the incoming track's blend overlay —
 * a hole exactly where the blend should land. The manager now cushions short
 * gaps with silence so the player rides them out; a real outage still falls
 * through to the Idle → orphan rebuild unchanged.
 */
describe('VoiceManager starvation cushion', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    const writes: Buffer[] = [];
    const stream = {
      writable: true,
      writableEnded: false,
      destroyed: false,
      write: (b: Buffer) => {
        writes.push(b);
        return true;
      },
      end: () => undefined,
    };
    raw.stream = stream;
    raw.resource = { id: 'res' };
    raw.expectingPcm = true;
    raw.paused = false;
    const player = {
      state: { status: AudioPlayerStatus.Playing },
      on: () => undefined,
      emit: () => undefined,
      pause: () => undefined,
      stop: () => undefined,
    };
    raw.player = player;
    return { v, raw, writes, stream, player };
  }

  it('cushions a PCM gap with silence so the player never starves', () => {
    const { v, writes } = setup();
    v.feedPcm(Buffer.alloc(1920)); // real chunk
    expect(writes.length).toBe(1);
    vi.advanceTimersByTime(60); // arm delay elapsed, gap still open
    vi.advanceTimersByTime(100); // five player ticks would have stopped it
    expect(writes.length).toBeGreaterThan(1);
    for (const b of writes.slice(1)) {
      expect(b.length).toBe(20 * 192); // 20 ms of 48 kHz stereo s16
      expect(b.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('does not cushion while chunks keep arriving at burst pace', () => {
    const { v, writes } = setup();
    for (let i = 0; i < 10; i++) {
      v.feedPcm(Buffer.alloc(1920));
      vi.advanceTimersByTime(30); // shorter than the 60 ms arm delay
    }
    expect(writes.length).toBe(10); // only the real chunks, no silence
  });

  it('does not cushion while no PCM is expected', () => {
    const { v, raw, writes } = setup();
    raw.expectingPcm = false;
    vi.advanceTimersByTime(1000);
    expect(writes.length).toBe(0);
  });

  it('skips the write while the player is auto-paused (no subscribers)', () => {
    const { v, writes, player } = setup();
    v.feedPcm(Buffer.alloc(1920));
    player.state.status = AudioPlayerStatus.AutoPaused;
    vi.advanceTimersByTime(300);
    expect(writes.length).toBe(1);
  });

  it('gives up after the cap so a real outage still reaches the rebuild path', () => {
    const { v, writes } = setup();
    v.feedPcm(Buffer.alloc(1920));
    vi.advanceTimersByTime(60 + 3000 + 200);
    const atCap = writes.length;
    expect(atCap).toBeGreaterThan(1); // it did cushion the first ~3 s
    vi.advanceTimersByTime(2000);
    expect(writes.length).toBe(atCap); // and then stopped for good
  });

  it('keeps the feed supervisor seeing a dry feed (silence does not stamp lastChunkAt)', () => {
    const { v, writes } = setup();
    v.feedPcm(Buffer.alloc(1920));
    vi.advanceTimersByTime(500);
    expect(writes.length).toBeGreaterThan(1);
    expect(v.msSinceLastChunk()).toBe(500); // the cushion is invisible to the supervisor
  });

  it('stops cushioning when paused', () => {
    const { v, writes } = setup();
    v.feedPcm(Buffer.alloc(1920));
    vi.advanceTimersByTime(80);
    v.pause();
    const atPause = writes.length;
    expect(atPause).toBeGreaterThan(1);
    vi.advanceTimersByTime(500);
    expect(writes.length).toBe(atPause);
  });
});
