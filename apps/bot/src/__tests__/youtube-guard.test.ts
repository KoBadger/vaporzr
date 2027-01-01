import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  apiFlatSearch,
  classifyYoutubeProbe,
  decidePublish,
  describeBotWall,
  flatSearch,
  isBotWall,
  isClearlyWrongMatch,
  isProxyError,
  isProxyExhausted,
  isStreamRefused,
  parseIsoDuration,
  pickFinalYoutubeError,
  probeYtDlpVersion,
  probeYoutube,
  proxyReachable,
  scoreHit,
  shouldRetryYtDlp,
  youtubeProxyHops,
  ytDlpVersion,
  YOUTUBE_BUSY_TEXT,
  YOUTUBE_PROXY_EXHAUSTED_TEXT,
} from '@vaporzr/core/youtube';
import { config } from '@vaporzr/core/config';
import type { ResolvedVideo } from '@vaporzr/core/youtube';

describe('alert confirmation (decidePublish)', () => {
  const fresh = () => ({ published: 'ok' as const, pending: null as null | string });

  it('does not announce the first sighting of a failure', () => {
    const r = decidePublish('proxy', fresh() as never);
    expect(r.publish).toBeNull();
    expect(r.state.pending).toBe('proxy');
  });

  it('announces the failure once a second probe agrees', () => {
    const r = decidePublish('auth', { published: 'ok', pending: 'auth', pendingCount: 1 });
    expect(r.publish).toBe('auth');
    expect(r.state.published).toBe('auth');
  });

  it('holds a proxy failure to a third probe before announcing it', () => {
    // 'proxy' is the status that fires on a transient: the bridge can be perfectly
    // reachable while one proxied resolve happens to fail, and the direct route
    // still working is not proof the proxy is broken. Two probes agreeing used to
    // be enough, which produced false "your proxy is failing" pages.
    const first = decidePublish('proxy', fresh() as never);
    expect(first.publish).toBeNull();
    const second = decidePublish('proxy', first.state);
    expect(second.publish).toBeNull();
    const third = decidePublish('proxy', second.state);
    expect(third.publish).toBe('proxy');
    expect(third.state.published).toBe('proxy');
  });

  it('does not repeat a failure that is already being announced', () => {
    expect(decidePublish('proxy', { published: 'proxy', pending: null }).publish).toBeNull();
  });

  it('never announces a blip that cleared before confirmation', () => {
    const first = decidePublish('proxy', fresh() as never);
    expect(first.publish).toBeNull();
    // Back to ok next probe: no failure was announced, so no "recovered" notice.
    expect(decidePublish('ok', first.state).publish).toBeNull();
  });

  it('announces recovery after a confirmed failure', () => {
    expect(decidePublish('ok', { published: 'auth', pending: null }).publish).toBe('ok');
  });

  it('stays silent for the first ok after startup', () => {
    expect(decidePublish('ok', { published: 'unknown', pending: null }).publish).toBeNull();
  });
});

describe('yt-dlp retry policy', () => {
  const opts = (
    over: Partial<{ attempt: number; maxAttempts: number; hasProxy: boolean; rotating: boolean }> = {},
  ) => ({
    attempt: 0,
    maxAttempts: 3,
    hasProxy: true,
    ...over,
  });

  it('retries a wall when the route rotates exits (a fresh one usually works)', () => {
    expect(shouldRetryYtDlp("Sign in to confirm you're not a bot", opts({ rotating: true }))).toBe(true);
  });

  it('does NOT retry a wall on a fixed route — its address cannot change', () => {
    // The direct connection and a local WARP proxy keep the same egress across
    // attempts, so a wall there falls through to the next tier instead of
    // burning the request timeout.
    expect(shouldRetryYtDlp("Sign in to confirm you're not a bot", opts({ rotating: false }))).toBe(false);
  });

  it('does NOT retry a wall without a proxy — the datacenter IP is the problem', () => {
    expect(shouldRetryYtDlp("Sign in to confirm you're not a bot", opts({ hasProxy: false }))).toBe(false);
  });

  it('retries proxy-side failures once, then gives up so a dead proxy fails fast', () => {
    expect(shouldRetryYtDlp('ProxyError: tunnel connection failed', opts({ attempt: 0 }))).toBe(true);
    expect(shouldRetryYtDlp('ProxyError: tunnel connection failed', opts({ attempt: 1 }))).toBe(false);
    expect(shouldRetryYtDlp('ERROR: Requested format is not available', opts())).toBe(true);
  });

  it('stops once the attempts are exhausted, and ignores unrelated errors', () => {
    expect(shouldRetryYtDlp("Sign in to confirm you're not a bot", opts({ attempt: 3 }))).toBe(false);
    expect(shouldRetryYtDlp('Could not parse that YouTube link.', opts())).toBe(false);
  });
});

