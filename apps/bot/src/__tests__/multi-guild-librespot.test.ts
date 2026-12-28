import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

const spTrack = (id: string): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri: `spotify:track:${id}`,
  name: `Track ${id}`,
  artists: ['Artist'],
  album: '',
  durationMs: 200_000,
  source: 'spotify',
});

function makeGuild(id: string, sharedLib: SpotifyBackend) {
  const queue = new QueueManager();
  queue.enqueueMany([spTrack(id)], 'tester');
  const voice = {
    setOnVoiceReconnect: () => {},
    setFeatureTap: () => {},
    setOnStreamRefused: () => {},
    setOnAudioBad: () => {},
    setExpectingPcm: vi.fn(),
    setStreamDrain: () => {},
    setFeedBackpressured: () => {},
    setVolume: vi.fn(),
    resume: vi.fn(),
    pause: vi.fn(),
    isPaused: () => !queue.getState().playing,
    isDeckEngaged: () => false,
  };
  const controller = new PlaybackController(queue, () => {}, voice as unknown as AudioTransport, sharedLib);
  return { queue, voice, controller };
}

describe('Multi-server native Spotify device arbitration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('only one server uses native librespot at a time; the second server routes to YouTube fallback and never touches the shared device', async () => {
    const librespot = {
      enabled: true,
      isRunning: () => true,
      playUri: vi.fn(async () => true),
      pausePlayback: vi.fn(async () => true),
      resumePlayback: vi.fn(async () => {}),
      setPcmHandler: vi.fn(),
      setVolume: vi.fn(async () => {}),
      getPcmBytes: () => 0,
      resetPosition: () => {},
      setPositionMs: () => {},
    } as unknown as SpotifyBackend;

    const guildA = makeGuild('spotA1111111111111111', librespot);
    const guildB = makeGuild('spotB2222222222222222', librespot);

    // Guild A claims and plays native Spotify.
    const devA = await (
      guildA.controller as unknown as { resolveSpotifyDevice(): Promise<unknown> }
    ).resolveSpotifyDevice();
    expect(devA).not.toBeNull();
    guildA.queue.setState({ playing: true, track: guildA.queue.getCurrentTrack()!, source: 'spotify' });

    // Guild B tries to resolve native Spotify while A is active — refused.
    const devB = await (
      guildB.controller as unknown as { resolveSpotifyDevice(): Promise<unknown> }
    ).resolveSpotifyDevice();
    expect(devB).toBeNull();

    // Guild B playing a track must NOT pause librespot or overwrite its PCM handler.
    vi.mocked(librespot.pausePlayback!).mockClear();
    vi.mocked(librespot.setPcmHandler).mockClear();
    (guildB.controller as unknown as { pauseSpotifyAny(): void }).pauseSpotifyAny();
    (guildB.controller as unknown as { stopSpotifyFeed(): void }).stopSpotifyFeed();
    expect(librespot.pausePlayback!).not.toHaveBeenCalled();
    expect(librespot.setPcmHandler).not.toHaveBeenCalled();

    // Guild B's play() falls back to its own YouTube fallback (playYoutubeFallback mocked to observe).
    guildB.queue.setState({ playing: true, track: guildB.queue.getCurrentTrack()!, source: 'spotify' });
    const ytFallbackB = vi.fn(async () => {});
    (guildB.controller as unknown as Record<string, unknown>).playYoutubeFallback = ytFallbackB;
    // Stub voice readiness and surrounding play() internals that touch the transport.
    (guildB.voice as unknown as Record<string, unknown>).isJoined = () => true;
    const cB = guildB.controller as unknown as Record<string, unknown>;
    cB.applyAudioFx = () => {};
    cB.stopAmbient = () => {};
    cB.armStartWatchdog = () => {};
    cB.sendVisualizer = () => {};
    await guildB.controller.play();
    expect(ytFallbackB).toHaveBeenCalledTimes(1);
    expect(librespot.playUri).not.toHaveBeenCalled();

    // Once Guild A pauses/stops, Guild B can claim native Spotify on a later track.
    guildA.queue.setState({ playing: false });
    const devBAfter = await (
      guildB.controller as unknown as { resolveSpotifyDevice(): Promise<unknown> }
    ).resolveSpotifyDevice();
    expect(devBAfter).not.toBeNull();
  });
});
