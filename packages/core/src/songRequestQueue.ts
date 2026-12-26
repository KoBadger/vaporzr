/**
 * Durable queue of typed song requests (`V@p` / `/play`, `V@i` / `/insert`).
 *
 * Users can paste songs faster than YouTube/Spotify lookups resolve; each
 * request is captured immediately, persisted so a restart does not lose it,
 * and processed in order per guild.
 */
export interface SongRequestItem {
  id: string;
  guildId: string;
  channelId: string;
  messageId?: string;
  userId: string;
  username: string;
  query: string;
  kind: 'play' | 'insert';
  createdAt: number;
}

function isItem(value: unknown): value is SongRequestItem {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.guildId === 'string' &&
    typeof v.channelId === 'string' &&
    typeof v.userId === 'string' &&
    typeof v.username === 'string' &&
    typeof v.query === 'string' &&
    (v.kind === 'play' || v.kind === 'insert')
  );
}

export class SongRequestQueue {
  private items: SongRequestItem[] = [];

  constructor(initial: unknown = []) {
    this.load(initial);
  }

  /** Replace contents from persisted JSON (invalid entries are ignored). */
  load(raw: unknown): void {
    if (!Array.isArray(raw)) {
      this.items = [];
      return;
    }
    this.items = raw.filter(isItem).map((r) => ({ ...r, createdAt: Number(r.createdAt) || Date.now() }));
  }

  get size(): number {
    return this.items.length;
  }

  all(): SongRequestItem[] {
    return this.items.map((r) => ({ ...r }));
  }

  enqueue(item: SongRequestItem): number {
    this.items.push({ ...item });
    return this.pendingForGuild(item.guildId);
  }

  pendingForGuild(guildId: string): number {
    let n = 0;
    for (const item of this.items) if (item.guildId === guildId) n++;
    return n;
  }

  /** Remove and return the oldest pending request for a guild. */
  nextForGuild(guildId: string): SongRequestItem | undefined {
    const index = this.items.findIndex((r) => r.guildId === guildId);
    if (index < 0) return undefined;
    const [item] = this.items.splice(index, 1);
    return { ...item };
  }
}
