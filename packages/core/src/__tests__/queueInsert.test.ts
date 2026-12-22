import { describe, expect, it } from 'vitest';
import { QueueManager } from '../queue.js';

function track(i: number) {
  return {
    uri: `spotify:track:q${i}`,
    name: `Track ${i}`,
    artists: ['Test'],
    album: 'Test',
    durationMs: 180_000,
    source: 'spotify' as const,
  };
}

function names(q: QueueManager): string[] {
  return q.getSnapshot().tracks.map((t) => t.name);
}

describe('QueueManager.insertAfterCurrent (mix picks)', () => {
  it('places a mix right after the current track, ahead of a long queued playlist', () => {
    const q = new QueueManager();
    // Current track + a 200-track playlist already queued behind it.
    q.enqueue(track(0), 'alice');
    q.setState({ playing: true });
    q.enqueueMany(
      Array.from({ length: 200 }, (_, i) => track(i + 1)),
      'alice',
    );
    q.insertAfterCurrent([track(1000), track(1001)], 'alice', { stackRequesterBatch: true });
    expect(names(q).slice(0, 4)).toEqual(['Track 0', 'Track 1000', 'Track 1001', 'Track 1']);
  });

  it('stacks successive mixes from the same user in the order picked', () => {
    const q = new QueueManager();
    q.enqueue(track(0), 'alice');
    q.setState({ playing: true });
    q.insertAfterCurrent([track(10), track(11)], 'alice', { stackRequesterBatch: true });
    q.insertAfterCurrent([track(20), track(21)], 'alice', { stackRequesterBatch: true });
    expect(names(q).slice(0, 5)).toEqual(['Track 0', 'Track 10', 'Track 11', 'Track 20', 'Track 21']);
  });

  it('starts from a finished queue instead of refusing to play', () => {
    const q = new QueueManager();
    q.enqueue(track(0), 'alice');
    q.setState({ playing: true });
    q.markPlayedThrough();
    q.setState({ playing: false });
    q.insertAfterCurrent([track(10), track(11)], 'alice', { stackRequesterBatch: true });
    expect(q.isPlayedThrough()).toBe(false);
    expect(q.getCurrentTrack()?.name).toBe('Track 10');
  });
});
