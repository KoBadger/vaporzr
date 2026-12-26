import { describe, expect, it } from 'vitest';
import { summarizeMixFit, tempoGapBpm } from '../mixFit.js';
import type { MixTrack } from '../mix.js';

const tr = (uri: string, features: MixTrack['features']): MixTrack => ({
  uri,
  name: uri,
  artists: [],
  album: '',
  durationMs: 180_000,
  source: 'spotify',
  features,
});

describe('summarizeMixFit', () => {
  it('treats half/double tempo as beat-matchable', () => {
    expect(tempoGapBpm(87, 174)).toBe(0);
    expect(tempoGapBpm(124, 130)).toBe(6);
  });

  it('counts harmonically compatible and beat-matchable transitions', () => {
    // C major = 8B; G major (key 7) = 9B (neighbour); key 4 major = 12B (distant).
    const tracks = [
      tr('a', { key: 0, mode: 1, tempo: 128, energy: 0.8 }),
      tr('b', { key: 0, mode: 1, tempo: 130, energy: 0.8 }),
      tr('c', { key: 7, mode: 1, tempo: 174, energy: 0.8 }),
      tr('d', { key: 4, mode: 1, tempo: 70, energy: 0.3 }),
    ];
    const fit = summarizeMixFit(tracks);
    expect(fit.keyTransitions).toBe(3);
    expect(fit.tempoTransitions).toBe(3);
    // a->b same key; b->c adjacent; c->d distant.
    expect(fit.keyCompatible).toBe(2);
    // 128->130 fits; 130->174 is not within 8 (nor exact double); 174->90 not exact double.
    expect(fit.tempoCompatible).toBe(1);
    expect(fit.text).toContain('2/3 transitions harmonically compatible');
    expect(fit.text).toContain('1/3 beat-matchable');
  });

  it('reports missing features instead of inventing a fit', () => {
    const fit = summarizeMixFit([tr('a', null), tr('b', null)]);
    expect(fit.keyTransitions).toBe(0);
    expect(fit.text).toContain('not enough audio features');
  });
});