describe('YouTube failure classification', () => {
  // The anti-bot wall is not proof of expired cookies — it also appears for a
  // flagged IP or a missing PO token. Misreading it as "cookies expired" sent an
  // admin to re-export a perfectly good cookie file while the cause was the IP.
  it('recognises the anti-bot wall', () => {
    expect(
      isBotWall(
        "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.",
      ),
    ).toBe(true);
    expect(isBotWall('ERROR: [youtube] abc: not a bot check triggered')).toBe(true);
  });

  it('recognises proxy-side failures', () => {
    expect(isProxyError('ERROR: Unable to connect to proxy tunnel')).toBe(true);
    expect(isProxyError('HTTP Error 407: Proxy Authentication Required')).toBe(true);
    expect(isProxyError('ProxyError: connection refused')).toBe(true);
  });

  it('never reports a wall as a proxy error, or the reverse', () => {
    const wall = "Sign in to confirm you're not a bot";
    expect(isProxyError(wall)).toBe(false);
    expect(isBotWall('ERROR: Unable to connect to proxy tunnel')).toBe(false);
    expect(isProxyError('ERROR: Requested format is not available')).toBe(false);
  });
});

describe('proxy exhaustion is its own diagnosis', () => {
  // Live case: DataImpulse ran out of traffic and answered 407 TRAFFIC_EXHAUSTED.
  // The direct fallback then hit YouTube's wall, and because the wall was checked
  // first the canary reported "auth" (stale cookies) — the wrong cause entirely.
  const exhausted =
    'ERROR: Unable to download API page: <urlopen error Tunnel connection failed: 407 TRAFFIC_EXHAUSTED>';

  it('recognises an out-of-traffic proxy', () => {
    expect(isProxyExhausted(exhausted)).toBe(true);
    expect(isProxyError(exhausted)).toBe(true);
  });

  it('does not confuse it with a bot wall or a generic proxy failure', () => {
    expect(isProxyExhausted("Sign in to confirm you're not a bot")).toBe(false);
    expect(isProxyExhausted('ProxyError: connection refused')).toBe(false);
  });
});

describe('scoreHit (live/edition ranking)', () => {
  const opts = { name: 'Liquid Game', artists: ['Sweeps'], durationMs: 200_000 };
  const query = 'Liquid Game Sweeps';

  it('ranks the studio/audio upload above a live version', () => {
    const studio = scoreHit(
      { videoId: 'a', title: 'Liquid Game', channel: 'Sweeps - Topic', durationSec: 200 },
      0,
      query,
      opts,
    );
    const live = scoreHit(
      { videoId: 'b', title: 'Liquid Game (Live at Coachella)', channel: 'Sweeps', durationSec: 210 },
      0,
      query,
      opts,
    );
    expect(studio).toBeGreaterThan(live);
  });

  it('ranks an official audio upload above a concert video', () => {
    const audio = scoreHit(
      { videoId: 'a', title: 'Liquid Game (Official Audio)', channel: 'Sweeps - Topic', durationSec: 200 },
      1,
      query,
      opts,
    );
    const concert = scoreHit(
      { videoId: 'b', title: 'Liquid Game - Live Concert', channel: 'Sweeps Live', durationSec: 205 },
      0,
      query,
      opts,
    );
    expect(audio).toBeGreaterThan(concert);
  });

  it('still prefers a live version when the query asks for one', () => {
    const liveOpts = { name: 'Liquid Game (Live)', artists: ['Sweeps'], durationMs: 210_000 };
    const live = scoreHit(
      { videoId: 'b', title: 'Liquid Game (Live at Coachella)', channel: 'Sweeps', durationSec: 210 },
      0,
      'Liquid Game Live',
      liveOpts,
    );
    const studio = scoreHit(
      { videoId: 'a', title: 'Liquid Game', channel: 'Sweeps - Topic', durationSec: 200 },
      1,
      'Liquid Game Live',
      liveOpts,
    );
    expect(live).toBeGreaterThan(studio);
  });
});

