import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import { PlaybackController } from '@vaporzr/core/playback';
import { SessionManager, type RestoredPlayingInfo } from '../session.js';

// A queue file on disk is the only input the restart-resume feature reads;
// voice and playback are exercised by the boot path in production.
describe('restart resume hook (restored mid-playback queues)', () => {
  let tmpDir: string;
  const originalDataDir = config.dataDir;
  const originalKeepPaused = config.keepPausedQueue;
  const originalStaleAge = config.staleQueueMaxAgeDays;
  const originalAutoResumePaused = config.autoResumePausedQueue;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-restart-test-'));
    config.dataDir = tmpDir;
    config.keepPausedQueue = false;
    config.staleQueueMaxAgeDays = 7;
    config.autoResumePausedQueue = false;
    // Stream prefetch resolves URLs in the background — keep it out of tests.
    vi.spyOn(PlaybackController.prototype, 'prefetchStream').mockImplementation(() => {});
  });

  afterEach(() => {
    config.dataDir = originalDataDir;
    config.keepPausedQueue = originalKeepPaused;
    config.staleQueueMaxAgeDays = originalStaleAge;
    config.autoResumePausedQueue = originalAutoResumePaused;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeQueueFile(guildId: string, playing: boolean, voiceChannelId?: string): void {
    const dir = path.join(tmpDir, 'queues');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${guildId}.json`),
      JSON.stringify({
        tracks: [
          { uri: 'spotify:track:one', name: 'One', artists: ['A'], durationMs: 1000, source: 'spotify' },
          { uri: 'spotify:track:two', name: 'Two', artists: ['B'], durationMs: 2000, source: 'spotify' },
        ],
        currentIndex: 1,
        state: { playing, positionMs: 0, durationMs: 2000 },
        playedThrough: false,
        voiceChannelId,
      }),
    );
  }

  it('fires for a queue that was mid-playback and carries the voice channel', () => {
    writeQueueFile('111', true, '222');
    const sessions = new SessionManager();
    const seen: Array<{ guildId: string; info: RestoredPlayingInfo }> = [];
    sessions.onRestoredPlaying((s, info) => seen.push({ guildId: s.guildId, info }));
    const s = sessions.get('111');
    expect(seen).toHaveLength(1);
    expect(seen[0].guildId).toBe('111');
    expect(seen[0].info.voiceChannelId).toBe('222');
    expect(seen[0].info.fileMtimeMs).toBeGreaterThan(0);
    // The cursor points at the track that was interrupted — resuming never
    // walks back through earlier tracks.
    expect(s.queue.getSnapshot().currentIndex).toBe(1);
  });

  it('fires without a voice channel when the queue file has none', () => {
    writeQueueFile('555', true);
    const sessions = new SessionManager();
    const seen: RestoredPlayingInfo[] = [];
    sessions.onRestoredPlaying((_s, info) => seen.push(info));
    sessions.get('555');
    expect(seen).toHaveLength(1);
    expect(seen[0].voiceChannelId).toBeUndefined();
  });

  it('does not fire for paused queues (they are dropped by default)', () => {
    writeQueueFile('333', false, '444');
    const sessions = new SessionManager();
    let fired = 0;
    sessions.onRestoredPlaying(() => fired++);
    const s = sessions.get('333');
    expect(fired).toBe(0);
    expect(s.queue.getSnapshot().tracks).toHaveLength(0);
  });

  it('drops a kept paused queue that was last touched over the age limit', () => {
    config.keepPausedQueue = true;
    writeQueueFile('444', false, '555');
    const file = path.join(tmpDir, 'queues', '444.json');
    const stale = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(file, stale, stale);
    const sessions = new SessionManager();
    const s = sessions.get('444');
    expect(s.queue.getSnapshot().tracks).toHaveLength(0);
  });

  it('keeps a fresh paused queue when KEEP_PAUSED_QUEUE is on', () => {
    config.keepPausedQueue = true;
    writeQueueFile('666', false, '777');
    const sessions = new SessionManager();
    const s = sessions.get('666');
    expect(s.queue.getSnapshot().tracks).toHaveLength(2);
  });

  it('does not drop stale queues when the age limit is disabled', () => {
    config.keepPausedQueue = true;
    config.staleQueueMaxAgeDays = 0;
    writeQueueFile('888', false, '999');
    const file = path.join(tmpDir, 'queues', '888.json');
    const stale = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(file, stale, stale);
    const sessions = new SessionManager();
    expect(sessions.get('888').queue.getSnapshot().tracks).toHaveLength(2);
  });

  it('does not fire for a kept paused queue while AUTO_RESUME_PAUSED_QUEUE is off', () => {
    config.keepPausedQueue = true;
    writeQueueFile('777', false, '888');
    const sessions = new SessionManager();
    let fired = 0;
    sessions.onRestoredPlaying(() => fired++);
    const s = sessions.get('777');
    expect(fired).toBe(0);
    expect(s.queue.getSnapshot().tracks).toHaveLength(2);
  });

  it('fires for a kept paused queue when AUTO_RESUME_PAUSED_QUEUE is on', () => {
    config.keepPausedQueue = true;
    config.autoResumePausedQueue = true;
    writeQueueFile('999', false, '1010');
    const sessions = new SessionManager();
    const seen: Array<{ guildId: string; info: RestoredPlayingInfo }> = [];
    sessions.onRestoredPlaying((s, info) => seen.push({ guildId: s.guildId, info }));
    const s = sessions.get('999');
    expect(seen).toHaveLength(1);
    expect(seen[0].guildId).toBe('999');
    expect(seen[0].info.voiceChannelId).toBe('1010');
    expect(seen[0].info.fileMtimeMs).toBeGreaterThan(0);
    expect(s.queue.getSnapshot().currentIndex).toBe(1);
  });
});
