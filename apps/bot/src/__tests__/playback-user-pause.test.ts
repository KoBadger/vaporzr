import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import type { AudioTransport } from '@vaporzr/core/transport';

const track = {
  uri: 'youtube:video:a',
  name: 'A',
  artists: ['tester'],
  album: '',
  durationMs: 180_000,
  source: 'local' as const,
  filePath: 'C:/media/a.flac',
};

describe('PlaybackController user-pause marker', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-user-pause-'));
    config.dataDir = tmpDir;
  });

  afterEach(() => {
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function build() {
    const queue = new QueueManager();
    queue.enqueue(track, 'user');
    queue.setState({
      playing: true,
      track: queue.getCurrentTrack()!,
      positionMs: 10_000,
      durationMs: 180_000,
      source: 'local',
    });
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      setAudioFx: () => {},
      setStreamOffset: () => {},
      setDeckEngaged: () => {},
      cancelTailFade: () => {},
      pause: vi.fn(),
      resume: vi.fn(),
      stopStream: vi.fn(),
      getPositionMs: () => 10_000,
      isStalled: () => false,
      isJoined: () => true,
    } as unknown as AudioTransport;
    const controller = new PlaybackController(queue, () => {}, voice);
    return { controller, queue, voice };
  }

  it('stays paused across ignored/disconnected resumes and clears on explicit stop/resume', async () => {
    const { controller, voice } = build();
    expect(controller.isUserPaused()).toBe(false);
    controller.pause();
    expect(controller.isUserPaused()).toBe(true);

    // A resume attempt while disconnected must not clear the marker.
    (voice as unknown as { isJoined: () => boolean }).isJoined = () => false;
    await controller.resume();
    expect(controller.isUserPaused()).toBe(true);

    (voice as unknown as { isJoined: () => boolean }).isJoined = () => true;
    await controller.resume();
    expect(controller.isUserPaused()).toBe(false);
    controller.stopAll();
  });

  it('clears on stopAll', () => {
    const { controller } = build();
    controller.pause();
    expect(controller.isUserPaused()).toBe(true);
    controller.stopAll();
    expect(controller.isUserPaused()).toBe(false);
  });
});
