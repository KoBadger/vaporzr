import { type ChildProcess, spawn } from 'node:child_process';
import { config } from '@vaporzr/core/config';
import type {
  DeckEq,
  DeckId,
  DeckLoop,
  DeckMixerState,
  DeckRecordState,
  DeckSlotState,
  DeckSource,
  DeckSyncState,
} from '@vaporzr/shared';

/**
 * Live two-deck mixer.
 *
 * The bot normally streams ONE ffmpeg output into Discord. A live deck needs
 * two playheads that can be started, cued, nudged, EQ'd and crossfaded at any
 * moment, so this module owns the audio instead: one decoder per deck, a ring
 * buffer each, and a fixed 20 ms tick that sums both decks (with EQ + gain)
 * into the single PCM feed the voice transport accepts.
 *
 * Everything here is transport-agnostic — the caller supplies a `sink` for the
 * mixed 48 kHz stereo Int16 PCM. Discord voice is the only caller today.
 */

export type { DeckEq, DeckId, DeckLoop, DeckMixerState, DeckRecordState, DeckSlotState, DeckSource, DeckSyncState };

/** Beat-quantised loop region: the bar starts at the last beat boundary at or
 *  before `positionMs`, and is `beats` beats long. Unknown tempo assumes 120. */
export function beatLoopRegion(
  positionMs: number,
  bpm: number | null,
  beats: number,
): { inMs: number; outMs: number; beats: number } {
  const tempo = bpm && bpm > 0 ? bpm : 120;
  const count = Math.max(0.25, Math.min(32, Number.isFinite(beats) ? beats : 4));
  const beatMs = 60_000 / tempo;
  const inMs = Math.floor(Math.max(0, positionMs) / beatMs) * beatMs;
  return { inMs, outMs: inMs + beatMs * count, beats: count };
}

/** Round a seek target to the nearest beat when quantize is armed. `offsetMs`
 *  shifts the grid (positive = the first beat starts later), which is how a
 *  DJ corrects detection that put beat one a few ms off the downbeat. */
export function snapToBeat(ms: number, bpm: number | null | undefined, quantize: boolean, offsetMs = 0): number {
  if (!Number.isFinite(ms)) return 0;
  if (!quantize || !bpm || bpm <= 0) return Math.max(0, Math.round(ms));
  const beatMs = 60_000 / bpm;
  const off = Number.isFinite(offsetMs) ? offsetMs : 0;
  return Math.max(0, Math.round(Math.round((ms - off) / beatMs) * beatMs + off));
}

/** EQ band gains in dB. -40 is treated as a kill, 0 is flat. */
export const DECK_EQ_MIN_DB = -40;
export const DECK_EQ_MAX_DB = 6;
export const FLAT_EQ: DeckEq = { low: 0, mid: 0, high: 0 };
/** Hot-cue pads per deck. */
export const DECK_CUE_SLOTS = 8;
/** Programmable custom-loop keys per deck. */
export const DECK_PROGRAM_SLOTS = 6;
/** Longest loop the decoded-PCM cache will hold (32 MB of stereo Int16). */
export const DECK_LOOP_MAX_MS = 30_000;

export interface DeckMixerOptions {
  ffmpegPath?: string;
  /** Receives mixed 48 kHz stereo Int16 PCM. Return false to apply backpressure. */
  sink: (pcm: Buffer) => boolean;
  /** Called on discrete state changes (load / play / pause / seek / end). */
  onState?: () => void;
  /** Called when a deck runs off the end of its track. */
  onDeckEnd?: (deck: DeckId) => void;
  sampleRate?: number;
  frameMs?: number;
}

const DEFAULT_SAMPLE_RATE = 48_000;
const DEFAULT_FRAME_MS = 20; // matches Discord's Opus frame size
/** Leave headroom so two full-level decks summing don't clip. */
const MASTER_HEADROOM = 0.9;
/** Stereo Int16 bytes per millisecond at 48 kHz. */
const BYTES_PER_MS = (DEFAULT_SAMPLE_RATE * 4) / 1000;

/* ------------------------------------------------------------------ DSP ---- */

export interface BiquadCoefs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export interface BiquadState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

export const IDENTITY_BIQUAD: BiquadCoefs = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

export const newBiquadState = (): BiquadState => ({ x1: 0, x2: 0, y1: 0, y2: 0 });

/** Direct-form-I biquad. Coefficients must already be normalised by a0. */
export function applyBiquad(c: BiquadCoefs, s: BiquadState, x: number): number {
  const y = c.b0 * x + c.b1 * s.x1 + c.b2 * s.x2 - c.a1 * s.y1 - c.a2 * s.y2;
  s.x2 = s.x1;
  s.x1 = x;
  s.y2 = s.y1;
  s.y1 = y;
  return y;
}

export function isIdentityBiquad(c: BiquadCoefs): boolean {
  return c.b0 === 1 && c.b1 === 0 && c.b2 === 0 && c.a1 === 0 && c.a2 === 0;
}