function video(overrides: Partial<ResolvedVideo>): ResolvedVideo {
  return {
    videoId: 'abc123',
    uri: 'youtube:video:abc123',
    name: 'Song Name - Artist',
    artists: ['Artist'],
    album: 'YouTube',
    durationMs: 200_000,
    source: 'youtube',
    streamUrl: 'https://example.com/stream',
    channel: 'Artist - Topic',
    ...overrides,
  };
}

describe('isClearlyWrongMatch (speed fallback guard)', () => {
  it('accepts an exact title/artist match', () => {
    const v = video({ name: 'End Of Summer - Tame Impala', channel: 'Tame Impala - Topic' });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 432_000 }),
    ).toBe(false);
  });

  it('accepts a near-exact match (case/punctuation differences)', () => {
    const v = video({ name: 'End Of Summer (Official Audio) - Tame Impala', channel: 'Tame Impala - Topic' });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 432_000 }),
    ).toBe(false);
  });

  it('rejects a completely unrelated video', () => {
    const v = video({ name: 'GRANT LEADS THE UNION ARMY TO VICTORY | Documentary', channel: 'History' });
    expect(isClearlyWrongMatch(v, 'Grant Fix It', { name: 'Fix It', artists: ['Grant'], durationMs: 198_000 })).toBe(
      true,
    );
  });

  it('rejects a different song by the same artist (name phrase missing)', () => {
    // The artist matches but the song name is different — the phrase check catches it.
    const v = video({ name: 'Untitled Forever - Grant', channel: 'Grant - Topic' });
    expect(isClearlyWrongMatch(v, 'Fix It', { name: 'Fix It', artists: ['Grant'], durationMs: 198_000 })).toBe(true);
  });

  it('rejects an egregiously longer cut (album-length mix vs a single)', () => {
    const v = video({
      name: 'End Of Summer - Tame Impala (Full Album Mix)',
      durationMs: 2400_000,
      channel: 'Some Channel',
    });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 432_000 }),
    ).toBe(true);
  });

  it('rejects a non-music video that matches the song name (esports/podcast)', () => {
    const v = video({
      name: 'AN ABBEBACKDOOR! 100 Thieves REVERSE SWEEP Team Liquid | Plays of the Week',
      durationMs: 960_000,
      channel: 'Esports Highlights',
    });
    expect(
      isClearlyWrongMatch(v, 'liquid game', { name: 'liquid game', artists: ['Sweeps'], durationMs: 195_000 }),
    ).toBe(true);
  });

  it('rejects a 12-minute video for a 4-minute song', () => {
    const v = video({ name: 'Liquid Game - Sweeps (Full Set)', durationMs: 720_000, channel: 'Sweeps - Topic' });
    expect(
      isClearlyWrongMatch(v, 'liquid game', { name: 'liquid game', artists: ['Sweeps'], durationMs: 240_000 }),
    ).toBe(true);
  });

  it('rejects a festival live set when the query does not ask for live', () => {
    const v = video({
      name: 'Charlotte De Witte Age Of Love Live At Tomorrowland Brasil 2024 | Tomorrowland Forever',
      durationMs: 3_600_000,
      channel: 'Tomorrowland',
    });
    expect(
      isClearlyWrongMatch(v, 'The Age Of Love Charlotte de Witte', {
        name: 'The Age Of Love',
        artists: ['Charlotte de Witte'],
        durationMs: 0,
      }),
    ).toBe(true);
  });

  it('accepts a live cut when the query asks for one', () => {
    const v = video({ name: 'Age Of Love (Live at Tomorrowland)', durationMs: 300_000, channel: 'Charlotte de Witte' });
    expect(
      isClearlyWrongMatch(v, 'Age Of Love live Charlotte de Witte', {
        name: 'Age Of Love',
        artists: ['Charlotte de Witte'],
        durationMs: 0,
      }),
    ).toBe(false);
  });

  it('still accepts a normal studio upload', () => {
    const v = video({
      name: 'Age Of Love - Charlotte de Witte & Enrico Sangiuliano Remix',
      durationMs: 400_000,
      channel: 'Charlotte de Witte - Topic',
    });
    expect(
      isClearlyWrongMatch(v, 'Age Of Love Charlotte de Witte', {
        name: 'Age Of Love',
        artists: ['Charlotte de Witte'],
        durationMs: 0,
      }),
    ).toBe(false);
  });

  it('rejects a much shorter upload (preview/radio edit for an extended mix)', () => {
    // Live symptom: a 489s extended mix resolved to a 210s video, so the song
    // stopped at 3:30 of 8:09 — "cutting out towards the end".
    const v = video({
      name: 'The Age Of Love (Charlotte de Witte & Enrico Sangiuliano Remix)',
      durationMs: 210_000,
      channel: 'Charlotte de Witte',
    });
    expect(
      isClearlyWrongMatch(v, 'The Age Of Love', {
        name: 'The Age Of Love',
        artists: ['Age Of Love'],
        durationMs: 489_000,
      }),
    ).toBe(true);
  });

  it('still accepts a moderately shorter upload', () => {
    const v = video({ name: 'End Of Summer - Tame Impala', durationMs: 400_000, channel: 'Tame Impala - Topic' });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 489_000 }),
    ).toBe(false);
  });

  it('still accepts a legitimately longer upload', () => {
    const v = video({
      name: 'End Of Summer - Tame Impala (Official Audio)',
      durationMs: 270_000,
      channel: 'Tame Impala - Topic',
    });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 240_000 }),
    ).toBe(false);
  });

  it('accepts a plausible same-title remix (not an obvious mismatch)', () => {
    const v = video({ name: 'End Of Summer (Remix) - Tame Impala', channel: 'Tame Impala - Topic' });
    expect(
      isClearlyWrongMatch(v, 'End Of Summer', { name: 'End Of Summer', artists: ['Tame Impala'], durationMs: 432_000 }),
    ).toBe(false);
  });

  it('accepts the real song when the upload words the edition differently (regression)', () => {
    const opts = {
      name: 'All Night Long (All Night) - Single Version',
      artists: ['Lionel Richie'],
      durationMs: 259_000,
    };
    const query = 'All Night Long (All Night) - Single Version Lionel Richie';
    for (const title of [
      'Lionel Richie - All Night Long (All Night) [Single Version] [Audio HQ]',
      'All Night Long (All Night) (Single Version)',
      'Lionel Richie - All Night Long (All Night)',
    ]) {
      const v = video({ name: title, channel: 'Lionel Richie', durationMs: 259_000 });
      expect(isClearlyWrongMatch(v, query, opts)).toBe(false);
    }
  });

  it('accepts a remix the user explicitly asked for (regression)', () => {
    const opts = {
      name: 'Is This Love - Montmartre Remix',
      artists: ['Bob Marley & The Wailers'],
      durationMs: 300_000,
    };
    const v = video({
      name: 'Bob Marley - Is This Love (Montmartre Remix)',
      channel: 'Bob Marley',
      durationMs: 300_000,
    });
    expect(isClearlyWrongMatch(v, 'Is This Love - Montmartre Remix Bob Marley & The Wailers', opts)).toBe(false);
  });
});

