import { AudioPlayerStatus, NoSubscriberBehavior, createAudioPlayer } from '@discordjs/voice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceManager } from '../voice.js';

/**
 * The mix stream's DAVE output gate holds audio until the E2EE handshake can
 * encrypt it. That hold is silence by design, but the stall watchdog used to
 * see "PCM expected, nothing arrived" and trigger a recovery that re-issued the
 * track — which restarted the handshake and made the first play after a join
 * take even longer. While the gate is holding, the watchdog must stay quiet;
 * the gate's own overflow path is what recovers a genuinely stuck handshake.
 */
describe('VoiceManager stall watchdog vs the DAVE gate', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function armed(opts: { daveHolding: boolean }) {
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.connection = { state: { status: 'ready' } };
    raw.expectingPcm = true;
    raw.everGotPcm = true;
    raw.lastChunkAt = Date.now() - 60_000;
    raw.daveHolding = opts.daveHolding;
    const recover = vi.fn();
    v.setStallRecovery(recover);
    (v as unknown as { startWatchdog(): void }).startWatchdog();
    return { v, raw, recover };
  }

  it('does not warn or recover while the DAVE gate holds audio', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { recover } = armed({ daveHolding: true });

    vi.advanceTimersByTime(30_000);

    expect(recover).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([m]) => String(m).includes('no chunks received'))).toBe(false);
    warn.mockRestore();
  });

  it('warns and recovers once the gate has released and the feed is still dry', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { raw, recover } = armed({ daveHolding: false });

    vi.advanceTimersByTime(10_000);
    expect(warn.mock.calls.some(([m]) => String(m).includes('no chunks received'))).toBe(true);

    raw.daveHolding = false;
    vi.advanceTimersByTime(15_000);
    expect(recover).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('DAVE gate hold vs AudioPlayer liveness (real AudioPlayer)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the player Playing with silence during a multi-second hold and starts at LIVE audio on open', async () => {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.player = player;
    raw.daveEncryption = true;
    raw.daveConfirmedOff = false;

    let daveReady = false;
    raw.daveSessionState = () => ({ protocolVersion: 1, ready: daveReady });
    // Also stub recoverDaveHandshake in case a test runs past the hold timeout.
    (v as unknown as Record<string, unknown>).recoverDaveHandshake = () => {};

    const tapped: Buffer[] = [];
    v.setPcmTap((b: Buffer) => tapped.push(Buffer.from(b)));
    v.startStream();

    const feedNonZero = (val: number) => {
      const b = Buffer.alloc(3840);
      for (let i = 0; i < b.length; i += 2) b.writeInt16LE(val, i);
      v.feedPcm(b);
    };

    const nonzeroEnergy = (buf: Buffer): number => {
      let sum = 0;
      for (let i = 0; i + 1 < buf.length; i += 2) sum += Math.abs(buf.readInt16LE(i));
      return sum;
    };

    // Hold for 3 s while feeding 20 ms chunks continuously. With the old
    // buffering gate the player went Idle at ~100 ms (nothing reached the
    // encoder) and the backlog replayed seconds late when the gate opened.
    for (let t = 0; t < 3000; t += 20) {
      feedNonZero(1000);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(v.isRawFeedActive()).toBe(true);
    expect(player.state.status).toBe(AudioPlayerStatus.Playing);

    // Everything emitted during the hold was silence — nothing reached listeners
    // as music, and nothing queued up behind the gate.
    const heldTaps = tapped.splice(0);
    expect(heldTaps.length).toBeGreaterThan(0);
    expect(heldTaps.reduce((s, b) => s + nonzeroEnergy(b), 0)).toBe(0);

    // DAVE becomes ready: music must arrive right away with no multi-second backlog.
    daveReady = true;
    for (let t = 0; t < 300; t += 20) {
      feedNonZero(1000);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(player.state.status).toBe(AudioPlayerStatus.Playing);
    const openTaps = tapped.splice(0);
    expect(openTaps.reduce((s, b) => s + nonzeroEnergy(b), 0)).toBeGreaterThan(0);
    // 300 ms of live feed produced at most ~300 ms of audio, not the 3 s backlog.
    const openMs = openTaps.reduce((s, b) => s + b.length, 0) / 192;
    expect(openMs).toBeLessThan(600);

    v.stopStream();
  });
});
