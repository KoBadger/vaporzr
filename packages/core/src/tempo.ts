import { spawn } from 'node:child_process';
import { config } from '@vaporzr/core/config';

/**
 * Rough tempo (BPM) detected from the audio itself.
 *
 * Spotify retired `/audio-features`, and the ReccoBeats backfill only covers
 * part of the catalogue — so a mashup frequently had NO tempo for one side and
 * the two tracks were layered with no time alignment (they drift apart). This
 * derives a usable tempo straight from the waveform: decode to low-rate mono,
 * build an onset-strength envelope, and autocorrelate it.
 *
 * Deliberately simple (energy-based, 4/4-friendly): good enough to drive a
 * rubberband stretch, not a transcription.
 */

const RATE = 8000;
const HOP = 80; // 10 ms frames at 8 kHz

/** Decode a file to mono s16le PCM at `rate` Hz via ffmpeg. */
function decodeMono(file: string, rate: number, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: Buffer | null): void => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const p = spawn(
      config.ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-i', file, '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'],
      { windowsHide: true },
    );
    const chunks: Buffer[] = [];
    p.stdout?.on('data', (d: Buffer) => chunks.push(d));
    p.on('error', () => done(null));
    p.on('exit', (code) => done(code === 0 ? Buffer.concat(chunks) : null));
    const t = setTimeout(() => {
      p.kill('SIGKILL');
      done(null);
    }, timeoutMs);
    t.unref?.();
  });
}

/** Half-wave-rectified energy difference per 10 ms frame (onset strength). */
export function onsetEnvelope(pcm: Buffer, hop: number): Float64Array {
  const frames = Math.floor(pcm.length / 2 / hop);
  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * hop * 2;
    for (let i = 0; i < hop; i++) {
      const s = pcm.readInt16LE(base + i * 2) / 32768;
      sum += s * s;
    }
    rms[f] = Math.sqrt(sum / hop);
  }
  const env = new Float64Array(frames);
  for (let f = 1; f < frames; f++) env[f] = Math.max(0, rms[f] - rms[f - 1]);
  return env;
}

/** Best tempo in 60–200 BPM by autocorrelating the onset envelope. */
export function bestTempo(env: Float64Array): number | null {
  const n = env.length;
  if (n < 300) return null;
  // Normalise so the correlation is scale-free.
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    env[i] -= mean;
    energy += env[i] * env[i];
  }
  if (energy <= 0) return null;

  const minLag = Math.floor(60 / 200 / 0.01); // 200 BPM
  const maxLag = Math.ceil(60 / 60 / 0.01); // 60 BPM
  let bestLag = -1;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag && lag < n; lag++) {
    let sum = 0;
    for (let i = lag; i < n; i++) sum += env[i] * env[i - lag];
    sum /= n - lag;
    // Log-normal prior centred on 120 BPM damps octave errors (60/240).
    const bpm = 6000 / lag;
    const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    const score = sum * w;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestLag < 0) return null;
  const bpm = 6000 / bestLag;
  return bpm >= 55 && bpm <= 210 ? Math.round(bpm * 10) / 10 : null;
}

/** Estimate the tempo (BPM) of an audio file, or null when it can't be read. */
export async function estimateTempo(file: string, timeoutMs = 30_000): Promise<number | null> {
  try {
    const pcm = await decodeMono(file, RATE, timeoutMs);
    if (!pcm || pcm.length < RATE * 2 * 8) return null; // need ~8 s of audio
    return bestTempo(onsetEnvelope(pcm, HOP));
  } catch {
    return null;
  }
}

/**
 * Lag (in frames) that best lines up `b` onto `a` within ±`maxLag` frames.
 * Positive means `b`'s events happen `lag` frames BEFORE `a`'s — i.e. delay `b`
 * by `lag` to align them. Zero-mean normalised so loudness doesn't bias it.
 */
