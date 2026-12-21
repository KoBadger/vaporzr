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
