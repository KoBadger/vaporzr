import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * A tiny loopback HTTP server that exposes one upstream media URL to ffmpeg as
 * a seekable range source.
 *
 * Why this exists: googlevideo rejects ffmpeg's own HTTPS client (TLS
 * fingerprint + Range rules), so the media bytes have to be fetched by Node.
 * Piping those bytes into ffmpeg's stdin works for a fresh track, but stdin is
 * not seekable: resuming a 19-minute failure at 28 minutes made the old path
 * download and decode everything from byte 0, which looked like 20+ seconds of
 * silence and got killed by the stream watchdog. Pointing ffmpeg at a local URL
 * lets its HTTP demuxer seek with Range requests, while this server still does
 * the actual upstream fetching in bounded 256 KiB chunks through Node's proxy
 * route matching.
 */

/** googlevideo rejects Range requests larger than ~256 KiB. */
export const MEDIA_CHUNK_BYTES = 256 * 1024;
const MEDIA_FETCH_ATTEMPTS = 3;

export interface ParsedByteRange {
  /** First byte requested; null only for a suffix range. */
  start: number | null;
  /** Last byte requested (inclusive); for a suffix range this is the byte count N. */
  end: number | null;
  /** `bytes=-N`: the last N bytes of the file. */
  suffix: boolean;
}

/**
 * Parse a single HTTP byte-range header. Returns null for no header, invalid
 * syntax, or multi-range requests (which ffmpeg does not need and which would
 * require multipart/byteranges responses).
 */
export function parseByteRange(header: string | string[] | undefined): ParsedByteRange | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (a === '') {
    const n = Number(b);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { start: null, end: n, suffix: true };
  }
  const start = Number(a);
  if (!Number.isFinite(start) || start < 0) return null;
  if (b === '') return { start, end: null, suffix: false };
  const end = Number(b);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end, suffix: false };
}

export interface MediaRangeProxyOptions {
  /**
   * Fetch one bounded upstream range (`bytes=start-end`). The owning manager
   * supplies its route-matching proxy/cookie fetch here.
   */
  fetchRange: (range: string, signal: AbortSignal) => Promise<Response>;
  /** Diagnostic sink; errors/retries are logged with the `[voice]` prefix. */
  log?: (message: string) => void;
  /** Test seam: retry delay between failed upstream range requests. */
  retryDelayMs?: (attempt: number) => number;
}

export interface MediaRangeProxy {
  /** URL to hand to ffmpeg. */
  url: string;
  /** Stop listening and abort in-flight upstream fetches. Idempotent. */
  close: () => void;
}

type RangeFetchResult =
  | { kind: 'eof'; total: number | null; contentType: string | null }
  | {
      kind: 'range';
      buffer: Buffer;
      start: number;
      total: number | null;
      contentType: string | null;
    }
  | {
      kind: 'full';
      response: Response;
      total: number | null;
      contentType: string | null;
    };

function parseTotal(cr: string | null): number | null {
  if (!cr) return null;
  const m = /^bytes\s+(?:\d+-\d+|\*)\/(\d+|\*)$/i.exec(cr.trim());
  if (!m || m[1] === '*') return null;
  const total = Number(m[1]);
  return Number.isFinite(total) ? total : null;
}

