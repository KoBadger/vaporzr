import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { VoiceManager } from '../voice.js';

/**
 * At a track handoff the Discord player can go Idle (its resource ended)
 * while the next track's PCM feed is already flowing. The Idle handler used
 * to just null the stream/resource pointers and wait — those chunks were
 * dropped as "orphaned" and the room heard silence at the start of the next
 * song. It now fires the same orphaned-feed signal playback registered, so
 * the feed rebuilds immediately.
 */
describe('VoiceManager player Idle while PCM is expected', () => {
  function wired() {
    const v = new VoiceManager();
    const conn = new EventEmitter() as EventEmitter & Record<string, unknown>;
    conn.subscribe = () => {};
    conn.prepareAudioPacket = () => undefined;
    conn.receiver = { speaking: new EventEmitter() };
    conn.state = { status: 'ready' };
    (v as unknown as { wireConnection(c: unknown): void }).wireConnection(conn);
    const player = (v as unknown as { player: EventEmitter }).player;
    return { v, player };
  }

  it('notifies the orphaned-feed rebuild as soon as the player goes Idle', () => {
    const { v, player } = wired();
    const raw = v as unknown as Record<string, unknown>;
    const resource = { id: 'res1' };
    raw.resource = resource;
    raw.stream = { id: 'stream1' };
    raw.expectingPcm = true;
    const orphaned = vi.fn();
    v.setOnFeedOrphaned(orphaned);

    player.emit('stateChange', { resource, status: 'playing' }, { resource, status: 'idle' });

    expect(raw.resource).toBeNull();
    expect(raw.stream).toBeNull();
    expect(orphaned).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the ended resource is not the current one', () => {
    const { v, player } = wired();
    const raw = v as unknown as Record<string, unknown>;
    raw.resource = { id: 'current' };
    raw.stream = { id: 'stream1' };
    raw.expectingPcm = true;
    const orphaned = vi.fn();
    v.setOnFeedOrphaned(orphaned);

    // A stale Idle from a replaced resource must not clobber the new stream.
    player.emit(
      'stateChange',
      { resource: { id: 'old' }, status: 'playing' },
      { resource: { id: 'old' }, status: 'idle' },
    );

    expect(raw.resource).toEqual({ id: 'current' });
    expect(orphaned).not.toHaveBeenCalled();
  });
});
