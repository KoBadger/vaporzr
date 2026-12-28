import { describe, expect, it } from 'vitest';
import { deckPartner } from '@vaporzr/shared';
import {
  DECK_EQ_MIN_DB,
  DeckMixer,
  IDENTITY_BIQUAD,
  PcmRing,
  applyBiquad,
  beatLoopRegion,
  filterFromKnob,
  highPassCoefs,
  lowPassCoefs,
  crossfaderGains,
  deckLaneGain,
  floatToInt16,
  highShelfCoefs,
  lowShelfCoefs,
  newBiquadState,
  peakingCoefs,
  snapToBeat,
} from '../deckMixer.js';

/** RMS of a sine pushed through a filter, for relative-gain assertions. */
function filteredRms(freq: number, coefs: ReturnType<typeof lowShelfCoefs>, sampleRate = 48000): number {
  const state = newBiquadState();
  const n = sampleRate / 2;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = Math.sin((2 * Math.PI * freq * i) / sampleRate);
    const y = applyBiquad(coefs, state, x);
    // Skip the filter's settling window.
    if (i > 2048) sum += y * y;
  }
  return Math.sqrt(sum / (n - 2048));
}

const sineRms = (freq: number, sampleRate = 48000): number => {
  let sum = 0;
  const n = sampleRate / 2;
  for (let i = 2049; i < n; i++) {
    const x = Math.sin((2 * Math.PI * freq * i) / sampleRate);
    sum += x * x;
  }
  return Math.sqrt(sum / (n - 2048));
};

describe('beat-quantised loops', () => {
  it('snaps the loop-in to the last beat boundary', () => {
    const r = beatLoopRegion(3_700, 120, 4);
    expect(r.inMs).toBe(3_500);
    expect(r.outMs).toBe(5_500);
    expect(r.beats).toBe(4);
  });

  it('assumes 120 BPM when the tempo is unknown', () => {
    expect(beatLoopRegion(1_000, null, 2)).toEqual({ inMs: 1_000, outMs: 2_000, beats: 2 });
  });

  it('clamps silly beat counts and tolerates fractional loops', () => {
    expect(beatLoopRegion(0, 120, 999).beats).toBe(32);
    expect(beatLoopRegion(0, 120, 0).beats).toBe(0.25);
    expect(beatLoopRegion(0, 120, 0.5).outMs).toBe(250);
  });

  it('handles a faster grid and a negative position', () => {
    const r = beatLoopRegion(-50, 174, 1);
    expect(r.inMs).toBe(0);
    expect(r.outMs).toBeCloseTo(60_000 / 174, 5);
  });
});

describe('deck crossfader', () => {
  it('is full A at 0, full B at 1, and equal-power at centre', () => {
    expect(crossfaderGains(0)).toEqual({ a: 1, b: 0 });
    expect(crossfaderGains(1).a).toBeCloseTo(0, 6);
    expect(crossfaderGains(1).b).toBeCloseTo(1, 6);
    const mid = crossfaderGains(0.5);
    expect(mid.a).toBeCloseTo(Math.SQRT1_2, 6);
    expect(mid.b).toBeCloseTo(Math.SQRT1_2, 6);
    // Constant power: the sum of squares never dips during a fade.
    for (const x of [0, 0.2, 0.35, 0.5, 0.8, 1]) {
      const g = crossfaderGains(x);
      expect(g.a * g.a + g.b * g.b).toBeCloseTo(1, 6);
    }
  });

  it('clamps out-of-range and non-finite input', () => {
    expect(crossfaderGains(-3)).toEqual({ a: 1, b: 0 });
    expect(crossfaderGains(9).b).toBeCloseTo(1, 6);
    expect(crossfaderGains(Number.NaN)).toEqual(crossfaderGains(0.5));
  });

  it('keeps the second bank (C/D) off the crossfader', () => {
    // A and B fade against each other; C and D are line channels at unity, so a
    // four-deck set does not silence the second bank when the fader is parked.
    for (const x of [0, 0.5, 1]) {
      expect(deckLaneGain('c', x)).toBe(1);
      expect(deckLaneGain('d', x)).toBe(1);
    }
    expect(deckLaneGain('a', 0)).toBe(1);
    expect(deckLaneGain('b', 0)).toBeCloseTo(0, 6);
    expect(deckLaneGain('a', 1)).toBeCloseTo(0, 6);
    expect(deckLaneGain('b', 1)).toBeCloseTo(1, 6);
  });

  it('pairs sync within a bank', () => {
    expect(deckPartner('a')).toBe('b');
    expect(deckPartner('b')).toBe('a');
    expect(deckPartner('c')).toBe('d');
    expect(deckPartner('d')).toBe('c');
  });
});

