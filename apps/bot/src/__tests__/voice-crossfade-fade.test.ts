import { describe, expect, it } from 'vitest';
import { VoiceManager } from '../voice.js';

describe('crossfade overlay music fade', () => {
  it('fades outgoing music to silence across the overlay with an equal-power ramp', () => {
    const v = new VoiceManager() as unknown as {
      mixSfx(chunk: Buffer): Buffer;
      sfxBuffer: Buffer | null;
      sfxFadeOutFrames: number;
      sfxFadeOutDone: number;
    };
    const frames = 4; // 4 stereo frames = 16 bytes
    const music = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) {
      music.writeInt16LE(10000, i * 4);
      music.writeInt16LE(10000, i * 4 + 2);
    }
    v.sfxBuffer = Buffer.alloc(frames * 4); // silent overlay spanning the fade
    v.sfxFadeOutFrames = frames;
    v.sfxFadeOutDone = 0;

    const out = v.mixSfx(music);
    const left = (f: number): number => out.readInt16LE(f * 4);
    expect(left(0)).toBe(10000);
    expect(left(1)).toBe(Math.round(10000 * Math.cos(Math.PI / 6)));
    expect(left(2)).toBe(Math.round(10000 * Math.cos(Math.PI / 3)));
    expect(left(3)).toBe(0);
    expect(v.sfxBuffer).toBeNull();
    expect(v.sfxFadeOutFrames).toBe(0);
  });

  it('holds the outgoing music at zero after the fade-out overlay ends until released', () => {
    const v = new VoiceManager() as unknown as {
      mixSfx(chunk: Buffer): Buffer;
      clearSfxOverlay(): void;
      sfxBuffer: Buffer | null;
      sfxFadeOutFrames: number;
      sfxFadeOutDone: number;
      sfxFadeHeld: boolean;
    };
    const music = Buffer.alloc(16, 0);
    for (let i = 0; i < 4; i++) music.writeInt16LE(10000, i * 4);
    v.sfxBuffer = Buffer.alloc(16); // silent overlay spanning the fade
    v.sfxFadeOutFrames = 4;
    v.sfxFadeOutDone = 0;
    v.sfxFadeHeld = false;

    const first = v.mixSfx(music);
    expect(first.readInt16LE(12)).toBe(0);
    expect(v.sfxBuffer).toBeNull();
    expect(v.sfxFadeHeld).toBe(true);

    // The next outgoing chunk must stay silent (this was the "previous song
    // comes back for a moment" bug), until the next stream/overlay clears it.
    const held = v.mixSfx(music);
    expect(held.equals(Buffer.alloc(music.length))).toBe(true);
    v.clearSfxOverlay();
    const released = v.mixSfx(music);
    expect(released.equals(music)).toBe(true);
  });

  it('leaves music untouched when no fade was armed', () => {
    const v = new VoiceManager() as unknown as {
      mixSfx(chunk: Buffer): Buffer;
      sfxBuffer: Buffer | null;
      sfxFadeOutFrames: number;
      sfxFadeOutDone: number;
    };
    const music = Buffer.alloc(16, 0);
    music.writeInt16LE(12345, 0);
    v.sfxBuffer = Buffer.alloc(16); // silent overlay, no fade (e.g. soundboard SFX)
    v.sfxFadeOutFrames = 0;
    v.sfxFadeOutDone = 0;

    const out = v.mixSfx(music);
    expect(out.readInt16LE(0)).toBe(12345);
  });
});
