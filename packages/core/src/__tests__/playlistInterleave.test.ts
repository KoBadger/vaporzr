import { describe, expect, it, vi } from 'vitest';
import { interleavePlaylists, mixCompatibilityCost, reorganizeMixTracks } from '../playlistInterleave.js';

const tr = (uri: string) => ({ uri });
const list = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => tr(`${prefix}${i}`));
const uris = (xs: readonly { uri: string }[]) => xs.map((x) => x.uri);

describe('interleavePlaylists', () => {
  it('returns a single list unchanged (capped)', () => {
    expect(uris(interleavePlaylists([list('a', 3)]))).toEqual(['a0', 'a1', 'a2']);
    expect(interleavePlaylists([])).toEqual([]);
    expect(interleavePlaylists([[], []])).toEqual([]);
  });

  it('alternates equal-sized lists', () => {
    expect(uris(interleavePlaylists([list('a', 3), list('b', 3)]))).toEqual(['a0', 'b0', 'a1', 'b1', 'a2', 'b2']);
  });

  it('spreads a short playlist evenly through a long one (no lump at either end)', () => {
    const out = uris(interleavePlaylists([list('a', 100), list('b', 5)]));
    expect(out).toHaveLength(105);
    const bPos = out.map((u, i) => (u.startsWith('b') ? i : -1)).filter((i) => i >= 0);
    expect(bPos).toHaveLength(5);
    // Proportional spread: first short-list song lands early, gaps stay bounded
    // (~100/5 = every ~20 slots), and the last one is near the end.
    expect(bPos[0]).toBeLessThanOrEqual(25);
    for (let i = 1; i < bPos.length; i++) expect(bPos[i] - bPos[i - 1]).toBeLessThanOrEqual(30);
    expect(bPos[bPos.length - 1]).toBeGreaterThanOrEqual(80);
    // Within-list order preserved.
    expect(out.filter((u) => u.startsWith('b'))).toEqual(['b0', 'b1', 'b2', 'b3', 'b4']);
    expect(out.filter((u) => u.startsWith('a'))).toEqual(list('a', 100).map((t) => t.uri));
  });

  it('caps each list at maxPerList', () => {
    const out = interleavePlaylists([list('a', 150), list('b', 150)]);
    expect(out).toHaveLength(200);
    expect(uris(out).filter((u) => u.startsWith('a'))).toHaveLength(100);
    expect(uris(out).filter((u) => u.startsWith('b'))).toHaveLength(100);
  });

  it('dedupes URIs across lists (first occurrence wins)', () => {
    const out = uris(
      interleavePlaylists([
        [tr('x'), tr('a')],
        [tr('x'), tr('b')],
      ]),
    );
    expect(out.filter((u) => u === 'x')).toHaveLength(1);
    expect(out).toHaveLength(3);
  });

  it('shrinks quotas proportionally when over maxTotal', () => {
    const out = uris(interleavePlaylists([list('a', 100), list('b', 100), list('c', 100)], { maxTotal: 150 }));
    expect(out).toHaveLength(150);
    for (const p of ['a', 'b', 'c']) {
      const n = out.filter((u) => u.startsWith(p)).length;
      expect(n).toBeGreaterThanOrEqual(49);
      expect(n).toBeLessThanOrEqual(51);
    }
  });

  it('varies the opening order across mixes when variation is enabled', () => {
    const a = list('a', 12);
    const b = list('b', 12);
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const first = uris(interleavePlaylists([a, b], { variation: true, orderByCompatibility: true }));
    spy.mockReturnValue(0.9);
    const second = uris(interleavePlaylists([a, b], { variation: true, orderByCompatibility: true }));
    spy.mockRestore();
    expect(first[0]).not.toBe(second[0]);
    expect(first.slice().sort()).toEqual(second.slice().sort());
    // Still an even half/half spread.
    expect(first.filter((u) => u.startsWith('a'))).toHaveLength(12);
  });

  it('reshuffles a mix into a new compatible order without adding or dropping tracks', () => {
    const tracks = [
      { uri: 'a', features: { tempo: 128, energy: 0.8, key: 0, mode: 1 } },
      { uri: 'b', features: { tempo: 60, energy: 0.1, key: 4, mode: 1 } },
      { uri: 'c', features: { tempo: 127, energy: 0.75, key: 7, mode: 1 } },
      { uri: 'd', features: { tempo: 61, energy: 0.2, key: 4, mode: 1 } },
    ];
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.75);
    const out = reorganizeMixTracks(tracks);
    spy.mockRestore();
    expect(out.map((t) => t.uri).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(out.map((t) => t.uri)).not.toEqual(['a', 'b', 'c', 'd']);
    // Neighbours are more compatible than a deliberately bad original order.
    const cost = (xs: typeof tracks) => xs.slice(1).reduce((n, cur, i) => n + mixCompatibilityCost(xs[i], cur), 0);
    expect(cost(out)).toBeLessThan(cost(tracks));
  });

  it('keeps the source spread while matching key/tempo/energy between neighbours', () => {
    const feat = (uri: string, tempo: number, energy: number, key = 0, mode = 1) => ({
      uri,
      features: { tempo, energy, key, mode },
    });
    // Each source starts with a 128 BPM track, then a distant 60 BPM track,
    // then a near-128 BPM one. Alternation preserves each source's order (two
    // huge jumps); compatibility picks the fitting track from that source's
    // turn instead, while the A/B source slots stay alternating.
    const a = [feat('a0', 128, 0.5), feat('a1', 60, 0.1), feat('a2', 127, 0.5)];
    const b = [feat('b0', 128, 0.5), feat('b1', 62, 0.1), feat('b2', 127, 0.5)];
    const plain = interleavePlaylists([a, b]);
    const compat = interleavePlaylists([a, b], { orderByCompatibility: true });
    const total = (xs: typeof plain) => xs.slice(1).reduce((sum, cur, i) => sum + mixCompatibilityCost(xs[i], cur), 0);
    expect(uris(compat).sort()).toEqual(uris(plain).sort());
    expect(uris(compat).filter((u) => u.startsWith('a'))).toHaveLength(3);
    expect(uris(compat).filter((u) => u.startsWith('b'))).toHaveLength(3);
    // Source alternation unchanged: even slots are A tracks, odd slots B.
    uris(compat).forEach((u, i) => expect(u.startsWith(i % 2 === 0 ? 'a' : 'b')).toBe(true));
    expect(total(compat)).toBeLessThan(total(plain));
  });
});
