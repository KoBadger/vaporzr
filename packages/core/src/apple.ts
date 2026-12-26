import { searchAndResolveYoutube, type ResolvedVideo } from './youtube.js';
import type { ResolvedTrack } from './spotify.js';

/**
 * Apple Music link support — metadata via the free iTunes Lookup API, with
 * playback matched on YouTube (full Apple streams are subscription DRM; we
 * don't touch that). Same philosophy as the SoundCloud DRM fallback.
 */

export class AppleMusicError extends Error {}

export interface ResolvedAppleTrack extends ResolvedTrack {
  channel: string;
  thumbnail?: string;
}

const AM_URL_RE = /(^|[./])(music\.apple\.com|geo\.music\.apple\.com|itunes\.apple\.com)\//;

export function isAppleMusicUrl(input: string): boolean {
  return AM_URL_RE.test(input);
}

function itunesArtwork(url: string | undefined, size = 600): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/\d+x\d+bb\./, `/${size}x${size}bb.`);
}

interface ItunesResult {
  wrapperType?: string;
  kind?: string;
  collectionId?: number;
  trackId?: number;
  trackName?: string;
  collectionName?: string;
  artistName?: string;
  trackTimeMillis?: number;
  artworkUrl100?: string;
}

function toTrack(r: ItunesResult): ResolvedAppleTrack | null {
  if (!r.trackName || !r.trackId) return null;
  return {
    uri: `apple:track:${r.trackId}`,
    name: r.trackName,
    artists: [r.artistName ?? 'Apple Music'],
    album: r.collectionName ?? 'Apple Music',
    durationMs: r.trackTimeMillis ?? 0,
    image: itunesArtwork(r.artworkUrl100),
    source: 'apple',
    channel: r.artistName ?? 'Apple Music',
    thumbnail: itunesArtwork(r.artworkUrl100),
  };
}

export interface ApplePlaylistTrackMeta {
  id?: string;
  name: string;
  url?: string;
  durationMs: number;
  image?: string;
  artist?: string;
}