describe('deck EQ biquads', () => {
  it('returns the identity at 0 dB, so a flat deck costs nothing', () => {
    expect(lowShelfCoefs(200, 0)).toEqual(IDENTITY_BIQUAD);
    expect(highShelfCoefs(3500, 0)).toEqual(IDENTITY_BIQUAD);
    expect(peakingCoefs(1000, 0)).toEqual(IDENTITY_BIQUAD);
    const state = newBiquadState();
    for (const x of [0.5, -0.25, 0.125]) expect(applyBiquad(IDENTITY_BIQUAD, state, x)).toBe(x);
  });

  it('low-shelf kill removes bass but leaves highs intact', () => {
    const coefs = lowShelfCoefs(200, DECK_EQ_MIN_DB);
    const bassRatio = filteredRms(50, coefs) / sineRms(50);
    const trebleRatio = filteredRms(5000, coefs) / sineRms(5000);
    expect(bassRatio).toBeLessThan(0.05);
    expect(trebleRatio).toBeGreaterThan(0.85);
  });

  it('high-shelf kill removes treble but leaves bass intact', () => {
    const coefs = highShelfCoefs(3500, DECK_EQ_MIN_DB);
    const trebleRatio = filteredRms(8000, coefs) / sineRms(8000);
    const bassRatio = filteredRms(80, coefs) / sineRms(80);
    expect(trebleRatio).toBeLessThan(0.25);
    expect(bassRatio).toBeGreaterThan(0.85);
  });

  it('peaking band boosts around its centre frequency', () => {
    const boosted = filteredRms(1000, peakingCoefs(1000, 6)) / sineRms(1000);
    const untouched = filteredRms(6000, peakingCoefs(1000, 6)) / sineRms(6000);
    expect(boosted).toBeGreaterThan(1.6);
    expect(untouched).toBeGreaterThan(0.85);
    expect(untouched).toBeLessThan(1.15);
  });
});

describe('DJ filter', () => {
  it('bypasses at the centre and sweeps both ways from it', () => {
    expect(filterFromKnob(0.5).type).toBe('off');
    expect(filterFromKnob(0.4).type).toBe('lpf');
    expect(filterFromKnob(0.6).type).toBe('hpf');
    const closed = filterFromKnob(0);
    expect(closed.type).toBe('lpf');
    expect(closed.cutoff).toBeLessThan(250);
    const open = filterFromKnob(1);
    expect(open.type).toBe('hpf');
    expect(open.cutoff).toBeGreaterThan(8000);
  });

  it('is monotonic toward the centre', () => {
    const a = filterFromKnob(0.1).cutoff;
    const b = filterFromKnob(0.3).cutoff;
    expect(b).toBeGreaterThan(a);
  });

  it('low-pass kills treble, high-pass kills bass', () => {
    const lp = filteredRms(8000, lowPassCoefs(300)) / sineRms(8000);
    const hp = filteredRms(80, highPassCoefs(6000)) / sineRms(80);
    expect(lp).toBeLessThan(0.15);
    expect(hp).toBeLessThan(0.15);
  });
});