export function alignLagFrames(a: Float64Array, b: Float64Array, maxLag: number): number {
  const norm = (x: Float64Array): Float64Array => {
    let m = 0;
    for (let i = 0; i < x.length; i++) m += x[i];
    m /= x.length || 1;
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] - m;
    return y;
  };
  const A = norm(a);
  const B = norm(b);
  const score = (d: number): number | null => {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < B.length; i++) {
      const j = i + d;
      if (j < 0 || j >= A.length) continue;
      sum += A[j] * B[i];
      n++;
    }
    return n < 10 ? null : sum / n;
  };
  // Search outward from zero and only accept a STRICTLY better score, so the
  // periodic ties an onset envelope always produces resolve to the smallest
  // correction rather than an arbitrary beat multiple.
  let best = 0;
  let bestScore = score(0) ?? -Infinity;
  for (let d = 1; d <= maxLag; d++) {
    for (const dd of [d, -d]) {
      const s = score(dd);
      if (s != null && s > bestScore) {
        bestScore = s;
        best = dd;
      }
    }
  }
  return best;
}

/**
 * Beat-phase offset (ms) between two audio files. Positive = delay the SECOND
 * file (`b`) to line its beats up with the first (`a`).
 *
 * Tempo matching alone doesn't align downbeats: two tracks can run at the same
 * BPM and still sit half a beat apart, which reads as "sloppy" rather than
 * "wrong". This measures the residual offset from the onset envelopes.
 */
export async function beatAlignLagMs(
  aFile: string,
  bFile: string,
  maxLagMs = 1500,
  timeoutMs = 30_000,
): Promise<number> {
  try {
    const [pa, pb] = await Promise.all([decodeMono(aFile, RATE, timeoutMs), decodeMono(bFile, RATE, timeoutMs)]);
    if (!pa || !pb) return 0;
    const frames = alignLagFrames(onsetEnvelope(pa, HOP), onsetEnvelope(pb, HOP), Math.round(maxLagMs / 10));
    return frames * 10;
  } catch {
    return 0;
  }
}

/**
 * Onset strength envelope for interleaved s16 PCM at any sample rate, in 10 ms
 * frames. `onsetEnvelope` above is fixed to 8 kHz mono because it reads files
 * for a mashup; the crossfade already holds decoded 48 kHz stereo in memory and
 * must not pay for a second decode just to find a beat.
 */
export function onsetEnvelopePcm(pcm: Buffer, sampleRate: number, channels = 2): Float64Array {
  const frameSamples = Math.round(sampleRate / 100); // 10 ms
  const frameBytes = frameSamples * channels * 2;
  const frames = Math.floor(pcm.length / frameBytes);
  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    const base = f * frameBytes;
    let sum = 0;
    for (let i = 0; i < frameSamples; i++) {
      for (let c = 0; c < channels; c++) {
        const s = pcm.readInt16LE(base + (i * channels + c) * 2) / 32768;
        sum += s * s;
      }
    }
    rms[f] = Math.sqrt(sum / (frameSamples * channels));
  }
  const env = new Float64Array(frames);
  for (let f = 1; f < frames; f++) env[f] = Math.max(0, rms[f] - rms[f - 1]);
  return env;
}

/**
 * Offset (ms) of the first beat in an onset envelope, given a BPM. Returns a
 * value in `[0, beatPeriod)`: the phase that puts the most onset energy on the
 * beat grid. Used to line an incoming head up with the outgoing track.
 */
export function bestBeatPhaseMs(env: Float64Array, bpm: number): number {
  if (!(bpm > 0) || env.length === 0) return 0;
  const periodFrames = 60 / bpm / 0.01; // 10 ms frames per beat
  if (!Number.isFinite(periodFrames) || periodFrames < 2) return 0;
  let best = 0;
  let bestScore = -Infinity;
  const steps = Math.max(1, Math.round(periodFrames));
  for (let p = 0; p < steps; p++) {
    let score = 0;
    let n = 0;
    for (let k = 0; ; k++) {
      const idx = Math.round(p + k * periodFrames);
      if (idx >= env.length) break;
      score += env[idx];
      n++;
    }
    if (n >= 4 && score / n > bestScore) {
      bestScore = score / n;
      best = p;
    }
  }
  return best * 10;
}
