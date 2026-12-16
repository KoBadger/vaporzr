import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

/**
 * A Spotify track can report "playing" — with the position climbing, because
 * librespot derives it from the PCM bytes it decoded — while nothing reaches the
 * mix stream. The stall watchdog only watches while `expectingPcm` is armed; when
 * that flag goes missing the room went silent for minutes until someone skipped.
 * The feed supervisor samples the transport itself and repairs the pipeline.
 */

const mediaTrack = (uri: string, source: TrackInfo['source'] = 'spotify'): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: uri.toUpperCase(),
  artists: ['tester'],
  album: '',
  durationMs: 180_000,
  source,
});

/** A resampler child with the stdio surface playback actually touches. */
function fakeResampler() {
  const ff = new EventEmitter() as EventEmitter & { stdin: unknown; stdout: unknown; kill: () => void };
  const stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    end: vi.fn(),
    destroyed: false,
    writable: true,
  });
  const stdout = Object.assign(new EventEmitter(), {
    pause: vi.fn(),
    resume: vi.fn(),
    isPaused: vi.fn(() => false),
    destroyed: false,
  });
  ff.stdin = stdin;
  ff.stdout = stdout;
  ff.kill = vi.fn();
  return { ff, stdin, stdout };
}

describe('Spotify feed supervisor', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-feed-supervisor-'));
    config.dataDir = tmpDir;
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function build(opts: {
    source?: TrackInfo['source'];
    chunkAgeMs?: number | null;
    live?: boolean;
    playerLive?: boolean;
    paused?: boolean;
    deckEngaged?: boolean;
    fadedOut?: boolean;
  }) {
    const queue = new QueueManager();
    queue.enqueueMany([mediaTrack('a', opts.source ?? 'spotify'), mediaTrack('b')], 'tester');
    const current = queue.getCurrentTrack()!;
    queue.setState({
      playing: true,
      track: current,
      positionMs: 30_000,
      durationMs: 180_000,
      source: opts.source ?? 'spotify',
    });

    const orphan: { cb: (() => void) | null } = { cb: null };
    const fade: { cb: (() => void) | null } = { cb: null };
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      setOnFeedOrphaned: (cb: (() => void) | null) => {
        orphan.cb = cb;
      },
      fadeOutResource: (_ms: number, cb?: () => void) => {
        fade.cb = cb ?? null;
      },
      setVolume: vi.fn(),
      wasFadedOut: () => opts.fadedOut ?? false,
      fadeInResource: vi.fn(),
      expectFirstChunkSoon: vi.fn(),
      startStream: vi.fn(),
      resume: vi.fn(),
      stopStream: vi.fn(),
      feedPcm: () => true,
      cancelIdleLeave: () => {},
      getPositionMs: () => 30_000,
      isStalled: () => false,
      isJoined: () => true,
      isConnectionReady: () => true,
      isRawFeedActive: () => opts.live ?? true,
      hasLiveStream: () => opts.live ?? true,
      isPlayerLive: () => opts.playerLive ?? true,
      msSinceLastChunk: () => opts.chunkAgeMs ?? null,
      isPaused: () => opts.paused ?? false,
      isDeckEngaged: () => opts.deckEngaged ?? false,
    } as unknown as AudioTransport;

    const librespot = {
      setPcmHandler: vi.fn(),
      hasPcmHandler: vi.fn(() => false),
      resumeSocket: vi.fn(),
      pauseSocket: vi.fn(),
      getPositionMs: () => 30_000,
      getPcmBytes: () => 0,
      setVolume: vi.fn(async () => {}),
    } as unknown as SpotifyBackend;

    const controller = new PlaybackController(queue, () => {}, voice, librespot);
    const { ff } = fakeResampler();
    (controller as unknown as { resampler: unknown }).resampler = ff;
    return { controller, queue, voice, librespot, ff, orphan, fade };
  }

  const tick = (): void => {
    vi.advanceTimersByTime(5000);
  };

  it('re-attaches the PCM handler when a live feed goes dry', () => {
    const { librespot, voice } = build({ chunkAgeMs: 60_000 });

    // Dry reading, then the confirm window, then the repair.
    tick();
    tick();
    expect(librespot.setPcmHandler).not.toHaveBeenCalled();
    tick();

    expect(librespot.setPcmHandler).toHaveBeenCalledTimes(1);
    expect(voice.expectFirstChunkSoon).toHaveBeenCalled();
  });

  it('repairs a feed whose mix stream was torn down under a playing track', () => {
    const { librespot, voice, ff } = build({ live: false, chunkAgeMs: null });

    tick();
    tick();
    tick();

    // attempt 1 on a missing stream rebuilds the transport stream.
    expect(voice.startStream).toHaveBeenCalled();
    expect(librespot.setPcmHandler).toHaveBeenCalled();
    expect((ff as EventEmitter & { stdin: { write: unknown } }).stdin.write).not.toHaveBeenCalled();
  });

  it('leaves a healthy feed alone', () => {
    const { librespot, voice } = build({ chunkAgeMs: 1500 });

    for (let i = 0; i < 6; i++) tick();

    expect(librespot.setPcmHandler).not.toHaveBeenCalled();
    expect(voice.expectFirstChunkSoon).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('does not touch a non-Spotify track that is quiet between songs', () => {
    const { librespot } = build({ source: 'local', chunkAgeMs: 60_000 });

    for (let i = 0; i < 6; i++) tick();

    expect(librespot.setPcmHandler).not.toHaveBeenCalled();
  });

  it('respects a user pause and a deck-owned sink', () => {
    const paused = build({ chunkAgeMs: 60_000, paused: true });
    const decked = build({ chunkAgeMs: 60_000, deckEngaged: true });

    for (let i = 0; i < 6; i++) {
      tick();
    }

    expect(paused.librespot.setPcmHandler).not.toHaveBeenCalled();
    expect(decked.librespot.setPcmHandler).not.toHaveBeenCalled();
  });

  it('re-issues the track when a rebuilt pipeline is still silent', () => {
    const { controller, queue } = build({ chunkAgeMs: 60_000 });
    const play = vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);
    const track = queue.getState().track!;

    const internal = controller as unknown as {
      feedRepairs: number;
      repairSpotifyFeed(track: TrackInfo, live: boolean, age: number | null): void;
    };
    internal.feedRepairs = 3;
    internal.repairSpotifyFeed(track, true, 60_000);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('rebuilds a live-looking stream whose player went idle', () => {
    const { voice } = build({ chunkAgeMs: null, live: true, playerLive: false });

    tick();
    tick();
    tick();

    // The stream accepts PCM, but the player behind it is Idle: resuming would
    // keep the room silent, so the repair rebuilds instead.
    expect(voice.startStream).toHaveBeenCalled();
    expect(voice.resume).not.toHaveBeenCalled();
  });

  it('rebuilds the feed as soon as the orphaned-PCM signal fires', () => {
    const { controller, voice, orphan } = build({ live: false });

    (controller as unknown as { startSpotifyFeed(): void }).startSpotifyFeed();
    expect(voice.startStream).toHaveBeenCalledTimes(1);
    expect(orphan.cb).toBeTypeOf('function');

    vi.mocked(voice.startStream).mockClear();
    orphan.cb?.();

    // No 15s supervisor wait: the feed is rebuilt on the spot.
    expect(voice.startStream).toHaveBeenCalledTimes(1);
  });

  it('hands off as soon as the Spotify tail fade is inaudible', async () => {
    const { controller, queue, fade } = build({});
    const play = vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);
    const nextTrack = queue.getSnapshot().tracks[1];

    await (
      controller as unknown as { startCrossfade(a: string | null, b: TrackInfo, ms: number): Promise<void> }
    ).startCrossfade(queue.getCurrentTrack()!.uri, nextTrack, 3000);

    expect(fade.cb).toBeTypeOf('function');
    fade.cb?.();

    // The tail is silent at that point, so the next track starts right away
    // instead of waiting for the end timer.
    expect(queue.getSnapshot().currentIndex).toBe(1);
    expect(play).toHaveBeenCalled();
    play.mockRestore();
  });

  it('does not hand off when the fade finishes while paused', async () => {
    const { controller, queue, fade } = build({ paused: true });
    const nextTrack = queue.getSnapshot().tracks[1];

    await (
      controller as unknown as { startCrossfade(a: string | null, b: TrackInfo, ms: number): Promise<void> }
    ).startCrossfade(queue.getCurrentTrack()!.uri, nextTrack, 3000);
    fade.cb?.();

    expect(queue.getSnapshot().currentIndex).toBe(0);
  });

  it('re-asserts the queue volume when a Spotify start resumes the shared stream', () => {
    const { controller, queue, voice } = build({ live: true });

    (controller as unknown as { startSpotifyFeed(): void }).startSpotifyFeed();

    expect(voice.resume).toHaveBeenCalled();
    // A sequential fade left the resource at zero; resuming alone would stay muted.
    expect(vi.mocked(voice.setVolume)).toHaveBeenCalledWith(queue.getState().volume);
    expect(voice.fadeInResource).not.toHaveBeenCalled();
  });

  it('eases the next track in when a fade-out just completed', () => {
    const { controller, voice } = build({ live: true, fadedOut: true });

    (controller as unknown as { startSpotifyFeed(): void }).startSpotifyFeed();

    expect(voice.fadeInResource).toHaveBeenCalledWith(400);
    expect(voice.setVolume).not.toHaveBeenCalled();
  });

  it('warms the next three tracks and never more', () => {
    const { controller, queue } = build({});
    queue.enqueueMany([mediaTrack('c'), mediaTrack('d'), mediaTrack('e')], 'tester');
    const warm = vi.spyOn(controller, 'prefetchStream').mockImplementation(() => {});

    (controller as unknown as { warmCacheAround(index: number): void }).warmCacheAround(0);

    expect(warm.mock.calls.map((c) => (c[0] as TrackInfo).uri)).toEqual(['b', 'c', 'd']);
  });

  it('stops watching once the queue is cleared', () => {
    const { controller, librespot } = build({ chunkAgeMs: 60_000 });

    controller.stopAll();
    // stopAll clears the handler itself; the supervisor must not add more work.
    const callsAfterStop = vi.mocked(librespot.setPcmHandler).mock.calls.length;
    for (let i = 0; i < 6; i++) tick();

    expect((controller as unknown as { feedSupervisor: unknown }).feedSupervisor).toBeNull();
    expect(vi.mocked(librespot.setPcmHandler).mock.calls.length).toBe(callsAfterStop);
  });
});
