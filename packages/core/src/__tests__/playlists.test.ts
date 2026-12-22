import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { PlaylistStore, type SavedTrack } from '../playlists.js';

const GUILD = '911777109083566111';

function track(i: number): SavedTrack {
  return {
    uri: `spotify:track:test${i}`,
    name: `Track ${i}`,
    artists: ['Test'],
    album: 'Test',
    durationMs: 180_000,
    source: 'spotify',
  };
}

describe('PlaylistStore name lookup', () => {
  let dir: string;
  let prevDataDir: string;
  let store: PlaylistStore;

  beforeEach(() => {
    prevDataDir = config.dataDir;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-playlists-'));
    config.dataDir = dir;
    store = new PlaylistStore();
  });

  afterEach(() => {
    config.dataDir = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds a multi-word playlist by its full name (case/space-insensitive)', () => {
    store.save(GUILD, '❤️ Favorites', [track(1)]);
    expect(store.get(GUILD, '❤️ Favorites')?.tracks).toHaveLength(1);
    expect(store.get(GUILD, '  ❤️   favorites ')?.tracks).toHaveLength(1);
  });

  it('resolves a long URL-named playlist by the 60-char name V@pl displays', () => {
    const url = 'https://open.spotify.com/track/3OJsL2klFh0F8uOUOVZJYZ?si=30e36b80f345401f';
    store.save(GUILD, url, [track(1), track(2)]);
    const shown = store.list(GUILD)[0].name;
    expect(shown.length).toBeLessThanOrEqual(60);
    expect(store.get(GUILD, shown)?.tracks).toHaveLength(2);
  });

  it('still finds a legacy entry keyed by the full name while displaying the short one', () => {
    // Shape written before the fix: key is the full 73-char URL, name is cut at 60.
    const full = 'https://open.spotify.com/track/3ojsl2klfh0f8uouovzjyz?si=30e36b80f345401f';
    const legacyName = 'https://open.spotify.com/track/3OJsL2klFh0F8uOUOVZJYZ?si=30e';
    const file = path.join(dir, 'playlists', `${GUILD}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ [full]: { name: legacyName, tracks: [track(1)], updatedAt: 1 } }));
    const fresh = new PlaylistStore();
    expect(fresh.get(GUILD, legacyName)?.name).toBe(legacyName);
    // Re-saving under the shown name migrates the key instead of duplicating the row.
    fresh.save(GUILD, legacyName, [track(1), track(2)]);
    expect(fresh.list(GUILD)).toHaveLength(1);
  });

  it('matches a unique prefix, but refuses an ambiguous one', () => {
    store.save(GUILD, 'Late Night Drive', [track(1)]);
    store.save(GUILD, 'Late Morning', [track(2)]);
    expect(store.get(GUILD, 'late night')?.name).toBe('Late Night Drive');
    expect(store.get(GUILD, 'late')).toBeNull();
  });

  it('delete and setCrossfade work through the resolved name', () => {
    store.save(GUILD, 'Chill Mix Two', [track(1)]);
    expect(store.setCrossfade(GUILD, 'chill mix two', 8000)).toBe(true);
    expect(store.get(GUILD, 'Chill Mix Two')?.crossfadeMs).toBe(8000);
    expect(store.delete(GUILD, 'CHILL MIX TWO')).toBe(true);
    expect(store.list(GUILD)).toHaveLength(0);
  });

  it('appendTrack adds to an existing playlist with a multi-word name', () => {
    store.save(GUILD, '❤️ Favorites', [track(1)]);
    store.appendTrack(GUILD, '❤️ Favorites', track(2));
    expect(store.get(GUILD, '❤️ Favorites')?.tracks).toHaveLength(2);
  });
});
