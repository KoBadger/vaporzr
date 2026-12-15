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
}