describe('scoreHit (artist named inside the title parentheses)', () => {
  // A canonical release often credits the artist inside "(…)" — Spotify's
  // "The Age Of Love (Charlotte de Witte & Enrico Sangiuliano Remix)". normText
  // strips parenthesised content (usually edition noise), which made the artist
  // invisible to the artist-reward check: the real track then scored as if the
  // artist were absent, and could sink below the accept floor so only the
  // no-clean-match fallback would pick it. normTextKeepingParens restores the
  // reward.
  const opts = { name: 'The Age Of Love', artists: ['Charlotte de Witte'], durationMs: 383_000 };
  const query = 'The Age Of Love Charlotte de Witte';

  it('rewards an artist that appears only inside the title parentheses', () => {
    const withArtist = scoreHit(
      {
        videoId: 'a',
        title: 'The Age Of Love (Charlotte de Witte & Enrico Sangiuliano Remix)',
        channel: 'Spectrum Recordings',
        durationSec: 383,
      },
      0,
      query,
      opts,
    );
    const withoutArtist = scoreHit(
      {
        videoId: 'b',
        title: 'The Age Of Love (Enrico Sangiuliano Remix)',
        channel: 'Spectrum Recordings',
        durationSec: 383,
      },
      0,
      query,
      opts,
    );
    expect(withArtist).toBeGreaterThan(withoutArtist);
  });

  it('clears the accept floor and outranks a live set when the artist is only in parentheses', () => {
    const studio = scoreHit(
      {
        videoId: 'a',
        title: 'The Age Of Love (Charlotte de Witte & Enrico Sangiuliano Remix)',
        channel: 'Spectrum Recordings',
        durationSec: 383,
      },
      1,
      query,
      opts,
    );
    const live = scoreHit(
      {
        videoId: 'b',
        title: 'Charlotte De Witte Age Of Love  Live At Tomorrowland Brasil 2024',
        channel: 'Tomorrowland',
        durationSec: 150,
      },
      0,
      query,
      opts,
    );
    expect(studio).toBeGreaterThanOrEqual(6);
    expect(studio).toBeGreaterThan(live);
  });
});

