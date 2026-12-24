/**
 * Playlist "mixes": the pieces behind `V@mix`, kept pure so ordering and
 * clustering are testable without Discord or a network.
 *
 * Three ideas, one command:
 *  - CLUSTERS: group a playlist into Spotify-Mix-style buckets by vibe
 *    (energy/tempo/valence), each with a human label.
 *  - FLOW: order a bucket so consecutive tracks fit together (energy arc,
 *    compatible musical keys, close tempos).
 *  - MIX MODE: the set is queued in that order and played with longer blends
 *    (see the crossfade bridge in playback).
 *
 * Features come from two places and are optional per track: the local audio
 * analyzer (feature-store.json) and the Spotify audio-features API. Tracks the
 * bot has never played have none, so every function must cope with null.
 */
import type { SavedTrack } from './playlists.js';
import type { AudioFeatures } from './spotify.js';

export type MixFeatures = Partial<
  Pick<AudioFeatures, 'energy' | 'tempo' | 'valence' | 'danceability' | 'key' | 'mode'>
>;

/** A playlist entry plus whatever audio features are known for it. */
export interface MixTrack extends SavedTrack {
  features: MixFeatures | null;
}

export interface MixCluster {
  /** Stable index used as the select-menu value. */
  index: number;
  label: string;
  emoji: string;
  tracks: MixTrack[];
  avgEnergy: number | null;
  avgTempo: number | null;
  /** Most frequent artists, for the embed line. */
  artists: string[];
}

export type MixOrder = 'vibe' | 'energy' | 'key';

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

const energyOf = (t: MixTrack): number | null =>
  t.features && typeof t.features.energy === 'number' ? clamp01(t.features.energy) : null;

const tempoOf = (t: MixTrack): number | null =>
  t.features && typeof t.features.tempo === 'number' && t.features.tempo > 0 ? t.features.tempo : null;

/** Average of the non-null values, or null when there are none. */
function avg(values: (number | null)[]): number | null {
  const real = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (real.length === 0) return null;
  return real.reduce((a, b) => a + b, 0) / real.length;
}

/**
 * Camelot wheel code ("8B") for a Spotify key/mode pair, or null.
 * Spotify: key 0 = C … 11 = B; mode 1 = major, 0 = minor.
 * Wheel: A minor and C major sit at 8A / 8B; minor keys map to their relative
 * major (k + 3) mod 12 and each chromatic step advances by a fifth (7 semitones
 * mod 12). Only ADJACENCY matters below.
 */
export function camelot(key: number | undefined, mode: number | undefined): string | null {
  // -1 (and non-integers outside 0..11) mean "unknown" in Spotify/audioFeatures;
  // treating -1 as key 11 would invent a key and cause false harmonic matches.
  if (key === undefined || !Number.isFinite(key) || key < 0 || key >= 12) return null;
  const k = ((Math.round(key) % 12) + 12) % 12;
  const major = mode === undefined ? true : mode !== 0;
  // Circle-of-fifths position of the (relative-major) key: C = 8B, A minor = 8A.
  const p = major ? k : (k + 3) % 12;
  const n = (8 + 7 * p) % 12 || 12;
  return `${n}${major ? 'B' : 'A'}`;
}

/** Distance on the Camelot wheel: 0 = same, 1 = neighbour, … up to 6. */
export function harmonicDistance(a: string | null, b: string | null): number {
  if (!a || !b) return 3;
  const na = Number.parseInt(a, 10);
  const nb = Number.parseInt(b, 10);
  const sa = a.endsWith('A') ? 0 : 1;
  const sb = b.endsWith('A') ? 0 : 1;
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return 3;
  const step = Math.min(Math.abs(na - nb), 12 - Math.abs(na - nb));
  // Same number across A/B is also a valid mix (relative major/minor).
  return step + (sa === sb ? 0 : step === 0 ? 1 : 0.5);
}

interface Vec {
  energy: number;
  tempo: number;
  valence: number;
  danceability: number;
}

