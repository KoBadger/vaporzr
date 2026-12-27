/**
 * Crossfade DSP (step B foundation).
 *
 * The bot streams 48 kHz stereo Int16 PCM. A real crossfade overlaps the tail of
 * the outgoing track with the head of the incoming one using complementary gain
 * curves. These helpers are pure so the arithmetic is unit-tested independently
 * of the streaming/pipes layer.
 */

/** Equal-power (constant-loudness) fade-in gain for progress t in [0,1]. */
export function equalPowerIn(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return Math.sin((c * Math.PI) / 2);
}

/** Complementary equal-power fade-out gain for progress t in [0,1]. */
export function equalPowerOut(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return Math.cos((c * Math.PI) / 2);
}

/**
 * How much to time-stretch the incoming track's head so it matches the outgoing
 * track's tempo (BPM). Returns 1 (no stretch) when either tempo is unknown, out
 * of range, or so far apart that stretching would sound worse than not matching.
 * Result is clamped to a musically-safe band.
 */
export function tempoMatchRatio(outTempo: number | null | undefined, inTempo: number | null | undefined): number {
  const ok = (t: number | null | undefined): t is number => typeof t === 'number' && t >= 40 && t <= 240;
  if (!ok(outTempo) || !ok(inTempo)) return 1;
  const ratio = outTempo / inTempo;
  if (ratio < 0.85 || ratio > 1.18) return 1; // too far apart — leave it alone
  return ratio;
}

/**
 * When to start the crossfade overlay, in ms after the current stream started.
 * `startOffsetMs` is how far into the track that stream began (non-zero when the
 * outgoing track was itself crossfaded into) — ignoring it makes the overlay
 * fire a full window late and spill onto the FOLLOWING track. Returns null when
 * there is not enough track left to blend.
 */
export function planCrossfade(
  durationMs: number,
  positionMs: number,
  startOffsetMs: number,
  xfadeMs: number,
  minLeadMs = 1500,
): { waitMs: number } | null {
  const waitMs = durationMs - (positionMs + startOffsetMs) - xfadeMs;
  if (waitMs < minLeadMs) return null;
  return { waitMs };
}

/**
 * Whether a crossfade should be SCHEDULED for an upcoming hand-off.
 *
 * Scheduling is always safe — `startCrossfade` handles an incoming track with no
 * decodable URL (Spotify→Spotify via librespot, which plays one track at a time)
 * by falling back to a sequential volume fade instead of a true overlap blend.
 * The only reason not to schedule is a zero crossfade length.
 *
 * The incoming track's URL is resolved at BLEND time, not here: this runs at the
 * start of the current track, when the next stream is usually not resolved yet
 * (checking here made every attempt skip).
 */
export function canCrossfade(xfadeMs: number): boolean {
  return xfadeMs > 0;
}

/**
 * How long after the track's calculated end the handoff timer should wait.
 *
 * The 6 s Spotify buffer exists to let the PCM-derived position catch up, but
 * it must NOT be applied when a crossfade owns the tail: the fade reaches zero
 * at the track end, so waiting another 6 s produced the infamous "song fades
 * out, silence, next song" gap. With crossfade armed only a small guard is
 * needed.
 */
export function handoffBufferMs(xfadeMs: number): number {
  return xfadeMs > 0 ? 400 : 6000;
}

import { camelot, harmonicDistance } from './mix.js';

/**
 * Adaptive blend length within a user's `V@crossfade` cap: harmonic, similar-
 * energy neighbours get the full blend; a key step of 2 (or an energy jump)
 * shortens the overlap so two mismatched tracks don't fight over 8-10 seconds.
 * The cap is never exceeded and a blend never shrinks below 1.5 s (or capMs
 * when capMs itself is smaller). Key clashes (>= 2.5) are handled separately
 * by `keysClash` (quick cut, no overlap).
 */
