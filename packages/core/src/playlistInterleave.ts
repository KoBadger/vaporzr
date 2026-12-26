/**
 * Interleave several playlists into one sequence, proportionally spread.
 *
 * Each source list keeps its internal order. Items are merged with smooth
 * weighted round-robin (nginx-style): every list's share of the output matches
 * its share of the total, and its items land evenly across the whole sequence —
 * a 5-track playlist mixed into a 100-track one contributes roughly every 20th
 * slot instead of exhausting itself in the first minute or clustering at the
 * end. Duplicate URIs keep only their first occurrence.
 *
 * A mixing cap keeps combined queues bounded: each list contributes at most
 * `maxPerList` tracks by default, and when the capped total exceeds
 * `maxTotal` the per-list quotas shrink proportionally (largest remainder).
 * Every list still contributes (when the total budget allows one slot each).
 */

import { camelot, harmonicDistance } from './mix.js';

interface CompatFeatures {
  energy?: number;
  tempo?: number;
  key?: number;
  mode?: number;
}

interface CompatTrack {
  features?: CompatFeatures | null;
}

/**
 * Musical fit cost between two tracks: Camelot key proximity first, then tempo
 * (half/double BPM counts as a match), then energy. Unknown features stay
 * neutral instead of blocking a pick.
 */
export function mixCompatibilityCost(a: CompatTrack, b: CompatTrack): number {
  const fa = a?.features;
  const fb = b?.features;
  if (!fa || !fb) return 0.35;
  let score = 0;
  let weight = 0;
  const ka = typeof fa.key === 'number' ? camelot(fa.key, fa.mode) : null;
  const kb = typeof fb.key === 'number' ? camelot(fb.key, fb.mode) : null;
  if (ka && kb) {
    // Camelot distance: 0 same/relative key, 1 neighbour, up to 6 opposite.
    score += Math.min(1, harmonicDistance(ka, kb) / 3) * 0.55;
    weight += 0.55;
  }
  if (typeof fa.tempo === 'number' && typeof fb.tempo === 'number' && fa.tempo > 0 && fb.tempo > 0) {
    const diff = Math.min(
      Math.abs(fa.tempo - fb.tempo),
      Math.abs(fa.tempo - fb.tempo * 2),
      Math.abs(fb.tempo - fa.tempo * 2),
    );
    score += Math.min(1, diff / 40) * 0.3;
    weight += 0.3;
  }
  if (typeof fa.energy === 'number' && typeof fb.energy === 'number') {
    score += Math.min(1, Math.abs(fa.energy - fb.energy)) * 0.15;
    weight += 0.15;
  }
  return weight > 0 ? score / weight : 0.35;
}

export interface InterleaveOptions {
  /** Max tracks taken from any single playlist (default 100). */
  maxPerList?: number;
  /** Max tracks in the combined result (default 500). */
  maxTotal?: number;
  /**
   * Pick the best-fitting remaining track from each source's turn (key/tempo/
   * energy) instead of keeping every source's original order. Source slots and
   * proportions are unchanged — only which track fills each slot is chosen.
   */
  orderByCompatibility?: boolean;
  /**
   * Shuffle each source's track pool before filling the source slots, so a
   * fresh combined mix does not open with the same first/last songs every time.
   */
  variation?: boolean;
  /** Custom transition scorer (lower is better); defaults to key/tempo/energy. */
  compatibility?: (previous: unknown, candidate: unknown) => number;
}

function shuffled<T>(input: readonly T[]): T[] {
  const out = [...input];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Re-order an existing set of upcoming mix tracks into a fresh compatible run
 * (key/tempo/energy nearest-neighbour from a random start). Never adds or drops
 * a track — callers pass only the not-yet-played list so played songs cannot
 * repeat.
 */
export function reorganizeMixTracks<T extends { uri: string; features?: CompatFeatures | null }>(
  tracks: readonly T[],
): T[] {
  if (tracks.length < 2) return [...tracks];
  const pool = shuffled(tracks);
  const startIndex = Math.floor(Math.random() * pool.length);
  const [start] = pool.splice(startIndex, 1);
  const out: T[] = [start];
  while (pool.length > 0) {
    const last = out[out.length - 1];
    let best = 0;
    let bestCost = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const cost = mixCompatibilityCost(last as CompatTrack, pool[i] as CompatTrack);
      if (cost < bestCost - 1e-9) {
        bestCost = cost;
        best = i;
      }
    }
    out.push(pool.splice(best, 1)[0]);
  }
  if (out.every((t, i) => t === tracks[i])) {
    // Guarantee a visibly different lineup on repeat taps.
    const [first, ...rest] = out;
    return [...rest, first];
  }
  return out;
}

