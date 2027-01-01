/**
 * s16le stereo frame alignment for decoded PCM byte streams.
 *
 * Pipe and socket reads return whatever bytes are available — chunk lengths
 * are arbitrary (1, 3, 5001…), never guaranteed frame-aligned. Downstream
 * consumers assume alignment in two places where a mid-frame boundary is
 * fatal:
 *
 *   - the Spotify resampler is an `s16le` ffmpeg input: it frames the byte
 *     stream sequentially, so a dropped or inserted non-multiple-of-4 span
 *     byte-shifts every following sample into harsh broadband noise;
 *   - the PCM writer drops chunks WHOLE while its resampler is swapped
 *     (stale/dead child) — safe only if every chunk is frame-aligned.
 *
 * The aligner carries a trailing partial frame (<4 bytes) into the next
 * push, so everything it emits is a whole number of stereo frames. Dropping
 * any emitted chunk then preserves the alignment of what follows, and a
 * resampler swap can never produce the byte-shifted static heard on
 * 2026-12-15 after a playlist feed repair.
 *
 * Pure and synchronous; one instance per continuous decoder stream.
 */
export class PcmFrameAligner {
  private carry: Buffer | null = null;

  /** Emit the frame-aligned prefix of `carry + chunk`; hold the partial tail. */
  push(chunk: Buffer): Buffer {
    if (chunk.length === 0) return Buffer.alloc(0);
    const buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = Math.floor(buf.length / 4) * 4;
    this.carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
    return usable === buf.length ? buf : buf.subarray(0, usable);
  }

  /** Discard a carried partial frame (decoder stream restarted). */
  reset(): void {
    this.carry = null;
  }

  /** Bytes currently held back as a partial frame (0 when frame-aligned). */
  carryBytes(): number {
    return this.carry?.length ?? 0;
  }
}

/**
 * Frame-align `chunk`, then consume up to `skip` bytes of WHOLE frames from
 * the aligned result.
 *
 * Skipping is the other place alignment can be lost: a byte budget is only
 * frame-safe if the bytes actually discarded are a multiple of 4. Raw pipe
 * reads have arbitrary lengths, so `min(skip, chunk.length)` can be odd
 * (3, 5001, …) and byte-shifts every later sample into noise. Rounding the
 * budget down to whole frames makes any skip value safe; the unspent 1-3
 * bytes stay in the stream.
 */
export function alignAndSkip(aligner: PcmFrameAligner, chunk: Buffer, skip: number): { data: Buffer; skipped: number } {
  const aligned = aligner.push(chunk);
  const budget = skip - (skip % 4);
  if (budget <= 0 || aligned.length === 0) return { data: aligned, skipped: 0 };
  const skipped = Math.min(budget, aligned.length);
  return { data: aligned.subarray(skipped), skipped };
}
