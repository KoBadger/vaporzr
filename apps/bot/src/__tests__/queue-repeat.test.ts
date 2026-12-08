import { describe, expect, it } from 'vitest';
import { QueueManager } from '@vaporzr/core/queue';

function track(uri: string) {
  return { uri, name: uri, artists: [uri], album: '', durationMs: 180000, source: 'spotify' as const };
}

describe('repeat does not outlive a queue change', () => {
  it('a user add turns repeat off', () => {
    const q = new QueueManager();
    q.enqueue(track('spotify:track:a'), 'user');
    q.setState({ repeat: true });
    q.enqueue(track('spotify:track:b'), 'user');
    expect(q.getState().repeat).toBe(false);
  });

  it('a playlist load turns repeat off', () => {
    const q = new QueueManager();
    q.enqueue(track('spotify:track:a'), 'user');
    q.setState({ repeat: true });
    q.enqueueMany([track('spotify:track:b'), track('spotify:track:c')], 'user');
    expect(q.getState().repeat).toBe(false);
  });

  it('endless-wave refills keep repeat as the user set it', () => {
    const q = new QueueManager();
    q.enqueue(track('spotify:track:a'), 'user');
    q.setState({ repeat: true });
    q.enqueue(track('spotify:track:ew'), 'endless-wave', { keepCursor: true });
    expect(q.getState().repeat).toBe(true);
  });
});
