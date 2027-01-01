import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '@vaporzr/core/config';
import { ffmpegLimiter, spawnWithLimiter } from '@vaporzr/core/processLimiter';
import type { ResolvedVideo } from './youtube.js';
import { safeFetch } from './net.js';
import { downloadSunoClip } from './sunoDrm.js';

/** Spawn ffmpeg with slot acquisition and guaranteed cleanup (uses shared limiter). */
async function spawnFfmpeg(
  args: string[],
  options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv; stdio?: any } = {},
): Promise<ChildProcess> {
  return spawnWithLimiter(
    ffmpegLimiter,
    () =>
      spawn(config.ffmpegPath, args, { windowsHide: true, ...options }) as ChildProcess & {
        on: (event: string, cb: (...args: any[]) => void) => void;
      },
  );
}

export class SunoError extends Error {}

const SUNO_RE = /(^|[./])(suno\.com|suno\.ai)\/(?:s\/[A-Za-z0-9_-]+|song\/|embed\/|clip\/|playlist\/)/;
const SUNO_CDN_RE = /(^|[./])cdn1\.suno\.ai\//;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/** Only treat input as Suno when it's a Suno link, its CDN, or a bare UUID —
 *  a UUID appearing anywhere in an unrelated URL must not hijack other sources. */
export function isSunoUrl(input: string): boolean {
  const t = input.trim();
  return SUNO_RE.test(t) || SUNO_CDN_RE.test(t) || BARE_UUID_RE.test(t);
}

function extractUuid(input: string, html: string): string | null {
  const canonical = html.match(/<link rel="canonical" href="https:\/\/suno\.com\/song\/([0-9a-f-]{36})"/);
  if (canonical) return canonical[1];
  // Next.js RSC payload: \"id\":\"<uuid>\",\"entity_type\":\"song_schema\"
  const rsc = html.match(/\\"id\\":\\"([0-9a-f-]{36})\\",\\"entity_type\\":\\"song_schema\\"/);
  if (rsc) return rsc[1];
  const direct = input.match(UUID_RE);
  return direct ? direct[0] : null;
}

/** fetch() that routes through the Suno proxy when one is configured. Optional
 *  escape hatch — the current Suno clip API + CloudFront media work direct. */
async function proxyFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const proxy = config.sunoProxy;
  if (!proxy) return fetch(url, init);
  try {
    const { ProxyAgent, fetch: uFetch } = await import('undici');
    const dispatcher = new ProxyAgent(proxy);
    const res = await uFetch(url, { ...(init as Record<string, unknown>), dispatcher } as never);
    return res as unknown as Response;
  } catch (err) {
    console.warn(`[suno] proxy fetch failed, retrying direct: ${err instanceof Error ? err.message : err}`);
    return fetch(url, init);
  }
}

/** Probe a remote audio URL's duration via ffmpeg (reads headers only). */
export function probeDuration(url: string, proxy = ''): Promise<number | null> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().endsWith('_proxy')));
  if (proxy) env.http_proxy = proxy;
  return new Promise((resolve) => {
    let stderr = '';
    spawnFfmpeg(['-hide_banner', '-i', url], { windowsHide: true, env })
      .then((proc) => {
        proc.stderr?.on('data', (d) => {
          stderr += d.toString();
        });
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
        }, 15000);
        timer.unref?.();
        proc.on('exit', () => {
          clearTimeout(timer);
          const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
          if (!m) return resolve(null);
          resolve((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000);
        });
        proc.on('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
      })
      .catch(() => resolve(null));
  });
}

interface SunoClip {
  title?: string;
  duration?: number;
  image_url?: string;
  image_large_url?: string;
  handle?: string;
  display_name?: string;
  audio_url?: string;
  video_url?: string;
  media_urls?: Array<{ url?: string; content_type?: string; delivery?: string }>;
  metadata?: { duration?: number; tags?: string; display_name?: string };
}

const SUNO_CLIP_API = 'https://studio-api.prod.suno.com/api/clip';

/** Request headers for Suno, plus the session cookie when one is configured.
 *  Deliberately NOT applied to CDN downloads: the cookie is a credential, and
 *  the media hosts do not need it. */
function sunoHeaders(extra: Record<string, string>): Record<string, string> {
  const cookie = config.sunoCookie;
  return cookie ? { ...extra, cookie } : extra;
}

/**
 * Suno's CDN kills long-lived streams mid-track ("Invalid data found" while
 * demuxing), but a clip is only a few MB — so download it once and play it from
 * disk. Returns the path if a usable copy is already cached.
 */