describe('proxy reachability (bridge down vs flagged exit)', () => {
  /** A definitely-closed local port, so a connect fails fast instead of timing out. */
  async function closedPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise<void>((r) => server.close(() => r()));
    return port;
  }

  it('reports a listening socket as reachable and a closed port as not', async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    expect(await proxyReachable(`http://127.0.0.1:${port}`)).toBe(true);
    await new Promise<void>((r) => server.close(() => r()));
    expect(await proxyReachable(`http://127.0.0.1:${port}`, 1500)).toBe(false);
  });

  it('treats an empty or malformed proxy as unreachable', async () => {
    expect(await proxyReachable('')).toBe(false);
    expect(await proxyReachable('not a url')).toBe(false);
  });

  it('the canary reports "bridge" (not a wall) when a hop endpoint is down', async () => {
    const port = await closedPort();
    const prevAlt = config.youtubeProxyAlt;
    const prevFallback = config.youtubeProxyFallback;
    const prevYtDlp = config.ytDlpPath;
    config.youtubeProxyAlt = `http://127.0.0.1:${port}`;
    config.youtubeProxyFallback = '';
    // A missing yt-dlp makes the direct attempt fail instantly (spawn ENOENT)
    // instead of hitting the network — the verdict must come from the hop
    // reachability check regardless.
    config.ytDlpPath = path.join(os.tmpdir(), `missing-yt-dlp-${process.pid}`);
    try {
      // Distinct from 'proxy'/'auth': nothing is wrong with YouTube — the hop
      // itself is unreachable (WARP down, or the old bridge's tunnel dropped).
      expect(await probeYoutube()).toBe('bridge');
    } finally {
      config.youtubeProxyAlt = prevAlt;
      config.youtubeProxyFallback = prevFallback;
      config.ytDlpPath = prevYtDlp;
    }
  });
});

describe('yt-dlp version probe', () => {
  it('reports the version printed by the configured binary', async () => {
    const prev = config.ytDlpPath;
    // `node --version` is a portable stand-in for any --version-capable binary.
    config.ytDlpPath = process.execPath;
    try {
      await probeYtDlpVersion();
      expect(ytDlpVersion()).toMatch(/^v\d+\./);
    } finally {
      config.ytDlpPath = prev;
    }
  });

  it('reports "unknown" when the binary is missing', async () => {
    const prev = config.ytDlpPath;
    config.ytDlpPath = path.join(os.tmpdir(), `missing-yt-dlp-version-${process.pid}`);
    try {
      await probeYtDlpVersion();
      expect(ytDlpVersion()).toBe('unknown');
    } finally {
      config.ytDlpPath = prev;
    }
  });
});

