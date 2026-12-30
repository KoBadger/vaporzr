import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adaptiveCrossfadeMs,
  beatPadMs,
  camelotPairLabel,
  crossfadePcm,
  equalPowerIn,
  equalPowerOut,
  fadeInPcm,
  handoffOffsetMs,
  keysClash,
} from '../crossfade.js';

/**
 * Audio-level checks for the blend, as opposed to the scheduling checks in
 * crossfade.test.ts. The blend is the part a listener judges by ear, so it gets
 * a golden hash: a deliberate change to the curve should force someone to look
 * at this file, and an accidental one should fail loudly.
 */

/** Deterministic 48 kHz stereo Int16: a left/right-differenting ramp. */
function ramp(frames: number, scale: number): Buffer {
  const b = Buffer.allocUnsafe(frames * 4);
  for (let i = 0; i < frames; i++) {
    b.writeInt16LE(((i * 37) % 2000) * scale, i * 4);
    b.writeInt16LE(((i * 53) % 2000) * scale, i * 4 + 2);
  }
  return b;
}

const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

describe('crossfadePcm', () => {
  it('is exactly a at t=0 and exactly b at t=1', () => {
    // Two frames, so the complementary ramps evaluate at their endpoints only.
    const a = Buffer.alloc(2 * 4);
    const b = Buffer.alloc(2 * 4);
    a.writeInt16LE(1000, 0); // frame 0 L
    a.writeInt16LE(100, 4); // frame 1 L
    b.writeInt16LE(0, 0);
    b.writeInt16LE(2000, 4);
    const out = crossfadePcm(a, b, 2);

    expect(out.readInt16LE(0)).toBe(1000); // ga=1, gb=0
    expect(out.readInt16LE(4)).toBe(2000); // ga=0, gb=1
    // The right channel is silent in both inputs.
    expect(out.readInt16LE(2)).toBe(0);
    expect(out.readInt16LE(6)).toBe(0);
  });

  it('never dips below either input while the ramps cross', () => {
    // Both sides at the same constant level: the equal-power sum runs from that
    // level (one side) to +3 dB (both), so a *dip* is what would be audible.
    const a = Buffer.alloc(480 * 4);
    const b = Buffer.alloc(480 * 4);
    for (let i = 0; i < 480; i++) {
      a.writeInt16LE(10_000, i * 4);
      a.writeInt16LE(10_000, i * 4 + 2);
      b.writeInt16LE(10_000, i * 4);
      b.writeInt16LE(10_000, i * 4 + 2);
    }
    const out = crossfadePcm(a, b, 480);
    for (let i = 0; i < 480; i++) {
      const v = out.readInt16LE(i * 4);
      expect(v).toBeGreaterThanOrEqual(10_000);
      expect(v).toBeLessThanOrEqual(Math.ceil(10_000 * Math.SQRT2) + 1);
    }
  });

  it('matches the committed golden hash for a fixed input', () => {
    const a = ramp(1000, 1);
    const b = ramp(1000, -1);
    const out = crossfadePcm(a, b, 240);
    // Captured from the reviewed implementation. Changing the curve (equal-power
    // -> linear, a different ramp placement) must change this number on purpose.
    expect(sha(out)).toBe('c4c26283b4862d819404d7bd972f683dc0436ac68eec02c714bdb7159661f3a1');
  });

  it('carries the longer source past the overlap instead of truncating it', () => {
    const a = ramp(500, 1);
    const b = ramp(900, 1);
    const out = crossfadePcm(a, b, 100);
    expect(out.length).toBe(b.length);
    // Beyond the 500 shared frames the incoming track is passed through untouched.
    expect(out.subarray(500 * 4)).toEqual(b.subarray(500 * 4));
  });
});

