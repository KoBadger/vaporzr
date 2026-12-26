/** Persisted history of combined mixes, used to suggest common pairings. */
export interface MixHistoryEntry {
  names: string[];
  at: number;
}

export interface MixSuggestion {
  name: string;
  score: number;
  pairedWith?: string;
  count: number;
}

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** Return a fresh history with a new mix appended (newest first, capped). */
export function recordMixHistory(
  history: readonly MixHistoryEntry[],
  names: readonly string[],
  at = Date.now(),
  maxEntries = 200,
): MixHistoryEntry[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    const key = norm(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    clean.push(trimmed);
  }
  if (clean.length < 2) return history.map((h) => ({ ...h }));
  return [{ names: clean, at }, ...history.map((h) => ({ ...h }))].slice(0, Math.max(1, maxEntries));
}

/**
 * Rank saved playlist candidates for `V@mix add`, preferring those that have
 * appeared alongside any playlist already in the active mix. Recent pairings
 * weigh more than old ones; candidates never seen get score 0 in input order.
 */
export function rankMixAddSuggestions(
  history: readonly MixHistoryEntry[],
  candidates: readonly string[],
  activeNames: readonly string[],
  now = Date.now(),
): MixSuggestion[] {
  const active = new Set(activeNames.map(norm).filter(Boolean));
  const stats = new Map<string, { score: number; count: number; partners: Map<string, number> }>();
  for (const cand of candidates) {
    stats.set(norm(cand), { score: 0, count: 0, partners: new Map() });
  }
  for (const entry of history) {
    const ageDays = Math.max(0, now - entry.at) / 86_400_000;
    const recency = 1 / (1 + ageDays / 30);
    const entryNorm = entry.names.map(norm);
    for (let i = 0; i < entry.names.length; i++) {
      const key = entryNorm[i];
      const st = stats.get(key);
      if (!st) continue;
      let overlapped: string[] = [];
      if (active.size > 0) {
        overlapped = entry.names.filter((n, j) => j !== i && active.has(entryNorm[j]));
      }
      if (overlapped.length > 0) {
        st.score += recency;
        st.count += 1;
        for (const partner of overlapped) {
          const pk = norm(partner);
          st.partners.set(pk, (st.partners.get(pk) ?? 0) + 1);
        }
      } else {
        // Mild recency nudge so playlists from recent mixes still surface.
        st.score += recency * 0.05;
      }
    }
  }
  const candidateByKey = new Map(candidates.map((name, i) => [norm(name), { name, i }]));
  return candidates
    .map((name, index) => {
      const key = norm(name);
      const st = stats.get(key)!;
      let pairedWith: string | undefined;
      let bestPartnerCount = 0;
      for (const [pk, count] of st.partners) {
        if (count > bestPartnerCount) {
          bestPartnerCount = count;
          pairedWith = candidateByKey.get(pk)?.name ?? activeNames.find((a) => norm(a) === pk);
        }
      }
      return { name, score: st.score, count: st.count, pairedWith, index };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ name, score, count, pairedWith }) => ({ name, score, count, pairedWith }));
}
