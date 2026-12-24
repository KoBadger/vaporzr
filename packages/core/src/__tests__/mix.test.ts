import { describe, expect, it } from 'vitest';
import {
  buildFullMix,
  camelot,
  clusterTracks,
  describeCluster,
  harmonicDistance,
  MIX_MODE_INFO,
  orderForFlow,
  type MixTrack,
} from '../mix.js';

function track(
  uri: string,
  features?: { energy?: number; tempo?: number; key?: number; mode?: number; valence?: number },
): MixTrack {
  return {
    uri,
    name: uri.toUpperCase(),
    artists: [`artist-${uri}`],
    album: '',
    durationMs: 180_000,
    source: 'spotify',
    features: features ? { ...features } : null,
  };
}

describe('camelot wheel', () => {
  it('maps Spotify keys/modes to wheel codes', () => {
    expect(camelot(0, 1)).toBe('8B'); // C major
    expect(camelot(9, 0)).toBe('8A'); // A minor
    expect(camelot(1, 1)).toBe('3B'); // C# major = Db major
    expect(camelot(undefined, 1)).toBeNull();
  });

  it('treats neighbours as compatible and far keys as not', () => {
    expect(harmonicDistance('8A', '8A')).toBe(0);
    expect(harmonicDistance('8A', '8B')).toBe(1);
    expect(harmonicDistance('8A', '9A')).toBe(1);
    expect(harmonicDistance('8A', '2A')).toBe(6);
    // Unknown keys are a neutral, not a perfect, match.
    expect(harmonicDistance(null, '8A')).toBe(3);
  });
});

describe('clusterTracks', () => {
  it('puts calm tracks in the first bucket and intense ones in the last', () => {
    const calm = [0.05, 0.1, 0.12, 0.08].map((e, i) => track(`calm${i}`, { energy: e, tempo: 90 }));
    const hot = [0.9, 0.95, 0.88, 0.92].map((e, i) => track(`hot${i}`, { energy: e, tempo: 140 }));
    const clusters = clusterTracks([...hot, ...calm]);

    expect(clusters.length).toBeGreaterThanOrEqual(2);
    const first = clusters[0];
    const last = clusters[clusters.length - 1];
    expect(first.tracks.every((t) => t.uri.startsWith('calm'))).toBe(true);
    expect(last.tracks.every((t) => t.uri.startsWith('hot'))).toBe(true);
    // Every track appears exactly once across the buckets.
    const all = clusters.flatMap((c) => c.tracks.map((t) => t.uri));
    expect(new Set(all).size).toBe(8);
  });

  it('keeps tracks without features instead of dropping them', () => {
    const tracks = [track('a', { energy: 0.2 }), track('b', { energy: 0.8 }), track('unknown-1'), track('unknown-2')];
    const all = clusterTracks(tracks).flatMap((c) => c.tracks.map((t) => t.uri));
    expect(all.sort()).toEqual(['a', 'b', 'unknown-1', 'unknown-2']);
  });

  it('is deterministic', () => {
    const tracks = Array.from({ length: 12 }, (_, i) =>
      track(`t${i}`, { energy: (i % 5) / 5, tempo: 80 + i * 4, key: i % 12, mode: i % 2 }),
    );
    const a = clusterTracks(tracks).map((c) => c.tracks.map((t) => t.uri));
    const b = clusterTracks(tracks).map((c) => c.tracks.map((t) => t.uri));
    expect(a).toEqual(b);
  });

  it('describes a cluster for the embed', () => {
    const [c] = clusterTracks([track('a', { energy: 0.5, tempo: 120 })]);
    const line = describeCluster(c);
    expect(line).toContain('1 track');
    expect(line).toContain('120 BPM');
  });
});

describe('orderForFlow', () => {
  it('energy mode is a straight arc', () => {
    const tracks = [0.8, 0.2, 0.5, 0.1].map((e, i) => track(`t${i}`, { energy: e }));
    const ordered = orderForFlow(tracks, 'energy').map((t) => t.features!.energy);
    expect(ordered).toEqual([0.1, 0.2, 0.5, 0.8]);
  });

  it('key mode keeps consecutive keys close on the wheel', () => {
    const tracks = [
      track('a', { energy: 0.2, key: 9, mode: 0, tempo: 120 }), // 8A
      track('b', { energy: 0.4, key: 7, mode: 1, tempo: 128 }), // 9B
      track('c', { energy: 0.5, key: 0, mode: 1, tempo: 124 }), // 8B
      track('d', { energy: 0.7, key: 4, mode: 0, tempo: 130 }), // 9A
    ];
    const ordered = orderForFlow(tracks, 'key');
    const wheel = (t: MixTrack) => camelot(t.features!.key, t.features!.mode);

    expect(ordered).toHaveLength(4);
    for (let i = 1; i < ordered.length; i++) {
      expect(harmonicDistance(wheel(ordered[i - 1]), wheel(ordered[i]))).toBeLessThanOrEqual(2);
    }
    // It still starts from the calmest track.
    expect(ordered[0].uri).toBe('a');
  });

  it('key mode 2-opt also polishes large clusters (>60 tracks) into a permutation', () => {
    // Full-mix buckets on big playlists are well over 60 tracks; 2-opt used to
    // skip entirely above 60.
    const tracks = Array.from({ length: 120 }, (_, i) =>
      track(`k${i}`, { energy: (i % 10) / 10, tempo: 110 + ((i * 17) % 40), key: (i * 5) % 12, mode: i % 2 }),
    );
    const out = orderForFlow(tracks, 'key');
    expect(out).toHaveLength(120);
    expect(new Set(out.map((t) => t.uri)).size).toBe(120);
  });

  it('camelot rejects unknown/negative keys (-1) instead of treating them as B major', () => {
    expect(camelot(-1, 1)).toBeNull();
    expect(camelot(undefined, 1)).toBeNull();
    expect(camelot(9, 0)).toBe('8A');
  });

  it('vibe mode starts calm and never loses a track', () => {
    const tracks = [0.9, 0.3, 0.6, 0.15, 0.75].map((e, i) =>
      track(`t${i}`, { energy: e, tempo: 100 + i * 10, key: i % 12, mode: 1 }),
    );
    const ordered = orderForFlow(tracks, 'vibe');
    expect(ordered).toHaveLength(5);
    expect(ordered[0].features!.energy).toBe(0.15);
    expect(new Set(ordered.map((t) => t.uri)).size).toBe(5);
  });
});

describe('mix options', () => {
  it('describes every mode, menu-safe', () => {
    expect(MIX_MODE_INFO.map((m) => m.id).sort()).toEqual(['energy', 'full', 'key', 'vibe']);
    for (const m of MIX_MODE_INFO) {
      // Discord caps select-menu descriptions at 100 characters.
      expect(m.short.length).toBeLessThanOrEqual(100);
      expect(m.detail.length).toBeGreaterThan(20);
      expect(m.label.length).toBeGreaterThan(0);
    }
  });

  it('full mix combines grouping and ordering without losing tracks', () => {
    const tracks = Array.from({ length: 14 }, (_, i) =>
      track(`t${i}`, { energy: (i % 7) / 7, tempo: 90 + i * 3, key: i % 12, mode: i % 2 }),
    );
    const full = buildFullMix(tracks);
    expect(full).toHaveLength(tracks.length);
    expect(new Set(full.map((t) => t.uri)).size).toBe(tracks.length);
    // Calm clusters come before intense ones: the first track is no hotter
    // than the last.
    const e = (t: MixTrack) => t.features?.energy ?? 0.5;
    expect(e(full[0])).toBeLessThanOrEqual(e(full[full.length - 1]));
  });
});
