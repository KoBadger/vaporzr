import { describe, expect, it } from 'vitest';
import { QueueManager } from '@vaporzr/core/queue';
import { DiscordBot } from '../discord.js';
import type { Session } from '../session.js';

function track(uri: string): { uri: string; name: string; artists: string[]; album: string; durationMs: number } {
  return { uri, name: uri, artists: ['Artist'], album: '', durationMs: 200_000 };
}

describe('playlist context (single requests jump ahead of a queued playlist)', () => {
  it('marks multi-track batches but not single adds', () => {
    const q = new QueueManager();
    q.enqueue(track('single'), 'alice');
    expect(q.hasQueuedPlaylist()).toBe(false);

    q.enqueueMany([track('p1'), track('p2')], 'alice');
    expect(q.hasQueuedPlaylist()).toBe(true);
    const snap = q.getSnapshot();
    expect(snap.tracks.find((t) => t.uri === 'single')?.fromPlaylist).toBeUndefined();
    expect(snap.tracks.find((t) => t.uri === 'p1')?.fromPlaylist).toBe(true);
    expect(snap.tracks.find((t) => t.uri === 'p2')?.fromPlaylist).toBe(true);
  });

  it('marks a playlist inserted after the current track', () => {
    const q = new QueueManager();
    q.enqueue(track('current'), 'alice');
    q.setState({ playing: true });
    q.insertAfterCurrent([track('p1'), track('p2')], 'alice');
    expect(q.hasQueuedPlaylist()).toBe(true);
    expect(q.getSnapshot().tracks.map((t) => t.uri)).toEqual(['current', 'p1', 'p2']);
  });

  it('a single inserted during a playlist stays a normal single and keeps playlist context', () => {
    const q = new QueueManager();
    q.enqueueMany([track('p1'), track('p2'), track('p3')], 'alice');
    q.setState({ playing: true });

    q.insertAfterCurrent([track('wish')], 'bob');

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['p1', 'wish', 'p2', 'p3']);
    expect(snap.tracks.find((t) => t.uri === 'wish')?.fromPlaylist).toBeUndefined();
    expect(q.hasQueuedPlaylist()).toBe(true);
  });

  it('stops counting once the playlist has been played and a normal track is current', () => {
    const q = new QueueManager();
    q.enqueueMany([track('p1'), track('p2')], 'alice');
    q.enqueue(track('normal'), 'alice');
    q.next();
    q.next();
    q.next(); // current is now the normal track after the playlist
    expect(q.getCurrentTrack()?.uri).toBe('normal');
    expect(q.hasQueuedPlaylist()).toBe(false);
  });

  it('keeps the playlist marker across serialization/restore', () => {
    const q = new QueueManager();
    q.enqueueMany([track('p1'), track('p2')], 'alice');
    const restored = new QueueManager();
    restored.restore(q.serialize());
    expect(restored.hasQueuedPlaylist()).toBe(true);
  });

  it('userQueueMode switches single requests to insert only while autoplay or a playlist is active', () => {
    const q = new QueueManager();
    const b = Object.create(DiscordBot.prototype) as DiscordBot;
    const session = (active = false): Session =>
      ({ queue: q, endlessWave: { active, basic: false } }) as unknown as Session;
    const mode = (s: Session): string =>
      (b as unknown as { userQueueMode(s: Session): 'queue' | 'insert' }).userQueueMode(s);

    q.enqueue(track('normal'), 'alice');
    expect(mode(session())).toBe('queue');
    expect(mode(session(true))).toBe('insert');

    q.enqueueMany([track('p1'), track('p2')], 'alice');
    expect(q.hasQueuedPlaylist()).toBe(true);
    expect(mode(session())).toBe('insert');
  });
});