describe('canary classification (classifyYoutubeProbe)', () => {
  const WALL = "Sign in to confirm you're not a bot";
  const BOOM = 'yt-dlp failed: some transient mess';

  it('is ok whenever the direct attempt resolves', () => {
    expect(classifyYoutubeProbe({ direct: 'ok', hops: [] })).toBe('ok');
  });

  it('without hops, a wall is a blocked IP and anything else is a genuine outage', () => {
    expect(classifyYoutubeProbe({ direct: WALL, hops: [] })).toBe('blocked');
    expect(classifyYoutubeProbe({ direct: BOOM, hops: [] })).toBe('down');
  });

  it('is silently ok when a FREE hop carries playback', () => {
    // Direct walled, WARP works: the intended degradation, no alert.
    expect(classifyYoutubeProbe({ direct: WALL, hops: [{ name: 'alt', result: 'ok' }] })).toBe('ok');
  });

  it('flags the metered fallback carrying playback', () => {
    // Direct + WARP failing means the balance is being spent — worth a page.
    expect(
      classifyYoutubeProbe({
        direct: WALL,
        hops: [
          { name: 'alt', result: WALL },
          { name: 'fallback', result: 'ok' },
        ],
      }),
    ).toBe('proxy');
  });

  it('reports an empty balance as exhausted, not as a wall', () => {
    expect(
      classifyYoutubeProbe({
        direct: WALL,
        hops: [
          { name: 'alt', result: 'unreachable' },
          { name: 'fallback', result: 'ProxyError 407 TRAFFIC_EXHAUSTED' },
        ],
      }),
    ).toBe('exhausted');
  });

  it('reports a refused hop as bridge', () => {
    expect(
      classifyYoutubeProbe({
        direct: WALL,
        hops: [
          { name: 'alt', result: 'unreachable' },
          { name: 'fallback', result: WALL },
        ],
      }),
    ).toBe('bridge');
  });

  it('reports a wall that survives every route as auth (the sign-in is rejected)', () => {
    expect(
      classifyYoutubeProbe({
        direct: WALL,
        hops: [
          { name: 'alt', result: WALL },
          { name: 'fallback', result: WALL },
        ],
      }),
    ).toBe('auth');
  });

  it('reports a reachable-but-rejecting hop as proxy when nothing worked', () => {
    expect(
      classifyYoutubeProbe({
        direct: BOOM,
        hops: [{ name: 'alt', result: 'ProxyError 407 auth failed' }],
      }),
    ).toBe('proxy');
  });

  it('reports unclassifiable failures as down', () => {
    expect(
      classifyYoutubeProbe({
        direct: BOOM,
        hops: [{ name: 'alt', result: 'yt-dlp failed: something odd' }],
      }),
    ).toBe('down');
  });

  describe('pickFinalYoutubeError (what a failed add shows the user)', () => {
    it('reports proxy exhaustion clearly instead of the raw 407 dump', () => {
      // Prod 2027-01-01: direct + WARP hit anti-bot walls, the DataImpulse
      // fallback answered 407 TRAFFIC_EXHAUSTED, and the last lane's raw
      // error reached Discord verbatim.
      const picked = pickFinalYoutubeError(
        new Map<number, unknown>([
          [0, new Error(YOUTUBE_BUSY_TEXT)],
          [1, new Error('Sign in to confirm you’re not a bot')],
          [2, new Error('yt-dlp failed: Tunnel connection failed: 407 TRAFFIC_EXHAUSTED')],
        ]),
      );
      expect(picked).toBeInstanceOf(Error);
      expect((picked as Error).message).toBe(YOUTUBE_PROXY_EXHAUSTED_TEXT);
      expect((picked as Error).message).not.toContain('407');
    });

    it('prefers an anti-bot wall over generic lane errors', () => {
      const wall = new Error(YOUTUBE_BUSY_TEXT);
      const picked = pickFinalYoutubeError(
        new Map<number, unknown>([
          [0, new Error('HTTP Error 403')],
          [1, wall],
          [2, new Error('connection reset')],
        ]),
      );
      expect(picked).toBe(wall);
    });

    it('falls back to the last lane error when nothing is classifiable', () => {
      const last = new Error('connection reset');
      const picked = pickFinalYoutubeError(
        new Map<number, unknown>([
          [0, new Error('HTTP Error 403')],
          [2, last],
        ]),
      );
      expect(picked).toBe(last);
    });

    it('returns undefined for no lane errors (caller keeps its own error)', () => {
      expect(pickFinalYoutubeError(new Map())).toBeUndefined();
    });
  });

  // The outage this exists for: the cookie jar was dead, yt-dlp still printed a
  // media URL, and googlevideo answered 403 for every byte. The canary used to
  // stop after resolving, so /health read `ok` while playback was fully dead.
  describe('bytes refused after a successful resolve', () => {
    const REFUSED = 'stream refused (HTTP 403)';

    it('is auth on the only route: the session is unauthorized, not the IP', () => {
      expect(classifyYoutubeProbe({ direct: REFUSED, hops: [] })).toBe('auth');
    });

    it('is auth when every route resolves but none serves bytes', () => {
      expect(
        classifyYoutubeProbe({
          direct: REFUSED,
          hops: [
            { name: 'alt', result: REFUSED },
            { name: 'fallback', result: REFUSED },
          ],
        }),
      ).toBe('auth');
    });

    it('is ok when a hop serves the bytes the direct route refused', () => {
      expect(classifyYoutubeProbe({ direct: REFUSED, hops: [{ name: 'alt', result: 'ok' }] })).toBe('ok');
    });

    it('still reports a dead hop before blaming authorization', () => {
      expect(
        classifyYoutubeProbe({
          direct: REFUSED,
          hops: [
            { name: 'alt', result: 'unreachable' },
            { name: 'fallback', result: REFUSED },
          ],
        }),
      ).toBe('bridge');
    });

    it('single source of truth: isStreamRefused matches the probe output', () => {
      expect(isStreamRefused(REFUSED)).toBe(true);
      expect(isStreamRefused('stream fetch failed (HTTP 500)')).toBe(false);
      expect(isStreamRefused(WALL)).toBe(false);
    });
  });
});

