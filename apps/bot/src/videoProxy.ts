/**
 * `/api/video/<id>` — the bot's own video proxy.
 *
 * Why this exists: an embedded YouTube iframe fails for a large share of
 * official music videos (embedding disabled) and is blocked outright inside
 * the Discord Activity by its CSP. Downloading the picture through the bot —
 * via the same cookie/PO-token/proxy route chain that already plays the audio —
 * gives every surface the same, seekable file.
 *
 * Flow:
 *   GET /api/video/<id>          cached file (Range supported) or 202 + job start
 *   GET /api/video/<id>?check=1  { status: 'ready' | 'preparing' | 'failed' }
 *
 * Downloads are capped, pruned to the last few tracks, and limited to two at a
 * time so a visualizer left open cannot starve the music stream.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '@vaporzr/core/config';
import { downloadYoutubeVideo } from '@vaporzr/core/youtube';

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
/** Hard ceiling for one cached video (~40 min at 360p). */
const MAX_BYTES = 180 * 1024 * 1024;
/** How many videos to keep on disk. */
const KEEP_FILES = 12;
/** At most this many downloads may run at once (the VPS is also playing music). */
const MAX_CONCURRENT = 2;

type Job = 'preparing' | 'failed';
const jobs = new Map<string, Job>();
let lastRequestPruneAt = 0;

function cacheDir(): string {
  const dir = path.join(config.dataDir, 'video-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Prune abandoned temp downloads older than this long. */
const PARTIAL_MAX_AGE_MS = 30 * 60_000;

/**
 * Keep `video-cache` bounded no matter how jobs end.
 *
 * Historically `prune` ran ONLY on a successful new download: once video
 * downloads started failing (YouTube bot walls / size cap), it never ran again,
 * and old oversized files stayed forever — 526 MP4s grew to 6.4 GB and filled
 * the VPS disk to 0 bytes free (ENOSPC on queue saves). Now it also removes:
 *  - completed MP4s larger than `maxBytes` (legacy uncapped downloads),
 *  - abandoned `.tmp-*.mp4` / `*.part` files older than 30 minutes,
 *  - everything past the newest `keepFiles` completed MP4s.
 */
export function pruneVideoCache(dir: string, opts?: { keepFiles?: number; maxBytes?: number; now?: number }): void {
  try {
    const keepFiles = opts?.keepFiles ?? KEEP_FILES;
    const maxBytes = opts?.maxBytes ?? MAX_BYTES;
    const now = opts?.now ?? Date.now();
    const keep: Array<{ f: string; m: number }> = [];
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      const isTemp = f.startsWith('.tmp-') || f.endsWith('.part') || f.endsWith('.part.mp4');
      if (isTemp) {
        if (now - st.mtimeMs > PARTIAL_MAX_AGE_MS) fs.rmSync(p, { force: true });
        continue;
      }
      if (!f.endsWith('.mp4')) continue;
      if (st.size > maxBytes) {
        fs.rmSync(p, { force: true });
        continue;
      }
      keep.push({ f, m: st.mtimeMs });
    }
    keep.sort((a, b) => b.m - a.m);
    for (const old of keep.slice(keepFiles)) {
      fs.rmSync(path.join(dir, old.f), { force: true });
    }
  } catch {
    /* pruning is housekeeping, never fatal */
  }
}

function serveFile(req: IncomingMessage, res: ServerResponse, file: string): void {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    res.writeHead(404);
    res.end();
    return;
  }
  /** A read that fails after the headers are out must end the response, or the
   *  client waits forever on a body that will never arrive. */
  const pipe = (stream: fs.ReadStream): void => {
    stream.on('error', () => {
      try {
        res.end();
      } catch {
        /* client already gone */
      }
    });
    stream.pipe(res);
  };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start <= end && start < size) {
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=86400',
        });
        pipe(fs.createReadStream(file, { start, end }));
        return;
      }
    }
  }
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Length': String(size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
  });
  pipe(fs.createReadStream(file));
}

/** Mark a job failed AND let a later request retry it — a 'failed' entry that
 *  never expires makes that video permanently un-requestable until restart. */
function failJob(id: string): void {
  jobs.set(id, 'failed');
  setTimeout(() => jobs.delete(id), 5 * 60_000).unref?.();
}

function startJob(id: string, file: string): void {
  if (jobs.has(id)) return;
  const active = [...jobs.values()].filter((j) => j === 'preparing').length;
  if (active >= MAX_CONCURRENT) {
    // Not fatal: the page retries, and a slot usually frees within a minute.
    return;
  }
  const dir = path.dirname(file);
  // Real .mp4 suffix so yt-dlp never appends its own extension; dot-prefixed so
  // pruneVideoCache never mistakes an in-flight download for a cached file.
  const tmp = path.join(dir, `.tmp-${id}.mp4`);
  jobs.set(id, 'preparing');
  const cleanup = (): void => {
    try {
      fs.rmSync(tmp, { force: true });
      fs.rmSync(`${tmp}.mp4`, { force: true });
    } catch {
      /* best effort */
    }
    pruneVideoCache(dir);
  };
  void downloadYoutubeVideo(id, tmp, 360, MAX_BYTES)
    .then((ok) => {
      let size = 0;
      try {
        size = fs.statSync(tmp).size;
      } catch {
        /* no file */
      }
      if (!ok || size < 1024 || size > MAX_BYTES) {
        failJob(id);
        cleanup();
        return;
      }
      try {
        fs.renameSync(tmp, file);
      } catch {
        failJob(id);
        cleanup();
        return;
      }
      jobs.delete(id);
      pruneVideoCache(dir);
      console.log(`[video] cached ${id} (${(size / (1024 * 1024)).toFixed(1)} MB)`);
    })
    .catch(() => {
      failJob(id);
      cleanup();
    });
}

export function handleVideoProxy(
  req: IncomingMessage,
  res: ServerResponse,
  rawId: string,
  url: URL,
  allowed?: Set<string>,
): void {
  const id = String(rawId ?? '').replace(/\.mp4$/i, '');
  if (req.method !== 'GET' || !ID_RE.test(id)) {
    res.writeHead(req.method === 'GET' ? 400 : 405);
    res.end();
    return;
  }
  const dir = cacheDir();
  // Housekeep on requests too (throttled), not only on successful downloads:
  // when downloads fail, that was the only caller of prune and it stopped running.
  if (Date.now() - lastRequestPruneAt > 60_000) {
    lastRequestPruneAt = Date.now();
    pruneVideoCache(dir);
  }
  const file = path.join(dir, `${id}.mp4`);
  const ready = fs.existsSync(file);

  // Serving a file already on disk is harmless. STARTING a download is the part
  // that costs CPU, disk and (on a metered hop) money, and this endpoint cannot
  // use a cookie — the Activity iframe cannot carry one. So only an id the bot
  // is actually playing may kick a job off.
  if (!ready && !allowed?.has(id)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'forbidden' }));
    return;
  }

  if (url.searchParams.get('check')) {
    // The page polls this endpoint, so it is also what starts the download —
    // otherwise nothing would ever kick the job off.
    if (!ready && !jobs.has(id)) startJob(id, file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: ready ? 'ready' : (jobs.get(id) ?? 'preparing') }));
    return;
  }

  if (ready) {
    serveFile(req, res, file);
    return;
  }
  if (jobs.get(id) === 'failed') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'failed' }));
    return;
  }
  startJob(id, file);
  res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ status: 'preparing' }));
}
