import { describe, expect, it } from 'vitest';
import { QueueManager } from '@vaporzr/core/queue';

function track(uri: string) {
  return { uri, name: uri, artists: ['Artist'], album: '', durationMs: 180_000, source: 'spotify' as const };
}

describe('background queue changes preserve the cursor', () => {
  it('background insert while paused/idle keeps the cursor on the current track', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');
    q.setState({ playing: false });

    q.insertUserBatch([track('mood')], 'mood-flow', { keepCursor: true, background: true });

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'mood']);
    expect(snap.currentIndex).toBe(0);
    expect(q.getCurrentTrack()?.uri).toBe('a');
  });

  it('background insert while playing keeps the cursor on the playing track', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');
    q.setState({ playing: true });

    q.insertUserBatch([track('mood')], 'mood-flow', { keepCursor: true, background: true });

    const snap = q.getSnapshot();
    expect(snap.currentIndex).toBe(0);
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'mood']);
  });

  it('background insert on a finished queue selects the first new track', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');
    q.next();
    q.markPlayedThrough();

    q.insertUserBatch([track('mood')], 'mood-flow', { keepCursor: true, background: true });

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'mood']);
    expect(snap.currentIndex).toBe(2);
    expect(q.isPlayedThrough()).toBe(false);
  });

  it('background enqueue on a finished queue selects the first new track', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');
    q.markPlayedThrough();

    q.enqueue(track('c'), 'endless-wave', { keepCursor: true, background: true });

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'c']);
    expect(snap.currentIndex).toBe(2);
    expect(q.isPlayedThrough()).toBe(false);
  });

  it('background enqueue on an idle unfinished queue leaves the cursor alone', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');

    q.enqueue(track('c'), 'endless-wave', { keepCursor: true, background: true });

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'c']);
    expect(snap.currentIndex).toBe(0);
  });

  it('user inserts still move the cursor when idle', () => {
    const q = new QueueManager();
    q.enqueue(track('a'), 'user');
    q.enqueue(track('b'), 'user');

    q.insertUserBatch([track('x')], 'user');

    const snap = q.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['a', 'b', 'x']);
    expect(snap.currentIndex).toBe(2);
  });
});