describe('youtubeProxyHops (shared route order)', () => {
  const original = {
    p: config.youtubeProxy,
    a: config.youtubeProxyAlt,
    f: config.youtubeProxyFallback,
  };
  afterEach(() => {
    config.youtubeProxy = original.p;
    config.youtubeProxyAlt = original.a;
    config.youtubeProxyFallback = original.f;
  });

  it('lists primary → alt → fallback, skipping empties', () => {
    config.youtubeProxy = 'http://primary:1';
    config.youtubeProxyAlt = 'http://alt:2';
    config.youtubeProxyFallback = 'http://fallback:3';
    expect(youtubeProxyHops()).toEqual(['http://primary:1', 'http://alt:2', 'http://fallback:3']);
    config.youtubeProxy = '';
    expect(youtubeProxyHops()).toEqual(['http://alt:2', 'http://fallback:3']);
  });

  it('never repeats a URL configured in two slots', () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = 'http://same:2';
    config.youtubeProxyFallback = 'http://same:2';
    expect(youtubeProxyHops()).toEqual(['http://same:2']);
  });

  it('is empty when nothing is configured', () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = '';
    config.youtubeProxyFallback = '';
    expect(youtubeProxyHops()).toEqual([]);
  });
});

describe('search-result cache (protects the Data API quota)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves a repeated query from cache instead of re-spending API units', async () => {
    const prevKey = config.youtubeApiKey;
    config.youtubeApiKey = 'test-key';
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/search?')) {
          return new Response(
            JSON.stringify({
              items: [{ id: { videoId: 'vid00000001' }, snippet: { title: 'Cached Song', channelTitle: 'Artist' } }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'vid00000001',
                snippet: { title: 'Cached Song', channelTitle: 'Artist' },
                contentDetails: { duration: 'PT3M20S' },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    try {
      const q = 'cache probe unique query zzq1';
      const first = await flatSearch(q);
      const afterFirst = calls.length;
      const second = await flatSearch(q);
      expect(first).toEqual(second);
      expect(first[0]?.title).toBe('Cached Song');
      // The repeat was served from cache: no extra API traffic at all.
      expect(calls.length).toBe(afterFirst);
    } finally {
      config.youtubeApiKey = prevKey;
    }
  });
});

describe('describeBotWall (honest anti-bot diagnosis)', () => {
  const original = {
    p: config.youtubeProxy,
    a: config.youtubeProxyAlt,
    f: config.youtubeProxyFallback,
  };
  afterEach(() => {
    config.youtubeProxy = original.p;
    config.youtubeProxyAlt = original.a;
    config.youtubeProxyFallback = original.f;
  });

  it('counts the configured hops so the wall text stays honest', () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = 'http://127.0.0.1:40000';
    config.youtubeProxyFallback = 'http://acct:pw@gw.dataimpulse.com:10007';
    const msg = describeBotWall({ signInRefused: false });
    expect(msg).toContain('2 proxy hops ARE configured');
  });

  it('says NO hop is set when none are configured', () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = '';
    config.youtubeProxyFallback = '';
    const msg = describeBotWall({ signInRefused: false });
    expect(msg).toContain('NO proxy hop is set');
    expect(msg).toContain('YOUTUBE_PROXY_ALT');
  });

  it('blames the cookies, not the IP, when the wall survives every route', () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = 'http://127.0.0.1:40000';
    config.youtubeProxyFallback = 'http://acct:pw@gw.dataimpulse.com:10007';
    const msg = describeBotWall({ signInRefused: true });
    expect(msg).toContain('/cookie-upload');
    expect(msg).toContain('no single exit IP is the cause');
    expect(msg).toContain('cookies are being rejected');
    expect(msg).toContain('all 2 proxy hops');
  });
});

