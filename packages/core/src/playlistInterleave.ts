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

export interface InterleaveOptions {
  /** Max tracks taken from any single playlist (default 100). */
  maxPerList?: number;
  /** Max tracks in the combined result (default 500). */
  maxTotal?: number;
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
  if (allocated.length === 1) return [...allocated[0]];

  // Smooth weighted round-robin over the allocated lists.
  const weights = allocated.map((l) => l.length);
  const pointers = allocated.map(() => 0);
  const current = allocated.map(() => 0);
  const result: T[] = [];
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
    result.push(allocated[best][pointers[best]++]);
    remaining--;
  }
  return result;
}