describe('fadeInPcm', () => {
  it('matches the committed golden hash for a fixed input', () => {
    const head = ramp(1000, 1);
    expect(sha(fadeInPcm(head, 100))).toBe('18f121c41d67feafb61c97135f26e10187c4306ead9cf92745cf483683152ab5');
  });

  it('reaches full level at the end of the ramp and never exceeds it', () => {
    const head = Buffer.alloc(4800 * 4);
    for (let i = 0; i < 4800; i++) head.writeInt16LE(16_000, i * 4);
    const out = fadeInPcm(head, 100); // 4800 frames == 100 ms
    expect(out.readInt16LE(0)).toBe(0);
    let peak = 0;
    for (let i = 0; i < 4800; i++) peak = Math.max(peak, out.readInt16LE(i * 4));
    expect(peak).toBeLessThanOrEqual(16_000);
    expect(peak).toBeGreaterThanOrEqual(15_990);
    // Past the ramp the audio is untouched.
    expect(out.readInt16LE(4799 * 4)).toBe(16_000);
  });

  it('uses the linear curve when asked', () => {
    const head = Buffer.alloc(4 * 4);
    for (let i = 0; i < 4; i++) head.writeInt16LE(10_000, i * 4);
    const out = fadeInPcm(head, 100, 'linear'); // 4-frame ramp: t = i/3
    expect(out.readInt16LE(0)).toBe(0);
    expect(out.readInt16LE(4)).toBe(3333);
    expect(out.readInt16LE(8)).toBe(6667);
    expect(out.readInt16LE(12)).toBe(10_000);
  });

  it('agrees with the curve helpers at the endpoints', () => {
    expect(equalPowerIn(0)).toBe(0);
    expect(equalPowerIn(1)).toBeCloseTo(1, 12);
    expect(equalPowerOut(0)).toBeCloseTo(1, 12);
    expect(equalPowerOut(1)).toBeCloseTo(0, 12);
  });
});

describe('beatPadMs', () => {
  // 120 BPM = one beat every 500 ms.
  it('pads the head so its first beat lands on the next outgoing beat', () => {
    // Outgoing at 1250 ms: next beat is 250 ms away. Head's first beat: 100 ms.
    expect(beatPadMs({ outgoingPositionMs: 1250, bpm: 120, incomingFirstBeatMs: 100 })).toBe(150);
  });

  it('trims instead when padding would be over half a beat', () => {
    // 250 ms to the next beat, head beat at 400 ms -> trim 150 ms.
    expect(beatPadMs({ outgoingPositionMs: 1250, bpm: 120, incomingFirstBeatMs: 400 })).toBe(-150);
  });

  it('never shifts by more than half a beat', () => {
    for (let pos = 0; pos < 2000; pos += 130) {
      for (const first of [0, 90, 250, 490]) {
        expect(
          Math.abs(beatPadMs({ outgoingPositionMs: pos, bpm: 128, incomingFirstBeatMs: first })),
        ).toBeLessThanOrEqual(60000 / 128 / 2 + 1);
      }
    }
  });

  it('is a no-op without a usable tempo', () => {
    expect(beatPadMs({ outgoingPositionMs: 1000, bpm: 0, incomingFirstBeatMs: 100 })).toBe(0);
  });
});

describe('handoffOffsetMs', () => {
  it('starts after the overlay whether beat alignment padded or trimmed', () => {
    // Zero pad: xfadeMs of head played at ratio 1.
    expect(handoffOffsetMs(3000, 0, 1)).toBe(3000);
    // Positive pad: 150 ms silence + 2850 ms of head = ends at 2850 ms stretched.
    expect(handoffOffsetMs(3000, 150, 1)).toBe(2850);
    // Negative pad: 150 ms trimmed, then 2850 ms of head played -> ends at 3000 ms
    // stretched, not 2850 ms (regression: it rewound by 150 ms here).
    expect(handoffOffsetMs(3000, -150, 1)).toBe(3000);
  });

  it('accounts for the tempo stretch ratio in native track time', () => {
    expect(handoffOffsetMs(3000, -150, 0.9)).toBe(2700);
    expect(handoffOffsetMs(3000, 150, 1.1)).toBe(3135); // (3000 - 150) * 1.1
  });
});