export function adaptiveCrossfadeMs(
  capMs: number,
  out?: { key?: number | null; mode?: number | null; energy?: number | null } | null,
  inT?: { key?: number | null; mode?: number | null; energy?: number | null } | null,
): { ms: number; factor: number; reason: string | null } {
  if (capMs <= 0) return { ms: 0, factor: 1, reason: null };
  let factor = 1;
  const why: string[] = [];

  const ka = camelot(out?.key ?? undefined, out?.mode ?? undefined);
  const kb = camelot(inT?.key ?? undefined, inT?.mode ?? undefined);
  if (ka && kb) {
    const d = harmonicDistance(ka, kb);
    if (d >= 2.5) {
      factor *= 0.55;
      why.push(`keys ${ka}→${kb}`);
    } else if (d >= 2) {
      factor *= 0.7;
      why.push(`keys ${ka}→${kb}`);
    }
  }

  const eo = out?.energy;
  const ei = inT?.energy;
  if (typeof eo === 'number' && Number.isFinite(eo) && typeof ei === 'number' && Number.isFinite(ei)) {
    const de = Math.abs(eo - ei);
    if (de > 0.35) {
      factor *= 0.6;
      why.push(`energy Δ${de.toFixed(2)}`);
    } else if (de > 0.2) {
      factor *= 0.85;
      why.push(`energy Δ${de.toFixed(2)}`);
    }
  }

  const floorMs = Math.min(capMs, 1500);
  const ms = factor >= 1 ? capMs : Math.max(floorMs, Math.round(capMs * factor));
  return { ms, factor: ms / capMs, reason: ms < capMs ? why.join(', ') : null };
}

/** Linear ramp in [0,1]. */
export function linearIn(t: number): number {
  return Math.max(0, Math.min(1, t));
}

/**
 * Harmonic distance on the Camelot wheel above which overlapping two melodic
 * tracks sounds like a key clash rather than a blend. Allows same key (0),
 * relative major/minor and ±1 wheel neighbours (1–1.5) and ±2 within the same
 * A/B family (2.0); blocks 2 steps across families (2.5) and wider (≥3).
 */
export const KEY_CLASH_DISTANCE = 2.5;

/**
 * True when both tracks' musical keys are known AND they clash musically.
 * Unknown keys (null or -1) never count as clashing — a track without key data
 * still gets a normal crossfade.
 */
export function keysClash(
  a: { key?: number | null; mode?: number | null } | null | undefined,
  b: { key?: number | null; mode?: number | null } | null | undefined,
): boolean {
  if (!a || !b) return false;
  const ka = camelot(a.key ?? undefined, a.mode ?? undefined);
  const kb = camelot(b.key ?? undefined, b.mode ?? undefined);
  if (!ka || !kb) return false;
  return harmonicDistance(ka, kb) >= KEY_CLASH_DISTANCE;
}

/** Camelot pair label ("8A → 4B") for transition logs, or null if unknown. */
export function camelotPairLabel(
  a: { key?: number | null; mode?: number | null } | null | undefined,
  b: { key?: number | null; mode?: number | null } | null | undefined,
): string | null {
  const ka = camelot(a?.key ?? undefined, a?.mode ?? undefined);
  const kb = camelot(b?.key ?? undefined, b?.mode ?? undefined);
  return ka && kb ? `${ka} → ${kb}` : null;
}

/**
 * Where the NEXT track should start (native ms into the incoming track) after
 * an overlay of `xfadeMs` with beat-alignment shift `padMs` and tempo stretch
 * `ratio` (native ms advanced per played ms).
 *
 * `beatPadMs` is positive when silence is padded in front of the head (so the
 * head's first beat lands on the next outgoing beat) and negative when that
 * much head is trimmed from the front. Either way the native position where
 * the overlay's content ends is `(playedStretchedMs) * ratio`:
 *  - pad > 0: pad ms of silence + (xfadeMs - pad) ms of head -> `(xfadeMs - pad) * ratio`
 *  - pad <= 0: -pad ms trimmed, then xfadeMs + pad ms of head played -> the last
 *    sample played is at stretched offset `-pad + (xfadeMs + pad) = xfadeMs`,
 *    i.e. `xfadeMs * ratio` (the old `xfadeMs - |pad|` formula rewound by |pad|).
 */
