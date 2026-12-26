import { describe, expect, it } from 'vitest';
import { shavePlaylist, shavedPlaylistName } from '../playlistShave.js';

describe('shavePlaylist', () => {
  it('leaves playlists at or below the limit untouched', () => {
    const small = [1, 2, 3];
    expect(shavePlaylist(small, 3)).toEqual([1, 2, 3]);
    expect(shavePlaylist(small, 100)).toEqual([1, 2, 3]);
  });

  it('samples 100 unique tracks across a huge playlist, keeping both ends', () => {
    const huge = Array.from({ length: 250 }, (_, i) => i);
    const out = shavePlaylist(huge, 100);
    expect(out).toHaveLength(100);
    expect(out[0]).toBe(0);
    expect(out[out.length - 1]).toBe(249);
    expect(new Set(out).size).toBe(100);
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThan(out[i - 1]);
    // Covers the middle, not just the first 100.
    expect(out.some((x) => x > 200)).toBe(true);
  });

  it('builds a distinct 60-char-safe shaved playlist name', () => {
    expect(shavedPlaylistName('EDM Bangers')).toBe('EDM Bangers [100]');
    const long = shavedPlaylistName('x'.repeat(80));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith(' [100]')).toBe(true);
    expect(shavedPlaylistName('EDM Bangers [100]')).toBe('EDM Bangers [100]');
  });
});
