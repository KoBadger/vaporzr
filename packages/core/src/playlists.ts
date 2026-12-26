import fs from 'node:fs';
import path from 'node:path';
import { config } from '@vaporzr/core/config';
import { writeJsonAtomicSync } from './jsonFile.js';

/** A queueable track persisted in a saved playlist (stream URL resolved on load). */
export interface SavedTrack {
  uri: string;
  name: string;
  artists: string[];
  album: string;
  durationMs: number;
  source: string;
  image?: string;
}

export interface SavedPlaylist {
  name: string;
  tracks: SavedTrack[];
  updatedAt: number;
  /** Optional crossfade preset applied when this vibe is loaded. */
  crossfadeMs?: number;
  /** Original playlist link(s) this saved playlist came from, for clickable listings. */
  sourceUrls?: string[];
}

const MAX_PER_GUILD = 25;
const MAX_TRACKS = 200;
const MAX_NAME = 60;

/** The name as stored/displayed: trimmed and bounded so `V@pl` shows all of it. */
function displayName(name: string): string {
  return name.trim().slice(0, MAX_NAME);
}

/**
 * Lookup key for a name. Bounded like `displayName` so a name shown in `V@pl`
 * is always typeable back into `V@load` / `V@mix` — a long URL used to be keyed
 * by the full string while displayed cut at 60 chars, so copying the listed
 * name never matched.
 */
function normalizeName(name: string): string {
  return displayName(name).toLowerCase().replace(/\s+/g, ' ');
}

/** Per-guild saved playlists (favorites), persisted to data/playlists/<guildId>.json. */
export class PlaylistStore {
  private cache = new Map<string, Record<string, SavedPlaylist>>();

  private fileFor(guildId: string): string {
    return path.join(config.dataDir, 'playlists', `${guildId}.json`);
  }

  private load(guildId: string): Record<string, SavedPlaylist> {
    const cached = this.cache.get(guildId);
    if (cached) return cached;
    let data: Record<string, SavedPlaylist> = {};
    try {
      data = JSON.parse(fs.readFileSync(this.fileFor(guildId), 'utf8')) as Record<string, SavedPlaylist>;
      if (!data || typeof data !== 'object') data = {};
    } catch {
      data = {};
    }
    this.cache.set(guildId, data);
    return data;
  }

  private persist(guildId: string): void {
    const data = this.load(guildId);
    try {
      writeJsonAtomicSync(this.fileFor(guildId), data);
    } catch (err) {
      console.warn('[playlists] save failed:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * Actual stored key for a user-typed name: exact match first, then the
   * stored display name (legacy entries keyed by a longer full string), then a
   * unique prefix/substring match. Returns null when nothing or several match.
   */
  private findKey(guildId: string, name: string): string | null {
    const data = this.load(guildId);
    const keys = Object.keys(data);
    const q = normalizeName(name).replace(/\s+/g, ' ');
    if (!q) return null;
    if (data[q]) return q;
    const byDisplay = keys.find((k) => normalizeName(data[k]?.name ?? '') === q);
    if (byDisplay) return byDisplay;
    const partial = keys.filter(
      (k) => k.startsWith(q) || normalizeName(data[k]?.name ?? '').startsWith(q) || k.includes(q),
    );
    return partial.length === 1 ? partial[0] : null;
  }

  list(guildId: string): SavedPlaylist[] {
    return Object.values(this.load(guildId)).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(guildId: string, name: string): SavedPlaylist | null {
    const key = this.findKey(guildId, name);
    return key ? this.load(guildId)[key] : null;
  }

  save(
    guildId: string,
    name: string,
    tracks: SavedTrack[],
    opts?: { sourceUrls?: string[] },
  ): { ok: boolean; error?: string; tracks?: number } {
    const key = normalizeName(name);
    if (!key) return { ok: false, error: 'Provide a name, e.g. `V@save late-night`.' };
    if (tracks.length === 0) return { ok: false, error: 'Nothing to save — the queue is empty.' };
    const data = this.load(guildId);
    const legacyKey = this.findKey(guildId, name);
    const existingKey = data[key] ? key : legacyKey;
    if (!existingKey && Object.keys(data).length >= MAX_PER_GUILD) {
      return { ok: false, error: `You already have ${MAX_PER_GUILD} playlists — delete one first.` };
    }
    const trimmed = tracks.slice(0, MAX_TRACKS);
    const previous = existingKey ? data[existingKey] : undefined;
    const sourceUrls = [
      ...new Set((opts?.sourceUrls ?? []).map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u))),
    ].slice(0, 6);
    // A pre-fix entry keyed by a full URL moves to its display-name key on
    // re-save (no duplicate row in V@pl).
    if (existingKey && existingKey !== key) delete data[existingKey];
    data[key] = {
      name: displayName(name),
      tracks: trimmed,
      updatedAt: Date.now(),
      crossfadeMs: previous?.crossfadeMs,
      ...(sourceUrls.length ? { sourceUrls } : previous?.sourceUrls?.length ? { sourceUrls: previous.sourceUrls } : {}),
    };
    this.persist(guildId);
    return { ok: true, tracks: trimmed.length };
  }

  /** Store the crossfade preset that belongs to a vibe (0 = off). */
  setCrossfade(guildId: string, name: string, ms: number): boolean {
    const key = this.findKey(guildId, name);
    const data = this.load(guildId);
    const pl = key ? data[key] : undefined;
    if (!pl) return false;
    pl.crossfadeMs = Math.max(0, Math.min(15_000, Math.round(ms)));
    pl.updatedAt = Date.now();
    this.persist(guildId);
    return true;
  }

  /** Append a track to a playlist (creating it if needed), skipping exact dupes. */
  appendTrack(guildId: string, name: string, track: SavedTrack): void {
    const data = this.load(guildId);
    const key = this.findKey(guildId, name) ?? normalizeName(name);
    const pl = data[key] ?? (data[key] = { name: displayName(name), tracks: [], updatedAt: Date.now() });
    if (pl.tracks.some((t) => t.uri === track.uri)) return;
    pl.tracks.push(track);
    if (pl.tracks.length > MAX_TRACKS) pl.tracks.splice(0, pl.tracks.length - MAX_TRACKS);
    pl.updatedAt = Date.now();
    this.persist(guildId);
  }

  delete(guildId: string, name: string): boolean {
    const key = this.findKey(guildId, name);
    const data = this.load(guildId);
    if (!key || !data[key]) return false;
    delete data[key];
    this.persist(guildId);
    return true;
  }
}

/** Process-wide saved-playlist store shared by Discord commands and the panel. */
export const playlistStore = new PlaylistStore();
