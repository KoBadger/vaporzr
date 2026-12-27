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
    const streamState = { full: false };
    const stream = {
      writable: true,
      writableEnded: false,
      destroyed: false,
      write: (b: Buffer) => {
        writes.push(b);
        return !streamState.full;
      },
      end: () => undefined,
    };
    raw.stream = stream;
    raw.resource = { id: 'res' };
    raw.expectingPcm = true;
    raw.paused = false;
    // Runtime AudioPlayer state carries the internal `missedFrames` counter;
    // the cushion only adds silence once the player actually runs out of frames.
    const state: { status: AudioPlayerStatus; missedFrames?: number } = {
      status: AudioPlayerStatus.Playing,
      missedFrames: 0,
    };
    const player = {
      state,
      on: () => undefined,
      emit: () => undefined,
      pause: () => undefined,
      stop: () => undefined,
    };
    raw.player = player;
    return { v, raw, writes, stream, player, state, streamState };
  }

  it('cushions a PCM gap with silence so the player never starves', () => {
    const { v, writes, state } = setup();
    v.feedPcm(Buffer.alloc(1920)); // real chunk
    expect(writes.length).toBe(1);
    state.missedFrames = 1; // player tick found the encoder queue empty
    vi.advanceTimersByTime(60); // arm delay elapsed, gap still open
    vi.advanceTimersByTime(100); // five player ticks would have stopped it
    expect(writes.length).toBeGreaterThan(1);
    const silence = writes.slice(1);
    // First dry tick writes a 100 ms burst to ride out timer/event-loop jitter,
    // then one 20 ms frame per tick while the gap stays open.
    expect(silence[0].length).toBe(5 * 20 * 192);
    for (const b of silence.slice(1)) expect(b.length).toBe(20 * 192);
    for (const b of silence) expect(b.every((byte) => byte === 0)).toBe(true);
  });

  it('does not inject silence while the player is still reading queued frames', () => {
    const { v, writes, state } = setup();
    v.feedPcm(Buffer.alloc(1920));
    // Normal resampler output arrives in ~100 ms frames; the encoder queue
    // covers the gap, so missedFrames stays 0 and the cushion must stay quiet.
    vi.advanceTimersByTime(400);
    expect(writes.length).toBe(1);
    state.missedFrames = 1; // now the player really ran dry
    vi.advanceTimersByTime(40);
    expect(writes.length).toBeGreaterThan(1);
    const silence = writes.slice(1);
    expect(silence[0].length).toBe(5 * 20 * 192);
    for (const b of silence.slice(1)) expect(b.length).toBe(20 * 192);
  });

  it('does not cushion while the feed stdout is paused for stream backpressure', () => {
    const { v, writes, state, streamState } = setup();
    streamState.full = true; // mix stream writable buffer is full
    expect(v.feedPcm(Buffer.alloc(1920))).toBe(false);
    v.setFeedBackpressured(true);
    state.missedFrames = 1;
    vi.advanceTimersByTime(2000);
    expect(writes.length).toBe(1); // PCM is queued, not dry — no silence added
    streamState.full = false;
    v.setFeedBackpressured(false);
    vi.advanceTimersByTime(40);
    expect(writes.length).toBeGreaterThan(1);
    const silence = writes.slice(1);
    expect(silence[0].length).toBe(5 * 20 * 192);
    for (const b of silence.slice(1)) expect(b.length).toBe(20 * 192);
    for (const b of silence) expect(b.every((byte) => byte === 0)).toBe(true);
  });

  it('cushion silence that hits a full stream also backs off', () => {
    const { v, writes, state, streamState } = setup();
    v.feedPcm(Buffer.alloc(1920));
    state.missedFrames = 1;
    streamState.full = true;
    vi.advanceTimersByTime(100);
    const afterFull = writes.length;
    expect(afterFull).toBeGreaterThan(1); // first silence write reports false
    vi.advanceTimersByTime(1000);
    expect(writes.length).toBe(afterFull); // then stops piling into the buffer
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

  it('keeps cushioning past the cap so the player never starves to Idle on long load gaps', () => {
    const { v, writes, state } = setup();
    v.feedPcm(Buffer.alloc(1920));
    state.missedFrames = 1;
    vi.advanceTimersByTime(60 + 10_000 + 200);
    const atCap = writes.length;
    expect(atCap).toBeGreaterThan(1);
    vi.advanceTimersByTime(2000);
    expect(writes.length).toBeGreaterThan(atCap); // cushion stays armed
    expect(v.msSinceLastChunk()).toBe(12_260); // real PCM clock still untouched
  });

  it('keeps the feed supervisor seeing a dry feed (silence does not stamp lastChunkAt)', () => {
    const { v, writes, state } = setup();
    v.feedPcm(Buffer.alloc(1920));
    state.missedFrames = 1;
    vi.advanceTimersByTime(500);
    expect(writes.length).toBeGreaterThan(1);
    expect(v.msSinceLastChunk()).toBe(500); // the cushion is invisible to the supervisor
  });

  it('stops cushioning when paused', () => {
    const { v, writes, state } = setup();
    v.feedPcm(Buffer.alloc(1920));
    state.missedFrames = 1;
    vi.advanceTimersByTime(80);
    v.pause();
    const atPause = writes.length;
    expect(atPause).toBeGreaterThan(1);
    vi.advanceTimersByTime(500);
    expect(writes.length).toBe(atPause);
  });
});
