import { describe, expect, it } from 'vitest';
import { VoiceManager } from '../voice.js';

describe('VoiceManager.setExpectingPcm re-arming', () => {
  it('a redundant setExpectingPcm(true) does not wipe everGotPcm or lastChunkAt', () => {
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.stream = { writable: true, writableEnded: false, destroyed: false, write: () => true };
    raw.paused = false;
    v.setExpectingPcm(true);
    v.feedPcm(Buffer.alloc(1920));
    expect(raw.everGotPcm).toBe(true);
    const lastChunkAt = raw.lastChunkAt as number;
    raw.stallWarnings = 1;

    // startSpotifyFeed re-arms on every rebuild while feed is still armed:
    // it must not make a dead feed look brand new again.
    v.setExpectingPcm(true);
    expect(raw.everGotPcm).toBe(true);
    expect(raw.lastChunkAt).toBe(lastChunkAt);
    expect(raw.stallWarnings).toBe(1);

    // A genuine disarm/re-arm is a fresh feed and resets the flag.
    v.setExpectingPcm(false);
    v.setExpectingPcm(true);
    expect(raw.everGotPcm).toBe(false);
  });
});