function vectorOf(t: MixTrack): Vec | null {
  const f = t.features;
  if (!f) return null;
  return {
    energy: clamp01(f.energy ?? 0.5),
    tempo: clamp01((f.tempo ?? 120) / 180),
    valence: clamp01(f.valence ?? 0.5),
    danceability: clamp01(f.danceability ?? 0.5),
  };
}

function dist2(a: Vec, b: Vec): number {
  const de = a.energy - b.energy;
  const dt = a.tempo - b.tempo;
  const dv = a.valence - b.valence;
  const dd = a.danceability - b.danceability;
  // Energy dominates what a listener calls "vibe"; tempo is in its own scale.
  return de * de * 4 + dt * dt * 2 + dv * dv + dd * dd;
}

/**
 * Labels for `k` energy-ranked clusters. Deliberately plain words a listener
 * would use, not genre guesses: features cannot tell jazz from techno.
 */
function labelFor(rank: number, k: number): { label: string; emoji: string } {
  if (k <= 1) return { label: 'The whole thing', emoji: '🎧' };
  if (k === 2) return rank === 0 ? { label: 'Chill', emoji: '🌙' } : { label: 'Peak', emoji: '🔥' };
  if (k === 3) {
    return [
      { label: 'Warm-up', emoji: '🌙' },
      { label: 'Groove', emoji: '🌿' },
      { label: 'Peak', emoji: '🔥' },
    ][rank];
  }
  return [
    { label: 'Warm-up', emoji: '🌙' },
    { label: 'Groove', emoji: '🌿' },
    { label: 'Drive', emoji: '⚡' },
    { label: 'Peak', emoji: '🔥' },
  ][rank];
}

function topArtists(tracks: MixTrack[], limit = 3): string[] {
  const counts = new Map<string, number>();
  for (const t of tracks) {
    for (const a of t.artists ?? []) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([a]) => a);
}

/**
 * Group a playlist into vibe clusters. Deterministic k-means (fixed seeding and
 * iteration count), sorted from calm to intense. Tracks without features are
 * spread over the clusters so nothing disappears from the mix.
 */
export function clusterTracks(tracks: MixTrack[], opts: { maxClusters?: number } = {}): MixCluster[] {
  if (tracks.length === 0) return [];
  const maxK = Math.max(1, Math.min(opts.maxClusters ?? 4, tracks.length));
  const withVec = tracks.filter((t) => vectorOf(t) !== null);
  if (withVec.length < 2) {
    const k = 1;
    const { label, emoji } = labelFor(0, k);
    return [
      {
        index: 0,
        label,
        emoji,
        tracks: [...tracks],
        avgEnergy: avg(tracks.map(energyOf)),
        avgTempo: avg(tracks.map(tempoOf)),
        artists: topArtists(tracks),
      },
    ];
  }
  const k = Math.max(1, Math.min(maxK, Math.round(Math.sqrt(withVec.length))));
  const vecs = withVec.map((t) => vectorOf(t)!);
  // Seed by energy order at even spacing: stable across runs, and the seeds
  // start far apart instead of collapsing into one blob.
  const byEnergy = vecs.map((v, i) => ({ v, i })).sort((a, b) => a.v.energy - b.v.energy);
  let centroids: Vec[] = Array.from({ length: k }, (_, j) => {
    const pick = byEnergy[Math.floor((j + 0.5) * (byEnergy.length / k))];
    return { ...pick.v };
  });
  const assignment = new Array<number>(withVec.length).fill(0);
  for (let iter = 0; iter < 10; iter++) {
    let moved = false;
    withVec.forEach((t, i) => {
      const v = vectorOf(t)!;
      let best = 0;
      let bestD = Infinity;
      centroids.forEach((c, ci) => {
        const d = dist2(v, c);
        if (d < bestD) {
          bestD = d;
          best = ci;
        }
      });
      if (assignment[i] !== best) {
        assignment[i] = best;
        moved = true;
      }
    });
    const sums: { v: Vec; n: number }[] = centroids.map((c) => ({
      v: { ...c, energy: 0, tempo: 0, valence: 0, danceability: 0 },
      n: 0,
    }));
    withVec.forEach((t, i) => {
      const s = sums[assignment[i]];
      const v = vectorOf(t)!;
      s.v.energy += v.energy;
      s.v.tempo += v.tempo;
      s.v.valence += v.valence;
      s.v.danceability += v.danceability;
      s.n++;
    });
    centroids = sums.map((s, ci) =>
      s.n === 0
        ? centroids[ci]
        : {
            energy: s.v.energy / s.n,
            tempo: s.v.tempo / s.n,
            valence: s.v.valence / s.n,
            danceability: s.v.danceability / s.n,
          },
    );
    if (!moved) break;
  }
  // Buckets by centroid energy, calm first.
  const order = centroids
    .map((c, i) => ({ i, e: c.energy }))
    .sort((a, b) => a.e - b.e)
    .map((x) => x.i);
  const buckets: MixTrack[][] = order.map(() => []);
  withVec.forEach((t, i) => buckets[order.indexOf(assignment[i])].push(t));
  // Featureless tracks: round-robin from the calmest bucket so they stay
  // playable instead of ending up in a hidden corner.
  const unknown = tracks.filter((t) => vectorOf(t) === null);
  unknown.forEach((t, i) => buckets[i % buckets.length].push(t));

  const filled = buckets.filter((b) => b.length > 0);
  return filled.map((b, rank) => {
    const { label, emoji } = labelFor(rank, filled.length);
    return {
      index: rank,
      label,
      emoji,
      tracks: b,
      avgEnergy: avg(b.map(energyOf)),
      avgTempo: avg(b.map(tempoOf)),
      artists: topArtists(b),
    };
  });
}

