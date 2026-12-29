import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import { trackResampler } from '@vaporzr/core/resamplerRegistry';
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
    const refused: { cb: ((detail: string, name?: string) => void) | null } = { cb: null };
    const fade: { cb: (() => void) | null; ms: number } = { cb: null, ms: 0 };
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: (cb: (detail: string, name?: string) => void) => {
        refused.cb = cb;
      },
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      setAudioFx: () => {},
      setStreamOffset: () => {},
      setDeckEngaged: vi.fn(),
      setOnFeedOrphaned: (cb: (() => void) | null) => {
        orphan.cb = cb;
      },
      fadeOutResource: (ms: number, cb?: () => void) => {
        fade.cb = cb ?? null;
        fade.ms = ms;
      },
      setVolume: vi.fn(),
      wasFadedOut: () => opts.fadedOut ?? false,
      fadeInResource: vi.fn(),
      expectFirstChunkSoon: vi.fn(),
      startStream: vi.fn(),
      resume: vi.fn(),
      stopStream: vi.fn(),
      feedPcm: vi.fn(() => true),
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
      seekMs: vi.fn(async () => {}),
      getPositionMs: () => 30_000,
      getPcmBytes: () => 0,
      setPositionMs: vi.fn(),
      resetPosition: vi.fn(),
      setVolume: vi.fn(async () => {}),
    } as unknown as SpotifyBackend;

    const controller = new PlaybackController(queue, () => {}, voice, librespot);
    const { ff } = fakeResampler();
    (controller as unknown as { resampler: unknown }).resampler = ff;
    return { controller, queue, voice, librespot, ff, orphan, refused, fade };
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

  it('drops a cached YouTube stream URL when the media server refuses it', () => {
    const { controller, queue, refused } = build({});
    const uri = queue.getCurrentTrack()!.uri;
    const internal = controller as unknown as {
      cacheSet(uri: string, video: unknown): void;
      freshCachedVideo(uri: string): unknown;
    };
    internal.cacheSet(uri, {
      videoId: 'abc',
      uri,
      streamUrl: 'https://rr3---sn.example/googlevideo?ip=1.2.3.4',
      durationMs: 180_000,
      name: 'A',
      artists: ['tester'],
      source: 'youtube',
    });
    expect(internal.freshCachedVideo(uri)).toBeDefined();

    refused.cb?.('HTTP 403', 'A');

    expect(internal.freshCachedVideo(uri)).toBeUndefined();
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
    // Orphan rebuild is for a torn-down stream while Spotify PCM is flowing;
    // a dead source that produced nothing for >5 s goes through stall recovery.
    (controller as unknown as { lastSpotifyPcmAt: number }).lastSpotifyPcmAt = Date.now();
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

  it('clears a stale deck flag when queue playback starts or resumes', async () => {
    const { controller, voice } = build({ deckEngaged: true });
    const internal = controller as unknown as {
      resolveSpotifyDevice(): Promise<null>;
      playYoutubeFallback(): Promise<void>;
    };
    internal.resolveSpotifyDevice = vi.fn(async () => null);
    internal.playYoutubeFallback = vi.fn(async () => {});

    const setDeckEngaged = voice.setDeckEngaged as unknown as ReturnType<typeof vi.fn>;
    await controller.play();
    expect(setDeckEngaged).toHaveBeenCalledWith(false);

    setDeckEngaged.mockClear();
    (controller as unknown as { play(): Promise<void> }).play = vi.fn(async () => {});
    await controller.resume();
    expect(setDeckEngaged).toHaveBeenCalledWith(false);
  });

  it('keeps the Spotify sequential fade short instead of a full-length dip to silence', async () => {
    const { controller, queue, fade } = build({});
    const nextTrack = queue.getSnapshot().tracks[1];

    await (
      controller as unknown as { startCrossfade(a: string | null, b: TrackInfo, ms: number): Promise<void> }
    ).startCrossfade(queue.getCurrentTrack()!.uri, nextTrack, 3000);

    // The blend was armed far from the end (position 30s of 180s), so the
    // short fade starts now — at 350ms, not the full 3s window.
    expect(fade.ms).toBe(350);
    expect(fade.cb).toBeTypeOf('function');
  });

  it('times the short Spotify fade to land at the end of the outgoing track', async () => {
    const { controller, queue, fade } = build({});
    queue.setState({ positionMs: 177_500 }); // 2.5s left of the 180s track
    const nextTrack = queue.getSnapshot().tracks[1];

    await (
      controller as unknown as { startCrossfade(a: string | null, b: TrackInfo, ms: number): Promise<void> }
    ).startCrossfade(queue.getCurrentTrack()!.uri, nextTrack, 2500);

    // Nothing fades yet: the outgoing tail stays at full level until the
    // last 350ms, so the room does not hear the song die 2.5s early.
    expect(fade.cb).toBeNull();
    vi.advanceTimersByTime(2200);
    expect(fade.ms).toBe(350);
    expect(fade.cb).toBeTypeOf('function');
  });

  it('seeks a blended Spotify track past the overlay head, and only then', () => {
    const { controller, librespot } = build({});
    const internal = controller as unknown as { seekAfterCrossfade(ms: number): void };

    const seekMs = librespot.seekMs as unknown as ReturnType<typeof vi.fn>;
    internal.seekAfterCrossfade(2500);
    expect(seekMs).toHaveBeenCalledWith(2500);

    seekMs.mockClear();
    internal.seekAfterCrossfade(0);
    expect(seekMs).not.toHaveBeenCalled();
  });

  it('re-arms the feed when the bound resampler exits', () => {
    const { controller, librespot, ff } = build({});
    const internal = controller as unknown as {
      attachSpotifyPcm(child: unknown): void;
      startSpotifyFeed(): void;
      tryClaimLibrespot(): boolean;
    };
    expect(internal.tryClaimLibrespot()).toBe(true);
    internal.attachSpotifyPcm(ff);
    const handler = librespot.setPcmHandler as unknown as ReturnType<typeof vi.fn>;
    expect(handler).toHaveBeenCalledTimes(1);
    const rearm = vi.spyOn(internal, 'startSpotifyFeed').mockImplementation(() => {});

    // ffmpeg died (an fx change, a bad pipe, a killed child): the handler
    // installed on librespot belongs to a dead process and would swallow
    // every later chunk while the position keeps climbing.
    (ff as EventEmitter).emit('exit', 1, null);

    // The handler must be replaced (never left on the dead child), but it stays
    // a function so FIFO frames are swallowed in alignment while the
    // replacement spawns — a null handler dropped odd byte counts and turned
    // the reassembled stream into white noise.
    expect(handler).toHaveBeenLastCalledWith(expect.any(Function));
    vi.advanceTimersByTime(0);
    expect(rearm).toHaveBeenCalled();
  });

  it('keeps FIFO frames aligned across a resampler swap', () => {
    const { controller, librespot, ff } = build({});
    const internal = controller as unknown as {
      attachSpotifyPcm(child: unknown): void;
      tryClaimLibrespot(): boolean;
    };
    expect(internal.tryClaimLibrespot()).toBe(true);
    internal.attachSpotifyPcm(ff);
    const handler = librespot.setPcmHandler as unknown as ReturnType<typeof vi.fn>;

    (ff as EventEmitter).emit('exit', 1, null);
    // The exit handler installed a drain function; feed it a chunk that is not
    // a multiple of 4 bytes (one stereo frame = 4 bytes).
    const drain = handler.mock.calls.at(-1)![0] as (data: Buffer) => boolean;
    drain(Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55]));

    const { ff: next, stdin: nextIn } = fakeResampler();
    (controller as unknown as { resampler: unknown }).resampler = next;
    internal.attachSpotifyPcm(next);
    const writer = handler.mock.calls.at(-1)![0] as (data: Buffer) => boolean;
    writer(Buffer.from([0x66, 0x77, 0x88]));

    // The carried byte is prepended to the next chunk, so ffmpeg gets a whole
    // frame on the correct boundary instead of a shifted stream.
    const write = nextIn.write as unknown as ReturnType<typeof vi.fn>;
    const sent = write.mock.calls[0]?.[0] as Buffer;
    expect(Buffer.from(sent)).toEqual(Buffer.from([0x55, 0x66, 0x77, 0x88]));
  });

  it('drops PCM for a stale resampler instead of feeding it or reclaiming librespot', () => {
    const { controller, librespot, ff } = build({});
    const { ff: current } = fakeResampler();
    // The tracked resampler is a DIFFERENT live child; `ff` is the leftover.
    (controller as unknown as { resampler: unknown }).resampler = current;
    const internal = controller as unknown as {
      attachSpotifyPcm(child: unknown): void;
      startSpotifyFeed(): void;
    };
    const rearm = vi.spyOn(internal, 'startSpotifyFeed').mockImplementation(() => {});
    internal.attachSpotifyPcm(ff);
    const writer = (librespot.setPcmHandler as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as (
      data: Buffer,
    ) => boolean;

    expect(writer(Buffer.alloc(8))).toBe(true);
    expect((ff as EventEmitter & { stdin: { write: unknown } }).stdin.write).not.toHaveBeenCalled();
    expect(rearm).not.toHaveBeenCalled();
  });

  it('hands off only after the crossfade overlay drains, stopping the old stream first', async () => {
    const { controller, queue, voice } = build({});
    const internal = controller as unknown as {
      armOverlayHandoff(uri: string, overlayMs: number): void;
    };
    const voiceExtra = voice as unknown as { getSfxOverlayRemainingMs: () => number };
    let remaining = 1920;
    voiceExtra.getSfxOverlayRemainingMs = () => remaining;
    const play = vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);
    const stopOrder: string[] = [];
    vi.mocked(voice.stopStream).mockImplementation(() => stopOrder.push('stop'));
    play.mockImplementation(async () => {
      stopOrder.push('play');
    });

    internal.armOverlayHandoff(queue.getCurrentTrack()!.uri, 100);
    await vi.advanceTimersByTimeAsync(300);
    // Overlay still draining: do NOT advance early while the fade is still running.
    expect(queue.getSnapshot().currentIndex).toBe(0);
    expect(voice.stopStream).not.toHaveBeenCalled();

    remaining = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(voice.stopStream).toHaveBeenCalled();
    expect(queue.getSnapshot().currentIndex).toBe(1);
    expect(play).toHaveBeenCalled();
    expect(stopOrder.indexOf('stop')).toBeLessThan(stopOrder.indexOf('play'));
    play.mockRestore();
  });

  it('resetEverything stops playback and puts audio modes back to normal', () => {
    const { controller, queue, voice } = build({});
    const internal = controller as unknown as {
      speedFactor: number;
      bassBoostDb: number;
      eqPreset: string;
      loudnormOn: boolean;
      pausedByUser: boolean;
      resumeOnReconnect: boolean;
    };
    internal.speedFactor = 1.5;
    internal.bassBoostDb = 6;
    internal.eqPreset = 'bass';
    internal.loudnormOn = false;
    internal.pausedByUser = true;
    internal.resumeOnReconnect = true;
    queue.setState({ volume: 88, shuffle: true, repeat: true });

    controller.resetEverything();

    expect(internal.speedFactor).toBe(1);
    expect(internal.bassBoostDb).toBe(0);
    expect(internal.eqPreset).toBe('flat');
    expect(internal.loudnormOn).toBe(true);
    expect(internal.pausedByUser).toBe(false);
    expect(internal.resumeOnReconnect).toBe(false);
    const state = queue.getState();
    expect(queue.getSnapshot().tracks).toEqual([]);
    expect(state.playing).toBe(false);
    expect(state.volume).toBe(50);
    expect(state.shuffle).toBe(false);
    expect(state.repeat).toBe(false);
    expect(state.speed).toBeUndefined();
    expect(state.bassBoost).toBeUndefined();
    expect(state.eq).toBeUndefined();
    expect(state.loudnorm).toBe(true);
    expect(voice.setVolume).toHaveBeenCalledWith(50);
    expect(voice.stopStream).toHaveBeenCalled();
  });

  it('never starts the Spotify feed while the cursor track is a server-side source', () => {
    const { controller, voice, librespot } = build({ source: 'youtube' });
    (controller as unknown as { startSpotifyFeed(): void }).startSpotifyFeed();
    expect(voice.startStream).not.toHaveBeenCalled();
    expect(voice.resume).not.toHaveBeenCalled();
    expect(librespot.setPcmHandler).not.toHaveBeenCalled();
  });

  it('leaves the PCM handler alone when a resampler exits after the device changed hands', () => {
    const { controller, librespot, ff } = build({});
    const internal = controller as unknown as {
      attachSpotifyPcm(child: unknown): void;
      startSpotifyFeed(): void;
    };
    const rearm = vi.spyOn(internal, 'startSpotifyFeed').mockImplementation(() => {});
    internal.attachSpotifyPcm(ff); // bound, but this controller never claimed the device
    const handler = librespot.setPcmHandler as unknown as ReturnType<typeof vi.fn>;
    handler.mockClear();

    (ff as EventEmitter).emit('exit', 1, null);
    vi.advanceTimersByTime(10);

    expect(handler).not.toHaveBeenCalled();
    expect(rearm).not.toHaveBeenCalled();
  });

  it('failsafeReset preserves the queue, resets audio modes and saves the restart point', async () => {
    const { controller, queue, voice } = build({});
    const internal = controller as unknown as {
      speedFactor: number;
      bassBoostDb: number;
      eqPreset: string;
      loudnormOn: boolean;
      stallResumeMs: number;
      stallResumeUri: string | null;
      lastPlayUri: string | null;
    };
    internal.speedFactor = 1.5;
    internal.bassBoostDb = 6;
    internal.eqPreset = 'bass';
    internal.loudnormOn = false;
    internal.lastPlayUri = 'a';
    queue.setState({ volume: 88, shuffle: true, repeat: true, positionMs: 60_000 });

    const ctx = controller.failsafeReset();

    expect(ctx.track?.uri).toBe('a');
    expect(ctx.positionMs).toBeGreaterThanOrEqual(60_000);
    expect(queue.getSnapshot().tracks).toHaveLength(2);
    const state = queue.getState();
    expect(state.playing).toBe(false);
    expect(state.volume).toBe(50);
    expect(state.loudnorm).toBe(true);
    expect(internal.speedFactor).toBe(1);
    expect(internal.bassBoostDb).toBe(0);
    expect(internal.eqPreset).toBe('flat');
    expect(internal.loudnormOn).toBe(true);
    expect(internal.lastPlayUri).toBeNull();
    expect(voice.stopStream).toHaveBeenCalled();
    expect(voice.setVolume).toHaveBeenCalledWith(50);

    const play = vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);
    await controller.restartAfterFailsafe(ctx);
    expect(play).toHaveBeenCalled();
    expect(internal.stallResumeUri).toBe('a');
    expect(internal.stallResumeMs).toBe(ctx.positionMs);
    play.mockRestore();
  });

  it('detaches the Spotify feed before releasing librespot when switching to a local track', async () => {
    const { controller, queue, librespot } = build({ source: 'local' });
    const internal = controller as unknown as {
      tryClaimLibrespot(): boolean;
      attachSpotifyPcm(child: unknown): void;
      librespotClaimed: boolean;
    };
    expect(internal.tryClaimLibrespot()).toBe(true);
    const { ff } = fakeResampler();
    internal.attachSpotifyPcm(ff);
    vi.mocked(librespot.setPcmHandler).mockClear();

    // No filePath: playLocal throws after the handoff, which is all this checks.
    await controller.play().catch(() => {});

    // Ownership was released only after stopSpotifyFeed detached the old writer.
    expect(librespot.setPcmHandler).toHaveBeenCalledWith(expect.any(Function));
    expect(internal.librespotClaimed).toBe(false);
    expect(queue.getSnapshot().tracks[0].source).toBe('local');
  });

  it('resampler pipe errors kill the child instead of leaking its slot', () => {
    // Production: eight idle resamplers held every live-audio slot, so each
    // new track waited 15 s and died with "Process queue timeout". The error
    // handler used to null the reference without killing the process.
    const { controller, ff } = build({});
    const internal = controller as unknown as { attachSpotifyPcm(child: unknown): void; resampler: unknown };
    internal.attachSpotifyPcm(ff);

    (ff as EventEmitter & { stdout: EventEmitter }).stdout.emit('error', new Error('EPIPE'));

    expect((ff as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
    expect(internal.resampler).toBeNull();
  });

  it('kills a leftover resampler when a new one takes over the feed', () => {
    const { controller, ff } = build({});
    const leftover = fakeResampler().ff;
    trackResampler(leftover as never);
    const internal = controller as unknown as { attachSpotifyPcm(child: unknown): void };

    internal.attachSpotifyPcm(ff);

    expect((leftover as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
    expect((ff as unknown as { kill: ReturnType<typeof vi.fn> }).kill).not.toHaveBeenCalled();
    (leftover as EventEmitter).emit('exit', 0, null);
  });

  it('stopping the feed kills every resampler it ever spawned', () => {
    const { controller } = build({});
    const a = fakeResampler().ff;
    const b = fakeResampler().ff;
    const internal = controller as unknown as {
      pcmChildren: Set<unknown>;
      stopSpotifyFeed(): void;
      resampler: unknown;
    };
    internal.pcmChildren.add(a);
    internal.pcmChildren.add(b);
    internal.resampler = b;

    internal.stopSpotifyFeed();

    expect((a as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
    expect((b as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
  });

  it('crossfade gap guard falls back instead of leaving silence when the bridge runs dry', () => {
    const { controller, queue } = build({});
    const track = queue.getCurrentTrack()!;
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(t: TrackInfo): void;
      finishBridgeHandover(): void;
      playYoutubeFallback(...args: unknown[]): Promise<void>;
    };
    const fallback = vi.spyOn(internal, 'playYoutubeFallback').mockResolvedValue(undefined);
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(60 * 3840), startMs: 0, ratio: 1 };
    internal.startBridgeFor(track);

    // Bridge finished without a single Spotify chunk: the guard must carry the
    // song on YouTube rather than returning to silence.
    internal.finishBridgeHandover();

    expect(fallback).toHaveBeenCalled();
    const xf = controller.crossfadeStatus();
    expect(xf.phase).toBe('fallback');
    expect(xf.counters.bridgeGaps).toBe(1);
    expect(xf.last?.gapMs).not.toBeNull();
  });

  it('crossfade bridge: keeps playing the incoming head until Spotify PCM arrives', () => {
    const { controller, queue, voice } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      bridgeTimer: unknown;
      bridgeArmed: boolean;
      lastSpotifyPcmAt: number;
    };
    const track = queue.getCurrentTrack()!;
    // Enough 20 ms slices that the fade, not the buffer, decides the stop.
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(60 * 3840), startMs: 8000, ratio: 1 };
    internal.startBridgeFor(track);
    const feed = voice.feedPcm as unknown as ReturnType<typeof vi.fn>;

    vi.advanceTimersByTime(60);
    // 60 ms of ticks plus the 200 ms lead: the bridge runs ahead so the
    // player never starves between timer ticks.
    expect(feed).toHaveBeenCalledTimes(13);
    expect(internal.bridgeTimer).not.toBeNull();

    // Spotify starts producing: the bridge fades out and disarms.
    internal.bridgeArmed = true;
    internal.lastSpotifyPcmAt = Date.now();
    vi.advanceTimersByTime(1000);
    expect(internal.bridgeTimer).toBeNull();
  });

  it('crossfade bridge: keeps up with the wall clock instead of one slice per tick', () => {
    const { controller, queue } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      bridgeFedMs: number;
      bridgePlayedMs: number;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(200 * 3840), startMs: 8000, ratio: 1 };
    internal.startBridgeFor(track);

    vi.advanceTimersByTime(1000);
    // One slice per 20 ms tick is slightly under realtime (timers never fire
    // early), which starves the player mid-bridge. Fed audio must stay at or
    // ahead of the clock, with the lead as jitter margin.
    expect(internal.bridgeFedMs).toBe(1200);
    expect(internal.bridgePlayedMs).toBe(1200);
  });

  it('crossfade bridge: stops at the end of the head', () => {
    const { controller, queue } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      bridgeTimer: unknown;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(3840), startMs: 8000, ratio: 1 };
    internal.startBridgeFor(track);

    vi.advanceTimersByTime(40);
    expect(internal.bridgeTimer).toBeNull();
  });

  it('crossfade bridge: never covers a different track than the one decoded for', () => {
    const { controller, queue, voice } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
    };
    internal.pendingBridge = {
      uri: 'spotify:track:someone-else',
      pcm: Buffer.alloc(3840 * 3),
      startMs: 8000,
      ratio: 1,
    };
    internal.startBridgeFor(queue.getCurrentTrack()!);

    vi.advanceTimersByTime(100);
    expect(voice.feedPcm).not.toHaveBeenCalled();
  });

  it('crossfade bridge: drops pre-arm Spotify output and queues it once the device is armed', () => {
    const { controller, queue, librespot, ff } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      attachSpotifyPcm(child: unknown): void;
      armBridge(): void;
      bridgeSpotifyStartMs: number;
      bridgeSpotifyBaseMs: number;
      bridgeSpotifyBytes: number;
      bridgePreRollContentMs: number;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(60 * 3840), startMs: 0, ratio: 1 };
    internal.startBridgeFor(track);
    internal.attachSpotifyPcm(ff);

    // While the device is still loading, its output is the old track's tail (or
    // noise): the bridge covers this moment, so the chunk is dropped and the
    // resampler keeps receiving raw FIFO bytes untouched (no skipping).
    (ff.stdout as EventEmitter).emit('data', Buffer.alloc(19_200, 0x55));
    expect(internal.bridgeSpotifyBytes).toBe(0);

    internal.armBridge();
    // The device was told to start preRoll deep, so its first queued PCM sits
    // exactly at the position go-librespot was given.
    expect(internal.bridgePreRollContentMs).toBeGreaterThan(0);
    expect(internal.bridgeSpotifyStartMs).toBe(internal.bridgePreRollContentMs);
    (ff.stdout as EventEmitter).emit('data', Buffer.alloc(19_200, 0x55));
    expect(internal.bridgeSpotifyBytes).toBe(19_200);
    expect(internal.bridgeSpotifyBaseMs).toBe(internal.bridgeSpotifyStartMs);
  });

  it('crossfade bridge: sizes the device pre-roll from the tempo ratio and head length', () => {
    const { controller, queue } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      bridgeSpotifyStartMs: number;
      bridgePreRollContentMs: number;
    };
    const track = queue.getCurrentTrack()!;
    // Half-speed stretch: 1200 ms of bridge audio covers 600 ms of content. The
    // 6000 ms content pre-roll would want 12 s played, but the head minus the
    // 500 ms fade reserve caps it at 700 ms played (350 ms of content).
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(60 * 3840), startMs: 0, ratio: 0.5 };
    internal.startBridgeFor(track);
    expect(internal.bridgePreRollContentMs).toBe(350);
    expect(internal.bridgeSpotifyStartMs).toBe(350);
  });

  it('crossfade handoff: ensures a live mix stream before the bridge starts feeding', async () => {
    const { controller, queue, voice } = build({ playerLive: false });
    const order: string[] = [];
    (voice.startStream as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push('startStream');
    });
    (voice.feedPcm as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push('feedPcm');
      return true;
    });
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      stopAmbient(): void;
      applyAudioFx(): void;
      startSpotifyFeed(): void;
      resolveSpotifyDevice(): Promise<{ id: string; name: string; viaLibrespot: boolean } | null>;
      playOnDevice(id: string, uri: string, pos: number): Promise<boolean>;
      scheduleEnd(durationMs: number, positionMs: number): void;
      schedulePreload(durationMs: number, positionMs: number): void;
      startSpotifyProgress(): void;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(200 * 3840), startMs: 0, ratio: 1 };
    vi.spyOn(internal, 'stopAmbient').mockImplementation(() => {});
    vi.spyOn(internal, 'applyAudioFx').mockImplementation(() => {});
    let rebuilt = false;
    vi.spyOn(internal, 'startSpotifyFeed').mockImplementation(() => {
      order.push('startSpotifyFeed');
      if (!rebuilt) {
        rebuilt = true;
        voice.startStream();
      }
    });
    vi.spyOn(internal, 'resolveSpotifyDevice').mockResolvedValue({
      id: 'go-librespot',
      name: 'Vaporzr',
      viaLibrespot: true,
    });
    vi.spyOn(internal, 'playOnDevice').mockResolvedValue(true);
    vi.spyOn(internal, 'scheduleEnd').mockImplementation(() => {});
    vi.spyOn(internal, 'schedulePreload').mockImplementation(() => {});
    vi.spyOn(internal, 'startSpotifyProgress').mockImplementation(() => {});

    await controller.play();
    vi.advanceTimersByTime(40);

    // The stream must be rebuilt BEFORE the bridge's first 20 ms slice, or
    // those slices hit a null stream and are dropped (heard as a handoff skip).
    expect(order.indexOf('startStream')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('startStream')).toBeLessThan(order.indexOf('feedPcm'));
  });

  it('crossfade handoff: starts go-librespot at the blend offset instead of a late seek', async () => {
    const { controller, queue, librespot } = build({});
    const backend = librespot as unknown as SpotifyBackend & {
      enabled: boolean;
      isRunning: () => boolean;
      playUri: ReturnType<typeof vi.fn>;
      ensureDevice: ReturnType<typeof vi.fn>;
    };
    backend.enabled = true;
    backend.isRunning = () => true;
    backend.playUri = vi.fn(async () => true);
    backend.ensureDevice = vi.fn(async () => {});
    (librespot as unknown as { resetPosition: () => void }).resetPosition = vi.fn();
    const internal = controller as unknown as {
      pendingXfadeSeekMs: number;
      stopAmbient(): void;
      applyAudioFx(): void;
      resolveSpotifyDevice(): Promise<{ id: string; name: string; viaLibrespot: boolean } | null>;
      startSpotifyFeed(): void;
      scheduleEnd(durationMs: number, positionMs: number): void;
      schedulePreload(durationMs: number, positionMs: number): void;
      startSpotifyProgress(): void;
      seekAfterCrossfade(ms: number): void;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingXfadeSeekMs = 3000;
    vi.spyOn(internal, 'stopAmbient').mockImplementation(() => {});
    vi.spyOn(internal, 'applyAudioFx').mockImplementation(() => {});
    vi.spyOn(internal, 'resolveSpotifyDevice').mockResolvedValue({
      id: 'go-librespot',
      name: 'Vaporzr',
      viaLibrespot: true,
    });
    vi.spyOn(internal, 'startSpotifyFeed').mockImplementation(() => {});
    const endSpy = vi.spyOn(internal, 'scheduleEnd').mockImplementation(() => {});
    const preloadSpy = vi.spyOn(internal, 'schedulePreload').mockImplementation(() => {});
    vi.spyOn(internal, 'startSpotifyProgress').mockImplementation(() => {});
    const seekSpy = vi.spyOn(internal, 'seekAfterCrossfade');

    await controller.play();

    expect(backend.playUri).toHaveBeenCalledWith(track.uri, { positionMs: 3000 });
    expect(seekSpy).not.toHaveBeenCalled();
    // Position model and timers must start at the crossfade offset too, not at 0:
    // otherwise the NEXT crossfade fires 3 s late and the bar reads 0.
    expect(queue.getState().positionMs).toBe(3000);
    expect(endSpy).toHaveBeenCalledWith(track.durationMs, 3000);
    expect(preloadSpy).toHaveBeenCalledWith(track.durationMs, 3000);
    expect((librespot as unknown as { setPositionMs: ReturnType<typeof vi.fn> }).setPositionMs).toHaveBeenCalledWith(
      3000,
    );
    // The content clock is armed at the same offset: overlays and the end
    // handoff anchor to the PCM fed into the mix stream.
    expect((controller as unknown as { trackContentUri: string | null }).trackContentUri).toBe(track.uri);
    expect((controller as unknown as { trackContentFrame: number }).trackContentFrame).toBe(3000 * 48);
  });

  it('crossfade bridge: mixes the fade in one writer and drains the pre-roll at realtime', () => {
    const { controller, queue, voice, ff } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      attachSpotifyPcm(child: unknown): void;
      armBridge(): void;
      bridgeTimer: unknown;
      bridgePcm: unknown;
      bridgeDraining: boolean;
      bridgeSpotifyBytes: number;
    };
    const track = queue.getCurrentTrack()!;
    const feed = voice.feedPcm as unknown as ReturnType<typeof vi.fn>;
    const spotifyChunk = Buffer.alloc(19_200, 0x55); // ~100 ms of resampler output

    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(200 * 3840, 0x11), startMs: 0, ratio: 1 };
    internal.startBridgeFor(track);
    internal.attachSpotifyPcm(ff);

    // Spotify's raw resampler output starts arriving while the bridge is still
    // covering the hand-off. It must NOT go straight into voice.feedPcm as big
    // chunks between the bridge's 20 ms slices.
    (ff.stdout as EventEmitter).emit('data', spotifyChunk);
    vi.advanceTimersByTime(100);
    for (const call of feed.mock.calls) {
      const buf = call[0] as Buffer;
      expect(buf.length).toBe(3840);
      expect(buf[0]).toBe(0x11);
    }

    // Arm the device and feed Spotify at its normal ~100 ms cadence until the
    // bridge fades over to it. The pre-roll means Spotify's own audio is ready
    // (and queued) before the bridge reaches it.
    internal.armBridge();
    for (let i = 0; i < 70 && internal.bridgePcm !== null; i++) {
      (ff.stdout as EventEmitter).emit('data', spotifyChunk);
      vi.advanceTimersByTime(100);
    }
    expect(internal.bridgePcm).toBeNull();
    expect(internal.bridgeDraining).toBe(true);

    // Afterwards the pre-roll drains through the SAME 20 ms writer instead of
    // being flushed into the stream in one burst, and fresh device output keeps
    // backing the queue (a constant-depth buffer, no added latency).
    feed.mockClear();
    (ff.stdout as EventEmitter).emit('data', spotifyChunk);
    const firstAfterEmit = feed.mock.calls.length;
    vi.advanceTimersByTime(100);
    const drained = feed.mock.calls.slice(firstAfterEmit);
    expect(drained.length).toBeGreaterThan(0);
    for (const call of drained) expect((call[0] as Buffer).length).toBe(3840);
    expect(internal.bridgeSpotifyBytes).toBeGreaterThan(0);
  });

  it('crossfade bridge: measures the device offset instead of trusting the requested start', () => {
    const { controller, queue, ff } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      attachSpotifyPcm(child: unknown): void;
      armBridge(): void;
      bridgePcm: unknown;
      bridgeAlignMeasured: boolean;
      bridgeAlignOffsetMs: number;
      bridgeDraining: boolean;
    };
    const track = queue.getCurrentTrack()!;

    // Deterministic content signal with a strong per-5ms envelope so the
    // correlation in measureBridgeAlignment has structure to lock onto.
    const signal = (frames: number, seed: number): Buffer => {
      const buf = Buffer.alloc(frames * 4);
      let s = seed >>> 0;
      let g = 0.4;
      for (let f = 0; f < frames; f++) {
        if (f % 240 === 0) {
          s = (s * 1664525 + 1013904223) >>> 0;
          g = 0.25 + ((s >>> 9) % 1000) / 1300;
        }
        s = (s * 1664525 + 1013904223) >>> 0;
        const v = Math.round((((s >>> 9) % 24000) - 12000) * g);
        buf.writeInt16LE(v, f * 4);
        buf.writeInt16LE(v, f * 4 + 2);
      }
      return buf;
    };
    const at = (pcm: Buffer, ms: number, lenMs: number): Buffer => pcm.subarray(ms * 48 * 4, (ms + lenMs) * 48 * 4);
    // 24 s of "the song", indexed by content ms. Bridge head = content
    // 8000..18000 (startMs 8000, ratio 1); with the 5000 ms content pre-roll
    // the device is asked to start at 13000, but its first queued frames are
    // the previous track's 400 ms tail still flushing through the pipeline —
    // so the first matching content is offset by 400 ms and the true
    // correction is -400 ms.
    const song = signal(24_000 * 48, 12345);
    const tail = signal(400 * 48, 999);
    const deviceStream = Buffer.concat([tail, at(song, 13_000, 8000)]);

    internal.pendingBridge = { uri: track.uri, pcm: Buffer.from(at(song, 8000, 10_000)), startMs: 8000, ratio: 1 };
    internal.startBridgeFor(track);
    internal.attachSpotifyPcm(ff);
    internal.armBridge();

    let sent = 0;
    for (let i = 0; i < 140 && internal.bridgePcm !== null; i++) {
      const chunk = deviceStream.subarray(sent, sent + 19_200);
      sent += chunk.length;
      (ff.stdout as EventEmitter).emit('data', Buffer.from(chunk));
      vi.advanceTimersByTime(100);
    }

    expect(internal.bridgeAlignMeasured).toBe(true);
    expect(Math.abs(internal.bridgeAlignOffsetMs - -400)).toBeLessThanOrEqual(15);
    expect(internal.bridgeDraining).toBe(true);
  });

  it('content cue: the outgoing handoff fires at the exact content end frame', () => {
    const { controller, voice, fade } = build({});
    const internal = controller as unknown as {
      trackContentUri: string | null;
      trackContentFrame: number;
      contentCue: unknown;
      feedOutgoingPcm(d: Buffer): boolean;
      onTrackMaybeEnded(): void;
    };
    const ended = vi.fn();
    internal.onTrackMaybeEnded = ended;
    internal.trackContentUri = 'spotify:track:a';
    internal.trackContentFrame = 0;
    // A 1000 ms content cue with a full-length volume fade: the handoff must
    // land on the last sample of the cue's content, not a wall timer later.
    internal.contentCue = {
      uri: 'spotify:track:a',
      endFrame: 48_000,
      overlayStartFrame: 48_000,
      overlay: null,
      fadeStartFrame: 0,
      fadeMs: 1000,
      fadeStarted: false,
      ended: false,
    };

    internal.feedOutgoingPcm(Buffer.alloc(48_000 * 4));

    expect(ended).toHaveBeenCalledTimes(1);
    expect(internal.trackContentUri).toBeNull();
    // Mute the shared resource at the handoff so the next Spotify track eases
    // in instead of snapping to full level after the load gap.
    expect(fade.ms).toBe(0);
    const fed = (voice.feedPcm as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as Buffer;
    expect(fed.length).toBe(48_000 * 4);
    // The fade shaped the audio: near-zero gain at the very start.
    expect(Math.abs(fed.readInt16LE(0))).toBeLessThan(8);
  });

  it('content cue: the outgoing side reaches silence by the end of an overlay', () => {
    const { controller, voice } = build({});
    const internal = controller as unknown as {
      trackContentUri: string | null;
      trackContentFrame: number;
      contentCue: unknown;
      feedOutgoingPcm(d: Buffer): boolean;
      onTrackMaybeEnded(): void;
    };
    internal.onTrackMaybeEnded = vi.fn();
    internal.trackContentUri = 'spotify:track:a';
    internal.trackContentFrame = 0;
    const frames = 100;
    internal.contentCue = {
      uri: 'spotify:track:a',
      endFrame: frames,
      overlayStartFrame: 0,
      // Incoming side is already shaped by buildCrossfadeOverlay; use zero here
      // to isolate the outgoing complementary fade.
      overlay: Buffer.alloc(frames * 4),
      fadeStartFrame: null,
      fadeMs: 0,
      ended: false,
    };
    const outgoing = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) {
      outgoing.writeInt16LE(8000, i * 4);
      outgoing.writeInt16LE(-8000, i * 4 + 2);
    }

    internal.feedOutgoingPcm(outgoing);

    const fed = (voice.feedPcm as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as Buffer;
    // Outgoing starts at full gain and fades to zero at the final frame so the
    // handoff doesn't click or abruptly cut the tail.
    expect(fed.readInt16LE(0)).toBe(8000);
    expect(Math.abs(fed.readInt16LE((frames - 1) * 4))).toBeLessThanOrEqual(1);
    expect(Math.abs(fed.readInt16LE((frames - 1) * 4 + 2))).toBeLessThanOrEqual(1);
  });

  it('crossfade bridge: re-bases its clock across a pause instead of bursting on resume', () => {
    const { controller, queue, voice } = build({});
    let paused = false;
    (voice as unknown as { isPaused: () => boolean }).isPaused = () => paused;
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      startBridgeFor(track: TrackInfo): void;
      bridgePlayedMs: number;
      stopBridge(): void;
    };
    const track = queue.getCurrentTrack()!;
    internal.pendingBridge = { uri: track.uri, pcm: Buffer.alloc(200 * 3840), startMs: 0, ratio: 1 };
    internal.startBridgeFor(track);

    vi.advanceTimersByTime(100); // ~100 ms elapsed + 200 ms lead = ~300 ms fed
    paused = true;
    vi.advanceTimersByTime(5000); // 5 s paused: the clock must not run ahead
    paused = false;
    vi.advanceTimersByTime(100);

    expect(internal.bridgePlayedMs).toBeLessThan(700);
    internal.stopBridge();
  });

  it('manual navigation (playAt / seek / previous) cancels an active bridge and pending offset', () => {
    const { controller } = build({});
    const internal = controller as unknown as {
      pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null;
      pendingXfadeSeekMs: number;
      currentStartOffsetMs: number;
      startBridgeFor(track: TrackInfo): void;
      bridgeTimer: unknown;
      safePlay(): void;
    };
    vi.spyOn(internal, 'safePlay').mockImplementation(() => {});
    const armStaleState = () => {
      internal.pendingBridge = { uri: 'spotify:track:stale', pcm: Buffer.alloc(10 * 3840), startMs: 0, ratio: 1 };
      internal.pendingXfadeSeekMs = 5000;
      internal.currentStartOffsetMs = 5000;
      internal.startBridgeFor({
        uri: internal.pendingBridge!.uri,
        name: 'stale',
        artists: [],
        album: '',
        durationMs: 10000,
        source: 'spotify',
        addedBy: 'test',
        addedAt: Date.now(),
      });
    };

    armStaleState();
    expect(internal.bridgeTimer).not.toBeNull();
    controller.playAt(1);
    expect(internal.bridgeTimer).toBeNull();
    expect(internal.pendingBridge).toBeNull();
    expect(internal.pendingXfadeSeekMs).toBe(0);
    expect(internal.currentStartOffsetMs).toBe(0);

    armStaleState();
    controller.seek(20_000);
    expect(internal.bridgeTimer).toBeNull();
    expect(internal.pendingBridge).toBeNull();
    expect(internal.pendingXfadeSeekMs).toBe(0);
    expect(internal.currentStartOffsetMs).toBe(0);

    armStaleState();
    controller.previous();
    expect(internal.bridgeTimer).toBeNull();
    expect(internal.pendingBridge).toBeNull();
    expect(internal.pendingXfadeSeekMs).toBe(0);
  });

  it('resampler output: a resampler that is no longer current never reaches the mix stream', () => {
    const { controller, voice, ff } = build({});
    const internal = controller as unknown as {
      attachSpotifyPcm(child: unknown): void;
      resampler: unknown;
    };
    internal.attachSpotifyPcm(ff);

    // A swap (startSpotifyFeed re-attach, killStaleResamplers) leaves the old
    // child's stdout handler attached. A leftover being killed must not flush
    // its pipe into the live stream (heard as jumbled audio on 2026-12-25).
    const stale = fakeResampler();
    internal.resampler = stale.ff;
    (ff.stdout as EventEmitter).emit('data', Buffer.alloc(3840, 0x11));

    expect(voice.feedPcm).not.toHaveBeenCalled();
  });

  it('resampler output: a truncated chunk is carried instead of byte-shifting the stream', () => {
    const { controller, voice, ff } = build({});
    const internal = controller as unknown as { attachSpotifyPcm(child: unknown): void };
    internal.attachSpotifyPcm(ff);

    // A killed ffmpeg can leave a final stdout chunk shorter than one s16le
    // stereo frame. Fed raw, it shifts every later sample into noise; the
    // partial 1-3 bytes must wait for the next chunk instead.
    (ff.stdout as EventEmitter).emit('data', Buffer.alloc(2, 0x01));
    expect(voice.feedPcm).not.toHaveBeenCalled();

    (ff.stdout as EventEmitter).emit('data', Buffer.alloc(6, 0x02));
    expect(voice.feedPcm).toHaveBeenCalledTimes(1);
    const fed = (voice.feedPcm as ReturnType<typeof vi.fn>).mock.calls[0][0] as Buffer;
    expect(fed.length).toBe(8);
    expect(fed[0]).toBe(0x01);
    expect(fed[2]).toBe(0x02);
    expect(fed[3]).toBe(0x02);
  });
});
