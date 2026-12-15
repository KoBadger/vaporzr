import { describe, expect, it } from 'vitest';
import { PcmFrameAligner } from '../pcmFrames.js';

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
});