/**
 * Order tracks for continuous listening.
 *  - energy: a straight arc, calm to intense.
 *  - key: harmonic mixing, following the Camelot wheel.
 *  - vibe: an energy arc whose neighbours are then nudged for key/tempo fit.
 */
export function orderForFlow(tracks: MixTrack[], mode: MixOrder = 'vibe'): MixTrack[] {
  if (tracks.length < 2) return [...tracks];
  const e = (t: MixTrack): number => energyOf(t) ?? 0.5;
  const t0 = (t: MixTrack): number => tempoOf(t) ?? 120;
  const key = (t: MixTrack): string | null => camelot(t.features?.key, t.features?.mode);

  if (mode === 'energy') return [...tracks].sort((a, b) => e(a) - e(b) || t0(a) - t0(b));

  if (mode === 'key') {
    const pool = [...tracks].sort((a, b) => e(a) - e(b));
    const out: MixTrack[] = [pool.shift()!];
    const cost = (a: MixTrack, b: MixTrack): number =>
      harmonicDistance(key(a), key(b)) * 2 + Math.abs(t0(a) - t0(b)) / 20 + Math.abs(e(a) - e(b));
    while (pool.length > 0) {
      const last = out[out.length - 1];
      let best = 0;
      let bestScore = Infinity;
      pool.forEach((cand, i) => {
        const score = cost(last, cand);
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      });
      out.push(pool.splice(best, 1)[0]);
    }
    // Greedy nearest-neighbour can strand the last tracks; a 2-opt pass removes
    // the worst jumps. Reversing out[i+1..j] only changes two boundary edges
    // (i→i+1 and j→j+1) and `cost` is symmetric, so scoring a candidate is O(1)
    // instead of re-walking the whole path. That lets us polish full clusters
    // (100-250 tracks) instead of skipping 2-opt above 60 tracks.
    if (out.length <= 250) {
      for (let pass = 0; pass < 4; pass++) {
        let improved = false;
        for (let i = 0; i < out.length - 1; i++) {
          for (let j = i + 2; j < out.length; j++) {
            const before = cost(out[i], out[i + 1]) + (j + 1 < out.length ? cost(out[j], out[j + 1]) : 0);
            const after = cost(out[i], out[j]) + (j + 1 < out.length ? cost(out[i + 1], out[j + 1]) : 0);
            if (after < before - 1e-9) {
              let a = i + 1;
              let b = j;
              while (a < b) {
                const tmp = out[a];
                out[a] = out[b];
                out[b] = tmp;
                a++;
                b--;
              }
              improved = true;
            }
          }
        }
        if (!improved) break;
      }
    }
    return out;
  }

  // vibe: arc first, then a local window sort for smooth adjacency.
  const out = [...tracks].sort((a, b) => e(a) - e(b) || t0(a) - t0(b));
  const window = 4;
  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i];
    let best = i + 1;
    let bestScore = Infinity;
    const end = Math.min(out.length, i + 1 + window);
    for (let j = i + 1; j < end; j++) {
      const cand = out[j];
      const score =
        harmonicDistance(key(cur), key(cand)) * 2 + Math.abs(t0(cand) - t0(cur)) / 25 + Math.abs(e(cand) - e(cur)) * 2;
      if (score < bestScore) {
        bestScore = score;
        best = j;
      }
    }
    if (best !== i + 1) {
      [out[i + 1], out[best]] = [out[best], out[i + 1]];
    }
  }
  return out;
}