export function handoffOffsetMs(xfadeMs: number, padMs: number, ratio: number): number {
  const playedMs = padMs > 0 ? Math.max(0, xfadeMs - padMs) : xfadeMs;
  return Math.max(0, Math.round(playedMs * ratio));
}

/**
 * How long the baked ffmpeg tail fade should be for a stream, in seconds.
 *
 * The baked `afade=t=out` and a real crossfade describe the SAME handoff, and
 * they stack: the blend sums the incoming track's head on top of the outgoing
 * audio, so if ffmpeg is also ramping that audio to zero the sum loses half the
 * mix and the handoff dips — heard as a song cutting out early. When a blend
 * owns this tail the baked fade must be 0.
 *
 * `suppressedRemainingMs` is set by playback when it schedules a blend and is
 * the playtime the stream had left at that moment. It is only honoured while it
 * still describes THIS stream: if the remaining playtime has since dropped below
 * it we have moved on, and a stale value must not strip a later track's fade.
 */
export function tailFadeSeconds(fadeOutSec: number, remainingMs: number, suppressedRemainingMs: number): number {
  if (suppressedRemainingMs > 0 && remainingMs >= suppressedRemainingMs) return 0;
  return fadeOutSec;
}

function clamp16(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

/**
 * How far to shift the incoming head so its beats land on the outgoing track's
 * beat grid, in milliseconds. Positive pads silence at the head's start;
 * negative trims it. Always within half a beat, so it can never feel late.
 *
 * `outgoingPositionMs` is where the outgoing track is when the overlay starts,
 * `bpm` its tempo, and `incomingFirstBeatMs` the phase of the incoming head's
 * first beat (see bestBeatPhaseMs in tempo.ts). The head is assumed to be
 * already tempo-matched to the outgoing track.
 */
export function beatPadMs(args: { outgoingPositionMs: number; bpm: number; incomingFirstBeatMs: number }): number {
  const { outgoingPositionMs, bpm, incomingFirstBeatMs } = args;
  if (!(bpm > 0) || !Number.isFinite(bpm)) return 0;
  const period = 60000 / bpm;
  if (!(period > 0) || period > 4000) return 0;
  const toNextBeat = (period - (((outgoingPositionMs % period) + period) % period)) % period;
  let pad = (toNextBeat - incomingFirstBeatMs) % period;
  if (pad < 0) pad += period;
  // Rounding to the nearest side keeps the shift at half a beat at most.
  if (pad > period / 2) pad -= period;
  return Math.round(pad);
}

function rampInFrames(pcm: Buffer, rampFrames: number, curve: 'equal-power' | 'linear'): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const ramp = Math.min(frames, Math.max(0, rampFrames));
  const out = Buffer.from(pcm);
  const gain = curve === 'linear' ? linearIn : equalPowerIn;
  for (let i = 0; i < ramp; i++) {
    const g = gain(ramp > 1 ? i / (ramp - 1) : 1);
    out.writeInt16LE(clamp16(pcm.readInt16LE(i * 4) * g), i * 4);
    out.writeInt16LE(clamp16(pcm.readInt16LE(i * 4 + 2) * g), i * 4 + 2);
  }
  return out;
}

/**
 * Apply a rising gain ramp to the first `ms` of 48 kHz stereo Int16 PCM, leaving
 * the rest untouched. Returns a new Buffer (input is not mutated).
 */
export function fadeInPcm(pcm: Buffer, ms: number, curve: 'equal-power' | 'linear' = 'equal-power'): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const rampFrames = Math.min(frames, Math.max(0, Math.floor((ms / 1000) * 48000)));
  return rampInFrames(pcm, rampFrames, curve);
}

