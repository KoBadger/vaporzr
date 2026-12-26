import { describe, expect, it } from 'vitest';
import { rankMixAddSuggestions, recordMixHistory } from '../mixPairings.js';

describe('mix pairings memory', () => {
  it('records unique names newest-first and ignores single-name records', () => {
    let h = recordMixHistory([], ['A', 'B'], 10);
    h = recordMixHistory(h, ['Solo'], 20);
    h = recordMixHistory(h, ['A', 'a', 'C'], 30);
    expect(h.map((e) => e.names)).toEqual([
      ['A', 'C'],
      ['A', 'B'],
    ]);
  });

  it('ranks playlists that pair with the active mix highest', () => {
    let h: ReturnType<typeof recordMixHistory> = [];
    const now = 1_000_000_000;
    h = recordMixHistory(h, ['House', 'Techno'], now - 1000);
    h = recordMixHistory(h, ['House', 'Techno'], now - 2000);
    h = recordMixHistory(h, ['House', 'Jazz'], now - 3000);
    const ranked = rankMixAddSuggestions(h, ['Jazz', 'Techno', 'Unrelated'], ['House'], now);
    expect(ranked[0].name).toBe('Techno');
    expect(ranked[0].pairedWith).toBe('House');
    expect(ranked[0].count).toBe(2);
    expect(ranked[1].name).toBe('Jazz');
    expect(ranked[2].name).toBe('Unrelated');
    expect(ranked[2].score).toBeLessThan(ranked[1].score);
  });

  it('decays old pairings so recent mixes suggest first', () => {
    const now = 100 * 86_400_000;
    const old = recordMixHistory([], ['House', 'Techno'], 1);
    const fresh = recordMixHistory([], ['House', 'Jazz'], now - 1000);
    const ranked = rankMixAddSuggestions([...fresh, ...old], ['Techno', 'Jazz'], ['House'], now);
    expect(ranked[0].name).toBe('Jazz');
  });
});
