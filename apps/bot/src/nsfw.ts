/**
 * Whether a channel counts as age-gated.
 *
 * Discord marks text/forum/voice-text channels with `nsfw`, but a THREAD has no
 * flag of its own - it inherits the parent channel's. Checking only the channel
 * the command came from made a roast inside a thread of an age-gated channel
 * behave like a family-friendly channel, which is the opposite of what anyone
 * in that thread expects.
 */

interface MaybeNsfwChannel {
  nsfw?: boolean;
  parent?: unknown;
  parentId?: string | null;
  isThread?: () => boolean;
}

/**
 * True when the channel (or, for a thread, its parent) is age-gated.
 *
 * Walks parents defensively: a thread whose parent is not cached still has
 * `parentId`, but without the channel object there is nothing to read, so the
 * answer stays false rather than guessing.
 */
export function channelIsNsfw(channel: MaybeNsfwChannel | null | undefined): boolean {
  let current: MaybeNsfwChannel | null = channel ?? null;
  // Threads are at most one level deep in Discord, but a small bound keeps a
  // malformed cache entry from looping forever.
  for (let depth = 0; current && depth < 4; depth++) {
    if (current.nsfw === true) return true;
    const parent = current.parent as MaybeNsfwChannel | undefined;
    if (!parent || parent === current) return false;
    current = parent;
  }
  return false;
}
