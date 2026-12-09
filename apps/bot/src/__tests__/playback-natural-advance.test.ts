import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

const track = (uri: string): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: uri.toUpperCase(),
  artists: ['tester'],
  album: '',
  durationMs: 180_000,
  source: 'local',
  filePath: `C:/media/${uri}.flac`,
});

describe('start failures while the voice link is down', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-safeplay-'));
    config.dataDir = tmpDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pauses on the current track instead of skipping the playlist', async () => {
    // Regression: a UDP flap failed every start, each failure counted toward the
    // 5-consecutive-skips breaker, and a freshly added playlist skipped itself
    // to the end and stopped. A not-Ready link is not a bad track.
    vi.spyOn(PlaybackController.prototype, 'play').mockRejectedValue(new Error('The voice link is still connecting'));
    const queue = new QueueManager();
    queue.enqueueMany([track('a'), track('b'), track('c')], 'tester');
    const current = queue.getCurrentTrack()!;
    queue.setState({ playing: true, track: current, positionMs: 1000, durationMs: 180_000 });

    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      stopStream: () => {},
      getPositionMs: () => 1000,
      isStalled: () => false,
      isJoined: () => true,
      isConnectionReady: () => false,
    } as unknown as AudioTransport;
    const controller = new PlaybackController(queue, () => {}, voice);
    const nextSpy = vi.spyOn(queue, 'next');
    const stalled = vi.fn();
    controller.onPlaybackStalled = stalled;

    (controller as unknown as { safePlay(): void }).safePlay();
    await new Promise((resolve) => setImmediate(resolve));

    expect(nextSpy).not.toHaveBeenCalled();
    expect(queue.getState().track?.uri).toBe('a');
    expect(queue.getState().playing).toBe(false);
    expect(queue.getSnapshot().currentIndex).toBe(0);
    expect(stalled).toHaveBeenCalledWith(expect.stringMatching(/queue is paused/i));
  });
});

describe('natural server-stream advance', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-natural-advance-'));
    config.dataDir = tmpDir;
    vi.spyOn(PlaybackController.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('advances after the track that actually played when a playlist action moved the cursor', () => {
    const queue = new QueueManager();
    queue.enqueueMany([track('a'), track('b'), track('c'), track('d')], 'tester');
    const playing = queue.getCurrentTrack()!;
    queue.setState({ playing: true, track: playing, positionMs: 180_000, durationMs: 180_000 });

    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      stopStream: () => {},
      getPositionMs: () => 180_000,
      isStalled: () => false,
    } as unknown as AudioTransport;
    const controller = new PlaybackController(queue, () => {}, voice);
    const queueEnded = vi.fn();
    const trackEnded = vi.fn();
    controller.onQueueEnd = queueEnded;
    controller.onTrackEnd = trackEnded;

    const internal = controller as unknown as {
      currentUri: string | null;
      serverStreamOnEnd(): () => void;
    };
    internal.currentUri = playing.uri;
    // The callback belongs to A's stream. Capture it before a panel/playlist
    // action moves the queue cursor without moving the audible track.
    const onEnd = internal.serverStreamOnEnd();
    expect(queue.focusUri('d')).toBe(true);

    onEnd();

    expect(queueEnded).not.toHaveBeenCalled();
    expect(queue.getSnapshot().currentIndex).toBe(1);
    expect(queue.getState().track?.uri).toBe('b');
    expect(PlaybackController.prototype.play).toHaveBeenCalledTimes(1);
    expect(trackEnded).toHaveBeenCalledWith(expect.objectContaining({ uri: 'a' }));
  });
});
