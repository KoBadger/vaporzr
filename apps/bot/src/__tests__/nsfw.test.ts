import { afterEach, describe, expect, it } from 'vitest';
import { channelIsNsfw, unhingedGlobally } from '../nsfw.js';

// The roast tone keys off this: a false negative makes HAL hold back in a room
// that is explicitly age-gated, and a false positive would make it filthy in a
// family-friendly channel. Threads are the case that used to go wrong.

describe('channelIsNsfw', () => {
  it('is false when there is no channel', () => {
    expect(channelIsNsfw(null)).toBe(false);
    expect(channelIsNsfw(undefined)).toBe(false);
  });

  it('reads the flag off a plain channel', () => {
    expect(channelIsNsfw({ nsfw: true })).toBe(true);
    expect(channelIsNsfw({ nsfw: false })).toBe(false);
  });

  it('inherits the parent flag inside a thread of an age-gated channel', () => {
    expect(channelIsNsfw({ nsfw: false, isThread: () => true, parent: { nsfw: true } })).toBe(true);
  });

  it('stays false in a thread of a normal channel', () => {
    expect(channelIsNsfw({ nsfw: false, isThread: () => true, parent: { nsfw: false } })).toBe(false);
  });

  it('stays false when the parent is not cached instead of guessing', () => {
    expect(channelIsNsfw({ nsfw: false, isThread: () => true, parentId: '123' })).toBe(false);
  });

  it('does not loop on a malformed cyclic entry', () => {
    const channel: { nsfw: boolean; parent?: unknown } = { nsfw: false };
    channel.parent = channel;
    expect(channelIsNsfw(channel)).toBe(false);
  });
});

describe('unhingedGlobally', () => {
  const prev = process.env.AMOK_UNHINGED;
  afterEach(() => {
    if (prev === undefined) delete process.env.AMOK_UNHINGED;
    else process.env.AMOK_UNHINGED = prev;
  });

  it('is off by default', () => {
    delete process.env.AMOK_UNHINGED;
    expect(unhingedGlobally()).toBe(false);
  });

  it('turns on for 1/true/yes only', () => {
    for (const value of ['1', ' true ', 'YES']) {
      process.env.AMOK_UNHINGED = value;
      expect(unhingedGlobally()).toBe(true);
    }
    process.env.AMOK_UNHINGED = '0';
    expect(unhingedGlobally()).toBe(false);
  });
});