describe('floatToInt16', () => {
  it('scales, applies master gain and clips instead of wrapping', () => {
    const acc = new Float32Array([0, 0.5, -0.5, 1.4, -1.4]);
    const out = Buffer.alloc(acc.length * 2);
    floatToInt16(acc, out, 1);
    expect(out.readInt16LE(0)).toBe(0);
    expect(out.readInt16LE(2)).toBe(16384);
    // Math.round rounds .5 toward +∞, so -0.5 lands on -16383, not -16384.
    expect(out.readInt16LE(4)).toBe(-16383);
    expect(out.readInt16LE(6)).toBe(32767);
    expect(out.readInt16LE(8)).toBe(-32767);

    floatToInt16(acc, out, 0.5);
    expect(out.readInt16LE(2)).toBe(8192);
  });
});

describe('PcmRing', () => {
  it('returns whole reads, partial starved reads, and tracks its size', () => {
    const ring = new PcmRing();
    ring.push(Buffer.from([1, 2]));
    ring.push(Buffer.from([3, 4, 5, 6]));
    expect(ring.byteLength).toBe(6);
    expect([...ring.readUpTo(3)]).toEqual([1, 2, 3]);
    expect(ring.byteLength).toBe(3);
    expect([...ring.readUpTo(10)]).toEqual([4, 5, 6]);
    expect(ring.byteLength).toBe(0);
    expect(ring.readUpTo(4).length).toBe(0);
  });

  it('spans chunks for a large read', () => {
    const ring = new PcmRing();
    ring.push(Buffer.alloc(4, 7));
    ring.push(Buffer.alloc(4, 9));
    const out = ring.readUpTo(8);
    expect(out.length).toBe(8);
    expect([...out]).toEqual([7, 7, 7, 7, 9, 9, 9, 9]);
    expect(ring.byteLength).toBe(0);
  });

  it('clear() empties the buffer', () => {
    const ring = new PcmRing();
    ring.push(Buffer.alloc(16));
    ring.clear();
    expect(ring.byteLength).toBe(0);
  });
});

describe('quantized seeks', () => {
  it('snaps to the nearest beat at 120 BPM', () => {
    expect(snapToBeat(1234, 120, true)).toBe(1000);
    expect(snapToBeat(1260, 120, true)).toBe(1500);
  });

  it('shifts the grid by the manual beat offset', () => {
    // 120 BPM = 500 ms beats. A +120 ms grid puts beats at 120, 620, 1120…
    expect(snapToBeat(700, 120, true, 120)).toBe(620);
    expect(snapToBeat(1100, 120, true, 120)).toBe(1120);
    expect(snapToBeat(400, 120, true, -120)).toBe(380);
  });

  it('passes the target through when quantize is off or the tempo is unknown', () => {
    expect(snapToBeat(1234, 120, false)).toBe(1234);
    expect(snapToBeat(1234, null, true)).toBe(1234);
    expect(snapToBeat(1234, 0, true)).toBe(1234);
  });

  it('never returns a negative position', () => {
    expect(snapToBeat(-900, 120, true)).toBe(0);
  });
});