describe('YOUTUBE_BUSY_TEXT (public anti-bot-wall line)', () => {
  it('never leaks cookies/proxy internals into public channels', () => {
    expect(YOUTUBE_BUSY_TEXT).not.toMatch(/cookie|proxy|hop|PO token|\.env|anti-bot/i);
    expect(YOUTUBE_BUSY_TEXT).toMatch(/try again/i);
    expect(YOUTUBE_BUSY_TEXT).toMatch(/Spotify/i);
    expect(YOUTUBE_BUSY_TEXT.length).toBeLessThan(140);
  });
});

describe('apiFlatSearch (keyed YouTube Data API search)', () => {
  const prevKey = config.youtubeApiKey;
  afterEach(() => {
    config.youtubeApiKey = prevKey;
    vi.unstubAllGlobals();
  });

  it('maps search.list + videos.list into ranked hits with durations', async () => {
    config.youtubeApiKey = 'test-key';
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('/search?')) {
        return {
          ok: true,
          json: async () => ({
            items: [
              { id: { videoId: 'aaa' }, snippet: { title: 'Around The World', channelTitle: 'Daft Punk' } },
              { id: { videoId: 'bbb' }, snippet: { title: 'Around The World (Live)', channelTitle: 'Someone' } },
            ],
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'aaa',
              snippet: { title: 'Around The World', channelTitle: 'Daft Punk - Topic' },
              contentDetails: { duration: 'PT3M23S' },
            },
            {
              id: 'bbb',
              snippet: { title: 'Around The World (Live)', channelTitle: 'Someone' },
              contentDetails: { duration: 'PT7M1S' },
            },
          ],
        }),
      } as unknown as Response;
    });

    const hits = await apiFlatSearch('Daft Punk Around The World');
    // The API's relevance order is preserved (rank feeds scoreHit()).
    expect(hits.map((h) => h.videoId)).toEqual(['aaa', 'bbb']);
    expect(hits[0].durationSec).toBe(203);
    expect(hits[1].durationSec).toBe(421);
    expect(hits[0].channel).toBe('Daft Punk - Topic');
    expect(calls.some((c) => c.includes('/videos?'))).toBe(true);
  });

  it('returns nothing without a key, so the caller falls back to yt-dlp', async () => {
    config.youtubeApiKey = '';
    expect(await apiFlatSearch('anything')).toEqual([]);
  });

  it('parses ISO-8601 durations', () => {
    expect(parseIsoDuration('PT3M23S')).toBe(203);
    expect(parseIsoDuration('PT1H2M3S')).toBe(3723);
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('')).toBe(0);
  });
});
