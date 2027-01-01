import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoLibrespotManager } from '../golibrespot.js';

describe('GoLibrespotManager crossfade handoff', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('passes the crossfade start position atomically to /player/play', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const manager = new GoLibrespotManager();

    expect(await manager.playUri('spotify:track:next', { positionMs: 8000 })).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/player\/play$/);
    expect(JSON.parse(String(init.body))).toEqual({ uri: 'spotify:track:next', position: 8000 });
  });

  it('omits position for a normal start', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const manager = new GoLibrespotManager();

    await manager.playUri('spotify:track:first');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ uri: 'spotify:track:first' });
  });

  it('queues a frame-aligned PCM fast-forward and cancels it on zero/restart', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const manager = new GoLibrespotManager();
    const internal = manager as unknown as { fastForwardBytes: number };

    manager.fastForwardPcm?.(100);
    expect(internal.fastForwardBytes).toBe(17_640);
    manager.fastForwardPcm?.(0);
    expect(internal.fastForwardBytes).toBe(0);

    manager.fastForwardPcm?.(100);
    await manager.playUri('spotify:track:next');
    // A new track must never inherit a pending skip from the previous one.
    expect(internal.fastForwardBytes).toBe(0);
  });

  it('resync resets position/pending skip and arms a bounded backlog discard', () => {
    const manager = new GoLibrespotManager();
    const internal = manager as unknown as {
      fastForwardBytes: number;
      resyncDiscardBytes: number;
      resyncDiscardUntil: number;
    };

    manager.setPositionMs(5000);
    manager.fastForwardPcm?.(100);
    const before = Date.now();
    manager.resyncPcmStream?.();

    expect(manager.getPositionMs()).toBe(0);
    expect(internal.fastForwardBytes).toBe(0);
    // Bounded to one pipe buffer of previous-stream backlog — an unbounded
    // discard would eat the incoming track's intro on a fast switch.
    expect(internal.resyncDiscardBytes).toBe(64 * 1024);
    expect(internal.resyncDiscardBytes % 4).toBe(0);
    // Discard window is short (the reader cancels any remainder past it);
    // there is deliberately no aligner reset / stream-start watch — a
    // gap-triggered reset false-fired on writer cadence in prod and
    // byte-shifted tracks into white noise (2027-01-01).
    expect(internal.resyncDiscardUntil).toBeGreaterThanOrEqual(before + 400);
    expect(internal.resyncDiscardUntil).toBeLessThanOrEqual(Date.now() + 600);
  });
});