describe('DeckMixer control surface', () => {
  const mixer = () => new DeckMixer({ sink: () => true });

  it('starts empty with the fader centred', () => {
    const st = mixer().state();
    expect(st.active).toBe(false);
    expect(st.crossfader).toBe(0.5);
    expect(st.a.source).toBeNull();
    expect(st.a.playing).toBe(false);
    // All four slots exist from boot, even though only A/B have a surface yet.
    expect(st.c.source).toBeNull();
    expect(st.d.source).toBeNull();
    expect(st.c.gain).toBe(1);
  });

  it('addresses each deck independently, banks included', () => {
    const m = mixer();
    m.setGain('c', 0.4);
    m.setEqBand('d', 'low', -20);
    const st = m.state();
    expect(st.c.gain).toBeCloseTo(0.4, 6);
    expect(st.d.eq.low).toBeCloseTo(-20, 6);
    // A stays untouched.
    expect(st.a.gain).toBe(1);
    expect(st.a.eq.low).toBe(0);
  });

  it('arms quantize and vinyl by default, and both are switchable', () => {
    const m = mixer();
    expect(m.state().a.jogMode).toBe('vinyl');
    expect(m.state().b.quantize).toBe(true);
    m.setJogMode('b', 'cdj');
    m.setQuantize('a', false);
    expect(m.state().b.jogMode).toBe('cdj');
    expect(m.state().a.quantize).toBe(false);
  });

  it('clamps the crossfader, trim and EQ into range', () => {
    const m = mixer();
    m.setCrossfader(4);
    expect(m.getCrossfader()).toBe(1);
    m.setCrossfader(-1);
    expect(m.getCrossfader()).toBe(0);
    m.setGain('a', 5);
    expect(m.state().a.gain).toBe(1);
    m.setEqBand('b', 'low', -999);
    expect(m.state().b.eq.low).toBe(DECK_EQ_MIN_DB);
    m.setEqBand('b', 'high', 99);
    expect(m.state().b.eq.high).toBe(6);
  });

  it('kill toggles a band between flat and the kill floor', () => {
    const m = mixer();
    m.killBand('a', 'mid');
    expect(m.state().a.eq.mid).toBe(DECK_EQ_MIN_DB);
    m.killBand('a', 'mid');
    expect(m.state().a.eq.mid).toBe(0);
  });

  it('reports state changes through onState', () => {
    let calls = 0;
    const m = new DeckMixer({ sink: () => true, onState: () => (calls += 1) });
    m.setCrossfader(0.25);
    m.setGain('b', 0.5);
    expect(calls).toBe(2);
  });

  it('stopAll clears both decks back to empty', () => {
    const m = mixer();
    m.setCrossfader(0.9);
    m.stopAll();
    const st = m.state();
    expect(st.a.source).toBeNull();
    expect(st.b.playing).toBe(false);
    expect(st.crossfader).toBe(0.5);
  });

  it('ignores transport calls with nothing loaded', () => {
    const m = mixer();
    m.play('a');
    m.seek('a', 5000);
    expect(m.state().a.playing).toBe(false);
    expect(m.state().a.positionMs).toBe(0);
    expect(m.isRunning()).toBe(false);
  });
});

describe('stem lanes', () => {
  const mixer = () => new DeckMixer({ sink: () => true });
  const SOURCE = { file: 'C:/tmp/track.mp3', title: 'Track', artist: 'X', durationMs: 180_000 };

  it('reports no lanes for an ordinary track', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    expect(m.state().a.stems).toBeNull();
  });

  it('exposes one lane per stem file, all at unity', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music'], files: ['C:/tmp/track/vocals.mp3', 'C:/tmp/track/no_vocals.mp3'] },
    });
    const stems = m.state().a.stems;
    expect(stems?.lanes).toEqual(['vocals', 'music']);
    expect(stems?.gains).toEqual([1, 1]);
  });

  it('mutes a single lane without touching the others', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music'], files: ['C:/tmp/track/vocals.mp3', 'C:/tmp/track/no_vocals.mp3'] },
    });
    m.setStemGain('a', 'vocals', 0);
    const stems = m.state().a.stems;
    // Karaoke is exactly this: vocal at zero, everything else untouched.
    expect(stems?.gains).toEqual([0, 1]);
  });

  it('clamps out-of-range gains and ignores unknown lanes', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music'], files: ['C:/tmp/track/vocals.mp3', 'C:/tmp/track/no_vocals.mp3'] },
    });
    m.setStemGain('a', 'vocals', 4);
    expect(m.state().a.stems?.gains[0]).toBe(1);
    m.setStemGain('a', 'vocals', -2);
    expect(m.state().a.stems?.gains[0]).toBe(0);
    m.setStemGain('a', 'drums', 0.5);
    expect(m.state().a.stems?.gains).toEqual([0, 1]);
  });

  it('drops the lanes when the next track has none', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music'], files: ['C:/tmp/track/vocals.mp3', 'C:/tmp/track/no_vocals.mp3'] },
    });
    m.load('a', { ...SOURCE, file: 'C:/tmp/other.mp3' }, { play: false });
    expect(m.state().a.stems).toBeNull();
  });

  it('ignores a stem set whose lanes and files disagree', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music', 'bass'], files: ['C:/tmp/a.mp3', 'C:/tmp/b.mp3'] },
    });
    expect(m.state().a.stems).toBeNull();
  });
});

