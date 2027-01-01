import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { config } from '@vaporzr/core/config';
import type { ResolvedTrack } from './spotify.js';
import { isBlockedFetchHost } from './net.js';
import { lookupCoverArt } from './musicbrainz.js';

export class YoutubeError extends Error {}

/** Anti-bot-wall failure whose message is already public-ready: the bot's
 *  `friendlyPlayError` passes it through unmodified, while the actionable
 *  diagnosis (cookies age, routes, `/cookie-upload`) goes to the log instead. */
export class YoutubeBusyError extends YoutubeError {}

export interface ResolvedVideo extends ResolvedTrack {
  videoId: string;
  streamUrl: string;
  channel: string;
  thumbnail?: string;
}

const YT_WATCH_RE = /(?:youtube\.com\/(?:watch\?.*v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/;
const YT_PLAYLIST_RE = /(?:youtube\.com|music\.youtube\.com)\/playlist\?(?:[^#]*&)?list=([A-Za-z0-9_-]+)/;

/**
 * Audio-first format selection: the bot only plays audio, and YouTube
 * currently serves 403s for the combined video+audio format (itag 18)
 * while audio-only formats (itag 251/140, …) download normally.
 *
 * Prefer a LOWER bitrate than plain `bestaudio` would pick. Every YouTube
 * stream is fetched through a metered proxy, and Discord re-encodes to 64-128
 * kbps opus anyway — so downloading itag 251 (opus ~160 kbps) pays the proxy
 * for roughly 2-3x the bytes anyone can actually hear. The ceiling below picks
 * the best stream at or under it (80 → itag 250, opus ~61 kbps), which roughly
 * halves the traffic. The chain falls back to the best audio available when no
 * stream under the ceiling exists, so it can never fail a resolve that used to
 * work. Tune it with YOUTUBE_AUDIO_MAX_ABR when fidelity matters more than
 * bytes on the bridge.
 */
const AUDIO_FORMAT = `bestaudio[abr<=${config.youtubeAudioMaxAbr}]/bestaudio[acodec!=none]/best[acodec!=none]/best`;

/** Titles that are plainly not the song: esports/sports highlights, gameplay,
 *  podcasts, reactions, vlogs, news. These match a song name by accident (e.g.
 *  "liquid game" → a Team Liquid esports highlight reel) and their non-music
 *  segments (sponsor reads, commentary) sound like an ad break mid-stream. */
const NON_MUSIC_RE =
  /\b(plays? of the week|highlights?|full game|gameplay|walkthrough|playthrough|let'?s play|esports|e-?sports|tournament|grand final|press conference|post[- ]?game|pre[- ]?game|match recap|reaction|reacts? to|podcast|interview|episode \d+|vlog|unboxing|trailer|teaser|behind the scenes|documentary|breaking news|news|weather|sportscenter|espn|top \d+ plays|tier list|countdown|ranked)\b/i;
/** If one of these is present the video is (probably) music despite the above. */
const MUSIC_HINT_RE =
  /\b(official audio|official video|lyric video|lyrics?|audio|topic|visuali[sz]er|music video|remix|instrumental|acoustic|cover|live at|session)\b/i;

export function isYoutubeUrl(input: string): boolean {
  return (
    /(^|[./])youtube\.com\//.test(input) ||
    /(^|[./])youtu\.be\//.test(input) ||
    /(^|[./])music\.youtube\.com\//.test(input)
  );
}

export function isYoutubePlaylistUrl(input: string): boolean {
  return YT_PLAYLIST_RE.test(input);
}

export function extractYoutubePlaylistId(input: string): string | null {
  const m = input.match(YT_PLAYLIST_RE);
  return m ? m[1] : null;
}

export function extractYoutubeId(input: string): string | null {
  const m = input.match(YT_WATCH_RE);
  return m ? m[1] : null;
}

function toTrack(v: {
  id: string;
  title: string;
  channel: string;
  durationSeconds?: number;
  thumbnail?: string;
}): ResolvedTrack {
  return {
    uri: `youtube:video:${v.id}`,
    name: v.title,
    artists: [v.channel],
    album: 'YouTube',
    durationMs: (v.durationSeconds ?? 0) * 1000,
    image: v.thumbnail,
    source: 'youtube',
  };
}

interface YtDlpMeta {
  id: string;
  title: string;
  duration: number | null;
  thumbnail: string | null;
  channel: string | null;
  url?: string;
}

/** Writable cookie jar in the data volume. When present it overrides the
 *  (usually read-only) mounted YOUTUBE_COOKIES_PATH, so cookies can be refreshed
 *  or uploaded from Discord without remounting anything. */
export function liveCookiesPath(): string {
  return path.join(config.dataDir, 'youtube-cookies.txt');
}

/**
 * Copy the configured (mounted) jar over the live jar when the mount is newer,
 * so dropping a fresh cookies.txt on the host actually takes effect.
 *
 * Without this the live jar wins forever: `activeCookiesPath()` prefers it, so
 * replacing YOUTUBE_COOKIES_PATH changed nothing and the bot kept running on
 * whatever jar was in the data volume — even a stale one whose auth cookies had
 * been dropped. `/health` reports the age of the ACTIVE jar, so it looked fine.
 *
 * Only ever runs when the live jar already exists and is strictly older. A jar
 * written through the bot (Discord `/cookie-upload`, `refreshYoutubeCookies`)
 * is newer than the mount by definition, so those are never clobbered. The copy
 * is re-stamped with a fresh mtime from our own clock, which makes repeated
 * calls no-ops — the kernel's file timestamps come from a coarser clock than
 * Date.now(), so the copy's own mtime can lag a utimes-set mount by a tick.
 */
export function syncConfiguredCookies(): { from: string; to: string; bytes: number } | null {
  const configured = config.youtubeCookiesPath;
  if (!configured) return null;
  const live = liveCookiesPath();
  // Dev runs often point YOUTUBE_COOKIES_PATH straight at the live path.
  if (path.resolve(configured) === path.resolve(live)) return null;
  try {
    // With no live jar the configured path is already in effect — nothing to do.
    if (!fs.existsSync(live) || !fs.existsSync(configured)) return null;
    if (fs.statSync(configured).mtimeMs <= fs.statSync(live).mtimeMs) return null;
    fs.copyFileSync(configured, live);
    // Re-stamp with our fine-grained clock: copyFileSync lets the kernel stamp
    // the destination from its coarse (jiffy) clock, which can read as OLDER
    // than the mount when both happen within one tick — then this call would
    // copy again on every resolve forever.
    const now = new Date();
    fs.utimesSync(live, now, now);
    const bytes = fs.statSync(live).size;
    console.log(`[youtube] live cookie jar refreshed from ${configured} (${bytes} bytes) — the mounted jar was newer`);
    return { from: configured, to: live, bytes };
  } catch {
    return null;
  }
}

/** The cookie jar actually in effect: the uploaded/live one if it exists, else
 *  the configured (mounted) path. Null when neither is available. */
function activeCookiesPath(): string | null {
  // Cheap (two stats) and idempotent, so a replaced mount is picked up by the
  // next resolve instead of waiting for a container restart.
  syncConfiguredCookies();
  try {
    const live = liveCookiesPath();
    if (fs.existsSync(live)) return live;
  } catch {
    /* fall through to the configured path */
  }
  return config.youtubeCookiesPath || null;
}

/**
 * Copy the cookie jar to a per-call temp file. yt-dlp always DUMPS the jar
 * back to the --cookies path on exit; on a read-only mount (the VPS ships
 * cookies.txt :ro) that write fails, the process exits non-zero, and the
 * caller would treat an otherwise-successful search as failed. A writable
 * throwaway copy sidesteps the dump — and keeps concurrent calls from
 * racing on the same file. Returns null when cookies are unavailable.
 */
function stageCookieCopy(): string | null {
  const src = activeCookiesPath();
  if (!src) return null;
  try {
    // Unpredictable name plus O_EXCL: a predictable /tmp path let another local
    // process pre-create a symlink and have the jar written through it, or read
    // the session it contained. 0600 keeps it private while it exists.
    const file = path.join(os.tmpdir(), `vz-cookies-${crypto.randomBytes(12).toString('hex')}.txt`);
    fs.writeFileSync(file, fs.readFileSync(src), { mode: 0o600, flag: 'wx' });
    return file;
  } catch {
    return null;
  }
}

/** Internal marker for a hedged route attempt that lost (or was cancelled). */
class YoutubeAbortError extends Error {
  constructor() {
    super('yt-dlp attempt cancelled');
    this.name = 'AbortError';
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof YoutubeAbortError;
}

function ytDlpOnce(
  args: string[],
  proxy = '',
  skipCookies = false,
  timeoutMs = 20_000,
  withCookies = true,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new YoutubeAbortError());
      return;
    }
    const noProxyEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toLowerCase().endsWith('_proxy')),
    );
    // TLS verification stays on: the image ships ca-certificates. The old
    // blanket --no-check-certificates covered every extractor, not just the
    // one site that once needed it.
    const flags = ['--socket-timeout', '10', '--retries', '1'];
    // The proxy hands out dual-stack exits; resolving over IPv6 produced URLs
    // whose ip= could never match the IPv4 stream fetch. Keep everything IPv4.
    flags.push('--force-ipv4');
    // yt-dlp's signature/n-sig solver needs a JS runtime; Deno is its default and
    // is baked into the bot image (node is not accepted as the EJS runtime). It
    // also refuses to fetch the remote solver script unless explicitly allowed.
    flags.push('--remote-components', 'ejs:github');
    // The proxy's exit IP resolves the URL AND downloads it (ffmpeg uses the
    // same proxy — googlevideo URLs are IP-bound). An empty value = direct.
    if (proxy) flags.push('--proxy', proxy);
    // Only YouTube needs the account cookie jar. A generic podcast/movie URL
    // must never receive it — that would hand the session to every site.
    const cookieCopy = withCookies && !skipCookies ? stageCookieCopy() : null;
    if (cookieCopy) flags.push('--cookies', cookieCopy);

    let settled = false;
    let child: ReturnType<typeof execFile> | null = null;
    const cleanupCookie = (): void => {
      if (!cookieCopy) return;
      try {
        fs.rmSync(cookieCopy, { force: true });
      } catch {
        /* best effort */
      }
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      cleanupCookie();
      try {
        child?.kill();
      } catch {
        /* already gone */
      }
      reject(new YoutubeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child = execFile(
      config.ytDlpPath,
      [...flags, ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: noProxyEnv },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        cleanupCookie();
        if (err) {
          const detail = (stderr || err.message).toString();
          // The anti-bot wall is NOT proof of expired cookies — see describeBotWall().
          // The diagnosis (cookies age, routes, /cookie-upload) is for the log;
          // Discord only ever sees the soft line, so public channels never leak it.
          if (isBotWall(detail)) {
            console.warn(`[youtube] anti-bot wall — ${describeBotWall()}`);
            reject(new YoutubeBusyError(YOUTUBE_BUSY_TEXT));
            return;
          }
          // Keep the actionable line without leaking the bot's filesystem
          // layout (cookie copies, data dir, yt-dlp temp files) to Discord.
          const redacted = detail
            .replace(/[A-Za-z]:\\[^\s"']+/g, '<path>')
            .replace(/(?:\/[\w.-]+){2,}/g, '<path>')
            .slice(0, 300);
          reject(new YoutubeError(`yt-dlp failed: ${redacted}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

type YtDlpRunner = (
  args: string[],
  proxy: string,
  skipCookies: boolean,
  timeoutMs: number,
  withCookies: boolean,
  signal?: AbortSignal,
) => Promise<string>;

let ytDlpRunner: YtDlpRunner = (args, proxy, skipCookies, timeoutMs, withCookies, signal) =>
  ytDlpOnce(args, proxy, skipCookies, timeoutMs, withCookies, signal);

/** Test seam: replace the yt-dlp process runner (null restores the real one). */
export function setYtDlpRunnerForTests(runner: YtDlpRunner | null): void {
  ytDlpRunner =
    runner ??
    ((args, proxy, skipCookies, timeoutMs, withCookies, signal) =>
      ytDlpOnce(args, proxy, skipCookies, timeoutMs, withCookies, signal));
}

/** YouTube's anti-bot / sign-in wall. It appears when the cookies are stale,
 *  when YouTube has flagged the bot's IP, OR when the PO token is missing —
 *  knowing which is what makes it actionable. */
export function isBotWall(msg: string): boolean {
  return /Sign in to confirm|not a bot/i.test(msg) || msg === YOUTUBE_BUSY_TEXT;
}

/** Marker prefix for "resolution worked, but the media bytes were refused".
 *  A prefix rather than a boolean because the status code is worth logging. */
const STREAM_REFUSED_PREFIX = 'stream refused';

/** True when a probe result means the route RESOLVED a media URL but YouTube
 *  then refused to hand over its bytes.
 *
 *  This is the failure that /health used to miss entirely: a stale cookie jar
 *  still resolves (yt-dlp prints a URL), and every byte of that URL is a 403.
 *  Playback was dead for hours while `youtube` still read `ok`, because the
 *  canary only ever ran `--get-url`. A refusal is an authorization problem —
 *  the cookies or the PO token — not a blocked exit IP. */
export function isStreamRefused(msg: string): boolean {
  return msg.startsWith(STREAM_REFUSED_PREFIX);
}

/**
 * Download a progressive MP4 for a video id through the same route chain as
 * playback (cookies, PO tokens, direct → alt warp → metered fallback). Used by
 * the bot's `/api/video` proxy so the visualizer and the Discord Activity can
 * show the official video without an iframe: a large share of official music
 * videos refuse embedding, and the Activity's CSP blocks youtube.com entirely.
 *
 * Progressive formats only (`best[height<=N]`): a separate video+audio pair
 * would need muxing after the fact, which doubles the CPU for no visible gain —
 * the client mutes the element, so the bundled audio track is harmless.
 */
export async function downloadYoutubeVideo(
  videoId: string,
  outPath: string,
  maxHeight = 360,
  maxBytes?: number,
): Promise<boolean> {
  const format = `best[height<=${maxHeight}][ext=mp4]/best[height<=${maxHeight}]/best`;
  const args = ['-f', format, '--no-progress', '--no-part'];
  // Abort before pulling a huge body onto disk just to reject it after the
  // fact (uncached 500 MB MP4s filled the VPS to 0 bytes free).
  if (maxBytes && maxBytes > 0) args.push('--max-filesize', String(Math.floor(maxBytes)));
  args.push('-o', outPath, `https://www.youtube.com/watch?v=${videoId}`);
  try {
    await runYtDlp(args, 1, undefined, 120_000);
  } catch (err) {
    console.warn(`[youtube] video download ${videoId} failed: ${err instanceof Error ? err.message : err}`);
    return false;
  }
  try {
    return fs.statSync(outPath).size > 1024;
  } catch {
    return false;
  }
}

/** A proxy-side failure (dead credentials, unreachable tunnel, 407). */
export function isProxyError(msg: string): boolean {
  return !isBotWall(msg) && /proxy|tunnel|407|econnrefused/i.test(msg);
}

/** The proxy is reachable but has NO TRAFFIC LEFT (DataImpulse answers 407
 *  TRAFFIC_EXHAUSTED, and other providers say "no balance" / "insufficient
 *  credit"). Distinct from a generic proxy failure because the fix is to top up,
 *  not to renew or unset the proxy. */
export function isProxyExhausted(msg: string): boolean {
  return /TRAFFIC_EXHAUSTED|no (?:traffic|balance) (?:left|remaining)|insufficient (?:traffic|balance|credit)|out of (?:traffic|balance|credit)/i.test(
    msg,
  );
}

/**
 * Is the proxy endpoint actually accepting connections?
 *
 * This is the one failure a proxy cannot self-report: when the clean-IP bridge
 * is down (the PC off, asleep, or its tunnel dropped) yt-dlp fails with a
 * connection error that looks just like a flagged exit. A plain TCP connect
 * tells the two apart in milliseconds, costs no YouTube quota, and — unlike the
 * canary — cannot be masked by a direct route that happens to work.
 */
export async function proxyReachable(url: string, timeoutMs = 4000): Promise<boolean> {
  if (!url) return false;
  let host: string;
  let port: number;
  try {
    const u = new URL(url);
    host = u.hostname;
    port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean) => {
      try {
        sock.destroy();
      } catch {
        /* best effort */
      }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/** Age of the YouTube cookies file in days (null when unset or missing). */ export function cookieAgeDays():
  number | null {
  try {
    const src = activeCookiesPath();
    if (!src) return null;
    const st = fs.statSync(src);
    return Math.max(0, Math.round((Date.now() - st.mtimeMs) / 86_400_000));
  } catch {
    return null;
  }
}

/**
 * Rotate the metered fallback's sticky session so the next requests land on a
 * different exit IP. DataImpulse picks the sticky exit with a `sessid` param in
 * the username and its sticky ports hold one IP for `sessttl` minutes — so a
 * flagged exit otherwise sticks around for up to an hour. Returns the new proxy
 * URL (also updating config); returns '' when no fallback is configured or its
 * URL has no rotating syntax — a fixed endpoint cannot change its exit by
 * rewriting the string, and mangling it (appending `;sessid.x` to a plain
 * user:pass) would break the hop entirely.
 */
export function rotateFallbackProxyValue(cur: string): string {
  if (!cur) return '';
  // Only DataImpulse-style rotating pools understand the `;sessid.X` syntax
  // (residential: tagged in the username) or the sticky-port dance (datacenter:
  // sticky by port). Anything else is treated as a fixed endpoint.
  if (!/sessid\./i.test(cur) && !/dataimpulse/i.test(cur)) return '';
  const sess = Math.random().toString(36).slice(2, 10);
  // The username carries the session tag (DataImpulse residential:
  // `acct__sessid.X;sessttl.N`). A URL round-trip would drop the `;sessttl`
  // param, so rewrite the raw string.
  if (/sessid\./i.test(cur)) {
    return cur.replace(/sessid\.[^;:@]*/i, `sessid.${sess}`);
  }
  // No sessid — a DATACENTER plan. DataImpulse documents `sessid` for
  // residential only; on datacenter the sticky exit is bound to the PORT
  // (10000-20000), so rotating means moving to a different sticky port.
  // Appending a sessid there would not change the exit at all.
  const stickyPort = /:(\d{4,5})\/?$/.exec(cur);
  const n = stickyPort ? Number(stickyPort[1]) : NaN;
  if (Number.isFinite(n) && n >= 10000 && n <= 20000) {
    // Stay inside the sticky range; 1..9999 offset so we never land on the
    // same port (which would keep the flagged exit).
    const next = 10000 + ((n - 10000 + 1 + Math.floor(Math.random() * 9998)) % 10000);
    return cur.replace(/:(\d{4,5})(\/?)$/, `:${next}$2`);
  }
  return cur.replace(
    /^(https?:\/\/)([^:@/]+)/i,
    (_m, scheme: string, user: string) => `${scheme}${user};sessid.${sess}`,
  );
}

export function rotateYoutubeFallbackProxy(): string {
  const out = rotateFallbackProxyValue(config.youtubeProxyFallback);
  if (out) config.youtubeProxyFallback = out;
  return out;
}

/** The configured proxy hops in trial order: primary → alt → metered fallback.
 *  The DIRECT route is always tried first and is not part of this list. The
 *  resolver (runYtDlp) and the stream fetchers (voice.ts, mediaDownload.ts) all
 *  derive their route lists from here so they cannot drift: a googlevideo URL is
 *  IP-bound to the egress that minted it, and a fetch that picks a different
 *  route gets a redirect with zero bytes instead of audio. */
export function youtubeProxyHops(): string[] {
  const hops = [config.youtubeProxy, config.youtubeProxyAlt, config.youtubeProxyFallback];
  return hops.filter((v, i) => !!v && hops.indexOf(v) === i);
}

/** Public, no-internals one-liner for the anti-bot wall — what Discord shows.
 *  `describeBotWall()` below holds the actionable diagnosis for the logs. */
export const YOUTUBE_BUSY_TEXT = "Couldn't load that one from YouTube — try again in a moment, or use a Spotify link.";

/** Public one-liner when the metered proxy hop is out of traffic. */
export const YOUTUBE_PROXY_EXHAUSTED_TEXT =
  "Couldn't load that one from YouTube — the proxy is out of traffic (top up DataImpulse), or use a Spotify link.";

/**
 * Pick the error a fully-failed hedged resolve reports. The last lane's raw
 * error used to win by position, so an exhausted fallback's `407
 * TRAFFIC_EXHAUSTED` dump masked the anti-bot walls on the free routes and
 * reached users verbatim (prod, 2027-01-01). Priority: an exhausted hop
 * (clear, actionable text), then an anti-bot wall (the friendly busy text
 * its lane already produced), then the last lane's error unchanged.
 */
export function pickFinalYoutubeError(errors: ReadonlyMap<number, unknown>): unknown {
  const entries = [...errors.entries()].sort((a, b) => a[0] - b[0]);
  if (entries.length === 0) return undefined;
  const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  if (entries.some(([, e]) => isProxyExhausted(msgOf(e)))) {
    return new Error(YOUTUBE_PROXY_EXHAUSTED_TEXT);
  }
  const wall = entries.find(([, e]) => isBotWall(msgOf(e)));
  if (wall) return wall[1];
  return entries[entries.length - 1]?.[1];
}

/** Actionable text for the anti-bot wall.
 *
 *  A wall is NOT proof of expired cookies: the same text appears when YouTube
 *  has flagged the exit IP. The decisive difference is whether it also survives
 *  a DIRECT (no-proxy) attempt — the canary probes every route on its own, so
 *  `auth` means the wall held everywhere and no single exit IP is the common
 *  factor, leaving the sign-in itself (cookies / PO token). Getting this
 *  backwards is expensive: the old text told an admin to re-export good cookies
 *  while the real cause was the IP, and now the reverse — it blamed the IP while
 *  a fresh-looking cookie file was being rejected. `signInRefused` is
 *  overridable for tests. */
export function describeBotWall(opts: { signInRefused?: boolean } = {}): string {
  const age = cookieAgeDays();
  const ageText = age === null ? '`missing`' : `${age} day${age === 1 ? '' : 's'} old`;
  const hopCount = youtubeProxyHops().length;
  const signInRefused = opts.signInRefused ?? ytHealth === 'auth';
  if (signInRefused) {
    const routesText =
      hopCount === 0
        ? 'the direct attempt (no proxy hops are configured)'
        : `the direct attempt and all ${hopCount} proxy hop${hopCount === 1 ? '' : 's'}`;
    return `YouTube is refusing the bot's sign-in (anti-bot wall) on EVERY route — ${routesText} — so no single exit IP is the cause: the cookies are being rejected. They are ${ageText}, but freshness is not validity — a session YouTube has invalidated stays rejected however recently it was exported. Re-upload a fresh cookies.txt with \`/cookie-upload\` (export it from a browser that is still signed in).`;
  }
  return hopCount > 0
    ? `YouTube refused the request (anti-bot wall). Cookies are ${ageText} and ${hopCount} proxy hop${hopCount === 1 ? '' : 's'} ARE configured — so either the exits are flagged too, the cookies are stale, or the PO token is missing. Retrying usually lands on a cleaner exit when the hop rotates; if it keeps happening, refresh the cookies with \`/cookie-upload\`.`
    : `YouTube refused the request (anti-bot wall) and NO proxy hop is set. Cookies are ${ageText}. A flagged datacenter IP is the usual cause — refreshing cookies alone will not fix that; set YOUTUBE_PROXY_ALT (e.g. a local Cloudflare WARP) in /opt/vaporzr/.env.`;
}

/**
 * Error fragments that indicate a transient YouTube-side hiccup (degraded
 * player response, soft throttle, momentary 403) rather than a bad input.
 * These are worth retrying — the same request typically succeeds seconds later.
 */
const TRANSIENT_YTDLP_ERRORS = [
  'Requested format is not available',
  'HTTP Error 403',
  'HTTP Error 429',
  'HTTP Error 5',
  'Unable to download',
  'Failed to extract',
  'ETIMEDOUT',
  // NOTE: 'Sign in to confirm you're not a bot' is deliberately NOT here — it is
  // an expired-cookie wall that retrying never fixes, and retrying made every
  // start hang for ~45s before failing.
  // YouTube occasionally serves a degraded player response ("The page needs
  // to be reloaded") — the same request typically succeeds on a retry.
  'page needs to be reloaded',
];

/**
 * Whether a failed yt-dlp attempt is worth repeating.
 *
 * On a ROTATING route (`rotating`), a wall usually means the exit IP is
 * flagged rather than the cookies being dead — another attempt lands on a
 * different exit and normally succeeds. A FIXED route — the direct connection,
 * a local WARP proxy — keeps its address across attempts, so retrying a wall
 * there cannot help; the attempt falls through to the next tier instead.
 */
export function shouldRetryYtDlp(
  msg: string,
  opts: { attempt: number; maxAttempts: number; hasProxy: boolean; rotating?: boolean },
): boolean {
  if (opts.attempt >= opts.maxAttempts) return false;
  if (TRANSIENT_YTDLP_ERRORS.some((t) => msg.includes(t))) return true;
  if (!opts.hasProxy) return false;
  // A wall is usually a dirty exit from the rotating pool — another go picks a
  // different IP and normally succeeds. Fixed exits get no wall retry.
  if (isBotWall(msg)) return opts.rotating ?? true;
  // A proxy-side failure gets ONE retry (the next exit may be healthy) before
  // falling back to a direct connection, so a genuinely dead proxy fails fast
  // instead of burning the request timeout.
  if (isProxyError(msg)) return opts.attempt === 0;
  return false;
}

/** Delay that rejects immediately when a parallel route wins/cancels. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(new YoutubeAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new YoutubeAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * How long the first route gets a head start before the next route is launched.
 * Direct + free hops normally answer within a few seconds; a walled route used
 * to burn 8-12s sequentially before the next hop was even tried, which made a
 * pasted YouTube link take 35-90s when the first two routes were flagged.
 */
const ROUTE_HEDGE_MS = 1200;
/** Prefer the last route that actually worked for this long before re-trying
 *  the whole chain from direct. Cuts repeat resolves from ~10-35s to a single
 *  successful attempt, while still letting direct reclaim the chain later. */
const ROUTE_MEMORY_TTL_MS = 10 * 60_000;
let lastWorkingRoute: { proxy: string; at: number } | null = null;

/** Forget the last working route (tests / config reloads). */
export function resetYoutubeRouteMemory(): void {
  lastWorkingRoute = null;
}

/** Run yt-dlp with retries. `route` pins the network path so the health canary
 *  can attribute a failure correctly: `''` = a direct connection only; a proxy
 *  URL = that hop only (no fallback, no direct — otherwise a dead hop would be
 *  masked by a route that happens to work). Undefined = the normal chain:
 *  direct and every configured proxy hop are hedged (staggered starts), with
 *  the first success winning and the rest cancelled. The last route that
 *  worked gets a 10-minute head start. */
async function runYtDlp(
  args: string[],
  retries = 2,
  route?: string,
  timeoutMs = 20_000,
  withCookies = true,
): Promise<string> {
  const attemptOn = async (
    proxy: string,
    tries: number,
    rotating = false,
    signal?: AbortSignal,
  ): Promise<{ raw: string; proxy: string }> => {
    let curProxy = proxy;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= tries; attempt++) {
      if (signal?.aborted) throw new YoutubeAbortError();
      try {
        // On a rotating residential fallback retry, drop the cookie jar so a
        // flagged/invalidated session cookie doesn't poison the clean exit IP.
        const raw = await ytDlpRunner(args, curProxy, rotating && attempt > 0, timeoutMs, withCookies, signal);
        return { raw, proxy: curProxy };
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || isAbortError(err)) throw new YoutubeAbortError();
        const msg = err instanceof Error ? err.message : String(err);
        if (!shouldRetryYtDlp(msg, { attempt, maxAttempts: tries, hasProxy: !!curProxy, rotating })) break;
        if (rotating && isBotWall(msg)) {
          // Rotate a private copy; only the winning route updates the shared
          // config (hedged attempts must not race each other's session).
          const rotated = rotateFallbackProxyValue(curProxy);
          if (rotated) curProxy = rotated;
        }
        await abortableDelay(700 * (attempt + 1), signal);
      }
    }
    throw lastErr;
  };

  // A rotating residential pool needs a couple more goes to find a clean exit.
  const proxyTries = Math.max(retries, 3);

  if (route !== undefined) {
    const result = await attemptOn(route, retries, route === config.youtubeProxyFallback);
    lastWorkingRoute = { proxy: result.proxy, at: Date.now() };
    return result.raw;
  }

  interface RouteLane {
    proxy: string;
    /** Canonical order (direct=0, hops follow) used to pick the final error. */
    order: number;
    tries: number;
    rotating: boolean;
  }
  const lanes: RouteLane[] = [
    { proxy: '', order: 0, tries: retries, rotating: false },
    ...youtubeProxyHops().map((hop, i) => {
      const rotating = hop === config.youtubeProxyFallback;
      return {
        proxy: hop,
        order: i + 1,
        tries: rotating ? proxyTries : 1,
        rotating,
      };
    }),
  ];

  // Try the route that most recently worked first. The others still launch
  // shortly after, so if that route has gone bad the chain recovers in ~1s
  // instead of waiting for its full timeout/retry cycle.
  const recent = lastWorkingRoute && Date.now() - lastWorkingRoute.at < ROUTE_MEMORY_TTL_MS ? lastWorkingRoute : null;
  const preferredIndex = recent ? lanes.findIndex((l) => l.proxy === recent.proxy) : -1;
  const ordered =
    preferredIndex > 0 ? [lanes[preferredIndex]!, ...lanes.filter((_, i) => i !== preferredIndex)] : lanes;

  return await new Promise<string>((resolve, reject) => {
    let finished = false;
    let remaining = ordered.length;
    const controllers = new Set<AbortController>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const errors = new Map<number, unknown>();

    const clearTimers = (): void => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };

    const startLane = (lane: RouteLane): void => {
      if (finished) return;
      const controller = new AbortController();
      controllers.add(controller);
      void attemptOn(lane.proxy, lane.tries, lane.rotating, controller.signal)
        .then((result) => {
          if (finished) return;
          finished = true;
          clearTimers();
          for (const c of controllers) {
            if (c !== controller) c.abort();
          }
          // The stream URL is IP-bound to the exit that minted it; make sure
          // later stream fetches use the exact fallback session that won.
          if (lane.rotating && result.proxy) config.youtubeProxyFallback = result.proxy;
          lastWorkingRoute = { proxy: result.proxy, at: Date.now() };
          resolve(result.raw);
        })
        .catch((err: unknown) => {
          controllers.delete(controller);
          if (finished || isAbortError(err)) return;
          errors.set(lane.order, err);
          remaining--;
          if (remaining === 0) {
            finished = true;
            clearTimers();
            reject(pickFinalYoutubeError(errors) ?? err);
          }
        });
    };

    ordered.forEach((lane, slot) => {
      if (slot === 0) {
        startLane(lane);
        return;
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        startLane(lane);
      }, slot * ROUTE_HEDGE_MS);
      timers.add(timer);
    });
  });
}

/**
 * YouTube health canary. Resolves a known video through the real path (cookies,
 * JS runtime, PO-token provider) so failures — expired cookies, a dead solver, a
 * broken proxy — are caught by a probe instead of the next song.
 */
export type YoutubeHealth = 'ok' | 'auth' | 'blocked' | 'proxy' | 'exhausted' | 'bridge' | 'down' | 'unknown';

/** How a configured proxy hop is named in alerts, by position in the chain. */
export type YoutubeHopName = 'primary' | 'alt' | 'fallback';

/** Extra findings from the last probe, for alert wording. */
export interface YoutubeHealthContext {
  /** A configured hop that refused connections during the last probe — the
   *  actionable part of a `bridge` status, and a useful note on the others. */
  unreachableHop?: YoutubeHopName;
  /** The hop that resolved when direct did not (the canary is degraded onto
   *  it). Absent when direct succeeded or nothing worked. */
  carryingHop?: YoutubeHopName;
}

const CANARY_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
let ytHealth: YoutubeHealth = 'unknown';
let ytHealthAt = 0;
let ytHealthContext: YoutubeHealthContext = {};
/** Alert bookkeeping for the confirmation rule in decidePublish(). */
let ytAlert: YoutubeAlertState = { published: 'unknown', pending: null, pendingCount: 0 };
let ytHealthListener: ((status: YoutubeHealth, context: YoutubeHealthContext) => void) | null = null;

export function youtubeHealth(): { status: YoutubeHealth; checkedAt: number } {
  return { status: ytHealth, checkedAt: ytHealthAt };
}

/** Register a callback fired only when the status actually changes. */
export function setYoutubeHealthListener(
  cb: ((status: YoutubeHealth, context: YoutubeHealthContext) => void) | null,
): void {
  ytHealthListener = cb;
}

let ytDlpVersionValue = 'unknown';

/** yt-dlp version reported by `--version`, or 'unknown' until probed. */
export function ytDlpVersion(): string {
  return ytDlpVersionValue;
}

/**
 * Probe `yt-dlp --version` once at boot so /health shows exactly which
 * extractor build is running. YouTube breaks when yt-dlp goes stale, and
 * "unknown" here is the first thing to check when resolves start failing.
 */
export function probeYtDlpVersion(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      execFile(config.ytDlpPath, ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        // A missing binary and a killed timeout both land here.
        ytDlpVersionValue = err ? 'unknown' : String(stdout).trim().split('\n')[0] || 'unknown';
        done();
      });
    } catch {
      ytDlpVersionValue = 'unknown';
      done();
    }
  });
}

/** Alert bookkeeping: what was last announced, plus a failure awaiting confirmation. */
export interface YoutubeAlertState {
  published: YoutubeHealth;
  pending: YoutubeHealth | null;
  /** How many consecutive probes have reported `pending`. */
  pendingCount?: number;
}

/**
 * Decides whether a probe result should be announced to the alert listener.
 *
 * One bad probe is common — a rotating residential exit is occasionally flagged
 * and walls are sometimes momentary — so announcing every blip paged someone
 * about a "proxy failure" that had already cleared. A failure is therefore
 * announced only once a second probe agrees; an ongoing failure is not repeated;
 * and the recovery is announced only if a failure was announced first.
 */
export function decidePublish(
  status: YoutubeHealth,
  state: YoutubeAlertState,
): { publish: YoutubeHealth | null; state: YoutubeAlertState } {
  if (status === 'ok') {
    const publish = state.published !== 'ok' && state.published !== 'unknown' ? 'ok' : null;
    return { publish, state: { published: 'ok', pending: null, pendingCount: 0 } };
  }
  // This exact failure is already being announced — stay quiet.
  if (state.published === status) {
    return { publish: null, state: { ...state, pending: null, pendingCount: 0 } };
  }
  // How many consecutive probes a status needs before it is announced.
  //
  // 'proxy' is the one that fires on a transient: every hop can be perfectly
  // reachable while one resolve happens to fail — and it now pages when the
  // METERED fallback is carrying playback, so a blip there must not be
  // reported as "balance is being spent" until it holds. It therefore takes a
  // third consecutive sighting (three 15-minute probes, so 45 minutes) before
  // anyone is paged. Every other status is specific enough at two.
  const needed = status === 'proxy' ? 3 : 2;
  const count = state.pending === status ? (state.pendingCount ?? 1) + 1 : 1;
  // Seen fewer times than required: wait for the next probe to confirm it.
  if (count < needed) {
    return { publish: null, state: { ...state, pending: status, pendingCount: count } };
  }
  // Confirmed: announce it.
  return { publish: status, state: { published: status, pending: null, pendingCount: 0 } };
}

/** Names a hop by its position in the chain (by URL identity, since that is
 *  what the fetchers route on). */
function hopName(hop: string): YoutubeHopName {
  if (hop === config.youtubeProxy) return 'primary';
  if (hop === config.youtubeProxyAlt) return 'alt';
  return 'fallback';
}

/** Per-route outcomes of a canary probe, in trial order. */
export interface YoutubeProbeResults {
  /** 'ok' or the error text of the direct attempt. 'ok' means the route both
   *  resolved a media URL AND served its first bytes. */
  direct: string;
  /** Each hop examined after direct failed: 'ok', 'unreachable' (the endpoint
   *  refused connections, checked before yt-dlp), or the error text. */
  hops: { name: YoutubeHopName; result: string }[];
}

/**
 * Classify a canary probe into a health status. Pure, so the whole matrix —
 * including the cases that used to be misread (a flagged IP vs. expired
 * cookies vs. a dead hop vs. an empty balance) — is unit-tested without a
 * network. Trial order: direct → primary → alt (WARP) → fallback (metered).
 */
export function classifyYoutubeProbe(r: YoutubeProbeResults): YoutubeHealth {
  if (r.direct === 'ok') return 'ok';
  // No hops configured: the old reading stands — a wall means the host IP is
  // blocked, anything else is a genuine outage. A refusal AFTER a successful
  // resolve is the exception: the gate let us through, so the session (cookies /
  // PO token) is what YouTube refused, not the address.
  if (r.hops.length === 0) {
    if (isStreamRefused(r.direct)) return 'auth';
    return isBotWall(r.direct) ? 'blocked' : 'down';
  }
  const last = r.hops[r.hops.length - 1];
  if (last.result === 'ok') {
    // Playback works. Through a free hop that is the intended degradation
    // (silent); through the metered fallback it means both free routes are
    // refusing us and the balance is being spent — worth an alert.
    return last.name === 'fallback' ? 'proxy' : 'ok';
  }
  // Nothing got through: pick the most actionable cause. An empty balance is
  // checked first — it is specific, it stops playback entirely, and it must
  // not be misread as a wall (which is what sent us chasing the wrong cause
  // when the balance ran out).
  if (r.hops.some((h) => isProxyExhausted(h.result))) return 'exhausted';
  // A hop that refuses connections is a fact yt-dlp cannot see; it is reported
  // before the softer interpretations below.
  if (r.hops.some((h) => h.result === 'unreachable')) return 'bridge';
  // Every route RESOLVED but none would serve bytes: the media is unauthorized
  // for this session, which is the cookies/PO-token diagnosis (`auth`), not a
  // wall and not an outage.
  if (isStreamRefused(r.direct) || r.hops.some((h) => isStreamRefused(h.result))) return 'auth';
  if (isBotWall(r.direct) || r.hops.some((h) => isBotWall(h.result))) return 'auth';
  if (r.hops.some((h) => isProxyError(h.result))) return 'proxy';
  return 'down';
}

/** Browser-like UA: googlevideo rejects plain client UAs. Mirrors the one the
 *  playback path uses, so a passing canary really is representative. */
const PROBE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/** Cached undici ProxyAgents for the canary's byte fetch, keyed by hop URL. */
const probeAgents = new Map<string, unknown>();

/** fetch() through one hop ('' = the direct connection), reusing an agent. */
async function probeFetch(url: string, proxy: string, init: RequestInit): Promise<Response> {
  if (!proxy) return (await fetch(url, init)) as unknown as Response;
  let agent = probeAgents.get(proxy);
  if (!agent) {
    const { ProxyAgent } = await import('undici');
    agent = new ProxyAgent(proxy);
    probeAgents.set(proxy, agent);
  }
  const { fetch: uFetch } = await import('undici');
  return (await uFetch(url, { ...init, dispatcher: agent } as never)) as unknown as Response;
}

/**
 * Pull the first bytes of a resolved media URL so the canary proves what
 * actually matters: that YouTube will serve this session's audio.
 *
 * `Range` is mandatory (googlevideo refuses an open-ended request) and only
 * the status is used, so the body is cancelled immediately — a probe costs at
 * most one 64 KiB range. Returns `'ok'`, `stream refused (HTTP 403)` for an
 * authorization refusal, or a descriptive failure for anything else.
 */
async function probeStreamBytes(url: string, proxy: string): Promise<string> {
  try {
    const res = await probeFetch(url, proxy, {
      headers: { 'User-Agent': PROBE_USER_AGENT, Range: 'bytes=0-65535' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.body) void res.body.cancel().catch(() => {});
    if (res.status === 206 || res.status === 200) return 'ok';
    if (res.status === 401 || res.status === 403) return `${STREAM_REFUSED_PREFIX} (HTTP ${res.status})`;
    return `stream fetch failed (HTTP ${res.status})`;
  } catch (err) {
    return `stream fetch failed (${err instanceof Error ? err.message : String(err)})`;
  }
}

export async function probeYoutube(): Promise<YoutubeHealth> {
  const args = ['--no-playlist', '--get-url', '-f', AUDIO_FORMAT, CANARY_URL];
  const attempt = async (route: string): Promise<string> => {
    try {
      const raw = await runYtDlp(args, 0, route);
      const url = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .reverse()
        .find((l) => l.startsWith('https://'));
      if (!url) return 'no stream URL in yt-dlp output';
      // Resolution alone is not proof of playback: fetch the first bytes too,
      // through the SAME route (googlevideo signs a URL against the exit IP
      // that minted it, so a different route would 403 for the wrong reason).
      return await probeStreamBytes(url, route);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  // Every route is probed ON ITS OWN — no fallback inside a probe — so a
  // failure is attributed to the route that actually broke instead of being
  // masked by a route that happens to work. Direct goes first (it is tier 1);
  // the proxy hops are only reached when it fails. An endpoint that refuses
  // connections is recorded as `unreachable` before yt-dlp runs: yt-dlp
  // reports that case the same way as a flagged exit, so the canary cannot
  // see it from the error alone, and the check is instant and costs no quota.
  const results: YoutubeProbeResults = { direct: await attempt(''), hops: [] };
  if (results.direct !== 'ok') {
    for (const hop of youtubeProxyHops()) {
      if (!(await proxyReachable(hop))) {
        results.hops.push({ name: hopName(hop), result: 'unreachable' });
        continue;
      }
      const result = await attempt(hop);
      results.hops.push({ name: hopName(hop), result });
      if (result === 'ok') break;
    }
  }
  const status = classifyYoutubeProbe(results);
  ytHealthContext = {
    unreachableHop: results.hops.find((h) => h.result === 'unreachable')?.name,
    carryingHop: results.direct !== 'ok' ? results.hops.find((h) => h.result === 'ok')?.name : undefined,
  };

  ytHealth = status;
  ytHealthAt = Date.now();
  const decided = decidePublish(status, ytAlert);
  ytAlert = decided.state;
  if (decided.publish && ytHealthListener) {
    try {
      ytHealthListener(decided.publish, ytHealthContext);
    } catch {
      /* listener errors must not break the probe */
    }
  }
  return status;
}

/** Resolve a YouTube video (id or URL) into a queuable track with a live stream URL. */
export async function resolveYoutubeVideo(input: string): Promise<ResolvedVideo> {
  const id = extractYoutubeId(input) ?? (input.trim().match(/^[A-Za-z0-9_-]{6,}$/) ? input.trim() : null);
  if (!id) throw new YoutubeError('Could not parse that YouTube link.');

  const url = `https://www.youtube.com/watch?v=${id}`;
  // Tab-delimited so titles/channels containing '|' don't shift fields.
  const META_SEP = '\t';
  const raw = await runYtDlp([
    '--no-playlist',
    '--no-warnings',
    '-f',
    AUDIO_FORMAT,
    '--get-url',
    '--print',
    `%(id)s${META_SEP}%(title)s${META_SEP}%(duration)s${META_SEP}%(thumbnail)s${META_SEP}%(channel)s`,
    url,
  ]);

  const lines = raw.trim().split(/\r?\n/);
  const metaLine = lines.find((l) => l.includes(META_SEP));
  const streamUrl = lines.find((l) => l.startsWith('https://'));
  if (!metaLine || !streamUrl) throw new YoutubeError('Could not extract a playable stream.');

  const [vid, title, duration, thumbnail, channel] = metaLine.split(META_SEP);
  return {
    videoId: vid,
    uri: `youtube:video:${vid}`,
    name: title,
    artists: [channel ?? 'YouTube'],
    album: 'YouTube',
    durationMs: (Number(duration) || 0) * 1000,
    image: thumbnail || undefined,
    source: 'youtube',
    streamUrl,
    channel: channel ?? 'YouTube',
    thumbnail: thumbnail || undefined,
  };
}

/** True for any http(s) URL that isn't claimed by a more specific resolver.
 *  yt-dlp's `generic` extractor (and its site-specific ones) can pull a
 *  playable audio stream out of a huge range of pages — podcast RSS feeds and
 *  episode pages, Bandcamp/Deezer/Tidal/Mixcloud, Vimeo, Twitch, TikTok,
 *  direct movie/clip pages, etc. — so we treat every remaining URL as a
 *  candidate and let yt-dlp decide whether it can actually extract audio. */
const DEDICATED_RESOLVER_HOSTS = [
  'youtube.com',
  'youtu.be',
  'spotify.com',
  'suno.com',
  'suno.ai',
  'music.apple.com',
  'soundcloud.com',
];

/** True when the URL's host is (or is a subdomain of) a dedicated resolver.
 *  Parsing the hostname instead of regex-matching the whole string avoids
 *  substring collisions like `youtube.com.evil.example`. */
function hasDedicatedResolver(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return DEDICATED_RESOLVER_HOSTS.some((d) => host === d || host.endsWith('.' + d));
}

export function isGenericMediaUrl(input: string): boolean {
  const t = input.trim();
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  // Hosts with their own resolvers are handled earlier in resolvePlayInput;
  // don't steal them here, and don't claim Spotify URLs for yt-dlp.
  if (hasDedicatedResolver(u.hostname)) return false;
  return true;
}

/** Refuse a URL whose host — or every DNS answer — is a machine only the bot
 *  can reach. yt-dlp does its own networking, so the safeFetch connector cannot
 *  protect this path; this is the pre-flight check. DNS rebinding is still
 *  theoretically possible because yt-dlp resolves again, but the obvious
 *  localhost/LAN/metadata probes are stopped here. */
async function assertPublicMediaUrl(raw: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new YoutubeError('That is not a valid link.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new YoutubeError('Only http(s) links can be played.');
  }
  if (isBlockedFetchHost(u.hostname)) {
    throw new YoutubeError('That link points at a private address and was refused.');
  }
  try {
    const records = await dns.promises.lookup(u.hostname, { all: true });
    if (records.length > 0 && records.every((r) => isBlockedFetchHost(r.address))) {
      throw new YoutubeError('That link resolves to a private address and was refused.');
    }
  } catch (err) {
    if (err instanceof YoutubeError) throw err;
    // DNS failure: let yt-dlp report its own error rather than masking it.
  }
}

/** Resolve any yt-dlp-supported URL (Bandcamp, Deezer, Tidal, Mixcloud, …)
 *  into a single queuable track with a live stream URL. */
export async function resolveGenericMediaUrl(input: string): Promise<ResolvedVideo> {
  const url = input.trim();
  await assertPublicMediaUrl(url);
  const META_SEP = '\t';
  const raw = await runYtDlp(
    [
      '--playlist-items',
      '1',
      '--no-warnings',
      '-f',
      AUDIO_FORMAT,
      '--get-url',
      '--print',
      `%(id)s${META_SEP}%(title)s${META_SEP}%(duration)s${META_SEP}%(thumbnail)s${META_SEP}%(uploader)s`,
      url,
    ],
    2,
    undefined,
    60_000,
    false, // never send the YouTube cookie jar to an arbitrary site
  );
  const lines = raw.trim().split(/\r?\n/);
  const metaLine = lines.find((l) => l.includes(META_SEP));
  const streamUrl = lines.find((l) => /^https?:\/\//.test(l));
  if (!metaLine || !streamUrl) throw new YoutubeError('Could not extract a playable stream from that link.');
  const [id, title, duration, thumbnail, uploader] = metaLine.split(META_SEP);
  const durationMs = (Number(duration) || 0) * 1000;
  const capMs = config.genericMediaMaxMinutes > 0 ? config.genericMediaMaxMinutes * 60_000 : 0;
  if (capMs > 0 && durationMs > capMs) {
    throw new YoutubeError(
      `That link is ${Math.round(durationMs / 60_000)} minutes long; the current cap for generic links is ` +
        `${config.genericMediaMaxMinutes} minutes. Try a shorter clip or raise GENERIC_MEDIA_MAX_MINUTES.`,
    );
  }
  const genericArtist = uploader && uploader !== 'NA' && uploader !== 'N/A' ? uploader : 'Web';
  // Last-resort artwork: MusicBrainz/Cover Art when the extractor gave none.
  const cover =
    thumbnail || (await lookupCoverArt(title || '', genericArtist === 'Web' ? '' : genericArtist).catch(() => null));
  return {
    videoId: id,
    uri: `direct:${url}`,
    name: title || 'Unknown',
    artists: [genericArtist],
    album: '',
    durationMs,
    image: cover || undefined,
    source: 'direct',
    streamUrl,
    channel: uploader || 'Web',
    thumbnail: cover || undefined,
  };
}

const SEARCH_URL = 'https://www.googleapis.com/youtube/v3/search';
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

/** ISO-8601 duration ("PT3M23S") → seconds. */
export function parseIsoDuration(iso: string): number {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? '');
  if (!m) return 0;
  const [, d, h, mi, s] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Number(s ?? 0);
}

/**
 * Metadata-only search through the Data API v3.
 *
 * YouTube gates its search PAGE by IP reputation — a datacenter address (the
 * bot's own VPS, or a datacenter proxy) gets "Sign in to confirm you're not a
 * bot" while direct video fetches keep working. This endpoint is KEYED, so the
 * IP is irrelevant: it is how to search when the page is walled. The free quota
 * is 10,000 units/day and this costs ~101 (search.list 100 + videos.list 1)
 * ⇒ ~99 searches/day at no cost. `videos.list` supplies the durations the
 * length guards need.
 */
export async function apiFlatSearch(query: string, limit = 5): Promise<FlatHit[]> {
  const key = config.youtubeApiKey;
  if (!key) return [];
  const sRes = await fetch(
    `${SEARCH_URL}?part=snippet&type=video&maxResults=${limit}&q=${encodeURIComponent(query)}&key=${key}`,
    { signal: AbortSignal.timeout(8000) },
  );
  if (!sRes.ok) throw new Error(`search.list HTTP ${sRes.status}`);
  const sJson = (await sRes.json()) as { items?: SearchItem[] };
  const items = sJson.items ?? [];
  const ids = items.map((i) => i.id?.videoId).filter((v): v is string => !!v);
  if (ids.length === 0) return [];

  const meta = new Map<string, { title: string; channel: string; durationSec: number }>();
  try {
    const vRes = await fetch(`${VIDEOS_URL}?part=contentDetails,snippet&id=${ids.join(',')}&key=${key}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (vRes.ok) {
      const vJson = (await vRes.json()) as {
        items?: Array<{
          id?: string;
          snippet?: { title?: string; channelTitle?: string };
          contentDetails?: { duration?: string };
        }>;
      };
      for (const it of vJson.items ?? []) {
        if (!it.id) continue;
        meta.set(it.id, {
          title: it.snippet?.title ?? '',
          channel: it.snippet?.channelTitle ?? 'YouTube',
          durationSec: parseIsoDuration(it.contentDetails?.duration ?? ''),
        });
      }
    }
  } catch {
    // Durations are a nice-to-have; the snippet data below still works without.
  }

  // Keep the API's relevance order — rank feeds scoreHit().
  return ids.map((id, i) => {
    const m = meta.get(id);
    const snip = items[i]?.snippet;
    return {
      videoId: id,
      title: m?.title || snip?.title || '',
      channel: m?.channel || snip?.channelTitle || 'YouTube',
      durationSec: m?.durationSec ?? 0,
    };
  });
}

/**
 * Resolve a YouTube playlist into lightweight tracks (id + title). Extremely
 * long playlists are handled by asking yt-dlp for flat metadata only, then
 * each video's stream URL is resolved lazily when it comes up in playback.
 */
export async function resolveYoutubePlaylist(input: string): Promise<ResolvedVideo[]> {
  const playlistId = extractYoutubePlaylistId(input);
  if (!playlistId) throw new YoutubeError('Could not parse that YouTube playlist link.');

  const SEP = '\t';
  const raw = await runYtDlp([
    '--flat-playlist',
    '--no-warnings',
    '--print',
    `%(id)s${SEP}%(title)s${SEP}%(channel)s`,
    `https://www.youtube.com/playlist?list=${playlistId}`,
  ]);

  const lines = raw
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.includes(SEP));
  if (lines.length === 0) throw new YoutubeError('That playlist appears to be empty or unavailable.');

  const tracks: ResolvedVideo[] = [];
  for (const line of lines) {
    const [vid, title, channel] = line.split(SEP);
    if (!vid || !title) continue;
    tracks.push({
      videoId: vid,
      uri: `youtube:video:${vid}`,
      name: title,
      artists: [channel || 'YouTube'],
      album: 'YouTube',
      durationMs: 0,
      source: 'youtube',
      streamUrl: '',
      channel: channel || 'YouTube',
    });
  }
  return tracks;
}

/**
 * Words that usually mark unofficial variants (remixes, lives, covers…).
 * They DEPRIORITIZE a candidate — never disqualify — unless the query itself
 * asks for one ("kids with guns remix" keeps remixes in contention).
 */
const VARIANT_RE =
  /\b(remix|bootleg|live|cover|karaoke|acoustic|instrumental|nightcore|mashup|sped\s*up|slowed|reverb|version|tribute|minor\s*key|fan\s*made|8d\s*audio|bass\s*boosted|unplugged|concert|festival|tiny\s*desk|kexp|radio\s*1|on\s*the\s*radio|bbc)\b/i;

/** Live-performance markers — the strongest signal that a hit is not the studio
 *  release a plain "play <song>" is after. */
const LIVE_RE = /\b(live|unplugged|concert|festival|tiny\s*desk|kexp|radio\s*1|on\s*the\s*radio|bbc)\b/i;

/** Edition/quality noise that must not affect whether a title is the song. */
const TITLE_NOISE = new Set([
  'version',
  'single',
  'audio',
  'hq',
  'hd',
  'official',
  'video',
  'lyric',
  'lyrics',
  'the',
  'a',
  'an',
  'feat',
  'ft',
  'featuring',
  'remaster',
  'remastered',
  'edit',
  'mix',
  'original',
  'album',
  'radio',
  'extended',
  'mv',
  'topic',
  'visualizer',
  'visualiser',
]);

/** The song-name words that actually matter, edition noise removed. */
function significantTokens(s: string): string[] {
  return normText(s)
    .split(' ')
    .filter((w) => w.length > 1 && !TITLE_NOISE.has(w));
}

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Like normText, but KEEPS the words inside ()/[] — only the bracket characters
 * are dropped.
 *
 * normText deliberately discards parenthesised content because that is where
 * edition noise lives ("(Official Video)", "[Audio HQ]"), and dropping it lets
 * "Song (Official Video)" compare equal to "Song". But a canonical release also
 * often names the *artist* there — "Song (Artist Remix)", "Song (Artist & Other
 * Remix)" — and discarding it made that artist invisible to the artist-reward
 * check, so the real track lost the +2/+4 it should have earned and could sink
 * below the accept floor, leaving only the no-clean-match fallback to pick it.
 *
 * Used for artist presence only: `normTextKeepingParens(t) ⊇ normText(t)` as a
 * token set, so switching an artist check to it can only ADD matches, never
 * remove them.
 */
function normTextKeepingParens(s: string): string {
  return s
    .toLowerCase()
    .replace(/[()[\]{}]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface YoutubeSearchOptions {
  /** Canonical track title (used instead of the raw query for token matching). */
  name?: string;
  /** Artist names — presence in channel/title is rewarded strongly. */
  artists?: string[];
  /** Expected length; near-exact durations get a bonus, way-off ones a penalty. */
  durationMs?: number;
  /** How long the accuracy path may spend extracting candidates before falling
   *  back to the fused fast-path result. Defaults to RESOLVE_BUDGET_MS, which is
   *  sized for a resolve a listener is WAITING on. A background preload has
   *  nobody waiting, so it can afford to check more candidates and pick better. */
  patienceMs?: number;
}

interface FlatHit {
  videoId: string;
  title: string;
  channel: string;
  durationSec: number;
}

/**
 * Search results are IP-independent metadata — no stream URLs — so unlike a
 * resolve() output (whose googlevideo URL is bound to the proxy exit that minted
 * it) they are safe to cache across exits. Caching matters because the Data API
 * spends ~101 of its 10,000 daily units per search (≈99 searches/day): re-adding
 * the same tracks, or a retried bulk, would otherwise burn the day's budget.
 */
const SEARCH_CACHE_TTL = 6 * 60 * 60 * 1000;
const SEARCH_CACHE_MAX = 400;
const searchCache = new Map<string, { at: number; hits: FlatHit[] }>();

function searchCacheKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Fast metadata-only YouTube search (no per-video extraction). Prefers the
 *  keyed Data API — which ignores the search-page IP gate — and falls back to
 *  the yt-dlp scrape when no key is set or the API call fails. Results are
 *  cached (see above); only non-empty results are stored, so a transient
 *  failure is never remembered. */
export async function flatSearch(query: string): Promise<FlatHit[]> {
  const key = searchCacheKey(query);
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) return cached.hits;
  const hits = await flatSearchUncached(query);
  if (hits.length > 0) {
    searchCache.set(key, { at: Date.now(), hits });
    if (searchCache.size > SEARCH_CACHE_MAX) {
      const oldest = [...searchCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) searchCache.delete(oldest[0]);
    }
  }
  return hits;
}

async function flatSearchUncached(query: string): Promise<FlatHit[]> {
  if (config.youtubeApiKey) {
    try {
      const hits = await apiFlatSearch(query);
      if (hits.length > 0) return hits;
    } catch (err) {
      console.warn(
        `[youtube] API search failed (${err instanceof Error ? err.message : err}) — falling back to yt-dlp search`,
      );
    }
  }
  return ytDlpFlatSearch(query);
}

/**
 * Metadata-only search through yt-dlp itself (no stream extraction). This is
 * the fallback that keeps search working when the Data API key is dead: a
 * project with billing disabled answers 429 to every call, and before this the
 * panel's type-ahead simply returned nothing.
 */
async function ytDlpFlatSearch(query: string): Promise<FlatHit[]> {
  const SEP = '\t';
  const raw = await runYtDlp([
    '--no-playlist',
    '--no-warnings',
    '--flat-playlist',
    '--print',
    `%(id)s${SEP}%(title)s${SEP}%(channel)s${SEP}%(duration)s`,
    `ytsearch5:${query}`,
  ]);
  const hits: FlatHit[] = [];
  for (const line of raw.trim().split(/\r?\n/)) {
    const [id, title = '', channel = '', dur = ''] = line.split(SEP);
    if (!id || !/^[A-Za-z0-9_-]{6,}$/.test(id)) continue;
    hits.push({ videoId: id, title, channel, durationSec: Number(dur) || 0 });
  }
  return hits;
}

export function scoreHit(hit: FlatHit, rank: number, query: string, opts: YoutubeSearchOptions): number {
  const t = normText(hit.title);
  // Artist presence is also checked against the parens-preserving form: a
  // canonical release often credits the artist inside "(…)" (see
  // normTextKeepingParens), and dropping that content hid the artist from this
  // reward so the real track scored as if the artist were absent.
  const tAll = normTextKeepingParens(hit.title);
  const ch = normText(hit.channel ?? '');
  let score = 10 - rank; // earlier results win ties

  const nameTokens = normText(opts.name ?? query)
    .split(' ')
    .filter((w) => w.length > 1);
  let missing = 0;
  for (const w of nameTokens) {
    if (t.includes(w)) score += 2;
    else {
      score -= 4;
      missing++;
    }
  }
  // Over half the title words absent = this is almost certainly the wrong song.
  if (nameTokens.length > 0 && missing > nameTokens.length / 2) score -= 10;

  for (const artist of opts.artists ?? []) {
    const na = normText(artist);
    if (!na) continue;
    // "Artist - Topic" channels are YouTube's auto-generated official audio.
    if (ch === `${na} topic` || (ch.endsWith(' topic') && ch.includes(na))) score += 6;
    else if (ch.includes(na)) score += 4;
    else if (tAll.includes(na)) score += 2;
    else score -= 1;
  }

  // A live/remix/cover cut is almost never what "play <song>" means, so sink it.
  // Live cuts are the worst offenders — a plain song search surfaces them above
  // the studio release — so they take an extra hit.
  if (!VARIANT_RE.test(query) && !VARIANT_RE.test(opts.name ?? '')) {
    if (VARIANT_RE.test(hit.title)) score -= 8;
    if (LIVE_RE.test(hit.title)) score -= 8;
  }

  // Prefer the clean song over theatrical music videos, which carry long
  // intros/interludes/outros. "Artist - Topic" uploads are already boosted
  // above; here we penalise video cuts and nudge up audio/lyric uploads.
  const raw = hit.title.toLowerCase();
  if (/\b(official\s+)?(music\s+video|video\s+clip|videoclip|m\/v|mv|pv)\b/.test(raw)) score -= 8;
  else if (/\bofficial\s+video\b/.test(raw)) score -= 5;
  if (/\b(audio|topic|lyric|visuali[sz]er)\b/.test(raw)) score += 3;

  const wantMs = opts.durationMs ?? 0;
  if (wantMs > 0 && hit.durationSec > 0) {
    const d = Math.abs(hit.durationSec * 1000 - wantMs);
    if (d < 2000) score += 4;
    else if (d < 8000) score += 2;
    else if (d > 45000) score -= 6;
    else if (d > 15000) score -= 2;
  }

  // A video that is plainly something else (esports clip, podcast, vlog…) can
  // win on a partial word match — "liquid game" scored a Team Liquid highlight
  // reel over the actual song. Sink it below anything musical.
  if (NON_MUSIC_RE.test(raw) && !MUSIC_HINT_RE.test(raw)) score -= 40;

  return score;
}

/**
 * Quick "is this obviously NOT the song we asked for" check for the speed
 * fallback. Three independent reject reasons:
 *  1. Phrase check — when we have a canonical name, the full name (punctuation-
 *     insensitive) must appear in the title. A same-artist lookalike with a
 *     different song name ("Untitled Forever" when we asked for "Fix It") is
 *     rejected even though the artist matches. (Skipped for raw search queries,
 *     which often have extra words that legitimately won't all be in the title.)
 *  2. Length cap — an egregiously longer cut (album-length mix vs a single) is
 *     a miss even when the name matches.
 *  3. Score floor — the accuracy-path score must clear a bar (wrong artist,
 *     missing most words, variant).
 * Better to skip the track than play an obvious mismatch just because it
 * resolved fast.
 */
export function isClearlyWrongMatch(video: ResolvedVideo, query: string, opts: YoutubeSearchOptions): boolean {
  return looksWrong(video.name, video.durationMs ?? 0, video.channel ?? video.artists?.[0] ?? 'YouTube', query, opts);
}

/** The hard, safe-to-enforce checks: a video that isn't music at all, or is a
 *  wildly different length. These never reject the real song. */
export function looksUnplayable(name: string, durationMs: number, opts: YoutubeSearchOptions): boolean {
  const rawTitle = (name ?? '').toLowerCase();
  if (NON_MUSIC_RE.test(rawTitle) && !MUSIC_HINT_RE.test(rawTitle)) return true;
  const wantMs = opts.durationMs ?? 0;
  if (wantMs > 0 && durationMs > 0) {
    if (durationMs > wantMs + 5 * 60_000 && durationMs > wantMs * 2.5) return true;
    // A sub-minute upload is a snippet/preview, not the song.
    if (wantMs > 180_000 && durationMs < 60_000) return true;
    // A MUCH shorter upload (less than half the track) is a preview, a radio
    // edit, or simply the wrong take — playing it makes the song stop well
    // before its real end. Symmetric to the egregiously-long guard above; the
    // margin keeps a legitimately shorter YouTube cut from being rejected.
    if (wantMs > 120_000 && durationMs < wantMs * 0.5 - 30_000) return true;
  }
  return false;
}

/** Shared guard so the scored path can judge a candidate before extracting it. */
export function looksWrong(
  name: string,
  durationMs: number,
  channel: string,
  query: string,
  opts: YoutubeSearchOptions,
): boolean {
  const t = normText(name);
  // 1. Phrase check: the song name's significant words must be present. Word
  //    based (not a substring) and with edition noise removed — otherwise an
  //    upload that words the version differently ("All Night Long (All Night)
  //    [Single Version] [Audio HQ]" vs Spotify's "… - Single Version") gets
  //    rejected even though it is exactly the right song.
  const want = opts.name ? significantTokens(opts.name) : [];
  if (want.length > 0) {
    const have = new Set(t.split(' '));
    const missing = want.filter((w) => !have.has(w));
    if (missing.length > want.length / 2) return true;
  }
  // 2 + 3. Not music at all, or a wildly different length.
  if (looksUnplayable(name, durationMs, opts)) return true;
  // 4. A live/festival cut when the caller did not ask for one. A plain song
  //    search surfaces festival sets above the studio release, and a two-hour
  //    set is never what "play <song>" means. Skipped when the query itself
  //    asks for a live performance, and the caller still falls back to these
  //    when nothing else exists (see the ranked/fallback split).
  const wantsLive = /\b(live|unplugged|concert|festival|dj\s*set|tiny\s*desk|kexp|bbc|radio\s*1)\b/i.test(query);
  if (!wantsLive && LIVE_RE.test(name)) return true;
  // 4. Score floor.
  const hit: FlatHit = {
    videoId: '',
    title: name,
    channel: channel || 'YouTube',
    durationSec: Math.round(durationMs / 1000),
  };
  return scoreHit(hit, 0, query, opts) < FUSED_MIN_ACCEPT_SCORE;
}

/** Floor for accepting the fused fast-path fallback (see isClearlyWrongMatch). */
const FUSED_MIN_ACCEPT_SCORE = 6;

/**
 * Search AND resolve a stream URL. Fetches the top 5 candidates cheaply
 * (metadata only), scores them against the expected title/artists/duration —
 * pushing remixes/lives/covers below the canonical release — then fully
 * extracts the winner. Returns null if nothing matched.
 *
 * Latency strategy: a legacy fused `ytsearch1` extraction (stream URL in one
 * subprocess) races the cheap scored search. When scoring confirms #1 is the
 * best pick — the common case — the fused result is returned with zero extra
 * wall time; otherwise the higher-scored candidate gets extracted instead.
 * Successful results are LRU-cached for 10 minutes.
 */
const resolveCache = new Map<string, { at: number; video: ResolvedVideo }>();
// Stream URLs are bound to the proxy exit that minted them, and a residential
// session rotates (typically well under an hour). A long cache therefore hands
// playback a URL whose IP no longer matches — which is exactly a 403 mid-track.
// Prefetch-to-play gaps are seconds, so a short TTL costs almost nothing.
const RESOLVE_CACHE_TTL = 5 * 60 * 1000;
/** Concurrent resolves for the same track share one subprocess instead of duplicating. */
const inflightResolves = new Map<string, Promise<ResolvedVideo | null>>();
const RESOLVE_CACHE_MAX = 60;
/** Hard cap on the accuracy (scored) resolve path — after this the already-
 *  playable fused fast-path result is used so playback never stalls for tens
 *  of seconds on sequential candidate extraction. */
const RESOLVE_BUDGET_MS = 10_000;

/** Canonical cache key: collapses phrasing differences between callers
 *  ("Bar Breaker" vs "Artist - Bar Breaker" vs case/spacing variants). */
function resolveKey(query: string, opts: YoutubeSearchOptions): string {
  const name = normText(opts.name ?? query);
  const artists = (opts.artists ?? []).map(normText).filter(Boolean).join(' ');
  return `${name}~${artists || normText(query)}`;
}

export async function searchAndResolveYoutube(
  query: string,
  opts: YoutubeSearchOptions = {},
): Promise<ResolvedVideo | null> {
  const key = resolveKey(query, opts);
  const cached = resolveCache.get(key);
  if (cached && Date.now() - cached.at < RESOLVE_CACHE_TTL) {
    return cached.video;
  }
  const running = inflightResolves.get(key);
  if (running) return running;
  const p = doSearchAndResolve(query, opts, key).finally(() => inflightResolves.delete(key));
  inflightResolves.set(key, p);
  return p;
}

async function doSearchAndResolve(
  query: string,
  opts: YoutubeSearchOptions,
  key: string,
): Promise<ResolvedVideo | null> {
  const t0 = Date.now();
  try {
    // Fast path: fused single-call top-result extraction (legacy behavior).
    // Tab-delimited so titles/channels containing '|' don't shift fields.
    const META_SEP = '\t';
    const fusedP = runYtDlp([
      '--no-playlist',
      '--no-warnings',
      '-f',
      AUDIO_FORMAT,
      '--get-url',
      '--print',
      `%(id)s${META_SEP}%(title)s${META_SEP}%(duration)s${META_SEP}%(thumbnail)s${META_SEP}%(channel)s`,
      `ytsearch1:${query}`,
    ]).catch(() => null);
    // Accuracy path: cheap metadata for the top 5.
    const hitsP = flatSearch(query).catch(() => [] as FlatHit[]);

    // Ship the fused result immediately when it's playable and an obvious match
    // — don't wait for the metadata subprocess that (in the common case) only
    // confirms what the #1 search hit already told us. This cuts first-`/play`
    // latency whenever the fused pass wins the race. A poor match falls through
    // to the scored path below, so correctness is preserved.
    const fusedRaw = await fusedP;
    const fusedVideo = parseFused(fusedRaw, META_SEP);
    // If the top hit is a live/remix/cover we didn't ask for, skip the fast path
    // and let the scored path look for the studio release instead.
    const queryWantsVariant = VARIANT_RE.test(query) || VARIANT_RE.test(opts.name ?? '');
    // The fused hit sometimes reports no duration (yt-dlp prints "NA"); when we
    // know how long the song should be, prefer the scored path whose metadata
    // can verify length. A duration-less hit is how a 44s upload of an 8-minute
    // track slipped through as a "fast path" match.
    const fusedUnknownLength = fusedVideo ? fusedVideo.durationMs <= 0 && (opts.durationMs ?? 0) > 0 : false;
    if (
      fusedVideo &&
      !fusedUnknownLength &&
      !isClearlyWrongMatch(fusedVideo, query, opts) &&
      (queryWantsVariant || !VARIANT_RE.test(fusedVideo.name))
    ) {
      console.log(`[youtube] resolved "${fusedVideo.name}" in ${Date.now() - t0}ms (fast path)`);
      resolveCache.set(key, { at: Date.now(), video: fusedVideo });
      if (resolveCache.size > RESOLVE_CACHE_MAX) {
        const oldest = [...resolveCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) resolveCache.delete(oldest[0]);
      }
      return fusedVideo;
    }

    const hits = await hitsP;
    if (hits.length === 0 && !fusedRaw) return null;

    let best = hits[0];
    let bestScore = -Infinity;
    hits.forEach((h, i) => {
      const s = scoreHit(h, i, query, opts);
      if (s > bestScore) {
        bestScore = s;
        best = h;
      }
    });

    // The fused result only reaches here when it was missing OR already judged a
    // poor match (the fast path above returns every good one), so it is not a
    // usable fallback.
    let video: ResolvedVideo | null = null;

    if (!video && hits.length > 0) {
      // Extract in score order and keep going when a candidate is unplayable
      // ("This video is not available", age-gated, region-locked…) — a single
      // dead top pick must not fail the whole search. A hard budget keeps the
      // accuracy path from stalling playback for tens of seconds.
      const byScore = hits.map((h, i) => ({ h, s: scoreHit(h, i, query, opts) })).sort((a, b) => b.s - a.s);
      // Prefer candidates that pass the full guard. If none do, fall back to the
      // best one that is at least real music of roughly the right length —
      // skipping a real song is worse than a slightly imperfect match.
      let ranked = byScore.filter((cand) => {
        const wrong = looksWrong(cand.h.title, cand.h.durationSec * 1000, cand.h.channel, query, opts);
        if (wrong) console.log(`[youtube] skipping poor match "${cand.h.title}" for "${query}"`);
        return !wrong;
      });
      if (ranked.length === 0) {
        const playable = byScore.filter((cand) => !looksUnplayable(cand.h.title, cand.h.durationSec * 1000, opts));
        // Even the fallback should avoid a festival set when a studio cut is
        // available: canonical releases often score BELOW the accept floor
        // because the artist sits in parentheses the tokeniser drops, while a
        // live set names the artist in the title and clears it. Prefer
        // non-live candidates unless the query asked for a live performance.
        const wantsLive = /\b(live|unplugged|concert|festival|dj\s*set|tiny\s*desk|kexp|bbc|radio\s*1)\b/i.test(query);
        const nonLive = wantsLive ? playable : playable.filter((cand) => !LIVE_RE.test(cand.h.title));
        ranked = nonLive.length > 0 ? nonLive : playable;
        if (ranked.length > 0) {
          console.log(`[youtube] no clean match for "${query}" — using best playable candidate "${ranked[0].h.title}"`);
        }
      }
      const shortlist = ranked.slice(0, 3);
      const deadline = Date.now() + (opts.patienceMs ?? RESOLVE_BUDGET_MS);
      for (const cand of shortlist) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          if (cand.h !== best) {
            console.log(`[youtube] score override -> extracting #${hits.indexOf(cand.h) + 1} "${cand.h.title}"`);
          }
          video = await withTimeout(resolveYoutubeVideo(cand.h.videoId), remaining);
          if (video) break;
        } catch (err) {
          console.warn(
            `[youtube] "${cand.h.title}" unresolvable (${err instanceof Error ? err.message : err}) — trying next candidate`,
          );
        }
      }
    }
    // Budget hit (or every accurate candidate failed) but the fast path gave
    // us a playable stream — use it rather than returning nothing. Playing
    // something immediately beats stalling, but only when it's plausibly the
    // right song — never settle for an obvious mismatch.
    if (!video && fusedVideo) {
      if (isClearlyWrongMatch(fusedVideo, query, opts)) {
        console.log(
          `[youtube] fast-path result "${fusedVideo.name}" is a poor match for "${query}" — not settling; skipping`,
        );
      } else {
        console.log(`[youtube] resolve budget hit — using fast-path result "${fusedVideo.name}"`);
        video = fusedVideo;
      }
    }
    if (!video) return null;

    console.log(`[youtube] resolved "${video.name}" in ${Date.now() - t0}ms (scored path)`);
    resolveCache.set(key, { at: Date.now(), video });
    if (resolveCache.size > RESOLVE_CACHE_MAX) {
      const oldest = [...resolveCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) resolveCache.delete(oldest[0]);
    }
    return video;
  } catch (err: any) {
    console.error(`[youtube] searchAndResolveYoutube failed for "${query}":`, err?.message ?? err);
    return null;
  }
}

/** Resolve a single fused ytsearch1 result into a playable ResolvedVideo. */
function parseFused(raw: string | null, sep: string): ResolvedVideo | null {
  if (!raw) return null;
  const lines = raw.trim().split(/\r?\n/);
  const metaLine = lines.find((l) => l.includes(sep));
  const streamUrl = lines.find((l) => l.startsWith('https://'));
  if (!metaLine || !streamUrl) return null;
  const [vid, title, duration, thumbnail, channel] = metaLine.split(sep);
  return {
    videoId: vid,
    uri: `youtube:video:${vid}`,
    name: title,
    artists: [channel ?? 'YouTube'],
    album: 'YouTube',
    durationMs: (Number(duration) || 0) * 1000,
    image: thumbnail || undefined,
    source: 'youtube',
    streamUrl,
    channel: channel ?? 'YouTube',
    thumbnail: thumbnail || undefined,
  };
}

/** Race a promise against a deadline so a slow subprocess can't stall playback. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

interface SearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    channelTitle?: string;
    thumbnails?: { high?: { url?: string }; medium?: { url?: string } };
  };
}

/** Search YouTube via the Data API v3 key. Returns lightweight tracks (no stream URL). */
export async function searchYoutube(query: string, limit = 5): Promise<ResolvedTrack[]> {
  const fromHits = (hits: FlatHit[]): ResolvedTrack[] =>
    hits.slice(0, limit).map((h) =>
      toTrack({
        id: h.videoId,
        title: h.title,
        channel: h.channel || 'YouTube',
        durationSeconds: h.durationSec,
      }),
    );
  // No key is not a dead end any more: yt-dlp can search without one.
  if (!config.youtubeApiKey) return fromHits(await ytDlpFlatSearch(query));
  const url = `${SEARCH_URL}?part=snippet&type=video&maxResults=${limit}&q=${encodeURIComponent(query)}&key=${config.youtubeApiKey}`;
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    console.warn('[youtube] could not reach the Data API — using yt-dlp search');
    return fromHits(await ytDlpFlatSearch(query).catch(() => []));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // A dead key (billing off, quota gone) must degrade to yt-dlp instead of
    // silently emptying the panel's type-ahead.
    console.warn(`[youtube] Data API search failed (${res.status}) — using yt-dlp search: ${text.slice(0, 120)}`);
    return fromHits(await ytDlpFlatSearch(query).catch(() => []));
  }
  const data = (await res.json()) as { items?: SearchItem[] };
  const items = data.items ?? [];
  if (items.length === 0) throw new YoutubeError('No YouTube results found.');

  return items
    .map((it): ResolvedTrack | null => {
      const vid = it.id?.videoId;
      const title = it.snippet?.title;
      if (!vid || !title) return null;
      return toTrack({
        id: vid,
        title,
        channel: it.snippet?.channelTitle ?? 'YouTube',
        thumbnail: it.snippet?.thumbnails?.high?.url ?? it.snippet?.thumbnails?.medium?.url,
      });
    })
    .filter((t): t is ResolvedTrack => t !== null);
}

/**
 * Validate and store a Netscape-format cookie jar (e.g. one uploaded from a
 * browser). Written to the writable live path, which then overrides the
 * read-only mount. Returns the number of cookie lines stored.
 */
export async function saveYoutubeCookies(
  text: string,
): Promise<{ ok: true; path: string; lines: number } | { ok: false; error: string }> {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { ok: false, error: 'The uploaded file was empty.' };
  const hasHeader = /#\s*(Netscape|HTTP Cookie File)/i.test(trimmed);
  const hasYt = /(^|\t)youtube\.com\t|\t\.youtube\.com\t/i.test(trimmed) || /youtube\.com/i.test(trimmed);
  if (!hasHeader && !hasYt) {
    return {
      ok: false,
      error:
        'That does not look like a Netscape cookies.txt export — no youtube.com cookie lines found. Export with a "Get cookies.txt LOCALLY"-style extension.',
    };
  }
  // Netscape marks HttpOnly cookies with a `#HttpOnly_` domain prefix. They are
  // real cookie lines (SID/HSID/SSID usually are), not comments — stripping the
  // prefix before the comment filter is what lets a genuine signed-in jar pass.
  const cookieLines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.startsWith('#HttpOnly_') ? l.slice('#HttpOnly_'.length) : l))
    .filter((l) => !l.startsWith('#'));
  const lines = cookieLines.length;
  if (lines < 3) {
    return { ok: false, error: `Only ${lines} cookie line(s) found — export a fresh youtube.com jar.` };
  }
  // A jar exported while signed out still looks valid (PREF, VISITOR_INFO1_LIVE,
  // YSC, …) and is accepted by yt-dlp, but it cannot get past YouTube's bot
  // check — the upload appears to work and links keep failing. Require at least
  // one real session cookie so the operator gets the actual problem.
  const AUTH_COOKIES = new Set([
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    'LOGIN_INFO',
    '__Secure-1PSID',
    '__Secure-3PSID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
  ]);
  const names = cookieLines.map((l) => (l.split('\t')[5] ?? '').trim());
  if (!names.some((n) => AUTH_COOKIES.has(n))) {
    return {
      ok: false,
      error:
        'That cookies.txt is logged out — it only has anonymous cookies (PREF/VISITOR_INFO1_LIVE/YSC), ' +
        'so YouTube will keep refusing the bot. Sign in to youtube.com in the browser (a normal account in good ' +
        'standing), then export the cookies again and upload the new file. A signed-in jar contains SID, HSID, ' +
        'SAPISID or __Secure-1PSID.',
    };
  }
  try {
    const target = liveCookiesPath();
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`, 'utf8');
    return { ok: true, path: target, lines };
  } catch (err) {
    return { ok: false, error: `Could not write cookies: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Refresh the YouTube cookie jar by extracting cookies from a browser and
 * writing them to the writable live path. Uses yt-dlp's --cookies-from-browser
 * so the exported jar stays in the Netscape format the rest of the code expects.
 *
 * This only works on a machine that HAS a browser profile. The bot runs in a
 * container with none, so on the VPS every browser probe fails — in that case
 * the error says so plainly instead of leaking a confusing yt-dlp message, and
 * points at `/cookie-upload`.
 */
export async function refreshYoutubeCookies(
  browser: 'chrome' | 'chromium' | 'edge' | 'firefox' = 'chrome',
): Promise<{ ok: true; path: string; lines: number } | { ok: false; error: string }> {
  const target = liveCookiesPath();
  const browsers = [browser, 'chrome', 'chromium', 'edge', 'firefox'];
  let lastErr = '';
  let sawNoBrowser = false;
  for (const b of [...new Set(browsers)]) {
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await new Promise<void>((resolve, reject) => {
        execFile(
          config.ytDlpPath,
          ['--cookies-from-browser', b, '--cookies', target, '--skip-download', '--no-warnings', 'ytsearch1:test'],
          { windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
          (err) =>
            err
              ? reject(
                  new YoutubeError(`yt-dlp cookie export from "${b}" failed: ${(err as Error).message.slice(0, 200)}`),
                )
              : resolve(),
        );
      });
      const raw = await fs.promises.readFile(target, 'utf8');
      const lines = raw.split('\n').filter((l) => l && !l.startsWith('#')).length;
      return { ok: true, path: target, lines };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      // yt-dlp's "could not find <browser> cookies database" — no browser here.
      if (/could not find|no such file|cookies database|unsupported browser|not found/i.test(lastErr)) {
        sawNoBrowser = true;
      }
      continue;
    }
  }
  return {
    ok: false,
    error: sawNoBrowser
      ? 'No browser is available in this environment (the bot runs in a container), so cookies cannot be exported here. ' +
        'Export cookies.txt on a machine with a browser and either upload it with `/cookie-upload` or replace /opt/vaporzr/cookies.txt on the host.'
      : lastErr || 'No browser cookie export succeeded.',
  };
}