export async function cachedSunoAudio(uuid: string): Promise<string | null> {
  const dir = path.join(config.dataDir, 'suno');
  for (const ext of ['mp4', 'm4a', 'mp3']) {
    const file = path.join(dir, `${uuid}.${ext}`);
    const st = await fs.stat(file).catch(() => null);
    if (!st || st.size <= 100_000) continue;
    // Size is not proof. A download cut short passes the size check but has no
    // moov atom, and the player then retries the same dead file forever
    // ("ffmpeg exited with code 183"), wedging the queue. Probe it: a file that
    // cannot be demuxed is deleted here so the caller re-downloads instead.
    if (await probePlayable(file)) return file;
    console.warn(`[suno] cached file is not decodable — discarding ${path.basename(file)}`);
    await fs.rm(file, { force: true }).catch(() => {});
  }
  return null;
}

/**
 * Fetch Suno media through the configured proxy when one is set. The page and
 * clip API use proxyFetch; the media download used to go straight out via
 * safeFetch, which on a datacenter IP fails and pushes playback into the
 * fragile streaming path. Direct requests keep safeFetch's SSRF guard.
 */
function sunoMediaFetch(url: string, init: RequestInit): Promise<Response> {
  return config.sunoProxy ? proxyFetch(url, init) : safeFetch(url, init);
}

/** A retry can plausibly fix a dropped connection; 4xx (except 429) and SSRF blocks are terminal. */
function isTransientMediaError(err: unknown): boolean {
  if (err instanceof Error) {
    const m = err.message.toLowerCase();
    if (/http 4(?!29)\d\d/.test(m) || /refusing to fetch|too many redirects/.test(m)) return false;
  }
  return true;
}

/** Download a Suno clip into the local cache (see cachedSunoAudio). */
export async function cacheSunoAudio(uuid: string, url: string): Promise<string> {
  // The DRM path already produced a decrypted local file; a local path is not
  // fetchable, so keep it as long as it actually decodes.
  if (!/^https?:/i.test(url)) {
    if (await probePlayable(url)) return url;
    throw new Error('decrypted clip is not decodable');
  }
  const dir = path.join(config.dataDir, 'suno');
  await fs.mkdir(dir, { recursive: true });
  const existing = await cachedSunoAudio(uuid);
  if (existing) return existing;
  const ext = /\.mp3(\?|$)/i.test(url) ? 'mp3' : 'mp4';
  const file = path.join(dir, `${uuid}.${ext}`);
  const attempts = 3;
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    // A previous attempt may have left a partial file behind; never reuse it.
    await fs.rm(file, { force: true }).catch(() => {});
    try {
      const res = await sunoMediaFetch(url, {
        headers: { 'user-agent': UA },
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 50_000) throw new Error(`suspiciously small (${buf.length} bytes)`);
      await fs.writeFile(file, buf);
      // Validate before caching. A partial response writes a file that looks fine
      // by size but cannot be demuxed; caching it is what turned one interrupted
      // download into a queue that would not play anything.
      if (!(await probePlayable(file))) {
        await fs.rm(file, { force: true }).catch(() => {});
        throw new Error('downloaded clip is not decodable — discarded');
      }
      return file;
    } catch (err) {
      lastErr = err;
      await fs.rm(file, { force: true }).catch(() => {});
      if (!isTransientMediaError(err) || attempt === attempts - 1) break;
      const delayMs = 400 * 2 ** attempt;
      console.warn(
        `[suno] clip download failed (${err instanceof Error ? err.message : err}) — ` +
          `retrying ${attempt + 1}/${attempts - 1} in ${delayMs}ms`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`could not cache Suno clip: ${String(lastErr)}`);
}

/**
 * Does this URL actually decode? Suno ships several media URLs per clip and
 * they are not equally playable: the CloudFront "m4a-opus" progressive file is
 * not a valid MP4 for newer clips ("moov atom not found"), the legacy
 * cdn1 mp3 now 403s, while the `.mp4` (video_url) still decodes. ffprobe is the
 * only reliable way to tell, so verify before handing a URL to the player.
 */
function probePlayable(url: string): Promise<boolean> {
  const ffprobe = config.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const p = spawn(
      ffprobe,
      ['-hide_banner', '-v', 'error', '-show_entries', 'format=format_name', '-of', 'default=nw=1', url],
      { windowsHide: true },
    );
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      done(false);
    }, 12_000);
    p.on('error', () => done(false));
    p.on('exit', (code) => done(code === 0));
  });
}