function normalise(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): BiquadCoefs {
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** RBJ low shelf. `gainDb` 0 returns the identity (no work, no phase shift). */
export function lowShelfCoefs(freq: number, gainDb: number, sampleRate = DEFAULT_SAMPLE_RATE): BiquadCoefs {
  if (Math.abs(gainDb) < 0.01) return IDENTITY_BIQUAD;
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = (Math.sin(w0) / 2) * Math.SQRT2;
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
  return normalise(
    A * (A + 1 - (A - 1) * cos + twoSqrtAAlpha),
    2 * A * (A - 1 - (A + 1) * cos),
    A * (A + 1 - (A - 1) * cos - twoSqrtAAlpha),
    A + 1 + (A - 1) * cos + twoSqrtAAlpha,
    -2 * (A - 1 + (A + 1) * cos),
    A + 1 + (A - 1) * cos - twoSqrtAAlpha,
  );
}

/** RBJ high shelf. */
export function highShelfCoefs(freq: number, gainDb: number, sampleRate = DEFAULT_SAMPLE_RATE): BiquadCoefs {
  if (Math.abs(gainDb) < 0.01) return IDENTITY_BIQUAD;
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = (Math.sin(w0) / 2) * Math.SQRT2;
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
  return normalise(
    A * (A + 1 + (A - 1) * cos + twoSqrtAAlpha),
    -2 * A * (A - 1 + (A + 1) * cos),
    A * (A + 1 + (A - 1) * cos - twoSqrtAAlpha),
    A + 1 - (A - 1) * cos + twoSqrtAAlpha,
    2 * (A - 1 - (A + 1) * cos),
    A + 1 - (A - 1) * cos - twoSqrtAAlpha,
  );
}

/** RBJ peaking EQ (the mid band). */
export function peakingCoefs(freq: number, gainDb: number, q = 0.9, sampleRate = DEFAULT_SAMPLE_RATE): BiquadCoefs {
  if (Math.abs(gainDb) < 0.01) return IDENTITY_BIQUAD;
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  return normalise(1 + alpha * A, -2 * Math.cos(w0), 1 - alpha * A, 1 + alpha / A, -2 * Math.cos(w0), 1 - alpha / A);
}

/** RBJ low-pass (12 dB/oct) — the DJ filter's closed end. */
export function lowPassCoefs(freq: number, q = 0.7, sampleRate = DEFAULT_SAMPLE_RATE): BiquadCoefs {
  const f = Math.max(40, Math.min(sampleRate / 2 - 100, freq));
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return normalise((1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
}

/** RBJ high-pass (12 dB/oct) — the DJ filter's open end. */
export function highPassCoefs(freq: number, q = 0.7, sampleRate = DEFAULT_SAMPLE_RATE): BiquadCoefs {
  const f = Math.max(40, Math.min(sampleRate / 2 - 100, freq));
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return normalise((1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
}

/**
 * Map a 0..1 knob to the deck filter. Centre is bypass; left half closes a
 * low-pass (down to 180 Hz), right half opens a high-pass (up to 9 kHz). This is
 * the one-knob behaviour every CDJ has, and it keeps the UI to a single control.
 */
export function filterFromKnob(value: number): { type: 'off' | 'lpf' | 'hpf'; cutoff: number } {
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
  if (v > 0.47 && v < 0.53) return { type: 'off', cutoff: 20_000 };
  if (v < 0.5) {
    // Left half: close the low-pass from fully open (centre) down to 180 Hz.
    const t = Math.max(0, Math.min(1, (0.47 - v) / 0.47));
    return { type: 'lpf', cutoff: Math.round(9000 * Math.pow(180 / 9000, t)) };
  }
  // Right half: open the high-pass from 180 Hz up to 9 kHz.
  const t = Math.max(0, Math.min(1, (v - 0.53) / 0.47));
  return { type: 'hpf', cutoff: Math.round(180 * Math.pow(9000 / 180, t)) };
}

/** dB -> linear gain. */
export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function clampEqDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(DECK_EQ_MIN_DB, Math.min(DECK_EQ_MAX_DB, db));
}

/**
 * Equal-power crossfader. 0 = deck A only, 1 = deck B only, 0.5 = both at
 * -3 dB (the standard constant-loudness curve, matching crossfade.ts).
 */
export function crossfaderGains(x: number): { a: number; b: number } {
  const c = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0.5));
  return { a: Math.cos((c * Math.PI) / 2), b: Math.sin((c * Math.PI) / 2) };
}

/**
 * Fader law for one deck. The crossfader owns the A/B pair; decks C and D are
 * line channels at unity (their own trim still applies), which is how a
 * four-channel DJ mixer routes a second bank.
 */
export function deckLaneGain(id: DeckId, crossfader: number): number {
  if (id === 'c' || id === 'd') return 1;
  const cross = crossfaderGains(crossfader);
  return id === 'a' ? cross.a : cross.b;
}

/** Clamp a float mix to interleaved Int16, applying master gain. */
export function floatToInt16(acc: Float32Array, out: Buffer, master: number): void {
  for (let i = 0; i < acc.length; i++) {
    let v = acc[i]! * master;
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out.writeInt16LE(Math.round(v * 32767), i * 2);
  }
}

/* ------------------------------------------------------------ ring buffer -- */

/** Append-only FIFO of PCM bytes with cheap partial reads. */
export class PcmRing {
  private chunks: Buffer[] = [];
  private offset = 0;
  private size = 0;

  get byteLength(): number {
    return this.size;
  }

  push(buf: Buffer): void {
    if (buf.length === 0) return;
    this.chunks.push(buf);
    this.size += buf.length;
  }

  /** Read up to `n` bytes. Returns fewer at a starved tail; empty when dry. */
  readUpTo(n: number): Buffer {
    if (n <= 0 || this.size === 0) return Buffer.alloc(0);
    const take = Math.min(n, this.size);
    // Fast path: one chunk covers the whole read.
    const first = this.chunks[0];
    if (first && first.length - this.offset >= take) {
      const out = first.subarray(this.offset, this.offset + take);
      this.offset += take;
      this.size -= take;
      if (this.offset >= first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(take);
    let written = 0;
    while (written < take) {
      const head = this.chunks[0];
      if (!head) break;
      const avail = head.length - this.offset;
      const chunk = Math.min(avail, take - written);
      head.copy(out, written, this.offset, this.offset + chunk);
      written += chunk;
      this.offset += chunk;
      if (this.offset >= head.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    this.size -= written;
    return written === take ? out : out.subarray(0, written);
  }

  clear(): void {
    this.chunks = [];
    this.offset = 0;
    this.size = 0;
  }
}

/* --------------------------------------------------------------- decoder -- */

interface SlotRuntime {
  id: DeckId;
  state: DeckSlotState;
  ring: PcmRing;
  proc: ChildProcess | null;
  procEnded: boolean;
  /** Local stem files when this deck plays a separated track, else null. */
  stemFiles: string[] | null;
  /** Lane gains, parallel to `stemFiles`. */
  stemGains: number[];
  /** One decoder ring per stem; tick() sums them into `ring`. */
  stemRings: PcmRing[] | null;
  stemProcs: ChildProcess[] | null;
  coefs: BiquadCoefs[];
  eqState: BiquadState[][]; // [band][channel]
  /** DJ filter coefficients + per-channel state (identity when bypassed). */
  filterCoefs: BiquadCoefs;
  filterState: BiquadState[];
  /** Gain currently applied, ramped toward the target each frame. */
  gainNow: number;
  /** Frames of fade-in remaining after a (re)start, to avoid a click. */
  fadeFrames: number;
  /** Track position the current decoder started at. */
  baseMs: number;
  /** Audio consumed from the current decoder, in frames. */
  consumedFrames: number;
  /** Fine playback-rate factor applied by resampling (drift correction). */
  micro: number;
  /** Fractional source-frame carry between ticks (for `micro`). */
  frac: number;
  /** Decoded PCM for the loop region, so a wrap costs no decoder restart. */
  loopBuf: Buffer | null;
  /** Byte cursor inside `loopBuf` once the first pass has filled it. */
  loopPos: number;
  /** True once the playhead is cycling `loopBuf` instead of the live decoder. */
  loopWrapped: boolean;
  /** Last loop, so the toggle can bring it back. */
  lastLoop: DeckLoop | null;
}

const emptySlot = (): DeckSlotState => ({
  source: null,
  playing: false,
  ended: false,
  positionMs: 0,
  durationMs: 0,
  gain: 1,
  eq: { ...FLAT_EQ },
  tempo: 1,
  bpm: null,
  key: null,
  cues: new Array<number | null>(DECK_CUE_SLOTS).fill(null),
  loop: null,
  looping: false,
  loopInMs: null,
  progArmed: false,
  programs: new Array<DeckLoop | null>(DECK_PROGRAM_SLOTS).fill(null),
  activeProgram: null,
  drift: 1,
  jogMode: 'vinyl',
  quantize: true,
  beatOffsetMs: 0,
  filter: { type: 'off', cutoff: 20_000 },
});

export class DeckMixer {
  /** Four slots, two banks. C/D are line channels: they bypass the crossfader. */
  private readonly slots: Record<DeckId, SlotRuntime>;
  private crossfader = 0.5;
  private masterGain = 1;
  /** Master-bus meter, dBFS. Smoothed so a 4 Hz push still reads like a VU. */
  private masterLevelDb = -60;
  /** Master limiter gain, chasing 1 from below on release. */
  private limiterGain = 1;
  private timer: ReturnType<typeof setInterval> | null = null;
  private blocked = false;
  private readonly sampleRate: number;
  private readonly frameMs: number;
  private readonly framesPerTick: number;
  private readonly acc: Float32Array;
  private readonly out: Buffer;
  private readonly ffmpegPath: string;
  private readonly sink: (pcm: Buffer) => boolean;
  private readonly onState?: () => void;
  private readonly onDeckEnd?: (deck: DeckId) => void;

  constructor(opts: DeckMixerOptions) {
    this.sink = opts.sink;
    this.onState = opts.onState;
    this.onDeckEnd = opts.onDeckEnd;
    this.sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.frameMs = opts.frameMs ?? DEFAULT_FRAME_MS;
    this.framesPerTick = Math.round((this.sampleRate * this.frameMs) / 1000);
    this.acc = new Float32Array(this.framesPerTick * 2);
    this.out = Buffer.allocUnsafe(this.framesPerTick * 4);
    this.ffmpegPath = opts.ffmpegPath ?? config.ffmpegPath;
    this.slots = {
      a: this.newSlot('a'),
      b: this.newSlot('b'),
      c: this.newSlot('c'),
      d: this.newSlot('d'),
    };
  }

  private newSlot(id: DeckId): SlotRuntime {
    return {
      id,
      state: emptySlot(),
      ring: new PcmRing(),
      proc: null,
      procEnded: false,
      stemFiles: null,
      stemGains: [],
      stemRings: null,
      stemProcs: null,
      coefs: [IDENTITY_BIQUAD, IDENTITY_BIQUAD, IDENTITY_BIQUAD],
      eqState: [newBiquadState(), newBiquadState(), newBiquadState()].map(() => [newBiquadState(), newBiquadState()]),
      filterCoefs: IDENTITY_BIQUAD,
      filterState: [newBiquadState(), newBiquadState()],
      gainNow: 1,
      fadeFrames: 0,
      baseMs: 0,
      consumedFrames: 0,
      micro: 1,
      frac: 0,
      loopBuf: null,
      loopPos: 0,
      loopWrapped: false,
      lastLoop: null,
    };
  }

  private slot(id: DeckId): SlotRuntime {
    return this.slots[id];
  }

  private allSlots(): SlotRuntime[] {
    return [this.slots.a, this.slots.b, this.slots.c, this.slots.d];
  }

  state(): DeckMixerState {
    const snap = (slot: SlotRuntime): DeckSlotState => ({
      ...slot.state,
      eq: { ...slot.state.eq },
      cues: [...slot.state.cues],
      loop: slot.state.loop ? { ...slot.state.loop } : null,
      programs: slot.state.programs.map((p) => (p ? { ...p } : null)),
      filter: { ...slot.state.filter },
      stems: slot.state.stems ? { lanes: [...slot.state.stems.lanes], gains: [...slot.state.stems.gains] } : null,
    });
    return {
      active: this.allSlots().some((s) => s.state.playing || Boolean(s.state.source)),
      crossfader: this.crossfader,
      masterGain: this.masterGain,
      masterLevelDb: this.masterLevelDb,
      a: snap(this.slots.a),
      b: snap(this.slots.b),
      c: snap(this.slots.c),
      d: snap(this.slots.d),
    };
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /* ---------------------------------------------------------- transport -- */

  /** Cue (or start) a track on a deck. `seekMs` positions the playhead. */
  load(
    id: DeckId,
    source: DeckSource,
    opts: {
      seekMs?: number;
      play?: boolean;
      /** Separated lanes for this track. Files must be local, sample-aligned
       *  and the same length as the source decode. */
      stems?: { lanes: string[]; files: string[] } | null;
    } = {},
  ): void {
    const slot = this.slot(id);
    this.killDecoder(slot);
    slot.ring.clear();
    // Stem lanes are a property of the loaded track, so they are replaced with
    // it rather than merged — a stale lane from the last track would play the
    // wrong audio under the new one.
    const stems =
      opts.stems && opts.stems.files.length > 1 && opts.stems.files.length === opts.stems.lanes.length
        ? opts.stems
        : null;
    slot.stemFiles = stems ? stems.files.slice() : null;
    slot.stemGains = stems ? stems.lanes.map(() => 1) : [];
    slot.state.stems = stems ? { lanes: stems.lanes.slice(), gains: slot.stemGains.slice() } : null;
    slot.state.source = { ...source, durationMs: source.durationMs || 0 };
    slot.state.durationMs = Math.max(0, Math.round(source.durationMs || 0));
    slot.state.bpm = source.bpm ?? slot.state.bpm;
    slot.state.ended = false;
    slot.state.tempo = 1;
    slot.state.transpose = 0;
    slot.state.gain = 1;
    slot.state.eq = { ...FLAT_EQ };
    slot.state.filter = { type: 'off', cutoff: 20_000 };
    slot.filterCoefs = IDENTITY_BIQUAD;
    // A new track invalidates every musical anchor from the old one.
    slot.state.cues = new Array<number | null>(DECK_CUE_SLOTS).fill(null);
    slot.state.loop = null;
    slot.state.looping = false;
    slot.state.loopInMs = null;
    slot.state.progArmed = false;
    slot.state.programs = new Array<DeckLoop | null>(DECK_PROGRAM_SLOTS).fill(null);
    slot.state.activeProgram = null;
    slot.lastLoop = null;
    this.resetLoopCache(slot);
    slot.micro = 1;
    slot.state.drift = 1;
    slot.frac = 0;
    this.rebuildCoefs(slot);
    const seekMs = Math.max(0, Math.round(opts.seekMs ?? 0));
    slot.baseMs = seekMs;
    slot.consumedFrames = 0;
    slot.state.positionMs = seekMs;
    slot.gainNow = 1;
    slot.fadeFrames = Math.round(this.sampleRate * 0.05);
    // Only a deck that immediately plays needs a decoder. Cueing a track used to
    // spawn ffmpeg anyway: it filled the ring, blocked on the buffer cap, and sat
    // there for as long as the cue existed, with no tick running to consume it.
    slot.state.playing = Boolean(opts.play);
    if (slot.state.playing) this.spawnDecoder(slot, seekMs);
    if (slot.state.playing) this.startTick();
    this.emit();
  }

  /** Fade one stem lane up or down. 0 mutes it (that is the karaoke switch). */
  setStemGain(id: DeckId, lane: string, gain: number): void {
    const slot = this.slot(id);
    const stems = slot.state.stems;
    if (!stems) return;
    const i = stems.lanes.indexOf(lane);
    if (i < 0) return;
    const v = Math.max(0, Math.min(1, Number.isFinite(gain) ? gain : 1));
    slot.stemGains[i] = v;
    slot.state.stems = { lanes: [...stems.lanes], gains: [...slot.stemGains] };
    this.emit();
  }

  play(id?: DeckId): void {
    for (const slot of id ? [this.slot(id)] : this.allSlots()) {
      if (!slot.state.source || slot.state.ended) continue;
      // A cued deck has no decoder yet (see load): start it at the cue point.
      if (!slot.proc && !slot.procEnded && !(slot.stemProcs && slot.stemProcs.length > 0)) {
        slot.baseMs = slot.state.positionMs;
        slot.consumedFrames = 0;
        this.spawnDecoder(slot, Math.round(slot.state.positionMs));
      }
      slot.state.playing = true;
    }
    if (this.allSlots().some((s) => s.state.playing)) this.startTick();
    this.emit();
  }

  pause(id?: DeckId): void {
    for (const slot of id ? [this.slot(id)] : this.allSlots()) {
      slot.state.playing = false;
    }
    this.emit();
  }

  /** Jump a deck to a position (restarts its decoder — the audio gap is the cost
   *  of an accurate seek, and a cued deck has nothing to interrupt).
   *  `snap` is false for internal loop jumps, which must land on their exact
   *  marked in-point instead of the nearest beat. */
  seek(id: DeckId, ms: number, snap = true): void {
    const slot = this.slot(id);
    if (!slot.state.source) return;
    const dur = slot.state.durationMs;
    const snapped = snap
      ? snapToBeat(ms, slot.state.bpm, slot.state.quantize, slot.state.beatOffsetMs)
      : Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
    const target = Math.max(0, dur ? Math.min(snapped, dur - 250) : Math.round(snapped));
    slot.baseMs = target;
    slot.consumedFrames = 0;
    slot.state.positionMs = target;
    slot.state.ended = false;
    slot.ring.clear();
    // Seeking inside the loop keeps it (and restarts the cache); seeking out of
    // it drops the loop, which is what a DJ expects from a hard jump.
    if (slot.state.loop && (target < slot.state.loop.inMs || target >= slot.state.loop.outMs)) {
      this.clearLoopState(slot);
    } else if (slot.state.loop) {
      this.resetLoopCache(slot);
      slot.state.looping = true;
    }
    this.killDecoder(slot);
    slot.fadeFrames = Math.round(this.sampleRate * 0.04);
    // Seeking a cued deck only moves the cue: spawning a decoder here would
    // block an ffmpeg on the buffer cap for a track that is not playing.
    if (slot.state.playing) this.spawnDecoder(slot, target);
    this.emit();
  }

  /** Change playback rate without touching pitch (ffmpeg atempo). Restarts the
   *  decoder at the current position; intended for the cued deck. */
  setTempo(id: DeckId, ratio: number): void {
    const slot = this.slot(id);
    if (!slot.state.source) return;
    const r = Math.max(0.5, Math.min(2, Number.isFinite(ratio) ? ratio : 1));
    if (Math.abs(r - slot.state.tempo) < 0.0005) return;
    // Position is measured in wall-clock audio, so bring it up to date first.
    const pos = slot.state.positionMs;
    const oldTempo = slot.state.tempo;
    slot.state.tempo = r;
    // A stretched deck's effective BPM moves with the rate, so SYNC on the other
    // deck stays correct without re-detecting anything.
    slot.state.bpm = slot.state.bpm ? Number((slot.state.bpm * (r / oldTempo)).toFixed(2)) : null;
    slot.baseMs = pos;
    slot.consumedFrames = 0;
    slot.state.positionMs = pos;
    slot.ring.clear();
    // The cached loop PCM was rendered at the old rate.
    this.resetLoopCache(slot);
    this.killDecoder(slot);
    slot.fadeFrames = Math.round(this.sampleRate * 0.04);
    // Same as seek: a cued deck just carries the new rate into play().
    if (slot.state.playing) this.spawnDecoder(slot, pos);
    this.emit();
  }

  /**
   * Pitch-shift a deck in semitones without changing its tempo.
   *
   * Karaoke's key change: most people cannot sing in the record's key, and the
   * alternative (resampling the whole mix) would drag the tempo with it. This
   * restarts the decoder at the same playhead, so it costs a 40 ms fade.
   */
  setTranspose(id: DeckId, semitones: number): void {
    const slot = this.slot(id);
    if (!slot.state.source) return;
    const st = Math.max(-6, Math.min(6, Math.round(Number.isFinite(semitones) ? semitones : 0)));
    if (st === (slot.state.transpose ?? 0)) return;
    const pos = slot.state.positionMs;
    slot.state.transpose = st;
    slot.baseMs = pos;
    slot.consumedFrames = 0;
    slot.state.positionMs = pos;
    slot.ring.clear();
    // Cached loop PCM was rendered at the old pitch.
    this.resetLoopCache(slot);
    this.killDecoder(slot);
    slot.fadeFrames = Math.round(this.sampleRate * 0.04);
    if (slot.state.playing) this.spawnDecoder(slot, pos);
    this.emit();
  }

  /* ----------------------------------------------------- cues and loops -- */

  /** Store the playhead (or an explicit position) on a hot-cue pad. */
  setCue(id: DeckId, slot: number, ms?: number): void {
    const s = this.slot(id);
    const index = Math.round(slot) - 1;
    if (index < 0 || index >= DECK_CUE_SLOTS || !s.state.source) return;
    const raw = ms ?? s.state.positionMs;
    const dur = s.state.durationMs;
    s.state.cues[index] = Math.max(0, dur ? Math.min(Math.round(raw), dur - 250) : Math.round(raw));
    this.emit();
  }

  clearCue(id: DeckId, slot: number): void {
    const s = this.slot(id);
    const index = Math.round(slot) - 1;
    if (index < 0 || index >= DECK_CUE_SLOTS) return;
    s.state.cues[index] = null;
    this.emit();
  }

  /** Jump to a hot cue. No-op on an empty pad. */
  jumpCue(id: DeckId, slot: number): boolean {
    const s = this.slot(id);
    const index = Math.round(slot) - 1;
    const target = index >= 0 && index < DECK_CUE_SLOTS ? s.state.cues[index] : null;
    if (target == null) return false;
    this.seek(id, target);
    return true;
  }

  /**
   * Arm a loop region. The tick caches the decoded PCM for the region on the
   * first pass and then cycles straight out of memory, so the wrap is
   * sample-accurate instead of costing a decoder restart.
   */
  setLoop(id: DeckId, region: { inMs: number; outMs: number; beats?: number | null } | null): void {
    const s = this.slot(id);
    if (!s.state.source) return;
    if (!region) {
      this.clearLoopState(s);
      this.emit();
      return;
    }
    const dur = s.state.durationMs;
    let inMs = Math.max(0, Math.round(region.inMs));
    let outMs = Math.max(inMs + 50, Math.round(region.outMs));
    if (dur) {
      // `dur - 250` goes negative when the decoded duration is under 250 ms,
      // which used to push the loop in-point below zero and seek past the start.
      inMs = Math.max(0, Math.min(inMs, dur - 250));
      outMs = Math.min(dur, Math.max(inMs + 50, outMs));
    }
    if (outMs - inMs > DECK_LOOP_MAX_MS) outMs = inMs + DECK_LOOP_MAX_MS;
    const loop: DeckLoop = { inMs, outMs, beats: region.beats ?? null };
    s.state.loop = loop;
    s.state.loopInMs = null;
    s.state.progArmed = true;
    s.state.activeProgram = null;
    s.lastLoop = { ...loop };
    this.resetLoopCache(s);
    s.state.looping = true;
    // Exact in-point: a beat-snapped seek could land before `inMs` and drop the
    // loop we just armed (and a hand-marked loop should start where marked).
    this.seek(id, inMs, false);
  }

  /** Turn the loop off and hand playback back to the live decoder. Also
   *  cancels a pending loop in-point and disarms PROG. */
  clearLoop(id: DeckId): void {
    const s = this.slot(id);
    const hadLoop = Boolean(s.state.loop);
    const hadPending = s.state.loopInMs != null || s.state.progArmed;
    if (!hadLoop) {
      if (hadPending) {
        this.clearLoopState(s);
        this.emit();
      }
      return;
    }
    const at = s.state.positionMs;
    this.clearLoopState(s);
    this.seek(id, at);
  }

  /** Re-arm the stored loop, or drop it when one is already running. */
  toggleLoop(id: DeckId): void {
    const s = this.slot(id);
    if (s.state.loop) {
      this.clearLoop(id);
      return;
    }
    if (s.lastLoop) this.setLoop(id, s.lastLoop);
  }

  /** Build a loop of `beats` beats from the current (beat-quantised) position. */
  loopBeats(id: DeckId, beats: number): void {
    const s = this.slot(id);
    if (!s.state.source) return;
    const region = beatLoopRegion(s.state.positionMs, s.state.bpm, beats);
    this.setLoop(id, region);
  }

  /* ------------------------------------------------- loop programmer -- */

  /** Clamp a loop tap position into the loaded track. */
  private loopPoint(slot: SlotRuntime, ms: number | undefined, allowEnd: boolean): number {
    const dur = slot.state.durationMs;
    const raw = typeof ms === 'number' && Number.isFinite(ms) ? ms : slot.state.positionMs;
    if (!dur) return Math.max(0, Math.round(raw));
    const max = allowEnd ? dur : Math.max(0, dur - 250);
    return Math.max(0, Math.min(Math.round(raw), max));
  }

  /**
   * The regular LOOP button. First tap marks the in-point; the second closes
   * the loop at the playhead and starts looping it with PROG lit so a Program
   * key can store it; tapping while a loop runs exits it.
   */
  tapLoop(id: DeckId, positionMs?: number): 'empty' | 'pending' | 'armed' | 'cleared' | 'invalid' {
    const s = this.slot(id);
    if (!s.state.source) return 'empty';
    const pos = this.loopPoint(s, positionMs, Boolean(s.state.loopInMs != null));
    if (s.state.loop) {
      this.clearLoop(id);
      return 'cleared';
    }
    if (s.state.loopInMs != null) {
      const inMs = s.state.loopInMs;
      if (pos < inMs + 50) return 'invalid';
      this.setLoop(id, { inMs, outMs: pos, beats: null });
      return 'armed';
    }
    s.state.loopInMs = this.loopPoint(s, positionMs, false);
    s.state.activeProgram = null;
    s.state.progArmed = false;
    this.emit();
    return 'pending';
  }

  /** PROG button: arm storing the active loop, or disarm the pending store. */
  toggleProgram(id: DeckId): 'empty' | 'no-loop' | 'armed' | 'disarmed' {
    const s = this.slot(id);
    if (!s.state.source) return 'empty';
    if (!s.state.loop) return 'no-loop';
    s.state.progArmed = !s.state.progArmed;
    this.emit();
    return s.state.progArmed ? 'armed' : 'disarmed';
  }

  /** Store the running loop into Program `slotNumber` (1-based). */
  saveProgram(id: DeckId, slotNumber: number): boolean {
    const s = this.slot(id);
    const index = Math.round(slotNumber) - 1;
    if (!s.state.source || !s.state.loop) return false;
    if (index < 0 || index >= DECK_PROGRAM_SLOTS) return false;
    s.state.programs[index] = { ...s.state.loop };
    s.state.progArmed = false;
    s.state.activeProgram = index;
    this.emit();
    return true;
  }

  /** Recall a stored Program loop and start looping it immediately. */
  recallProgram(id: DeckId, slotNumber: number): boolean {
    const s = this.slot(id);
    const index = Math.round(slotNumber) - 1;
    if (!s.state.source || index < 0 || index >= DECK_PROGRAM_SLOTS) return false;
    const loop = s.state.programs[index];
    if (!loop) return false;
    this.setLoop(id, loop);
    s.state.progArmed = false;
    s.state.activeProgram = index;
    this.emit();
    return true;
  }

  /**
   * Fine playback-rate correction for beat-lock. ±2% is the useful range and,
   * unlike `setTempo`, this never restarts the decoder — it resamples the tick,
   * so a drifting deck is pulled back into phase without a gap.
   */
  setMicroTempo(id: DeckId, ratio: number): void {
    const s = this.slot(id);
    const r = Math.max(0.98, Math.min(1.02, Number.isFinite(ratio) ? ratio : 1));
    if (Math.abs(r - s.micro) < 0.00005) return;
    s.micro = r;
    s.state.drift = Number(r.toFixed(5));
    this.emit();
  }

  getMicroTempo(id: DeckId): number {
    return this.slot(id).micro;
  }

  setBpm(id: DeckId, bpm: number | null): void {
    const slot = this.slot(id);
    slot.state.bpm = bpm && bpm > 0 ? Number(bpm.toFixed(2)) : null;
    if (slot.state.source) slot.state.source.bpm = slot.state.bpm;
    this.emit();
  }

  /** Camelot key for the loaded track (set by the deck controller's analysis). */
  setKey(id: DeckId, key: string | null): void {
    const slot = this.slot(id);
    const next = key && /^[1-9][0-9]?[AB]$/.test(key) ? key : null;
    if (slot.state.key === next) return;
    slot.state.key = next;
    this.emit();
  }

  /** Vinyl scratches on drag; CDJ only bends while the platter is held. */
  setJogMode(id: DeckId, mode: 'vinyl' | 'cdj'): void {
    const slot = this.slot(id);
    const next = mode === 'cdj' ? 'cdj' : 'vinyl';
    if (slot.state.jogMode === next) return;
    slot.state.jogMode = next;
    this.emit();
  }

  /** When on, seeks/cue jumps/loops land on the nearest beat. */
  setQuantize(id: DeckId, on: boolean): void {
    const slot = this.slot(id);
    if (slot.state.quantize === Boolean(on)) return;
    slot.state.quantize = Boolean(on);
    this.emit();
  }

  /** The PCM captured for the active loop (stereo 48 kHz Int16), or null while
   *  the first pass is still filling. Used by "save loop to sample bank". */
  captureLoopPcm(id: DeckId): Buffer | null {
    const slot = this.slot(id);
    return slot.loopBuf ? Buffer.from(slot.loopBuf) : null;
  }

  /** Move the beat grid by `deltaMs` (positive = later). Clamped to ±1 s —
   *  detection is never off by more than about a beat. */
  nudgeBeatGrid(id: DeckId, deltaMs: number): void {
    const slot = this.slot(id);
    const next = Math.max(-1000, Math.min(1000, Math.round(slot.state.beatOffsetMs + deltaMs)));
    if (next === slot.state.beatOffsetMs) return;
    slot.state.beatOffsetMs = next;
    this.emit();
  }

  setCrossfader(x: number): void {
    this.crossfader = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0.5));
    this.emit();
  }

  getCrossfader(): number {
    return this.crossfader;
  }

  setGain(id: DeckId, gain: number): void {
    this.slot(id).state.gain = Math.max(0, Math.min(1, Number.isFinite(gain) ? gain : 1));
    this.emit();
  }

  setMasterGain(gain: number): void {
    this.masterGain = Math.max(0, Math.min(1.2, Number.isFinite(gain) ? gain : 1));
    this.emit();
  }

  setEqBand(id: DeckId, band: keyof DeckEq, db: number): void {
    const slot = this.slot(id);
    slot.state.eq[band] = clampEqDb(db);
    this.rebuildCoefs(slot);
    this.emit();
  }

  /** Cut a band entirely (-40 dB) — the classic EQ-kill button. */
  killBand(id: DeckId, band: keyof DeckEq): void {
    const slot = this.slot(id);
    slot.state.eq[band] = slot.state.eq[band] <= DECK_EQ_MIN_DB + 0.5 ? 0 : DECK_EQ_MIN_DB;
    this.rebuildCoefs(slot);
    this.emit();
  }

  /** DJ filter: 0..1 sweeps low-pass → bypass → high-pass (centre = off). */
  setFilterKnob(id: DeckId, value: number): void {
    const slot = this.slot(id);
    slot.state.filter = filterFromKnob(value);
    slot.filterCoefs =
      slot.state.filter.type === 'lpf'
        ? lowPassCoefs(slot.state.filter.cutoff, 0.9, this.sampleRate)
        : slot.state.filter.type === 'hpf'
          ? highPassCoefs(slot.state.filter.cutoff, 0.9, this.sampleRate)
          : IDENTITY_BIQUAD;
    this.emit();
  }

  /** Force a resync of the tick loop after the sink reported backpressure. */
  resumeSink(): void {
    if (!this.blocked) return;
    this.blocked = false;
    this.startTick();
  }

  /**
   * Put one deck's processing back to neutral **without touching what is loaded
   * or where the playhead is**.
   *
   * This is the panic button. "It sounds wrong" has half a dozen possible
   * causes — a key change, a tempo nudge from SYNC, a half-killed EQ band, a
   * filter left open, a muted stem lane, a trim pulled down — and hunting them
   * one at a time mid-set is the worst possible time to debug. Everything that
   * colours the sound goes back to unity in one call, and the music keeps
   * playing: only the decoder restarts, and only if the pitch actually moved.
   */
  resetChannel(id: DeckId): boolean {
    const slot = this.slot(id);
    if (!slot.state.source) return false;
    const pos = slot.state.positionMs;
    const wasPlaying = slot.state.playing;
    const pitched = Math.abs(slot.state.tempo - 1) > 0.0005 || Math.abs(slot.state.transpose ?? 0) > 0.01;
    const dirty =
      pitched ||
      slot.state.gain !== 1 ||
      slot.state.eq.low !== 0 ||
      slot.state.eq.mid !== 0 ||
      slot.state.eq.high !== 0 ||
      slot.state.filter.type !== 'off' ||
      slot.micro !== 1 ||
      Boolean(slot.state.loop) ||
      slot.stemGains.some((g) => g !== 1);

    slot.state.eq = { ...FLAT_EQ };
    this.rebuildCoefs(slot);
    slot.state.filter = { type: 'off', cutoff: 20_000 };
    slot.filterCoefs = IDENTITY_BIQUAD;
    slot.filterState = [newBiquadState(), newBiquadState()];
    slot.state.gain = 1;
    slot.state.tempo = 1;
    slot.state.transpose = 0;
    slot.micro = 1;
    slot.state.drift = 1;
    if (slot.stemGains.length > 0) {
      slot.stemGains = slot.stemGains.map(() => 1);
      if (slot.state.stems) slot.state.stems = { lanes: [...slot.state.stems.lanes], gains: [...slot.stemGains] };
    }
    this.clearLoopState(slot);
    if (pitched) {
      // The decoder is rendering at the old rate/pitch; everything else is a
      // per-sample gain or filter and needs no restart.
      slot.baseMs = pos;
      slot.consumedFrames = 0;
      slot.state.positionMs = pos;
      slot.ring.clear();
      this.killDecoder(slot);
      slot.fadeFrames = Math.round(this.sampleRate * 0.03);
      if (wasPlaying) this.spawnDecoder(slot, pos);
    }
    this.emit();
    return dirty;
  }

  /** Master side of the panic button: volume and crossfader back to neutral. */
  resetMaster(): void {
    this.masterGain = 1;
    this.crossfader = 0.5;
    this.emit();
  }

  /** True when any deck is doing something other than playing the file straight. */
  isDirty(): boolean {
    return this.allSlots().some(
      (s) =>
        s.state.source &&
        (Math.abs(s.state.tempo - 1) > 0.0005 ||
          Math.abs(s.state.transpose ?? 0) > 0.01 ||
          s.state.gain !== 1 ||
          s.state.eq.low !== 0 ||
          s.state.eq.mid !== 0 ||
          s.state.eq.high !== 0 ||
          s.state.filter.type !== 'off' ||
          Boolean(s.state.loop) ||
          s.stemGains.some((g) => g !== 1)),
    );
  }

  /** Stop everything and release the decoders. */
  stopAll(): void {
    for (const slot of this.allSlots()) {
      this.killDecoder(slot);
      slot.ring.clear();
      slot.state = emptySlot();
      slot.procEnded = false;
      slot.baseMs = 0;
      slot.consumedFrames = 0;
      slot.fadeFrames = 0;
      slot.coefs = [IDENTITY_BIQUAD, IDENTITY_BIQUAD, IDENTITY_BIQUAD];
      slot.filterCoefs = IDENTITY_BIQUAD;
      slot.filterState = [newBiquadState(), newBiquadState()];
      slot.micro = 1;
      slot.frac = 0;
      slot.lastLoop = null;
      this.resetLoopCache(slot);
    }
    this.crossfader = 0.5;
    this.stopTick();
    this.emit();
  }

  /* ------------------------------------------------------------ internals -- */

  private resetLoopCache(slot: SlotRuntime): void {
    slot.loopBuf = null;
    slot.loopPos = 0;
    slot.loopWrapped = false;
  }

  private clearLoopState(slot: SlotRuntime): void {
    slot.state.loop = null;
    slot.state.looping = false;
    slot.state.loopInMs = null;
    slot.state.progArmed = false;
    slot.state.activeProgram = null;
    this.resetLoopCache(slot);
  }

  /**
   * Fill `wantBytes` from whichever source is live: the loop cache once the
   * region has been captured, or the decoder (clipped to the loop-out point on
   * the first pass). Returns short only when the decoder is starved.
   */
  private readSlot(slot: SlotRuntime, wantBytes: number): Buffer {
    const loop = slot.state.loop;
    if (!loop) return slot.ring.readUpTo(wantBytes);

    const cached = slot.loopBuf;
    if (slot.loopWrapped && cached && cached.length > 0) {
      const out = Buffer.allocUnsafe(wantBytes);
      let written = 0;
      while (written < wantBytes) {
        const take = Math.min(wantBytes - written, cached.length - slot.loopPos);
        cached.copy(out, written, slot.loopPos, slot.loopPos + take);
        written += take;
        slot.loopPos += take;
        if (slot.loopPos >= cached.length) slot.loopPos = 0;
      }
      return out;
    }

    // First pass: capture the region on the way through it.
    const remainingMs = Math.max(0, loop.outMs - slot.state.positionMs);
    const remainingBytes = Math.max(0, Math.round(remainingMs * BYTES_PER_MS));
    const take = Math.min(wantBytes, remainingBytes);
    const buf = take > 0 ? slot.ring.readUpTo(take) : Buffer.alloc(0);
    if (buf.length > 0) {
      slot.loopBuf = slot.loopBuf ? Buffer.concat([slot.loopBuf, buf]) : Buffer.from(buf);
    }
    if (take === 0 || (slot.loopBuf && slot.loopBuf.length >= remainingBytes)) {
      slot.loopWrapped = true;
      slot.loopPos = 0;
    }
    return buf;
  }

  private rebuildCoefs(slot: SlotRuntime): void {
    const eq = slot.state.eq;
    slot.coefs = [
      lowShelfCoefs(200, eq.low, this.sampleRate),
      peakingCoefs(1000, eq.mid, 0.9, this.sampleRate),
      highShelfCoefs(3500, eq.high, this.sampleRate),
    ];
  }

  private emit(): void {
    this.onState?.();
  }

  /**
   * ffmpeg argv that decodes `file` to s16le from `seekMs` at the deck tempo.
   *
   * `transpose` is a pure pitch shift: asetrate changes the sample rate (which
   * plays the file back faster and therefore higher) and an equal atempo restores
   * the original duration. Because every stem lane gets the *identical* filter
   * chain on identical input, the lanes stay sample-aligned — the whole point of
   * the stem mixer holds through a key change.
   */
  private decoderArgs(file: string, seekMs: number, tempo: number, transpose = 0): string[] {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    // Input seek on a local file: fast and frame-accurate for audio.
    if (seekMs > 0) args.push('-ss', (seekMs / 1000).toFixed(3));
    args.push('-i', file);
    args.push('-vn', '-ac', '2', '-ar', String(this.sampleRate));
    const filters: string[] = [];
    // Pitch first: a semitone is a 2^(1/12) rate multiplier.
    let rate = tempo;
    if (Math.abs(transpose) > 0.01) {
      const pitch = Math.pow(2, transpose / 12);
      // `-af` runs BEFORE the `-ar` output resample, so asetrate would otherwise
      // be told about a rate the samples are not at (a 44.1 kHz file read as
      // 48 kHz is ~1.5 semitones and 9% fast). Pin the rate first.
      filters.push(
        `aresample=${this.sampleRate}`,
        `asetrate=${Math.round(this.sampleRate * pitch)}`,
        `aresample=${this.sampleRate}`,
      );
      // Undo the speed change asetrate introduced, keeping the deck's tempo.
      rate = tempo / pitch;
    }
    if (Math.abs(rate - 1) > 0.0005) {
      // atempo only accepts 0.5..2.0; chain for anything outside that band.
      const stages: number[] = [];
      let r = rate;
      while (r > 2) {
        stages.push(2);
        r /= 2;
      }
      while (r < 0.5) {
        stages.push(0.5);
        r /= 0.5;
      }
      stages.push(r);
      filters.push(...stages.map((s) => `atempo=${s.toFixed(4)}`));
    }
    if (filters.length > 0) args.push('-af', filters.join(','));
    args.push('-f', 's16le', 'pipe:1');
    return args;
  }

  /** One decoder writing into `ring`; `isCurrent` drops events from a killed proc. */
  private spawnPcm(
    slot: SlotRuntime,
    file: string,
    seekMs: number,
    ring: PcmRing,
    isCurrent: () => boolean,
    onEnd: () => void,
  ): ChildProcess | null {
    let proc: ChildProcess;
    try {
      proc = spawn(this.ffmpegPath, this.decoderArgs(file, seekMs, slot.state.tempo, slot.state.transpose ?? 0), {
        windowsHide: true,
      });
    } catch (err) {
      console.warn(`[deck:${slot.id}] decoder spawn failed: ${err instanceof Error ? err.message : err}`);
      return null;
    }
    proc.stdout?.on('data', (d: Buffer) => {
      if (!isCurrent()) return;
      ring.push(d);
      // ~2 s of buffer is plenty; pausing the pipe is cheaper than dropping audio.
      const cap = this.sampleRate * 4 * 2;
      if (ring.byteLength > cap) proc.stdout?.pause();
    });
    proc.stderr?.on('data', (d: Buffer) => {
      const line = d.toString().trim();
      if (line) console.warn(`[deck:${slot.id}] ${line.slice(0, 240)}`);
    });
    proc.on('error', (err) => {
      console.warn(`[deck:${slot.id}] decoder error: ${err.message}`);
      // A spawn/exec failure never emits 'exit', so without this the deck stayed
      // "playing" forever and the ticker spun over an empty ring.
      if (!isCurrent()) return;
      onEnd();
    });
    proc.on('exit', () => {
      if (isCurrent()) onEnd();
    });
    return proc;
  }

  private spawnDecoder(slot: SlotRuntime, seekMs: number): void {
    const file = slot.state.source?.file;
    if (!file) return;
    const stems = slot.stemFiles;
    if (stems && stems.length > 1) {
      // One decoder per lane: gains then apply per stem in tick(), which is the
      // whole point (mute the vocal and the rest keeps playing).
      const rings = stems.map(() => new PcmRing());
      const procs: ChildProcess[] = [];
      slot.stemRings = rings;
      slot.stemProcs = procs;
      slot.proc = null;
      slot.procEnded = false;
      let ended = 0;
      const onEnd = (): void => {
        if (slot.stemProcs !== procs) return;
        ended++;
        if (ended >= stems.length) slot.procEnded = true;
      };
      stems.forEach((stem, i) => {
        const proc = this.spawnPcm(slot, stem, seekMs, rings[i]!, () => slot.stemProcs === procs, onEnd);
        // A lane that never started cannot report an exit; count it so the deck
        // still ends instead of sitting on a dead ticker.
        if (proc) procs.push(proc);
        else onEnd();
      });
      return;
    }

    slot.stemRings = null;
    slot.stemProcs = null;
    slot.procEnded = false;
    const proc = this.spawnPcm(
      slot,
      file,
      seekMs,
      slot.ring,
      () => slot.proc === proc,
      () => {
        slot.proc = null;
        slot.procEnded = true;
      },
    );
    slot.proc = proc;
  }

  private killDecoder(slot: SlotRuntime): void {
    const procs = [slot.proc, ...(slot.stemProcs ?? [])].filter((p): p is ChildProcess => Boolean(p));
    slot.proc = null;
    slot.stemProcs = null;
    slot.stemRings = null;
    slot.procEnded = false;
    for (const proc of procs) {
      try {
        proc.stdout?.destroy();
      } catch {
        /* ignore */
      }
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Sum the stem lanes into the deck ring.
   *
   * Every lane is read by the same byte count so the stems stay sample-aligned;
   * summing them at unity reproduces the original mix, which is what makes a
   * lane gain a mix control rather than an effect.
   */
  private pumpStems(slot: SlotRuntime): void {
    const rings = slot.stemRings;
    const procs = slot.stemProcs;
    if (!rings || rings.length === 0) return;
    // Refill decoders that hit the buffer cap.
    rings.forEach((ring, i) => {
      const proc = procs?.[i];
      if (proc?.stdout?.isPaused() && ring.byteLength < this.sampleRate * 2) proc.stdout.resume();
    });
    const cap = this.sampleRate * 4 * 2;
    let take = Math.min(cap - slot.ring.byteLength, this.framesPerTick * 8);
    for (const ring of rings) take = Math.min(take, ring.byteLength);
    take -= take % 4;
    if (take <= 0) return;
    const parts = rings.map((ring) => ring.readUpTo(take));
    const gains = slot.stemGains;
    const out = Buffer.allocUnsafe(take);
    const samples = take / 2;
    for (let i = 0; i < samples; i++) {
      let v = 0;
      for (let k = 0; k < parts.length; k++) {
        const g = gains[k] ?? 1;
        if (g === 0) continue;
        v += parts[k]!.readInt16LE(i * 2) * g;
      }
      out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v), i * 2);
    }
    slot.ring.push(out);
  }

  private startTick(): void {
    if (this.timer) return;
    this.blocked = false;
    this.timer = setInterval(() => this.tick(), this.frameMs);
    this.timer.unref?.();
  }

  private stopTick(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (this.blocked) return;
    const slots: SlotRuntime[] = this.allSlots();
    if (!slots.some((s) => s.state.playing)) {
      this.stopTick();
      return;
    }
    this.acc.fill(0);
    const outFrames = this.framesPerTick;

    for (const slot of slots) {
      if (!slot.state.playing) continue;
      // Stem decks sum their lanes into the ring first; everything downstream
      // (EQ, filter, trimming, loops) then works on one stream as usual.
      if (slot.stemRings) this.pumpStems(slot);
      // Refill a decoder that was paused by the buffer cap.
      if (slot.proc?.stdout?.isPaused() && slot.ring.byteLength < this.sampleRate * 2) {
        slot.proc.stdout.resume();
      }
      const wantIn = Math.ceil(outFrames * slot.micro) + 2;
      const buf = this.readSlot(slot, wantIn * 4);
      if (buf.length > 0) {
        const consumed = this.renderSlot(slot, buf, outFrames);
        const advancedMs = (consumed / this.sampleRate) * 1000 * slot.state.tempo;
        const loop = slot.state.loop;
        if (loop && slot.loopWrapped) {
          // The cache is the clock: position wraps with the region.
          slot.state.looping = true;
          slot.state.positionMs = loop.inMs + slot.loopPos / BYTES_PER_MS;
        } else if (loop) {
          slot.state.positionMs = Math.min(slot.state.positionMs + advancedMs, loop.outMs);
        } else {
          slot.state.positionMs += advancedMs;
        }
      }
      // A loop never runs out: the decoder is only consumed on the first pass.
      const starved = slot.ring.byteLength === 0 && !(slot.state.loop && slot.loopWrapped);
      if (slot.procEnded && starved) {
        slot.state.playing = false;
        slot.state.ended = true;
        if (slot.state.durationMs > 0) slot.state.positionMs = slot.state.durationMs;
        this.onDeckEnd?.(slot.id);
        this.emit();
      }
    }

    // Master limiter. Two decks at full trim can sum past unity, and a hard
    // clip sounds like a crackle rather than a DJ pushing the master. Fast
    // attack / slow release keeps peaks under the ceiling without pumping on
    // normal material, and lets the trims be run hotter than the 0.9 headroom.
    let peak = 0;
    let mixSq = 0;
    for (let i = 0; i < this.acc.length; i++) {
      const sample = this.acc[i]!;
      mixSq += sample * sample;
      const abs = sample < 0 ? -sample : sample;
      if (abs > peak) peak = abs;
    }
    const base = this.masterGain * MASTER_HEADROOM;
    const ceiling = 0.98;
    const target = peak > 0 && peak * base > ceiling ? ceiling / (peak * base) : 1;
    this.limiterGain = target < this.limiterGain ? target : this.limiterGain + (1 - this.limiterGain) * 0.05;
    floatToInt16(this.acc, this.out, base * this.limiterGain);

    // Master meter reads what actually leaves the mixer, limiter included.
    const outRms = Math.sqrt(mixSq / Math.max(1, this.acc.length)) * base * this.limiterGain;
    const outDb = outRms > 1e-5 ? Math.max(-60, Math.min(0, 20 * Math.log10(outRms))) : -60;
    this.masterLevelDb = outDb > this.masterLevelDb ? outDb : this.masterLevelDb + (outDb - this.masterLevelDb) * 0.3;

    const accepted = this.sink(this.out);
    if (!accepted) this.blocked = true;
    // The UI needs positions and levels while a track plays; schedulePush
    // coalesces these into ~4 pushes a second.
    this.emit();
  }

  /** Sum one deck's PCM into the shared float accumulator, with EQ + gain. */
  /** Linear-interpolating resample of one deck frame into the mix accumulator.
   *  Returns the number of source frames consumed. */
  private renderSlot(slot: SlotRuntime, buf: Buffer, outFrames: number): number {
    // A/B ride the crossfader; C/D are line channels at unity (their own trim
    // still applies), which is how a four-channel mixer behaves.
    const target = deckLaneGain(slot.id, this.crossfader) * slot.state.gain;
    const inFrames = Math.floor(buf.length / 4);
    const acc = this.acc;
    const coefs = slot.coefs;
    const [lowC, midC, highC] = coefs as [BiquadCoefs, BiquadCoefs, BiquadCoefs];
    // Coefficients don't change inside renderSlot, so evaluate identity once
    // per render instead of once per sample.
    const eqLow = !isIdentityBiquad(lowC);
    const eqMid = !isIdentityBiquad(midC);
    const eqHigh = !isIdentityBiquad(highC);
    const anyEq = eqLow || eqMid || eqHigh;
    const anyFilter = !isIdentityBiquad(slot.filterCoefs);
    // Ramp gain across the frame so slider moves don't click.
    const start = slot.gainNow;
    const step = (target - start) / Math.max(1, outFrames);
    let gain = start;
    const micro = slot.micro;
    const direct = Math.abs(micro - 1) < 1e-9 && Math.abs(slot.frac) < 1e-9;
    let sumSq = 0;

    for (let i = 0; i < outFrames; i++) {
      let l = 0;
      let r = 0;
      if (direct) {
        if (i < inFrames) {
          l = buf.readInt16LE(i * 4) / 32768;
          r = buf.readInt16LE(i * 4 + 2) / 32768;
        }
      } else {
        const p = slot.frac + i * micro;
        const i0 = Math.floor(p);
        if (i0 + 1 < inFrames) {
          const f = p - i0;
          const l0 = buf.readInt16LE(i0 * 4) / 32768;
          const r0 = buf.readInt16LE(i0 * 4 + 2) / 32768;
          const l1 = buf.readInt16LE(i0 * 4 + 4) / 32768;
          const r1 = buf.readInt16LE(i0 * 4 + 6) / 32768;
          l = l0 + (l1 - l0) * f;
          r = r0 + (r1 - r0) * f;
        } else if (i0 < inFrames) {
          l = buf.readInt16LE(i0 * 4) / 32768;
          r = buf.readInt16LE(i0 * 4 + 2) / 32768;
        }
      }
      if (anyEq) {
        const l0 = slot.eqState[0]!;
        const l1 = slot.eqState[1]!;
        const l2 = slot.eqState[2]!;
        if (eqLow) {
          l = applyBiquad(lowC, l0[0]!, l);
          r = applyBiquad(lowC, l0[1]!, r);
        }
        if (eqMid) {
          l = applyBiquad(midC, l1[0]!, l);
          r = applyBiquad(midC, l1[1]!, r);
        }
        if (eqHigh) {
          l = applyBiquad(highC, l2[0]!, l);
          r = applyBiquad(highC, l2[1]!, r);
        }
      }
      // DJ filter sits after the EQ, like a real mixer's filter section.
      if (anyFilter) {
        l = applyBiquad(slot.filterCoefs, slot.filterState[0]!, l);
        r = applyBiquad(slot.filterCoefs, slot.filterState[1]!, r);
      }
      gain += step;
      const sl = l * gain;
      const sr2 = r * gain;
      acc[i * 2] = acc[i * 2]! + sl;
      acc[i * 2 + 1] = acc[i * 2 + 1]! + sr2;
      sumSq += sl * sl + sr2 * sr2;
    }
    slot.gainNow = gain;

    // Channel meter: post-fader RMS, fast attack and a slow release so the bar
    // follows a kick without flickering on the 4 Hz state push.
    const rms = Math.sqrt(sumSq / Math.max(1, outFrames * 2));
    const db = rms > 1e-5 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
    const prev = slot.state.levelDb ?? -60;
    slot.state.levelDb = db > prev ? db : prev + (db - prev) * 0.3;

    // How many source frames that consumed, carrying the fraction to next time.
    let consumed: number;
    if (direct) {
      consumed = Math.min(outFrames, inFrames);
    } else {
      const total = slot.frac + outFrames * micro;
      consumed = Math.min(Math.floor(total), inFrames);
      // Under-run leaves a debt for the next tick, but never let it compound.
      slot.frac = Math.min(1, total - consumed);
    }

    // Fade-in after a (re)start: multiply the first N frames by a ramp.
    if (slot.fadeFrames > 0) {
      const n = Math.min(slot.fadeFrames, outFrames);
      for (let i = 0; i < n; i++) {
        const k = i / slot.fadeFrames;
        acc[i * 2] = acc[i * 2]! * k;
        acc[i * 2 + 1] = acc[i * 2 + 1]! * k;
      }
      slot.fadeFrames -= n;
    }
    return consumed;
  }
}