function parseIsoDurationMs(value: string | undefined): number {
  if (!value) return 0;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(value.trim());
  if (!m) return 0;
  return Math.round((Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000);
}

/** Parse tracks out of an Apple Music playlist page's JSON-LD (or meta fallback). */
export function parseApplePlaylistHtml(html: string): ApplePlaylistTrackMeta[] {
  const script = /<script[^>]+id=["']?schema:music-playlist["']?[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (script) {
    try {
      const data = JSON.parse(script[1]) as {
        track?: Array<{
          name?: string;
          url?: string;
          duration?: string;
          byArtist?: { name?: string } | Array<{ name?: string }>;
          audio?: { thumbnailUrl?: string };
        }>;
      };
      const rows = Array.isArray(data.track) ? data.track : data.track ? [data.track] : [];
      const out: ApplePlaylistTrackMeta[] = [];
      for (const row of rows) {
        if (!row?.name) continue;
        const id = row.url ? /\/song\/[^/?#]+\/(\d+)/.exec(row.url)?.[1] : undefined;
        const artist = Array.isArray(row.byArtist)
          ? row.byArtist
              .map((a) => a?.name)
              .filter(Boolean)
              .join(', ')
          : row.byArtist?.name;
        out.push({
          id,
          name: row.name,
          url: row.url,
          durationMs: parseIsoDurationMs(row.duration),
          image: row.audio?.thumbnailUrl,
          artist: artist || undefined,
        });
      }
      if (out.length > 0) return out;
    } catch {
      /* fall through to meta tags */
    }
  }
  // Fallback: repeated `<meta property="music:song" content=".../song/slug/id">`.
  const out: ApplePlaylistTrackMeta[] = [];
  const re = /<meta[^>]+property=["']music:song["'][^>]+content=["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const trackUrl = m[1];
    const id = /\/song\/[^/?#]+\/(\d+)/.exec(trackUrl)?.[1];
    const slug = /\/song\/([^/?#]+)\//.exec(trackUrl)?.[1] ?? '';
    let name = slug;
    try {
      name = decodeURIComponent(slug)
        .replace(/[-_+]+/g, ' ')
        .trim();
    } catch {
      /* keep slug */
    }
    if (name) out.push({ id, name, url: trackUrl, durationMs: 0 });
  }
  return out;
}

async function resolveApplePlaylistUrl(url: string): Promise<ResolvedAppleTrack[]> {
  let html: string;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Vaporzr/1.0)' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new AppleMusicError(`Apple playlist page failed: HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    if (err instanceof AppleMusicError) throw err;
    throw new AppleMusicError(`Apple playlist page failed: ${err instanceof Error ? err.message : err}`);
  }
  const metas = parseApplePlaylistHtml(html);
  if (metas.length === 0) throw new AppleMusicError('That Apple Music playlist had no tracks listed.');
  // One batched iTunes lookup gives real artists/artwork for the parsed track IDs.
  const byId = new Map<string, ResolvedAppleTrack>();
  const ids = [...new Set(metas.map((m) => m.id).filter((id): id is string => !!id))].slice(0, 200);
  if (ids.length > 0) {
    try {
      const res = await fetch(`https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=song&limit=200`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const json = (await res.json()) as { results?: ItunesResult[] };
        for (const r of json.results ?? []) {
          const t = toTrack(r);
          if (t && r.trackId !== undefined) byId.set(String(r.trackId), t);
        }
      }
    } catch {
      /* fall back to page metadata */
    }
  }
  return metas.map((m) => {
    const hit = m.id ? byId.get(m.id) : undefined;
    if (hit) return hit;
    const image = itunesArtwork(m.image);
    return {
      uri: `apple:track:${m.id ?? encodeURIComponent(m.name)}`,
      name: m.name,
      artists: [m.artist ?? 'Apple Music'],
      album: 'Apple Music',
      durationMs: m.durationMs,
      image,
      source: 'apple',
      channel: m.artist ?? 'Apple Music',
      thumbnail: image,
    };
  });
}

/** Resolve an Apple Music song/album/playlist URL into queuable tracks. */
export async function resolveAppleMusicUrl(input: string): Promise<ResolvedAppleTrack[]> {
  const url = input.trim().startsWith('http') ? input.trim() : `https://${input.trim()}`;
  const path = url.replace(/^https?:\/\/[^/]+\//, '');
  // music.apple.com/{storefront}/{album|song|playlist}/{slug?}/{id}?i=<songId>
  const idMatch = /[?&]i=(\d+)/.exec(url);
  const segs = path.split('/').filter(Boolean);
  const kind = /\/(playlist|album|song)\//.exec(`/${path}`)?.[1] ?? segs[1] ?? '';
  const playlistId = /\/playlist\/[^/?#]+\/(pl\.[A-Za-z0-9._-]+)/i.exec(path)?.[1];
  if (kind === 'playlist' || playlistId || path.toLowerCase().includes('/playlist/')) {
    return await resolveApplePlaylistUrl(url);
  }
  const id = idMatch?.[1] ?? segs.find((s) => /^\d+$/.test(s));
  if (!id) throw new AppleMusicError('Could not find an Apple Music ID in that link.');

  const api = `https://itunes.apple.com/lookup?id=${id}&entity=song&limit=200`;
  let res: Response;
  try {
    res = await fetch(api);
  } catch (err) {
    throw new AppleMusicError(`Apple lookup failed: ${err instanceof Error ? err.message : err}`);
  }
  if (!res.ok) throw new AppleMusicError(`Apple lookup failed: HTTP ${res.status}`);
  const json = (await res.json()) as { resultCount?: number; results?: ItunesResult[] };
  const results = json.results ?? [];
  if (results.length === 0) throw new AppleMusicError('Apple Music returned nothing for that link.');

  // A specific song (either a /song/ link or ?i= on an album link).
  const song =
    results.find((r) => r.trackId?.toString() === id) ??
    (kind === 'song' ? results.find((r) => r.trackName) : undefined);
  if (song && kind !== 'album' && kind !== 'playlist') {
    const t = toTrack(song);
    if (t) return [t];
  }

  // Album/playlist: every track, in order.
  const tracks = results.map(toTrack).filter((t): t is ResolvedAppleTrack => t !== null);
  if (tracks.length === 0) throw new AppleMusicError('That Apple Music release has no playable tracks listed.');
  return tracks;
}

/** YouTube match for an Apple track (playback path — Apple streams are DRM). */
export async function resolveApplePlayback(current: {
  name: string;
  artists?: string[];
  durationMs?: number;
}): Promise<ResolvedVideo | null> {
  const query = `${current.name} ${(current.artists ?? []).join(' ')}`.trim();
  return searchAndResolveYoutube(query, {
    name: current.name,
    artists: current.artists,
    durationMs: current.durationMs,
  });
}
