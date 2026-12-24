import { describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { Bridge } from '../bridge.js';
import { evaluateTripwires } from '../tripwires.js';

describe('evaluateTripwires', () => {
  const base = () => ({
    ffmpeg: {
      live: { active: 2, queued: 0, maxConcurrent: 8 },
      transcode: { queued: 0, maxConcurrent: 3 },
    },
    dave: { overflows: 0, lastOverflowAt: null as number | null },
    now: 1_000_000_000_000,
  });

  it('is clear on a healthy snapshot (even with past DAVE overflows)', () => {
    const input = base();
    input.dave = { overflows: 3, lastOverflowAt: input.now - 45 * 60_000 };
    expect(evaluateTripwires(input)).toEqual([]);
  });

  it('flags a saturated live pool and queued spawns', () => {
    const input = base();
    input.ffmpeg.live = { active: 8, queued: 2, maxConcurrent: 8 };
    expect(evaluateTripwires(input).some((a) => a.includes('pool saturated'))).toBe(true);
  });

  it('flags queued-only pool contention and transcode backlog', () => {
    const input = base();
    input.ffmpeg.live.queued = 1;
    input.ffmpeg.transcode.queued = 8;
    const a = evaluateTripwires(input);
    expect(a.length).toBe(2);
  });

  it('flags a DAVE overflow within the last 30 minutes, not older ones', () => {
    const input = base();
    input.dave = { overflows: 1, lastOverflowAt: input.now - 29 * 60_000 };
    expect(evaluateTripwires(input).some((a) => a.includes('DAVE'))).toBe(true);
  });
});

describe('Bridge crossfade command applies live (not just persisted)', () => {
  it('sets playback crossfade and voice tail fade immediately when panel sends crossfade', () => {
    const b = Object.create(Bridge.prototype) as Bridge;
    const r = b as unknown as Record<string, unknown>;
    const playback = { setCrossfade: vi.fn() };
    const voice = { setFadeOut: vi.fn() };
    const session = { guildId: 'g1', playback, voice };
    r.sessionFor = () => session;
    r.notice = () => {};
    r.panels = [];
    r.clientOf = () => ({ guildId: 'g1' });
    r.sendSnapshot = () => {};

    (b as unknown as { handlePanelCommand(s: WebSocket, m: unknown, g?: string): void }).handlePanelCommand(
      {} as WebSocket,
      { type: 'cmd', command: 'crossfade', ms: 6000 },
      'g1',
    );

    expect(playback.setCrossfade).toHaveBeenCalledWith(6000);
    expect(voice.setFadeOut).toHaveBeenCalledWith(6);
  });

  it('routes mixJump to the registered handler', async () => {
    const b = Object.create(Bridge.prototype) as Bridge;
    const r = b as unknown as Record<string, unknown>;
    r.sessionFor = () => ({ guildId: 'g1', playback: {}, voice: {} });
    const notice = vi.fn();
    r.notice = notice;
    const onMixJump = vi.fn(async () => 'Jumped to Peak');
    r.onMixJump = onMixJump;

    await new Promise<void>((resolve) => {
      (b as unknown as { handlePanelCommand(s: WebSocket, m: unknown, g?: string): void }).handlePanelCommand(
        {} as WebSocket,
        { type: 'cmd', command: 'mixJump', mixValue: 'c:2' },
        'g1',
      );
      setTimeout(resolve, 10);
    });

    expect(onMixJump).toHaveBeenCalledWith('g1', 'c:2');
    expect(notice).toHaveBeenCalledWith('info', 'Jumped to Peak');
  });
});
