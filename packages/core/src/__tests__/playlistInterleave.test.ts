import { describe, expect, it } from 'vitest';
import { interleavePlaylists } from '../playlistInterleave.js';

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
});