describe('audio reset', () => {
  const mixer = () => new DeckMixer({ sink: () => true });
  const SOURCE = { file: 'C:/tmp/track.mp3', title: 'Track', artist: 'X', durationMs: 180_000 };

  it('puts every colouring stage back to neutral and leaves playback alone', () => {
    const m = mixer();
    m.load('a', SOURCE, {
      play: false,
      stems: { lanes: ['vocals', 'music'], files: ['C:/tmp/track/vocals.mp3', 'C:/tmp/track/no_vocals.mp3'] },
    });
    m.seek('a', 42_000);
    m.setEqBand('a', 'low', -20);
    m.setGain('a', 0.4);
    m.setFilterKnob('a', 0.9);
    m.setTranspose('a', -3);
    m.setTempo('a', 1.08);
    m.setStemGain('a', 'vocals', 0);
    m.setCrossfader(0.1);
    m.setMasterGain(0.5);
    expect(m.isDirty()).toBe(true);

    expect(m.resetChannel('a')).toBe(true);
    m.resetMaster();

    const s = m.state().a;
    expect(s.eq).toEqual({ low: 0, mid: 0, high: 0 });
    expect(s.gain).toBe(1);
    expect(s.filter.type).toBe('off');
    expect(s.transpose).toBe(0);
    expect(s.tempo).toBe(1);
    expect(s.stems?.gains).toEqual([1, 1]);
    expect(m.getCrossfader()).toBe(0.5);
    expect(m.isDirty()).toBe(false);
    // A reset must not rewind the set.
    expect(s.positionMs).toBe(42_000);
  });

  it('reports nothing to do on a deck that is already neutral or empty', () => {
    const m = mixer();
    expect(m.resetChannel('b')).toBe(false);
    m.load('a', SOURCE, { play: false });
    expect(m.resetChannel('a')).toBe(false);
    expect(m.isDirty()).toBe(false);
  });
});

describe('loop clamping', () => {
  const mixer = () => new DeckMixer({ sink: () => true });

  it('keeps the in-point non-negative when the deck is shorter than 250ms', () => {
    // `dur - 250` used to go negative here, pushing the loop in-point below
    // zero so the deck sought before the start of the file.
    const m = mixer();
    m.load('a', { file: 'C:/tmp/short.wav', title: 'Short', artist: 'X', durationMs: 120 }, { play: false });
    m.setLoop('a', { inMs: 40, outMs: 90, beats: 1 });
    const loop = m.state().a.loop;
    expect(loop).not.toBeNull();
    expect(loop!.inMs).toBeGreaterThanOrEqual(0);
    expect(loop!.outMs).toBeGreaterThan(loop!.inMs);
    expect(loop!.outMs).toBeLessThanOrEqual(120);
  });

  it('leaves a normal loop untouched', () => {
    const m = mixer();
    m.load('a', { file: 'C:/tmp/track.mp3', title: 'T', artist: 'X', durationMs: 180_000 }, { play: false });
    m.setLoop('a', { inMs: 1000, outMs: 3000, beats: 4 });
    expect(m.state().a.loop).toMatchObject({ inMs: 1000, outMs: 3000 });
  });
});

