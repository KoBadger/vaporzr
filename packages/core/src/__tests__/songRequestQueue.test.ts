import { describe, expect, it } from 'vitest';
import { SongRequestQueue, type SongRequestItem } from '../songRequestQueue.js';

const req = (id: string, guildId = 'g1', query = id): SongRequestItem => ({
  id,
  guildId,
  channelId: 'c1',
  userId: 'u1',
  username: 'tester',
  query,
  kind: 'play',
  createdAt: 1,
});

describe('SongRequestQueue', () => {
  it('keeps FIFO order per guild and leaves other guilds alone', () => {
    const q = new SongRequestQueue();
    expect(q.enqueue(req('a'))).toBe(1);
    expect(q.enqueue(req('x', 'g2'))).toBe(1);
    expect(q.enqueue(req('b'))).toBe(2);
    expect(q.pendingForGuild('g1')).toBe(2);
    expect(q.nextForGuild('g1')?.id).toBe('a');
    expect(q.nextForGuild('g1')?.id).toBe('b');
    expect(q.nextForGuild('g1')).toBeUndefined();
    expect(q.pendingForGuild('g2')).toBe(1);
  });

  it('round-trips through persisted JSON and ignores malformed entries', () => {
    const q = new SongRequestQueue();
    q.enqueue(req('a'));
    q.enqueue({ ...req('b'), kind: 'insert' });
    const restored = new SongRequestQueue([...q.all(), { nope: true }, null, 'bad']);
    expect(restored.size).toBe(2);
    expect(restored.all().map((r) => r.kind)).toEqual(['play', 'insert']);
    expect(restored.nextForGuild('g1')?.query).toBe('a');
  });

  it('does not mutate stored items when returning copies', () => {
    const q = new SongRequestQueue([req('a')]);
    const all = q.all();
    all[0].query = 'changed';
    expect(q.all()[0].query).toBe('a');
  });
});
