import { describe, expect, it } from 'vitest';
import { shouldReapIdleStream, STREAM_IDLE_REAP_MS } from '../voice.js';

/**
 * Regression coverage for the slot starvation that made every source look
 * broken: an ffmpeg-backed stream wedged on a full stdout pipe held its
 * live-audio slot until the 30-minute hard ceiling, and three of them meant
 * Suno resolves, uploads and YouTube all died with "Process queue timeout".
 */
describe('watchdog: reaping a wedged ffmpeg stream', () => {
  it('leaves a stream that is still delivering audio alone', () => {
    expect(shouldReapIdleStream({ hasStream: true, paused: false, idleMs: 1_000 })).toBe(false);
  });

  it('reaps a stream that produced nothing for the whole window', () => {
    expect(shouldReapIdleStream({ hasStream: true, paused: false, idleMs: STREAM_IDLE_REAP_MS + 1 })).toBe(true);
  });

  it('never reaps while paused — blocking on backpressure is expected', () => {
    expect(shouldReapIdleStream({ hasStream: true, paused: true, idleMs: 10 * 60_000 })).toBe(false);
  });

  it('ignores the check when no ffmpeg stream exists (the Spotify PCM feed)', () => {
    expect(shouldReapIdleStream({ hasStream: false, paused: false, idleMs: 10 * 60_000 })).toBe(false);
  });

  it('honours an explicit window', () => {
    expect(shouldReapIdleStream({ hasStream: true, paused: false, idleMs: 2_000, limitMs: 1_000 })).toBe(true);
  });
});