/** One-line summary for an embed field. */
export function describeCluster(c: MixCluster): string {
  const parts = [`${c.tracks.length} track${c.tracks.length === 1 ? '' : 's'}`];
  if (c.avgTempo !== null) parts.push(`${Math.round(c.avgTempo)} BPM`);
  if (c.avgEnergy !== null) parts.push(`${Math.round(c.avgEnergy * 100)}% energy`);
  const line = parts.join(' · ');
  return c.artists.length > 0 ? `${line}\n${c.artists.join(', ')}` : line;
}

/**
 * The combined option: clusters run calm to peak, and each cluster is ordered
 * harmonically inside itself. Queued as one set it is "grouped, ordered,
 * blended" in a single pick.
 */
export function buildFullMix(tracks: MixTrack[], maxClusters?: number): MixTrack[] {
  return clusterTracks(tracks, { maxClusters }).flatMap((c) => orderForFlow(c.tracks, 'key'));
}

/**
 * Plain-language descriptions of every mix option, shared by the command
 * embed, the help text and the select menu so they can never drift apart.
 */
export interface MixModeInfo {
  id: MixOrder | 'full';
  label: string;
  emoji: string;
  /** One line, for select-menu descriptions (Discord caps those at 100). */
  short: string;
  /** Layman explanation for the embed. */
  detail: string;
}

export const MIX_MODE_INFO: MixModeInfo[] = [
  {
    id: 'vibe',
    label: 'Flow',
    emoji: '🌊',
    short: 'Smooth ride: calm to peak, neighbours matched by feel.',
    detail:
      'Starts calm and builds up, and only puts two songs next to each other when they share a feel, a tempo range and a compatible key. The all-rounder: pick it and let the set ride.',
  },
  {
    id: 'key',
    label: 'Harmonic',
    emoji: '🎼',
    short: 'DJ-style key matching so nothing clashes.',
    detail:
      'Lines the songs up along the Camelot wheel so each next track is in a neighbouring musical key. Melodies and basslines sit together instead of fighting. Best for dance and electronic sets.',
  },
  {
    id: 'energy',
    label: 'Energy',
    emoji: '📈',
    short: 'A straight ramp from quietest to loudest.',
    detail:
      'Ignores key and just climbs from the softest song to the hardest. Best when you want a deliberate build for a specific moment.',
  },
  {
    id: 'full',
    label: 'Full mix',
    emoji: '🎛️',
    short: 'All three combined: grouped, ordered, blended.',
    detail:
      'Everything together: the playlist is split into vibe groups, the groups run calm to peak, each group is ordered harmonically, and every transition is blended by the crossfade bridge. The one-button "give me a set" option.',
  },
];
