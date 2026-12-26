/** Maximum tracks a playlist contributes to a mix / shaved copy. */
export const MIX_PLAYLIST_LIMIT = 100;

/**
 * Shrink an oversized playlist to at most `limit` tracks by sampling evenly
 * across it (first and last kept). Preserves order and covers the whole list
 * instead of taking only the first N songs.
 */
export function shavePlaylist<T>(tracks: readonly T[], limit = MIX_PLAYLIST_LIMIT): T[] {
  const max = Math.max(1, Math.floor(limit));
  if (tracks.length <= max) return [...tracks];
  if (max === 1) return [tracks[0]];
  const out: T[] = [];
  let lastIndex = -1;
  for (let i = 0; i < max; i++) {
    let idx = Math.round((i * (tracks.length - 1)) / (max - 1));
    if (idx <= lastIndex) idx = lastIndex + 1;
    if (idx >= tracks.length) break;
    out.push(tracks[idx]);
    lastIndex = idx;
  }
  return out;
}

/** Name of the auto-saved 100-song shaved copy (stays within the 60-char cap). */
export function shavedPlaylistName(name: string): string {
  const suffix = ' [100]';
  const base = name.trim().replace(/\s*\[100\]$/, '');
  return `${base.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
}
