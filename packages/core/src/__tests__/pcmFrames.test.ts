import { describe, expect, it } from 'vitest';
import { PcmFrameAligner, alignAndSkip } from '../pcmFrames.js';

function patterned(frames: number): Buffer {
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < buf.length; i++) buf[i] = (i * 37 + 11) & 0xff;
  return buf;
}

describe('PcmFrameAligner', () => {
  it('reassembles arbitrary chunk splits into the identical frame-aligned stream', () => {
    // FIFO/TCP pipe reads return whatever bytes are available — 1, 2, 3, 5…
    // Reassembled output must be byte-identical to the source frames.
    const source = patterned(1000);
    const aligner = new PcmFrameAligner();
    const parts: Buffer[] = [];
    let offset = 0;
    for (const size of [1, 2, 3, 5, 7, 11, 4093, 17, 8191, 3]) {
      const aligned = aligner.push(source.subarray(offset, offset + size));
      if (aligned.length > 0) parts.push(aligned);
      offset += size;
    }
    parts.push(aligner.push(source.subarray(offset)));
    const joined = Buffer.concat(parts);
    expect(joined.length).toBe(source.length);
    expect(joined.equals(source)).toBe(true);
  });

  it('dropping a whole aligned chunk keeps the following audio frame-aligned', () => {
    // Regression (2026-12-15 white noise after a playlist resync): the Spotify
    // writer drops a chunk whole when its resampler is being swapped. With
    // unaligned chunks a drop of len%4 != 0 byte-shifted every later sample
    // into garbage. Aligned chunks make any whole-chunk drop safe.
    const source = patterned(3000);
    const aligner = new PcmFrameAligner();
    const first = aligner.push(source.subarray(0, 5001)); // odd split, 1 byte carried
    const dropped = aligner.push(source.subarray(5001, 9003));
    const rest = aligner.push(source.subarray(9003));
    expect(first.length % 4).toBe(0);
    expect(dropped.length % 4).toBe(0);
    const joined = Buffer.concat([first, rest]);
    // Everything except the dropped (frame-aligned) span survives verbatim:
    // the drop consumed source bytes 5000..9000 exactly (4000 aligned bytes),
    // so the surviving audio resumes at source byte 9000, still in frame.
    expect(dropped.equals(source.subarray(5000, 9000))).toBe(true);
    expect(joined.equals(Buffer.concat([source.subarray(0, first.length), source.subarray(9000)]))).toBe(true);
  });

  it('reset discards a carried partial frame so a restarted stream starts clean', () => {
    const aligner = new PcmFrameAligner();
    aligner.push(Buffer.from([1, 2, 3]));
    aligner.reset();
    const out = aligner.push(Buffer.from([9, 9, 9, 9, 8, 8, 8, 8]));
    expect(out.equals(Buffer.from([9, 9, 9, 9, 8, 8, 8, 8]))).toBe(true);
  });

  it('carryBytes reports the held partial frame (track-switch resync diagnostic)', () => {
    const aligner = new PcmFrameAligner();
    expect(aligner.carryBytes()).toBe(0);
    aligner.push(Buffer.from([1, 2, 3, 4, 5, 6])); // 1 whole frame + 2 carried
    expect(aligner.carryBytes()).toBe(2);
    aligner.push(Buffer.from([7, 8])); // completes the carried frame
    expect(aligner.carryBytes()).toBe(0);
    aligner.push(Buffer.from([9]));
    expect(aligner.carryBytes()).toBe(1);
    aligner.reset();
    expect(aligner.carryBytes()).toBe(0);
  });
});

describe('alignAndSkip', () => {
  it('consumes only whole frames of an odd skip budget', () => {
    // Regression for the fast-forward path: the skip budget was subtracted
    // with min(budget, chunk.length) and pipe chunks have arbitrary lengths, so
    // an odd chunk left the budget odd. Every later skip then started mid-frame
    // and byte-shifted the stream into white noise.
    const source = patterned(400);
    const aligner = new PcmFrameAligner();
    const emitted: Buffer[] = [];
    let pending = 1003; // odd on purpose: must round down to 1000
    let skipped = 0;
    let offset = 0;
    for (const size of [1, 7, 998, 3, 2047, 11]) {
      const r = alignAndSkip(aligner, source.subarray(offset, offset + size), pending);
      pending -= r.skipped;
      skipped += r.skipped;
      if (r.data.length > 0) emitted.push(r.data);
      offset += size;
    }
    for (const b of emitted) expect(b.length % 4).toBe(0);
    expect(skipped).toBe(1000);
    // The surviving audio is the source minus exactly that whole-frame span.
    expect(Buffer.concat(emitted).equals(source.subarray(1000, offset - (offset % 4)))).toBe(true);
  });

  it('keeps phase across a handler hand-off because one aligner owns the stream', () => {
    // A guild switch swaps the PCM handler mid-stream. With per-consumer
    // aligners the carried partial frame was lost at the swap and the next
    // consumer started at the wrong byte phase. Sharing the aligner keeps the
    // whole stream byte-identical no matter where the split happens.
    const source = patterned(600);
    const aligner = new PcmFrameAligner();
    const a = aligner.push(source.subarray(0, 1001)); // 1 byte carried
    const b = aligner.push(source.subarray(1001, 2003)); // different consumer
    const c = aligner.push(source.subarray(2003));
    expect(Buffer.concat([a, b, c]).equals(source)).toBe(true);
  });
});