/**
 * Resolve a Suno song (suno.com/song/<uuid>, /s/<slug>, /embed/<uuid>, or a bare
 * uuid). Suno encrypts its media and the clip API answers audio_url=/api/forbidden
 * for every clip, so the audio is decrypted through the public rights endpoint
 * (see sunoDrm.ts). No account, cookie or proxy is required; metadata still
 * comes from the public clip API.
 */
export async function resolveSuno(input: string): Promise<ResolvedVideo> {
  const trimmed = input.trim();
  const uuidOnly = !/^https?:/i.test(trimmed) && UUID_RE.test(trimmed);
  const url = uuidOnly
    ? `https://suno.com/song/${trimmed}`
    : trimmed.startsWith('http')
      ? trimmed
      : `https://${trimmed}`;
  if (!/(^|[./])suno\.(com|ai)\//.test(url) && !UUID_RE.test(url)) {
    throw new SunoError('That does not look like a Suno link.');
  }

  // Song id straight from the URL when possible, else scrape the page.
  let uuid = url.match(/\/song\/([0-9a-f-]{36})/i)?.[1] ?? trimmed.match(UUID_RE)?.[0] ?? null;
  if (!uuid) {
    let html = '';
    try {
      const res = await proxyFetch(url, {
        redirect: 'follow',
        headers: sunoHeaders({ 'user-agent': UA, accept: 'text/html' }),
      });
      if (res.ok) html = await res.text();
    } catch {
      /* fall through to the error below */
    }
    uuid = extractUuid(url, html);
    if (!uuid) throw new SunoError('Could not find the track id in that Suno page.');
  }

  // Public clip API → real media URL + metadata.
  let clip: SunoClip | null = null;
  try {
    const res = await proxyFetch(`${SUNO_CLIP_API}/${uuid}/`, {
      headers: sunoHeaders({ 'user-agent': UA, accept: 'application/json' }),
    });
    if (res.ok) clip = (await res.json()) as SunoClip;
  } catch (err) {
    console.warn(`[suno] clip API failed: ${err instanceof Error ? err.message : err}`);
  }

  const media = clip?.media_urls ?? [];
  // Newer clips are encrypted ("mango" DRM): the media URL still returns bytes,
  // but they are AES-CTR and the clip API reports audio_url=/api/forbidden.
  // Decrypt through the public rights endpoint; this yields a real local m4a.
  let streamUrl = '';
  try {
    streamUrl = await downloadSunoClip(uuid, {
      mediaUrl: media[0]?.url,
      fetchImpl: proxyFetch,
    });
  } catch (err) {
    console.warn(`[suno] DRM decrypt failed: ${err instanceof Error ? err.message : err}`);
  }

  // Candidate media URLs, most-preferred first, then verified with ffprobe.
  // Order matters more than it used to. Suno now answers the public clip API
  // with audio_url=/api/forbidden for EVERY clip, and the "m4a-opus"
  // progressive file it offers instead is not decodable for newer clips (no
  // moov atom — and for restricted clips the bytes are not media at all). The
  // cdn1 video_url mp4 is the only source that still decodes, so it goes first.
  const candidates: string[] = [];
  const push = (u?: string): void => {
    if (u && !/\/forbidden/i.test(u) && !candidates.includes(u)) candidates.push(u);
  };
  push(clip?.video_url);
  for (const m of media) push(m.url);
  push(clip?.audio_url);
  push(`https://cdn1.suno.ai/${uuid}.mp3`); // legacy fallback

  // A decrypted local file needs no probing or candidate walk.
  if (!streamUrl) {
    for (const c of candidates) {
      if (await probePlayable(c)) {
        streamUrl = c;
        break;
      }
      console.warn(`[suno] media URL not playable — trying the next source: ${c}`);
    }
  }
  if (!streamUrl) {
    // Never hand an unverified URL to the downloader. A body that cannot be
    // demuxed gets cached, fails inside ffmpeg, and wedges the whole queue —
    // which is exactly how one Suno clip silenced playback. Say so instead.
    throw new SunoError(
      'Suno did not return usable audio for this clip — the DRM rights request or ' +
        'the decrypted download failed. It may be private, unpublished or ' +
        'region-locked; downloading the track and uploading the file also works.',
    );
  }

  const name = clip?.title?.trim() || 'Suno track';
  const artist = clip?.handle || clip?.display_name || 'Suno';
  const image = clip?.image_large_url || clip?.image_url;
  const durationMs = Math.round((Number(clip?.metadata?.duration ?? clip?.duration) || 0) * 1000);

  return {
    videoId: uuid,
    uri: `suno:${uuid}`,
    name,
    artists: [artist],
    album: 'Suno',
    durationMs,
    image,
    source: 'suno',
    streamUrl,
    channel: artist,
    thumbnail: image,
  };
}