/**
 * Build the overlay PCM for a crossfade of `blendMs` (of tempo-stretched head)
 * with a beat-alignment shift `padMs`, such that the overlay's LAST sample
 * lands at the outgoing track's end:
 *  - pad > 0: `pad` ms of silence, then the head from 0 over `blendMs - pad`
 *    ms (faded in over that shortened window). Total length = blendMs.
 *  - pad < 0: the first `|pad|` ms of the (already stretched) head are
 *    trimmed, and the remainder is faded in from zero. Length = blendMs + pad.
 *  - pad = 0: the whole head, faded in over blendMs.
 *
 * The previous code always faded the full `blendMs` of head even after a
 * positive pad, so the overlay extended `pad` ms past the outgoing end and the
 * handoff offset (handoffOffsetMs) rewound that much already-heard audio.
 */
export function buildCrossfadeOverlay(
  blend: Buffer,
  blendMs: number,
  padMs: number,
): { pcm: Buffer; blendMs: number; padMs: number; overlayMs: number; bridgeOffsetBytes: number } {
  const headMs = Math.floor(blend.length / 192);
  const safeBlendMs = Math.max(0, Math.min(Math.round(blendMs), headMs));
  const blendBytes = safeBlendMs * 192;
  const src = blend.subarray(0, blendBytes);
  if (blendBytes <= 0) {
    return { pcm: Buffer.alloc(0), blendMs: 0, padMs: 0, overlayMs: 0, bridgeOffsetBytes: 0 };
  }
  const pad = Math.max(-safeBlendMs, Math.min(safeBlendMs, Math.round(padMs)));
  const padBytes = pad * 192;
  if (pad > 0) {
    const fadeBytes = blendBytes - padBytes;
    const fadeMs = fadeBytes / 192;
    const faded = fadeInPcm(src.subarray(0, fadeBytes), fadeMs);
    return {
      pcm: Buffer.concat([Buffer.alloc(padBytes), faded]),
      blendMs: safeBlendMs,
      padMs: pad,
      overlayMs: (padBytes + faded.length) / 192,
      bridgeOffsetBytes: fadeBytes,
    };
  }
  if (pad < 0) {
    const trimmed = src.subarray(Math.min(src.length, -padBytes));
    const faded = fadeInPcm(trimmed, trimmed.length / 192);
    return {
      pcm: faded,
      blendMs: safeBlendMs,
      padMs: pad,
      overlayMs: faded.length / 192,
      bridgeOffsetBytes: blendBytes,
    };
  }
  return {
    pcm: fadeInPcm(src, safeBlendMs),
    blendMs: safeBlendMs,
    padMs: 0,
    overlayMs: blendBytes / 192,
    bridgeOffsetBytes: blendBytes,
  };
}

/**
 * Overlay `b` (48 kHz stereo Int16) on top of `a` with complementary ramps over
 * `rampFrames` frames, then continue with whichever source is longer. Used to
 * blend the incoming track's head over the outgoing track's tail.
 */
export function crossfadePcm(a: Buffer, b: Buffer, rampFrames: number): Buffer {
  const out = Buffer.allocUnsafe(Math.max(a.length, b.length));
  const total = Math.min(a.length, b.length) / 4;
  const ramp = Math.max(1, Math.min(rampFrames, total));
  const frames = Math.floor(total);
  for (let i = 0; i < frames; i++) {
    const t = i < ramp ? i / (ramp - 1) : 1;
    const ga = equalPowerOut(t);
    const gb = equalPowerIn(t);
    const la = a.readInt16LE(i * 4);
    const ra = a.readInt16LE(i * 4 + 2);
    const lb = b.readInt16LE(i * 4);
    const rb = b.readInt16LE(i * 4 + 2);
    out.writeInt16LE(clamp16(la * ga + lb * gb), i * 4);
    out.writeInt16LE(clamp16(ra * ga + rb * gb), i * 4 + 2);
  }
  const tail = a.length > b.length ? a.subarray(frames * 4) : b.subarray(frames * 4);
  tail.copy(out, frames * 4);
  return out;
}
