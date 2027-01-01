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

  it('resync resets position/pending skip and arms a frame-aligned backlog discard', () => {
    const manager = new GoLibrespotManager();
    const internal = manager as unknown as { fastForwardBytes: number; resyncDiscardBytes: number };

    manager.setPositionMs(5000);
    manager.fastForwardPcm?.(100);
    manager.resyncPcmStream?.();

    expect(manager.getPositionMs()).toBe(0);
    expect(internal.fastForwardBytes).toBe(0);
    // 2 s of 44.1 kHz stereo s16, rounded down to a whole frame multiple.
    expect(internal.resyncDiscardBytes).toBe(2 * 44_100 * 4);
  });
});