export function interleavePlaylists<T extends { uri: string }>(
  lists: readonly (readonly T[])[],
  opts: InterleaveOptions = {},
): T[] {
  const maxPerList = Math.max(1, Math.floor(opts.maxPerList ?? 100));
  const maxTotal = Math.max(1, Math.floor(opts.maxTotal ?? 500));

  // Dedupe (within and across lists, first occurrence wins) and cap per list.
  const seen = new Set<string>();
  const cleaned: T[][] = [];
  for (const list of lists) {
    const out: T[] = [];
    for (const t of list) {
      if (!t?.uri || seen.has(t.uri)) continue;
      seen.add(t.uri);
      out.push(t);
      if (out.length >= maxPerList) break;
    }
    if (out.length) cleaned.push(out);
  }
  if (!cleaned.length) return [];

  // Shrink proportionally when the capped total busts the combined budget.
  const totalClean = cleaned.reduce((a, l) => a + l.length, 0);
  let allocated = cleaned;
  if (totalClean > maxTotal) {
    const quotas = cleaned.map((l) => Math.floor((l.length / totalClean) * maxTotal));
    let rem = maxTotal - quotas.reduce((a, b) => a + b, 0);
    const frac = cleaned
      .map((l, i) => ({ i, f: (l.length / totalClean) * maxTotal - quotas[i] }))
      .sort((a, b) => b.f - a.f || a.i - b.i);
    for (const { i } of frac) {
      if (rem <= 0) break;
      if (quotas[i] < cleaned[i].length) {
        quotas[i]++;
        rem--;
      }
    }
    // Every source list keeps at least one slot while the budget allows it.
    if (maxTotal >= cleaned.length) {
      for (let i = 0; i < cleaned.length; i++) {
        if (quotas[i] > 0 || cleaned[i].length === 0) continue;
        let donor = -1;
        for (let j = 0; j < quotas.length; j++) {
          if (quotas[j] > 1 && (donor < 0 || quotas[j] > quotas[donor])) donor = j;
        }
        if (donor < 0) break;
        quotas[donor]--;
        quotas[i] = 1;
      }
    }
    allocated = cleaned.map((l, i) => l.slice(0, quotas[i]));
  }
  if (opts.variation) allocated = allocated.map((l) => shuffled(l));
  if (allocated.length === 1) return [...allocated[0]];

  // Smooth weighted round-robin over the allocated lists. First decide WHICH
  // source gets each slot (this is what guarantees the proportional spread),
  // then optionally choose which remaining track from that source fills it.
  const weights = allocated.map((l) => l.length);
  const pointers = allocated.map(() => 0);
  const current = allocated.map(() => 0);
  const slotSources: number[] = [];
  let remaining = allocated.reduce((a, l) => a + l.length, 0);
  while (remaining > 0) {
    let totalW = 0;
    for (let i = 0; i < allocated.length; i++) {
      if (pointers[i] < allocated[i].length) totalW += weights[i];
    }
    let best = -1;
    for (let i = 0; i < allocated.length; i++) {
      if (pointers[i] >= allocated[i].length) continue;
      current[i] += weights[i];
      if (best < 0 || current[i] > current[best]) best = i;
    }
    if (best < 0) break;
    current[best] -= totalW;
    slotSources.push(best);
    pointers[best]++;
    remaining--;
  }

  if (!opts.orderByCompatibility && !opts.compatibility) {
    const next = allocated.map(() => 0);
    return slotSources.map((src) => allocated[src][next[src]++]);
  }

  const combine =
    opts.compatibility ??
    ((prev: unknown, cand: unknown) => mixCompatibilityCost(prev as CompatTrack, cand as CompatTrack));
  const queues = allocated.map((l) => [...l]);
  const result: T[] = [];
  let prev: T | null = null;
  for (const src of slotSources) {
    const pool = queues[src];
    if (pool.length === 0) continue;
    let pick = 0;
    if (prev) {
      let bestCost = Infinity;
      for (let i = 0; i < pool.length; i++) {
        const cost = combine(prev, pool[i]);
        if (cost < bestCost - 1e-9) {
          bestCost = cost;
          pick = i;
        }
      }
    }
    const [chosen] = pool.splice(pick, 1);
    result.push(chosen);
    prev = chosen;
  }
  return result;
}