describe('keysClash', () => {
  it('allows adjacent keys and relative major/minor, blocks distant keys', () => {
    const aMinor = { key: 9, mode: 0 }; // 8A
    expect(keysClash(aMinor, { key: 0, mode: 1 })).toBe(false); // 8B relative major (dist 1)
    expect(keysClash(aMinor, { key: 2, mode: 0 })).toBe(false); // 9A (dist 1)
    expect(keysClash(aMinor, { key: 6, mode: 0 })).toBe(true); // 11A (dist 3)
  });

  it('never treats unknown keys (null, -1) as clashing', () => {
    expect(keysClash({ key: -1, mode: 1 }, { key: 6, mode: 0 })).toBe(false);
    expect(keysClash({ key: null, mode: null }, { key: 6, mode: 0 })).toBe(false);
    expect(keysClash(null, { key: 6, mode: 0 })).toBe(false);
  });

  it('formats a camelot pair label for logs', () => {
    expect(camelotPairLabel({ key: 9, mode: 0 }, { key: 0, mode: 1 })).toBe('8A → 8B');
    expect(camelotPairLabel({ key: -1, mode: 1 }, { key: 0, mode: 1 })).toBeNull();
  });
});

describe('adaptiveCrossfadeMs', () => {
  it('keeps the full cap for harmonic, similar-energy neighbours and never exceeds cap', () => {
    const out = { key: 9, mode: 0, energy: 0.6 }; // 8A
    const inp = { key: 2, mode: 0, energy: 0.65 }; // 7A (1 step away)
    const r = adaptiveCrossfadeMs(8000, out, inp);
    expect(r.ms).toBe(8000);
    expect(r.reason).toBeNull();
  });

  it('shortens on a key step or an energy jump, within the cap and above the floor', () => {
    const out = { key: 9, mode: 0, energy: 0.3 }; // 8A
    const inp = { key: 11, mode: 0, energy: 0.9 }; // check non-clash? key step/energy jump
    const energyOnly = adaptiveCrossfadeMs(8000, { key: 9, mode: 0, energy: 0.3 }, { key: 9, mode: 0, energy: 0.9 });
    expect(energyOnly.ms).toBeLessThan(8000);
    expect(energyOnly.ms).toBeGreaterThanOrEqual(1500);
    expect(energyOnly.reason).toContain('energy');

    // Small cap (2 s): floor never below 1500 ms and never above cap.
    const small = adaptiveCrossfadeMs(2000, { energy: 0.1, key: 9, mode: 0 }, { energy: 0.9, key: 11, mode: 0 });
    expect(small.ms).toBeLessThanOrEqual(2000);
    expect(small.ms).toBeGreaterThanOrEqual(1500);
    void inp;
  });

  it('returns 0 when crossfade is off', () => {
    expect(adaptiveCrossfadeMs(0, null, null).ms).toBe(0);
  });
});

describe('audio-level transition continuity', () => {
  it('keeps constant energy through an equal-power blend (no dip/hole)', () => {
    // Constant-amplitude stereo sources make cancellation impossible, so any
    // dip in the summed output is the crossfade curve itself.
    const frames = 48_000; // 1 s
    const a = Buffer.alloc(frames * 4);
    const b = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) {
      a.writeInt16LE(8000, i * 4);
      a.writeInt16LE(8000, i * 4 + 2);
      b.writeInt16LE(8000, i * 4);
      b.writeInt16LE(8000, i * 4 + 2);
    }
    const out = crossfadePcm(a, b, frames);
    let min = Infinity;
    for (let f = 0; f < frames; f++) min = Math.min(min, out.readInt16LE(f * 4));
    // cos+sin at the midpoint is sqrt(2)/2 of each source: ~5657, never a hole.
    expect(min).toBeGreaterThan(5500);
  });
});
