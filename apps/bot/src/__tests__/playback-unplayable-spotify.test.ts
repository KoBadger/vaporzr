import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import { GoLibrespotManager } from '@vaporzr/core/golibrespot';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import { searchTracks } from '@vaporzr/core/spotify';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

vi.mock('@vaporzr/core/spotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vaporzr/core/spotify')>();
  return { ...actual, searchTracks: vi.fn() };
});

const BAD_URI = 'spotify:track:3AKu88g9V4FUUWcNEtHC3h';
const ALT_URI = 'spotify:track:5LbTsa4sR6HHj1g0Y1xZZZ';

const track = (uri: string): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: 'Percolator (Will Clarke Remix)',
  artists: ['Cajmere', 'Will Clarke'],
  album: '',
  durationMs: 212_000,
  source: 'spotify',
});

describe('unplayable Spotify releases', () => {
  let tmpDir: string;
  const origConfigDir = config.goLibrespotConfigDir;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-unplayable-'));
    config.goLibrespotConfigDir = tmpDir;
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    config.goLibrespotConfigDir = origConfigDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GoLibrespotManager.getUnplayableUris extracts refused track URIs from stderr.log', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'stderr.log'),
      [
        'time="2026-12-27T04:17:40Z" level=info msg="loading track"',
        `time="2026-12-27T04:17:41Z" level=info msg="skipping unplayable media: ${BAD_URI}" error="failed creating stream for ${BAD_URI}: media is restricted"`,
        `time="2026-12-27T04:17:41Z" level=warning msg="failed load ${BAD_URI}" error="failed creating stream for ${BAD_URI}: media is restricted"`,
        'time="2026-12-27T04:18:12Z" level=info msg="loaded track \"Pressure\"" uri="spotify:track:5lbctNCe4nOm9djWC8PzAY"',
      ].join('\n'),
    );
    const mgr = new GoLibrespotManager();
    const set = mgr.getUnplayableUris();
    expect(set.has(BAD_URI)).toBe(true);
    expect(set.size).toBe(1);
  });

  function build(opts: { unplayable?: Set<string> } = {}) {
    const queue = new QueueManager();
    queue.enqueueMany([track(BAD_URI)], 'tester');
    const current = queue.getCurrentTrack()!;
    queue.setState({ playing: true, track: current, durationMs: current.durationMs, positionMs: 4000 });

    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setOnAudioBad: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: vi.fn(),
      setAudioFx: () => {},
      setStreamOffset: () => {},
      setDeckEngaged: () => {},
      setOnFeedOrphaned: () => {},
      setVolume: vi.fn(),
      wasFadedOut: () => false,
      fadeInResource: vi.fn(),
      expectFirstChunkSoon: vi.fn(),
      startStream: vi.fn(),
      resume: vi.fn(),
      stopStream: vi.fn(),
      feedPcm: vi.fn(() => true),
      isRawFeedActive: () => false,
      isPlayerLive: () => true,
      isPaused: () => false,
      isJoined: () => true,
      isDeckEngaged: () => false,
    };
    const unplayable = opts.unplayable ?? new Set<string>();
    const librespot = {
      enabled: true,
      isRunning: () => true,
      playUri: vi.fn(async () => true),
      getUnplayableUris: () => unplayable,
      getState: async () => ({ track: null, paused: true }),
      getPcmBytes: () => 0,
      resetPosition: () => {},
      setPositionMs: () => {},
      setVolume: vi.fn(async () => {}),
      pausePlayback: vi.fn(async () => {}),
      resumeSocket: () => {},
      setPcmHandler: () => {},
      hasPcmHandler: () => true,
    };
    const controller = new PlaybackController(
      queue,
      () => {},
      voice as unknown as AudioTransport,
      librespot as unknown as SpotifyBackend,
    );
    return { controller, queue, voice, librespot, current };
  }

  it('watches a newly issued URI, sees the daemon refusal and swaps in a playable release', async () => {
    const unplayable = new Set<string>();
    const { controller, queue } = build({ unplayable });
    const c = controller as unknown as Record<string, unknown>;
    c.playGeneration = 1;
    const playSpy = vi.fn(async () => {});
    const ytSpy = vi.fn(async () => {});
    c.play = playSpy;
    c.playYoutubeFallback = ytSpy;
    vi.mocked(searchTracks).mockResolvedValueOnce([
      {
        uri: ALT_URI,
        name: 'Percolator (Will Clarke Remix)',
        artists: ['Cajmere'],
        album: 'Alt',
        durationMs: 212_500,
        source: 'spotify',
      },
    ]);

    (c.watchSpotifyTrackLoad as (t: TrackInfo, g: number, u: string) => void)(queue.getCurrentTrack()!, 1, BAD_URI);
    // Daemon accepts /player/play, then writes refusal lines shortly after.
    unplayable.add(BAD_URI);
    await vi.advanceTimersByTimeAsync(500);

    expect(queue.getCurrentTrack()?.uri).toBe(ALT_URI);
    expect(queue.getState().track?.uri).toBe(ALT_URI);
    expect(queue.getState().durationMs).toBe(212_500);
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(ytSpy).not.toHaveBeenCalled();
  });

  it('falls back to YouTube instead of looping when no alternative release works', async () => {
    const unplayable = new Set<string>([BAD_URI]);
    const { controller, queue } = build({ unplayable });
    const c = controller as unknown as Record<string, unknown>;
    c.playGeneration = 1;
    c.unplayableAltKey = 'percolator (will clarke remix)|cajmere';
    (c.unplayableAltTried as Set<string>).add('spotify:track:ALT_ONE_TRIED');
    (c.unplayableAltTried as Set<string>).add('spotify:track:ALT_TWO_TRIED');
    const playSpy = vi.fn(async () => {});
    const ytSpy = vi.fn(async () => {});
    c.play = playSpy;
    c.playYoutubeFallback = ytSpy;

    await (c.recoverUnplayableSpotify as (t: TrackInfo, g: number, u: string) => Promise<void>)(
      queue.getCurrentTrack()!,
      1,
      BAD_URI,
    );

    expect(searchTracks).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();
    expect(ytSpy).toHaveBeenCalledTimes(1);
    const ytArgs = ytSpy.mock.calls[0] as unknown[];
    expect(ytArgs[1]).toBe(1);
    expect(ytArgs[2]).toBe(4000);
  });

  it('play() skips issuing a known-refused Spotify URI to the device', async () => {
    const unplayable = new Set<string>([BAD_URI]);
    const { controller, librespot } = build({ unplayable });
    const c = controller as unknown as Record<string, unknown>;
    const recoverSpy = vi.fn(async () => {});
    c.recoverUnplayableSpotify = recoverSpy;
    // Stub heavy internals around the device branch so play() reaches the pre-check.
    c.applyAudioFx = () => {};
    c.stopAmbient = () => {};
    c.startBridgeFor = () => {};
    c.startSpotifyFeed = vi.fn();
    c.armStartWatchdog = () => {};
    c.sendVisualizer = () => {};
    const voiceLink = { isConnectionReady: () => true };
    void voiceLink;

    await controller.play();

    expect(librespot.playUri).not.toHaveBeenCalled();
    expect(recoverSpy).toHaveBeenCalledTimes(1);
  });

  it('onFeedOrphaned does not churn stream rebuilds when no Spotify PCM is flowing', () => {
    const { controller, voice } = build();
    const c = controller as unknown as Record<string, unknown>;
    (c.onFeedOrphaned as () => void)();
    expect(voice.startStream).not.toHaveBeenCalled();
    expect(voice.resume).not.toHaveBeenCalled();

    c.lastSpotifyPcmAt = Date.now();
    (c.onFeedOrphaned as () => void)();
    expect(voice.startStream).toHaveBeenCalledTimes(1);
  });
});
