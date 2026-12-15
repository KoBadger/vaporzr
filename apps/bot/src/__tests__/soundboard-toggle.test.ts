import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { PlaybackController } from '@vaporzr/core/playback';
import { QueueManager } from '@vaporzr/core/queue';
import { dj } from '@vaporzr/core/soundboard';
import type { AudioTransport } from '@vaporzr/core/transport';
import type { TrackInfo } from '@vaporzr/shared';

/**
 * The soundboard toggle has to mean silence.
 *
 * On 2026-12-15 the operator switched DJ sounds off in the panel and kept
 * hearing boom/zap/drop hits over the music. `playSoundEffect` never looked at
 * the per-guild flag, so every surface that could reach it — auto-hype, a panel
 * whose copy of the flag lagged, the Electron player's pads — kept playing.
 * The gate now lives in one place, and each play is logged with its origin.
 */

const track = (uri: string): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: uri.toUpperCase(),
  artists: ['tester'],
  album: '',
  durationMs: 180_000,
  source: 'spotify',
});

const GUILD = 'guild-under-test';

describe('DJ soundboard gate', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-soundboard-'));
    config.dataDir = tmpDir;
    // The samples themselves are irrelevant here: decoding needs ffmpeg, so the
    // PCM lookup is stubbed and only the gate is under test.
    vi.spyOn(dj, 'getPcm').mockResolvedValue(Buffer.alloc(8));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function build() {
    const queue = new QueueManager();
    queue.enqueueMany([track('a')], 'tester');
    const current = queue.getCurrentTrack()!;
    queue.setState({ playing: true, track: current, positionMs: 0, durationMs: 180_000, source: 'spotify' });

    const queueSfxPcm = vi.fn();
    const voice = {
      setOnVoiceReconnect: () => {},
      setFeatureTap: () => {},
      setOnStreamRefused: () => {},
      setStallRecovery: () => {},
      setSpectrumTap: () => {},
      setStreamDrain: () => {},
      setExpectingPcm: () => {},
      startStream: vi.fn(),
      stopStream: vi.fn(),
      resume: vi.fn(),
      feedPcm: () => true,
      cancelIdleLeave: () => {},
      getPositionMs: () => 0,
      isStalled: () => false,
      isJoined: () => true,
      isConnectionReady: () => true,
      isRawFeedActive: () => true,
      hasLiveStream: () => true,
      msSinceLastChunk: () => null,
      isPaused: () => false,
      isDeckEngaged: () => false,
      queueSfxPcm,
    } as unknown as AudioTransport;

    const librespot = {
      setPcmHandler: vi.fn(),
      hasPcmHandler: vi.fn(() => false),
      resumeSocket: vi.fn(),
      pauseSocket: vi.fn(),
      getPositionMs: () => 0,
      getPcmBytes: () => 0,
      setVolume: vi.fn(async () => {}),
    } as unknown as SpotifyBackend;

    return { controller: new PlaybackController(queue, () => {}, voice, librespot), queueSfxPcm };
  }

  it('refuses an effect while the soundboard is off for that server', async () => {
    dj.setEnabled(GUILD, false);
    const { controller, queueSfxPcm } = build();

    await expect(controller.playSoundEffect('drop', { guildId: GUILD, source: 'auto-hype' })).resolves.toBe(false);
    expect(queueSfxPcm).not.toHaveBeenCalled();
  });

  it('plays once the soundboard is back on', async () => {
    dj.setEnabled(GUILD, true);
    const { controller, queueSfxPcm } = build();

    await expect(controller.playSoundEffect('drop', { guildId: GUILD, source: 'panel' })).resolves.toBe(true);
    expect(queueSfxPcm).toHaveBeenCalledTimes(1);
  });

  it('reports which surface asked for the effect', async () => {
    dj.setEnabled(GUILD, false);
    const { controller } = build();
    const log = vi.mocked(console.log);

    await controller.playSoundEffect('boom', { guildId: GUILD, source: 'auto-hype' });

    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('"boom"') && l.includes('auto-hype') && l.includes('off'))).toBe(true);
  });

  it('keeps one server from muting another', async () => {
    dj.setEnabled('quiet-guild', false);
    dj.setEnabled('loud-guild', true);
    const { controller, queueSfxPcm } = build();

    await controller.playSoundEffect('zap', { guildId: 'loud-guild', source: 'panel' });

    expect(queueSfxPcm).toHaveBeenCalledTimes(1);
    expect(controller.isDjEnabled('quiet-guild')).toBe(false);
  });
});