describe('loop programmer', () => {
  const mixer = () => new DeckMixer({ sink: () => true });
  const SOURCE = { file: 'C:/tmp/track.mp3', title: 'T', artist: 'X', durationMs: 180_000 };

  it('marks an in-point on the first LOOP tap, then closes and loops on the second', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    expect(m.tapLoop('a', 10_000)).toBe('pending');
    let s = m.state().a;
    expect(s.loop).toBeNull();
    expect(s.loopInMs).toBe(10_000);
    expect(s.looping).toBe(false);
    expect(s.progArmed).toBe(false);

    expect(m.tapLoop('a', 14_000)).toBe('armed');
    s = m.state().a;
    expect(s.loop).toEqual({ inMs: 10_000, outMs: 14_000, beats: null });
    expect(s.loopInMs).toBeNull();
    expect(s.looping).toBe(true);
    // A ready loop lights PROG so the next Program key can store it.
    expect(s.progArmed).toBe(true);
    expect(s.positionMs).toBe(10_000);

    // Tapping LOOP again exits the loop and disarms PROG.
    expect(m.tapLoop('a', 12_000)).toBe('cleared');
    s = m.state().a;
    expect(s.loop).toBeNull();
    expect(s.looping).toBe(false);
    expect(s.progArmed).toBe(false);
  });

  it('rejects a loop end that is not at least 50 ms after the in-point', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    m.tapLoop('a', 10_000);
    expect(m.tapLoop('a', 10_040)).toBe('invalid');
    expect(m.state().a.loopInMs).toBe(10_000);
    expect(m.state().a.loop).toBeNull();
    expect(m.tapLoop('b', 0)).toBe('empty');
  });

  it('stores the running loop on a Program key, disarms PROG, and recalls it later', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    m.setLoop('a', { inMs: 2_000, outMs: 5_000, beats: null });
    expect(m.state().a.progArmed).toBe(true);

    expect(m.toggleProgram('b')).toBe('empty');
    expect(m.saveProgram('a', 1)).toBe(true);
    let s = m.state().a;
    expect(s.programs).toHaveLength(6);
    expect(s.programs[0]).toEqual({ inMs: 2_000, outMs: 5_000, beats: null });
    expect(s.progArmed).toBe(false);
    expect(s.activeProgram).toBe(0);

    // Clear the live loop, then recall Program 1 from cold.
    m.clearLoop('a');
    expect(m.state().a.loop).toBeNull();
    expect(m.state().a.programs[0]).not.toBeNull();
    expect(m.recallProgram('a', 1)).toBe(true);
    s = m.state().a;
    expect(s.loop).toEqual({ inMs: 2_000, outMs: 5_000, beats: null });
    expect(s.looping).toBe(true);
    expect(s.activeProgram).toBe(0);
    // Recall starts looping; it must not leave PROG armed for an overwrite.
    expect(s.progArmed).toBe(false);
  });

  it('toggles PROG only when a loop exists and refuses empty program slots', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    expect(m.toggleProgram('a')).toBe('no-loop');
    expect(m.saveProgram('a', 1)).toBe(false);
    expect(m.recallProgram('a', 1)).toBe(false);

    m.setLoop('a', { inMs: 1_000, outMs: 2_000, beats: null });
    expect(m.state().a.progArmed).toBe(true);
    expect(m.toggleProgram('a')).toBe('disarmed');
    expect(m.state().a.progArmed).toBe(false);
    expect(m.toggleProgram('a')).toBe('armed');
    expect(m.state().a.progArmed).toBe(true);
    expect(m.saveProgram('a', 7)).toBe(false);
    expect(m.recallProgram('a', 0)).toBe(false);
  });

  it('keeps stored programs across loop exits but drops them when a new track loads', () => {
    const m = mixer();
    m.load('a', SOURCE, { play: false });
    m.setLoop('a', { inMs: 1_000, outMs: 2_000, beats: null });
    m.saveProgram('a', 3);
    m.tapLoop('a', 1_500);
    expect(m.state().a.loop).toBeNull();
    expect(m.state().a.programs[2]).not.toBeNull();

    m.load('a', SOURCE, { play: false });
    const s = m.state().a;
    expect(s.programs).toEqual([null, null, null, null, null, null]);
    expect(s.progArmed).toBe(false);
    expect(s.activeProgram).toBeNull();
  });
});
