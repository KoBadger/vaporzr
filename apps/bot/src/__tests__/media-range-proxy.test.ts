import { describe, expect, it } from 'vitest';
import { MEDIA_CHUNK_BYTES, parseByteRange, startMediaRangeProxy } from '../mediaRangeProxy.js';

function rangedUpstream(data: Buffer, calls: string[] = []): (range: string) => Promise<Response> {
  return async (range) => {
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) throw new Error(`unexpected range ${range}`);
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), data.length - 1);
    if (start >= data.length) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${data.length}` },
      });
    }
    const chunk = data.subarray(start, end + 1);
    return new Response(chunk as unknown as BodyInit, {
      status: 206,
      headers: {
        'Content-Type': 'audio/webm',
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(chunk.length),
      },
    });
  };
}

describe('parseByteRange', () => {
  it('parses bounded, open-ended and suffix ranges', () => {
    expect(parseByteRange('bytes=0-99')).toEqual({ start: 0, end: 99, suffix: false });
    expect(parseByteRange('bytes=1000-')).toEqual({ start: 1000, end: null, suffix: false });
    expect(parseByteRange('bytes=-256')).toEqual({ start: null, end: 256, suffix: true });
  });

  it('rejects malformed and multi-range headers', () => {
    expect(parseByteRange(undefined)).toBeNull();
    expect(parseByteRange('bytes=9-3')).toBeNull();
    expect(parseByteRange('bytes=0-1,4-5')).toBeNull();
    expect(parseByteRange('bytes=-0')).toBeNull();
  });
});

describe('startMediaRangeProxy', () => {
  it('streams an open-ended seek from the requested offset without re-fetching byte 0', async () => {
    const data = Buffer.alloc(700_000);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const calls: string[] = [];
    const proxy = await startMediaRangeProxy({ fetchRange: rangedUpstream(data, calls) });
    try {
      const res = await fetch(proxy.url, { headers: { Range: 'bytes=300000-' } });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 300000-${data.length - 1}/${data.length}`);
      expect(res.headers.get('content-type')).toBe('audio/webm');
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(data.length - 300_000);
      expect(body.equals(data.subarray(300_000))).toBe(true);
      expect(calls[0]).toMatch(/^bytes=300000-/);
      expect(calls.every((c) => !c.startsWith('bytes=0-'))).toBe(true);
      expect(calls.length).toBeGreaterThan(1);
    } finally {
      proxy.close();
    }
  });

  it('handles a bounded range, suffix range, HEAD and unsatisfiable range', async () => {
    const data = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    const proxy = await startMediaRangeProxy({ fetchRange: rangedUpstream(data) });
    try {
      const bounded = await fetch(proxy.url, { headers: { Range: 'bytes=5-9' } });
      expect(bounded.status).toBe(206);
      expect(bounded.headers.get('content-range')).toBe(`bytes 5-9/${data.length}`);
      expect(await bounded.text()).toBe('56789');

      const suffix = await fetch(proxy.url, { headers: { Range: 'bytes=-5' } });
      expect(suffix.status).toBe(206);
      expect(suffix.headers.get('content-range')).toBe(`bytes 31-35/${data.length}`);
      expect(await suffix.text()).toBe('vwxyz');

      const head = await fetch(proxy.url, { method: 'HEAD', headers: { Range: 'bytes=10-19' } });
      expect(head.status).toBe(206);
      expect(head.headers.get('content-range')).toBe(`bytes 10-19/${data.length}`);
      expect(head.headers.get('content-length')).toBe('10');

      const past = await fetch(proxy.url, { headers: { Range: 'bytes=100-' } });
      expect(past.status).toBe(416);
      expect(past.headers.get('content-range')).toBe(`bytes */${data.length}`);
    } finally {
      proxy.close();
    }
  });

  it('slices a server that ignores Range and returns 200 with the whole file', async () => {
    const data = Buffer.alloc(400_000, 7);
    let calls = 0;
    const proxy = await startMediaRangeProxy({
      fetchRange: async () => {
        calls++;
        return new Response(data as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'audio/webm', 'Content-Length': String(data.length) },
        });
      },
    });
    try {
      const res = await fetch(proxy.url, { headers: { Range: 'bytes=100000-100099' } });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 100000-100099/${data.length}`);
      expect(res.headers.get('content-length')).toBe('100');
      expect((await res.arrayBuffer()).byteLength).toBe(100);
      expect(calls).toBe(1);
    } finally {
      proxy.close();
    }
  });

  it('retries a transient upstream failure before failing the client', async () => {
    const data = Buffer.from('abcdefghij');
    let attempts = 0;
    const logs: string[] = [];
    const base = rangedUpstream(data);
    const proxy = await startMediaRangeProxy({
      log: (m) => logs.push(m),
      retryDelayMs: () => 1,
      fetchRange: async (range) => {
        attempts++;
        if (attempts === 1) throw new Error('temporary');
        return base(range);
      },
    });
    try {
      const res = await fetch(proxy.url, { headers: { Range: 'bytes=0-9' } });
      expect(res.status).toBe(206);
      expect(await res.text()).toBe('abcdefghij');
      expect(attempts).toBe(2);
      expect(logs.some((l) => l.includes('temporary') && l.includes('retrying 1/2'))).toBe(true);
    } finally {
      proxy.close();
    }
  });

  it('tears the client connection when an upstream range fails mid-stream', async () => {
    const chunk = Buffer.alloc(MEDIA_CHUNK_BYTES, 1);
    let calls = 0;
    const proxy = await startMediaRangeProxy({
      retryDelayMs: () => 1,
      fetchRange: async (range) => {
        calls++;
        if (calls > 3) throw new Error('gone');
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(m[1]);
        if (calls === 1) {
          return new Response(chunk as unknown as BodyInit, {
            status: 206,
            headers: {
              'Content-Type': 'audio/webm',
              'Content-Range': `bytes 0-${chunk.length - 1}/${chunk.length * 10}`,
              'Content-Length': String(chunk.length),
            },
          });
        }
        return new Response(chunk as unknown as BodyInit, {
          status: 206,
          headers: {
            'Content-Type': 'audio/webm',
            'Content-Range': `bytes ${start}-${start + chunk.length - 1}/${chunk.length * 10}`,
            'Content-Length': String(chunk.length),
          },
        });
      },
    });
    try {
      const res = await fetch(proxy.url, { headers: { Range: 'bytes=0-' } });
      expect(res.status).toBe(206);
      await expect(res.arrayBuffer()).rejects.toThrow();
    } finally {
      proxy.close();
    }
  });

  it('closes idempotently and rejects new requests afterwards', async () => {
    const proxy = await startMediaRangeProxy({ fetchRange: rangedUpstream(Buffer.from('hello')) });
    proxy.close();
    proxy.close();
    await expect(fetch(proxy.url)).rejects.toThrow();
  });
});
