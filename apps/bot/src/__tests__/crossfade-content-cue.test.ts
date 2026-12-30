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

/**
 * A native Spotify blend used to be queued as a transport SFX overlay on a wall
 * timer. When librespot's PCM frontier was behind metadata, that either started
 * the blend early or (while the feed looked momentarily dry) appended raw PCM to
 * the stream. These tests pin the content-frame path and its EOF drain.
 */
describe('native Spotify crossfade content cue', () => {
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
    queue.setState({ playing: true, track: cur, positionMs: 177_000, durationMs: 180_000, source: 'spotify' });

    const fed: Buffer[] = [];
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      queueSfxPcm: vi.fn(),
      feedPcm: vi.fn((data: Buffer) => {
        fed.push(data);
        return true;
      }),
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
    const internal = controller as unknown as {
      startCrossfade(outUri: string | null, n: TrackInfo, ms: number): Promise<void>;
      feedOutgoingPcm(data: Buffer): boolean;
      beginNativeContent(uri: string, positionMs: number): void;
      contentCue: {
        uri: string;
        endFrame: number;
        overlayStartFrame: number;
        overlay: Buffer;
        ended: boolean;
      } | null;
      trackContentUri: string | null;
      trackContentFrame: number;
      lastSpotifyPcmAt: number;
      preRenderedHead: unknown;
      pendingXfadeSeekMs: number;
    };
    return { queue, voice, controller, internal, fed };
  }

  it('anchors a native blend to outgoing PCM instead of dumping it as SFX PCM', async () => {
    const { queue, voice, internal } = setup();
    const cur = queue.getCurrentTrack()!;
    const next = queue.getSnapshot().tracks[1];
    rememberMeasuredFeatures(cur.uri, { tempo: 128, key: 9, mode: 0, energy: 0.7 });
    rememberMeasuredFeatures(next.uri, { tempo: 128, key: 9, mode: 0, energy: 0.7 });

    internal.preRenderedHead = {
      uri: next.uri,
      xfadeMs: 3000,
      bridgeMs: 12000,
      ratio: 1,
      outTempo: null,
      pcm: Buffer.alloc(15000 * 192, 0x22),
    };
    internal.beginNativeContent(cur.uri, 177_000);
    await internal.startCrossfade(cur.uri, next, 3000);
    await vi.advanceTimersByTimeAsync(0);

    expect(voice.queueSfxPcm).not.toHaveBeenCalled();
    const cue = internal.contentCue;
    expect(cue?.uri).toBe(cur.uri);
    expect(cue?.overlayStartFrame).toBe(177_000 * 48);
    expect(cue?.endFrame).toBe(180_000 * 48);

    // Outgoing PCM arriving exactly at the blend start gets the overlay summed
    // in the same writer (not appended after it).
    const music = Buffer.alloc(20 * 192, 0x10);
    internal.feedOutgoingPcm(music);
    expect(voice.feedPcm).toHaveBeenCalledTimes(1);
    const mixed = (voice.feedPcm as ReturnType<typeof vi.fn>).mock.calls[0][0] as Buffer;
    expect(mixed.length).toBe(music.length);
    // 0x10 alone would stay 0x1010; the overlay's mid-window sample raises it.
    const midFrame = 400;
    expect(mixed.readInt16LE(midFrame * 4)).toBeGreaterThan(music.readInt16LE(midFrame * 4));
  });

  it('drains the rest of the blend over silence at EOF and hands off at the cue end', async () => {
    const { queue, voice, internal } = setup();
    const cur = queue.getCurrentTrack()!;
    const next = queue.getSnapshot().tracks[1];
    rememberMeasuredFeatures(cur.uri, { tempo: 128, key: 9, mode: 0, energy: 0.7 });
    rememberMeasuredFeatures(next.uri, { tempo: 128, key: 9, mode: 0, energy: 0.7 });
    const play = vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);

    internal.preRenderedHead = {
      uri: next.uri,
      xfadeMs: 3000,
      bridgeMs: 12000,
      ratio: 1,
      outTempo: null,
      pcm: Buffer.alloc(15000 * 192, 0x22),
    };
    internal.beginNativeContent(cur.uri, 177_000);
    await internal.startCrossfade(cur.uri, next, 3000);
    await vi.advanceTimersByTimeAsync(0);

    // The device reached EOF immediately; the cue is still waiting at its start.
    internal.lastSpotifyPcmAt = 0;
    await vi.advanceTimersByTimeAsync(4_500);

    // The drain fed the full 3s overlay in 20ms silence slices, then advanced.
    expect((voice.feedPcm as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(100);
    expect(internal.contentCue).toBeNull();
    expect(queue.getSnapshot().currentIndex).toBe(1);
    expect(play).toHaveBeenCalled();
    play.mockRestore();
  });
});
