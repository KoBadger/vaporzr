import { camelot, harmonicDistance, type MixTrack } from './mix.js';

/** Minimum tempo gap (BPM, half/double aware) still considered beat-matchable. */
export const TEMPO_MATCH_TOLERANCE_BPM = 8;

export interface MixFitSummary {
  keyCompatible: number;
  keyTransitions: number;
  tempoCompatible: number;
  tempoTransitions: number;
  avgTempoGap: number | null;
  text: string;
}

/** BPM difference, treating half/double time as the same beat (e.g. 87 vs 174). */
export function tempoGapBpm(a: number, b: number): number {
  return Math.min(Math.abs(a - b), Math.abs(a - b * 2), Math.abs(b - a * 2));
}

/** Check how well consecutive tracks in a mix fit harmonically and by tempo. */
export function summarizeMixFit(tracks: MixTrack[]): MixFitSummary {
  let keyCompatible = 0;
  let keyTransitions = 0;
  let tempoCompatible = 0;
  let tempoTransitions = 0;
  let tempoGapSum = 0;
  for (let i = 1; i < tracks.length; i++) {
    const a = tracks[i - 1]?.features;
    const b = tracks[i]?.features;
    if (!a || !b) continue;
    const ka = typeof a.key === 'number' ? camelot(a.key, a.mode) : null;
    const kb = typeof b.key === 'number' ? camelot(b.key, b.mode) : null;
    if (ka && kb) {
      keyTransitions++;
      if (harmonicDistance(ka, kb) <= 1) keyCompatible++;
    }
    if (typeof a.tempo === 'number' && typeof b.tempo === 'number' && a.tempo > 0 && b.tempo > 0) {
      tempoTransitions++;
      const gap = tempoGapBpm(a.tempo, b.tempo);
      tempoGapSum += gap;
      if (gap <= TEMPO_MATCH_TOLERANCE_BPM) tempoCompatible++;
    }
  }
  const avgTempoGap = tempoTransitions > 0 ? tempoGapSum / tempoTransitions : null;
  const parts: string[] = [];
  if (keyTransitions > 0) {
    parts.push(`Key: ${keyCompatible}/${keyTransitions} transitions harmonically compatible`);
  }
  if (tempoTransitions > 0) {
    parts.push(
      `Tempo: ${tempoCompatible}/${tempoTransitions} beat-matchable` +
        (avgTempoGap !== null ? ` (avg gap ${Math.round(avgTempoGap)} BPM)` : ''),
    );
  }
  return {
    keyCompatible,
    keyTransitions,
    tempoCompatible,
    tempoTransitions,
    avgTempoGap,
    text:
      parts.length > 0
        ? parts.join(' · ')
        : 'Key/tempo fit: not enough audio features yet — play tracks or let the analyzer measure them.',
  };
}
