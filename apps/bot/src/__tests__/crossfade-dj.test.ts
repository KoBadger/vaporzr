import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import { rememberMeasuredFeatures } from '@vaporzr/core/featureStore';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

const mkTrack = (uri: string, source: TrackInfo['source'] = 'spotify'): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: uri,
  artists: ['Tester'],
  album: '',
  durationMs: 180_000,
  source,
});

describe('DJ crossfade enhancements (key clash, pre-render, local tempo)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup() {
    const queue = new QueueManager();
    queue.enqueueMany(
      [mkTrack('spotify:track:aaaaaaaaaaaaaaaaaaaa'), mkTrack('spotify:track:bbbbbbbbbbbbbbbbbbbb')],
      'tester',
    );
    const cur = queue.getCurrentTrack()!;
    queue.setState({
      playing: true,
      track: cur,
      positionMs: 177_000, // 3 s left of a 180 s track
      durationMs: 180_000,
      source: 'spotify',
    });
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      queueSfxPcm: vi.fn(),
      fadeOutResource: vi.fn(),
      decodeHeadPcm: vi.fn(async (_url: string, ms: number) => Buffer.alloc(Math.ceil(ms * 192), 0x11)),
      isPaused: () => false,
      isRawFeedActive: () => true,
      hasLiveStream: () => true,
      msSinceLastChunk: () => 50,
      isJoined: () => true,
      isConnectionReady: () => true,
      getPositionMs: () => 177_000,
    };
    const librespot = { isRunning: () => true };
    const controller = new PlaybackController(queue, () => {}, voice as unknown as AudioTransport, librespot as never);
    return { queue, voice, controller };
  }

  it('uses local measured tempo for YouTube tracks too and skips network when local is complete', async () => {
    const { controller } = setup();
    const uri = 'youtube:video:dj-local-tempo-test-1';
    rememberMeasuredFeatures(uri, { tempo: 132, key: 9, mode: 0, energy: 0.7 });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const internal = controller as unknown as {
      trackTempo(t: TrackInfo | undefined): Promise<number | null>;
      trackAudioMeta(
        t: TrackInfo | undefined,
      ): Promise<{ tempo: number | null; key: number | null; mode: number | null }>;
    };
    const t: TrackInfo = { ...mkTrack(uri, 'youtube'), addedBy: 'test', addedAt: Date.now() };
    expect(await internal.trackTempo(t)).toBe(132);
    const meta = await internal.trackAudioMeta(t);
    expect(meta.key).toBe(9);
    expect(meta.mode).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled(); // no network needed — measured locally
    vi.unstubAllGlobals();
  });

  it('does a short cut instead of blending when musical keys clash', async () => {
    const { queue, voice, controller } = setup();
    const cur = queue.getCurrentTrack()!;
    const next = queue.getSnapshot().tracks[1];
    // 8A (A minor) vs 11A (F# minor, key 6) -> distance 3 -> clash.
    rememberMeasuredFeatures(cur.uri, { tempo: 128, key: 9, mode: 0, energy: 0.7 });
    rememberMeasuredFeatures(next.uri, { tempo: 128, key: 6, mode: 0, energy: 0.7 });

    const internal = controller as unknown as {
      startCrossfade(outUri: string | null, n: TrackInfo, ms: number): Promise<void>;
      pendingXfadeSeekMs: number;
      pendingBridge: { uri: string; startMs: number } | null;
      preRenderTask: unknown;
      streamCache: Map<string, { streamUrl: string }>;
      streamCacheAt: Map<string, number>;
    };
    internal.preRenderTask = null;
    // Give the next track a decodable stream so ONLY the key clash prevents a blend.
    internal.streamCache.set(next.uri, { streamUrl: 'https://example.com/clash-head.m4a' });
    internal.streamCacheAt.set(next.uri, Date.now());
    await internal.startCrossfade(cur.uri, next, 3000);

    expect(voice.queueSfxPcm).not.toHaveBeenCalled();
    // No ready pre-render, so the quick cut decodes the bridge head live rather
    // than fading into librespot's load silence (player Idle at the start).
    expect(voice.decodeHeadPcm).toHaveBeenCalledTimes(1);
    expect(internal.pendingBridge?.uri).toBe(next.uri);
    expect(internal.pendingBridge?.startMs).toBe(0);
    expect(internal.pendingXfadeSeekMs).toBe(0);
    // The quick cut lands near track end (delay before fade starts, then <=900ms fade).
    vi.advanceTimersByTime(5000);
    expect(voice.fadeOutResource).toHaveBeenCalledWith(expect.any(Number), expect.any(Function));
    const ms = (voice.fadeOutResource as unknown as { mock: { calls: number[][] } }).mock.calls.at(-1)![0];
    expect(ms).toBeLessThanOrEqual(900);
  });

  it('still blends when one key is unknown and uses the pre-rendered head without re-decoding', async () => {
    const { queue, voice, controller } = setup();
    const cur = queue.getCurrentTrack()!;
    const next = queue.getSnapshot().tracks[1];
    rememberMeasuredFeatures(cur.uri, { tempo: 125, key: 9, mode: 0, energy: 0.7 });
    rememberMeasuredFeatures(next.uri, { tempo: 125, energy: 0.7 }); // key unknown

    const internal = controller as unknown as {
      preRenderGen: number;
      preRenderedHead: unknown;
      preRenderTask: { uri: string; xfadeMs: number; promise: Promise<void> } | null;
      startCrossfade(outUri: string | null, n: TrackInfo, ms: number): Promise<void>;
      pendingXfadeSeekMs: number;
      streamCache: Map<string, { streamUrl: string }>;
      streamCacheAt: Map<string, number>;
      prerenderHead(o: string, n: TrackInfo, ms: number, gen: number): Promise<void>;
      nextIsStill(o: string | null, n: TrackInfo): boolean;
    };
    // Stub nextIsStill via real queue state (cur is current and next follows it).
    vi.spyOn(internal, 'nextIsStill').mockReturnValue(true);
    internal.streamCache.set(next.uri, { streamUrl: 'https://example.com/head.m4a' });
    internal.streamCacheAt.set(next.uri, Date.now());

    await internal.prerenderHead(cur.uri, next, 3000, internal.preRenderGen);
    expect(internal.preRenderedHead).not.toBeNull();
    expect(voice.decodeHeadPcm).toHaveBeenCalledTimes(1);

    await internal.startCrossfade(cur.uri, next, 3000);
    expect(voice.decodeHeadPcm).toHaveBeenCalledTimes(1); // no re-decode!
    expect(voice.queueSfxPcm).toHaveBeenCalledTimes(1);
    expect(internal.pendingXfadeSeekMs).toBeGreaterThan(0);
  });
});