function parseContentRange(cr: string | null): { start: number; end: number; total: number | null } | null {
  if (!cr) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? null : Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (total !== null && !Number.isFinite(total)) return null;
  return { start, end, total };
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForDrain(res: http.ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (res.destroyed || res.writableEnded) return Promise.reject(new Error('client closed'));
  return new Promise((resolve, reject) => {
    const done = (err?: Error): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onDrain = (): void => done();
    const onClose = (): void => done(new Error('client closed'));
    const onAbort = (): void => done(abortError(signal));
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function writeChunk(res: http.ServerResponse, chunk: Buffer, signal: AbortSignal): Promise<void> {
  if (chunk.length === 0) return;
  if (signal.aborted || res.destroyed || res.writableEnded) throw abortError(signal);
  if (!res.write(chunk)) await waitForDrain(res, signal);
}

/**
 * Start a loopback range proxy for `fetchRange`. Resolves once the server is
 * listening; callers must call `close()` when the stream ends.
 */
export async function startMediaRangeProxy(opts: MediaRangeProxyOptions): Promise<MediaRangeProxy> {
  const token = crypto.randomBytes(16).toString('hex');
  const pathname = `/media/${token}`;
  const active = new Set<AbortController>();
  const sockets = new Set<Socket>();
  let closed = false;
  const log = opts.log ?? (() => {});
  const retryDelay = opts.retryDelayMs ?? ((attempt: number) => 400 * (attempt + 1));

  async function fetchRange(start: number, want: number, signal: AbortSignal): Promise<RangeFetchResult> {
    const range = `bytes=${start}-${start + want - 1}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt < MEDIA_FETCH_ATTEMPTS; attempt++) {
      if (signal.aborted) throw abortError(signal);
      try {
        const res = await opts.fetchRange(range, signal);
        const contentType = res.headers.get('content-type');
        if (res.status === 416) {
          const total = parseTotal(res.headers.get('content-range'));
          if (res.body) void res.body.cancel().catch(() => {});
          return { kind: 'eof', total, contentType };
        }
        if (res.status === 206) {
          const buffer = Buffer.from(await res.arrayBuffer());
          const cr = parseContentRange(res.headers.get('content-range'));
          if (!cr) throw new Error('HTTP 206 without a valid Content-Range');
          if (cr.start > start) throw new Error(`range started at ${cr.start}, wanted ${start}`);
          const skip = start - cr.start;
          if (skip >= buffer.length) {
            throw new Error(`range started at ${cr.start} with only ${buffer.length} bytes, wanted ${start}`);
          }
          return {
            kind: 'range',
            buffer: skip > 0 ? buffer.subarray(skip) : buffer,
            start,
            total: cr.total,
            contentType,
          };
        }
        if (res.status === 200) {
          const len = Number(res.headers.get('content-length'));
          return {
            kind: 'full',
            response: res,
            total: Number.isFinite(len) && len >= 0 ? len : null,
            contentType,
          };
        }
        if (res.body) void res.body.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
        if (signal.aborted) throw abortError(signal);
        if (attempt < MEDIA_FETCH_ATTEMPTS - 1) {
          log(
            `[voice] chunk ${range} failed (${err instanceof Error ? err.message : err}) — retrying ${attempt + 1}/2`,
          );
          await delay(retryDelay(attempt), signal);
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('chunk fetch failed');
  }

  async function handleHead(
    res: http.ServerResponse,
    parsed: ParsedByteRange | null,
    signal: AbortSignal,
  ): Promise<void> {
    const probe = await fetchRange(0, 1, signal);
    if (probe.kind === 'eof') {
      res.writeHead(416, { 'Content-Range': 'bytes */*' });
      res.end();
      return;
    }
    const total = probe.total;
    const contentType = probe.contentType ?? 'application/octet-stream';
    if (probe.kind === 'full') {
      // Don't leave the full response body dangling.
      void probe.response.body?.cancel().catch(() => {});
    }
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (!parsed) {
      if (total !== null) headers['Content-Length'] = String(total);
      res.writeHead(200, headers);
      res.end();
      return;
    }
    let start: number;
    let end: number | null;
    if (parsed.suffix) {
      if (total === null) {
        res.writeHead(416, { 'Content-Range': 'bytes */*' });
        res.end();
        return;
      }
      const suffixLen = parsed.end ?? 0;
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      start = parsed.start ?? 0;
      end = parsed.end;
    }
    if (total !== null) {
      if (start >= total) {
        headers['Content-Range'] = `bytes */${total}`;
        res.writeHead(416, headers);
        res.end();
        return;
      }
      end = end === null ? total - 1 : Math.min(end, total - 1);
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      headers['Content-Length'] = String(end - start + 1);
    } else if (end !== null) {
      headers['Content-Length'] = String(end - start + 1);
    }
    res.writeHead(206, headers);
    res.end();
  }

  async function handleGet(
    res: http.ServerResponse,
    parsed: ParsedByteRange | null,
    signal: AbortSignal,
  ): Promise<void> {
    let start: number;
    let end: number | null = null;
    let totalHint: number | null = null;

    if (parsed?.suffix) {
      // Need the total size to turn `bytes=-N` into a concrete range.
      const suffixLen = parsed.end ?? 0;
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        res.writeHead(416);
        res.end();
        return;
      }
      const probe = await fetchRange(0, 1, signal);
      if (probe.kind === 'eof') {
        res.writeHead(416, { 'Content-Range': 'bytes */*' });
        res.end();
        return;
      }
      totalHint = probe.total;
      if (probe.kind === 'full') void probe.response.body?.cancel().catch(() => {});
      if (totalHint === null) {
        // No length to anchor a suffix; fall back to a normal full stream.
        start = 0;
        end = null;
      } else {
        start = Math.max(0, totalHint - suffixLen);
        end = totalHint - 1;
      }
    } else if (parsed && parsed.start !== null) {
      start = parsed.start;
      end = parsed.end;
    } else {
      start = 0;
    }

    let first = await fetchRange(
      start,
      end !== null ? Math.max(1, Math.min(MEDIA_CHUNK_BYTES, end - start + 1)) : MEDIA_CHUNK_BYTES,
      signal,
    );

    if (first.kind === 'eof') {
      const cr = first.total !== null ? `bytes */${first.total}` : 'bytes */*';
      res.writeHead(416, { 'Content-Range': cr });
      res.end();
      return;
    }

    if (first.kind === 'full') {
      // The upstream ignored Range and is serving the whole file from byte 0.
      const total = first.total ?? totalHint;
      if (total !== null && start >= total) {
        void first.response.body?.cancel().catch(() => {});
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      if (total !== null) end = end === null ? total - 1 : Math.min(end, total - 1);
      const headers: Record<string, string> = {
        'Content-Type': first.contentType ?? 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      if (parsed && total !== null) {
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
        headers['Content-Length'] = String(end! - start + 1);
        res.writeHead(206, headers);
      } else if (parsed && end !== null) {
        headers['Content-Length'] = String(end - start + 1);
        res.writeHead(206, headers);
      } else {
        if (!parsed && total !== null) headers['Content-Length'] = String(total);
        else if (end !== null) headers['Content-Length'] = String(end - start + 1);
        res.writeHead(200, headers);
      }
      // Discard the prefix the client already has, then stream the requested
      // window. This is only a fallback for servers that ignore Range.
      let skip = start;
      let remaining = end !== null ? end - start + 1 : Infinity;
      const body = first.response.body as unknown as AsyncIterable<Uint8Array> | null;
      if (body) {
        for await (const chunk of body) {
          if (signal.aborted) return;
          let buf = Buffer.from(chunk);
          if (skip > 0) {
            if (buf.length <= skip) {
              skip -= buf.length;
              continue;
            }
            buf = buf.subarray(skip);
            skip = 0;
          }
          if (buf.length > remaining) buf = buf.subarray(0, remaining);
          if (buf.length > 0) {
            await writeChunk(res, buf, signal);
            remaining -= buf.length;
          }
          if (remaining <= 0) break;
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }

    // Normal 206 path.
    const total = first.total ?? totalHint;
    if (total !== null) {
      if (start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      end = end === null ? total - 1 : Math.min(end, total - 1);
    }
    const headers: Record<string, string> = {
      'Content-Type': first.contentType ?? 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (total !== null) {
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      headers['Content-Length'] = String(end! - start + 1);
    } else if (end !== null) {
      headers['Content-Length'] = String(end - start + 1);
    }
    res.writeHead(206, headers);

    let cursor = start;
    let chunk = first.buffer;
    for (;;) {
      if (end !== null && cursor > end) break;
      if (total !== null && cursor >= total) break;
      let slice = chunk;
      if (end !== null && cursor + slice.length - 1 > end) {
        slice = slice.subarray(0, end - cursor + 1);
      }
      if (total !== null && cursor + slice.length > total) {
        slice = slice.subarray(0, total - cursor);
      }
      if (slice.length === 0) break;
      await writeChunk(res, slice, signal);
      cursor += slice.length;
      if (end !== null && cursor > end) break;
      if (total !== null && cursor >= total) break;
      if (total === null && end === null && slice.length < MEDIA_CHUNK_BYTES) {
        // Unknown length and a short chunk is the upstream's EOF.
        break;
      }
      const want = end !== null ? Math.min(MEDIA_CHUNK_BYTES, end - cursor + 1) : MEDIA_CHUNK_BYTES;
      if (want <= 0) break;
      const next = await fetchRange(cursor, want, signal);
      if (next.kind === 'eof') break;
      if (next.kind === 'full') {
        // A server that suddenly stops honoring Range mid-stream: we can't
        // safely splice the full body here; treat the stream as cut so the
        // caller's refresh/resume path can retry from the current position.
        void next.response.body?.cancel().catch(() => {});
        throw new Error('upstream stopped honoring Range mid-stream');
      }
      chunk = next.buffer;
      if (chunk.length === 0) break;
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (closed || req.url?.split('?')[0] !== pathname) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
      return;
    }
    const ac = new AbortController();
    active.add(ac);
    const cleanup = (): void => {
      active.delete(ac);
    };
    res.once('close', () => {
      if (!res.writableEnded) ac.abort();
      cleanup();
    });
    try {
      const rawRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const parsed = parseByteRange(rawRange);
      if (req.method === 'HEAD') {
        await handleHead(res, parsed, ac.signal);
      } else {
        await handleGet(res, parsed, ac.signal);
      }
    } catch (err) {
      cleanup();
      if (!closed && !ac.signal.aborted) {
        log(`[voice] stream download failed: ${err instanceof Error ? err.message : err}`);
      }
      if (!res.headersSent) {
        try {
          res.writeHead(502);
          res.end();
        } catch {
          /* client gone */
        }
      } else if (!res.destroyed) {
        // A clean EOF would make ffmpeg exit 0 and look like a natural track
        // end. Tear the connection so playFfmpegUrl's refresh/resume path runs.
        res.destroy();
      }
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}${pathname}`,
    close: (): void => {
      if (closed) return;
      closed = true;
      for (const ac of active) ac.abort();
      active.clear();
      try {
        server.close();
      } catch {
        /* already closed */
      }
      server.closeAllConnections?.();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
    },
  };
}
