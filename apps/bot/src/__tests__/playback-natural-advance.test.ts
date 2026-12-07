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
