import {
  type CommandMessage,
  type CrossfadePhase,
  type CrossfadeTelemetry,
  type MediaSource,
  type TrackInfo,
} from '@vaporzr/shared';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { QueueManager } from './queue.js';
import { ffmpegLimiter, liveAudioLimiter, spawnWithLimiter, type ProcessLimiter } from '@vaporzr/core/processLimiter';
import { resolveYoutubeVideo, searchAndResolveYoutube, type ResolvedVideo } from '@vaporzr/core/youtube';
import { resolveSuno, probeDuration, cachedSunoAudio, cacheSunoAudio } from '@vaporzr/core/suno';
import { resolveSoundcloudVideo, soundcloudUriToUrl } from '@vaporzr/core/soundcloud';
import { resolveApplePlayback } from '@vaporzr/core/apple';
import { dj, sfxById, type SfxSound } from '@vaporzr/core/soundboard';
import type { AudioTransport } from '@vaporzr/core/transport';
import { librespotDeviceId, type SpotifyBackend } from '@vaporzr/core/librespot';
import { config } from '@vaporzr/core/config';
import { analyzer } from './analyzer.js';
import { LocalFeatureCollector, toAudioFeatures } from './audioFeatures.js';
import { getMeasuredFeatures, rememberMeasuredFeatures } from './featureStore.js';
import { writeJsonAtomicSync } from './jsonFile.js';
import { buildAudioFxChain, clampSpeedFactor, isEqPreset } from './audiofx.js';
import {
  adaptiveCrossfadeMs,
  beatPadMs,
  buildCrossfadeOverlay,
  camelotPairLabel,
  canCrossfade,
  equalPowerIn,
  equalPowerOut,
  handoffBufferMs,
  handoffOffsetMs,
  fadeInPcm,
  keysClash,
  planCrossfade,
  tempoMatchRatio,
} from './crossfade.js';
import { bestBeatPhaseMs, onsetEnvelopePcm } from './tempo.js';
import { PcmFrameAligner } from './pcmFrames.js';
import { killStaleResamplers, trackResampler } from './resamplerRegistry.js';
import { youtubeFallbackResumeMs } from './fallbackResume.js';
import * as EW from '@vaporzr/core/endlesswave';
import { fetchSkipSegments, type SkipSegment } from './sponsorblock.js';
import {
  extractSpotifyId,
  getAudioFeatures,
  spotifyPause,
  spotifyPlay,
  spotifyResume,
  spotifySeek,
  spotifySetShuffle,
  spotifySetVolume,
  searchTracks,
  SpotifyError,
  type ResolvedTrack,
} from '@vaporzr/core/spotify';

/** One native Spotify (librespot) device and one FIFO exist process-wide; track which session currently owns it. */
const librespotOwners = new WeakMap<SpotifyBackend, PlaybackController>();

/** Spawn ffmpeg with slot acquisition and guaranteed cleanup. Transient jobs use
 *  the small transcode pool by default; long-lived pipelines pass their own. */
async function spawnFfmpeg(
  args: string[],
  options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv; stdio?: any; longLived?: boolean } = {},
  limiter: ProcessLimiter = ffmpegLimiter,
): Promise<ChildProcess> {
  const { longLived, ...spawnOptions } = options;
  return spawnWithLimiter(
    limiter,
    () =>
      spawn(config.ffmpegPath, args, { windowsHide: true, ...spawnOptions }) as ChildProcess & {
        on: (event: string, cb: (...args: any[]) => void) => void;
      },
    undefined,
    // A live pipeline (the Spotify resampler) runs for as long as playback
    // does. The limiter's 30-minute ceiling is for hung transcode jobs; it
    // killed a healthy resampler mid-track and the re-arm could land
    // byte-misaligned, which listeners heard as white noise.
    longLived ? 0 : undefined,
  );
}

export type SendFn = (msg: CommandMessage) => void;

/** Measured (local) and/or Spotify-catalog audio features for crossfading. */
interface TrackAudioMeta {
  tempo: number | null;
  key: number | null;
  mode: number | null;
  energy: number | null;
}

/**
 * A crossfade transition scheduled against the outgoing track's actual PCM
 * content (48 kHz stereo frames) instead of a wall-clock timer. Wall timers
 * drift from what the room hears by librespot's load latency and the stream
 * buffer; the mix stream itself is the only exact clock.
 */
interface ContentCue {
  uri: string;
  /** Outgoing content frame at which the track ends and the next begins. */
  endFrame: number;
  /** Outgoing content frame where the blend overlay's first sample is added. */
  overlayStartFrame: number;
  overlay: Buffer | null;
  /** Optional volume fade (key-clash quick cut / sequential fade fallback). */
  fadeStartFrame: number | null;
  fadeMs: number;
  ended: boolean;
}

/** Clamp a sample value to the signed-16-bit range. */
function clampPcm(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

/**
 * RMS energy envelope of 48 kHz stereo Int16 PCM in fixed-size frame bins
 * (240 frames = 5 ms by default). Used to correlate the device queue against
 * the bridge head: energy envelopes survive different encodes/mastering that
 * defeat sample-level matching, while still locking tempo-matched content.
 */
function pcmEnvelope(pcm: Buffer, startFrame: number, frames: number, binFrames = 240): Float64Array {
  const bins = Math.max(0, Math.floor(frames / binFrames));
  const out = new Float64Array(bins);
  for (let b = 0; b < bins; b++) {
    const base = (startFrame + b * binFrames) * 4;
    let sum = 0;
    for (let f = 0; f < binFrames; f++) {
      const i = base + f * 4;
      const l = pcm.readInt16LE(i);
      const r = pcm.readInt16LE(i + 2);
      sum += (l * l + r * r) / 2;
    }
    out[b] = Math.sqrt(sum / binFrames);
  }
  return out;
}

/** How long before a track ends we re-resolve the next one. The early warm in
 *  schedulePreload normally has it done already; this is the backstop for a
 *  track queued mid-play, so it must outlast a slow proxied resolve. */
const PRELOAD_LEAD_MS = 45_000;
/** How long a resolved stream URL stays usable for the NEXT track. Deliberately
 *  shorter than PLAYBACK_CACHE_TTL_MS: the URL is bound to the proxy exit that
 *  minted it, so one warmed at the start of a long track can outlive that
 *  session and 403 on the handoff. Anything older is re-resolved. */
const PRELOAD_FRESH_MS = 4 * 60 * 1000;
/** How long a resolved stream URL stays reusable before being re-resolved.
 *  googlevideo URLs are bound to the IP that minted them AND carry their own
 *  `expire` stamp, so a long-lived cache is a liability: once the proxy session
 *  rotates, every cached URL 403s. Kept short enough that a requeue/restart
 *  still starts instantly, but stale URLs are re-resolved well before that. */
const PLAYBACK_CACHE_TTL_MS = 25 * 60 * 1000;

/** Is a cached stream URL still fresh enough to hand to the next track?
 *  `savedAt` is when the URL was RESOLVED, not when it was persisted. */
export function streamCacheEntryIsFresh(savedAt: number | undefined, now = Date.now()): boolean {
  if (!savedAt) return false;
  return now - savedAt < PRELOAD_FRESH_MS;
}
/** Debounce before the stream cache is flushed to `stream-cache.json`. */
export const STREAM_CACHE_SAVE_DEBOUNCE_MS = 4000;

/** Clamp a remote seek request into a usable position.
 *
 *  Panel/bridge/Discord callers can send a string, null or NaN. Unvalidated that
 *  reached ffmpeg as `-ss NaN` and setTimeout as `NaN` (which fires at once), so
 *  a bad seek could skip the track outright. Returns null when unusable.
 *  The 250 ms tail margin keeps a seek from scheduling an end in the past. */
export function clampSeekMs(value: unknown, durationMs: number): number | null {
  const raw = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(raw)) return null;
  const limit = durationMs > 0 ? Math.max(0, durationMs - 250) : Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.min(Math.round(raw), limit));
}
/** Resample librespot's 44.1 kHz PCM to Discord's 48 kHz, plus R128 loudness
 *  normalization so Spotify and YouTube/EW tracks land at the same target. A
 *  per-session effect filter string (upbeat/slowed/bass) is appended last so
 *  it rides on top of the loudness normalization. */
const RESAMPLE_ARGS = (fx: string): string[] => [
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  's16le',
  '-ar',
  '44100',
  '-ac',
  '2',
  '-i',
  'pipe:0',
  '-ar',
  '48000',
  '-ac',
  '2',
  '-af',
  fx ? `${config.audioNormFilter},afade=t=in:st=0:d=0.4,${fx}` : `${config.audioNormFilter},afade=t=in:st=0:d=0.4`,
  '-f',
  's16le',
  'pipe:1',
];

/**
 * Queue-side stall recovery must never run while a deck set owns the PCM sink:
 * re-issuing the queue track tears down the very stream the deck mixer feeds.
 */
export function stallRecoveryAllowed(deckEngaged: boolean | undefined): boolean {
  return !deckEngaged;
}

export class PlaybackController {
  private endTimer: NodeJS.Timeout | null = null;
  /** Track uri the current end timer was scheduled for (guards against double-advance). */
  private endUri: string | null = null;
  private preloadTimer: NodeJS.Timeout | null = null;
  /** Fires shortly before a track ends to overlay the next track's head (crossfade). */
  private crossfadeTimer: NodeJS.Timeout | null = null;
  /** Delayed start of a sequential fade (tracked so a skip/pause cancels it). */
  private sequentialFadeTimer: NodeJS.Timeout | null = null;
  /** Delayed non-Spotify overlay start (adaptive blends start later, not early). */
  private overlayDelayTimer: NodeJS.Timeout | null = null;
  /** Wall/pause-safe handoff after a native crossfade overlay has been delivered. */
  private overlayHandoffTimer: NodeJS.Timeout | null = null;
  private overlayHandoffUri: string | null = null;
  /**
   * Drains the tail of a content-anchored crossfade when librespot reaches EOF
   * before the metadata end: the remaining overlay plays over generated silence
   * instead of being abandoned (which left the blend chopped off and the handoff
   * firing early).
   */
  private overlayDrainTimer: NodeJS.Timeout | null = null;
  private overlayDrainUri: string | null = null;
  /** Timer waiting for go-librespot to actually switch to the incoming track. */
  private bridgeArmTimer: NodeJS.Timeout | null = null;
  /** Per-track tempo/key/energy metadata cache (local measured + Spotify API). */
  private readonly audioMetaCache = new Map<string, { meta: TrackAudioMeta; at: number }>();
  /** Head of the next track pre-rendered minutes ahead of the crossfade window. */
  private preRenderedHead: {
    uri: string;
    xfadeMs: number;
    bridgeMs: number;
    ratio: number;
    outTempo: number | null;
    pcm: Buffer;
  } | null = null;
  /** In-flight pre-render task; `decode` (once started) can be shared with startCrossfade. */
  private preRenderTask: {
    uri: string;
    xfadeMs: number;
    ratio: number;
    outTempo: number | null;
    decode?: Promise<Buffer | null>;
    promise: Promise<void>;
  } | null = null;
  private preRenderGen = 0;
  /** Live crossfade/tail-fade length in ms (0 = off). Set per guild at runtime. */
  private xfadeMs = config.crossfadeOverlap ? config.crossfadeMs : 0;
  /** Live crossfade phase/telemetry, surfaced in /health and the panel. */
  private xfadePhase: CrossfadePhase = 'idle';
  private xfadeLast: CrossfadeTelemetry['last'] = null;
  private xfadeCounters = {
    blends: 0,
    bridges: 0,
    fallbackFades: 0,
    bridgeGaps: 0,
    loadSamples: 0,
    loadTotalMs: 0,
    loadMaxMs: 0,
  };
  private bridgeStartedAt = 0;
  private bridgeFirstPcmAt = 0;
  /** Seek offset for the track we crossfaded into; consumed by play(). */
  private pendingXfadeSeekMs = 0;
  /** Offset the CURRENT stream started at (crossfade handoff); 0 for normal starts. */
  private currentStartOffsetMs = 0;
  /** Content frame (48 kHz stereo) of the next native-Spotify PCM sample written. */
  private trackContentFrame = 0;
  /** Uri the content counter belongs to (null = not tracking a native Spotify track). */
  private trackContentUri: string | null = null;
  /** Content-aligned crossfade/end cue for the current native Spotify track. */
  private contentCue: ContentCue | null = null;
  /**
   * Incoming-head PCM decoded during a crossfade, kept to cover librespot's
   * start latency after the handoff. Spotify Connect has no second stream: the
   * blend overlay ends exactly when the outgoing track does, and the next
   * Spotify track then takes 1-3s to actually produce PCM. That silence is the
   * "awkward pause" the room hears. The bridge plays the same head content from
   * the cached YouTube match at realtime pace until Spotify's own PCM arrives.
   */
  private pendingBridge: { uri: string; pcm: Buffer; startMs: number; ratio: number } | null = null;
  private bridgePcm: Buffer | null = null;
  private bridgeUri: string | null = null;
  private bridgeTimer: NodeJS.Timeout | null = null;
  private bridgeFadeLeft = 0;
  /** The device has been re-issued for this track: PCM from now on is the incoming one. */
  private bridgeArmed = false;
  /** Last time the Spotify resampler delivered PCM (bridge hand-over signal). */
  private lastSpotifyPcmAt = 0;
  /** Native track position (ms) of the first bridge sample. */
  private bridgeStartMs = 0;
  /** Tempo ratio of the bridge head (native ms advanced per played ms). */
  private bridgeRatio = 1;
  /** How much bridge audio has been queued to the mix stream. */
  private bridgePlayedMs = 0;
  /** Wall-clock anchor for pacing the bridge feed (0 = not pacing yet). */
  private bridgeClockAt = 0;
  /** Bridge audio queued since the anchor, in ms of 48 kHz playback. */
  private bridgeFedMs = 0;
  /** When the bridge paused on a user pause (0 = running), for clock rebasing. */
  private bridgePausedAt = 0;
  /**
   * Spotify's 48 kHz resampler output held during the bridge instead of being
   * written straight into the mix stream. Writing both here directly interleaved
   * 20 ms bridge slices between 100 ms Spotify chunks (and inside the DAVE gate),
   * which is heard as stutter. `bridgeTick` is the single writer and mixes the
   * two cleanly in equal-power crossfade.
   */
  private bridgeSpotifyQueue: Buffer[] = [];
  private bridgeSpotifyBytes = 0;
  /** When the bridge's PCM queue ends, first drop the amount Spotify already covered. */
  private bridgeSpotifyBaseMs = 0;
  /** Native content (ms) just past the last Spotify PCM frame received while bridged. */
  private bridgeSpotifyInputEndMs = 0;
  /**
   * How far into the incoming track the device is told to start when a bridge
   * will play first. The bridge covers this content from the pre-rendered head,
   * so Spotify's first PCM (starting at base + preRoll) lines up with the
   * bridge's frontier without any fast-forward/skip â€” the room hears one
   * continuous timeline across the hand-over.
   */
  private bridgePreRollContentMs = 0;
  /** Initial position requested from the device for the bridged track. */
  private bridgeSpotifyStartMs = 0;
  /**
   * The bridgeâ†’Spotify fade finished: the queued Spotify PCM is now drained at
   * realtime pace through `feedOutgoingPcm` instead of being flushed into the
   * mix stream. Flushing added ~preRoll of pipeline latency that accumulated
   * on every bridged track; draining keeps the backlog inside this queue at a
   * constant depth and the content clock exact.
   */
  private bridgeDraining = false;
  /**
   * The full decoded bridge head (the same buffer `bridgePcm` subarrays into),
   * kept so the device queue can be MEASURed against it at the switch. The
   * queue head's assumed content position (device start + preRoll) is only a
   * request: the FIFO/resampler pipeline still holds up to ~1 s of the previous
   * track's tail, the decoder has priming, and the YouTube match may not start
   * exactly where the Spotify track does. Any of those shifts the first queued
   * frame by hundreds of ms — heard as the incoming song stopping abruptly and
   * repeating (2026-12-26). Correlation finds the true offset instead.
   */
  private bridgeFullPcm: Buffer | null = null;
  /** True once `measureBridgeAlignment` has committed a correction for this bridge. */
  private bridgeAlignMeasured = false;
  /** Measured queue-head correction in ms (actual minus assumed); 0 when inconclusive. */
  private bridgeAlignOffsetMs = 0;
  /** Bytes available when alignment was last attempted (retry only as data grows). */
  private bridgeAlignLastTryBytes = 0;
  /** Avoid repeating the inconclusive log every retry for the same bridge. */
  private bridgeAlignInconclusiveLogged = false;
  /** 20 ms of 48 kHz stereo s16. */
  private static readonly BRIDGE_SLICE_BYTES = 3_840;
  /**
   * How far ahead of realtime the bridge feeds the mix stream. The player
   * consumes one frame per tick, so a feed that is exactly realtime has no
   * margin: any timer delay becomes a missed frame (audible stutter).
   */
  private static readonly BRIDGE_LEAD_MS = 200;
  /** How much incoming head to keep for covering the Spotify start. */
  private static readonly BRIDGE_MAX_MS = 12_000;
  /** Default native content covered by the bridge before Spotify takes over. */
  private static readonly BRIDGE_PREROLL_MS = 5_000;
  /** Fade applied when Spotify's own PCM takes over. */
  private static readonly BRIDGE_FADE_MS = 300;
  /** Spotify PCM to have buffered before starting the bridgeâ†’Spotify fade. */
  private static readonly BRIDGE_FADE_TRIGGER_BYTES = 100 * 192;
  /** Defensive cap on bridgeSpotifyQueue (~2 s): hand over immediately past it. */
  private static readonly BRIDGE_SONG_BUFFER_MAX_BYTES = 12 * 192_000;
  /** ± window searched when measuring the device queue's true content offset. */
  private static readonly BRIDGE_ALIGN_SEARCH_MS = 2_000;
  /** Device PCM window correlated against the bridge head (5 ms envelope bins). */
  private static readonly BRIDGE_ALIGN_WINDOW_MS = 2_400;
  /** Queued Spotify PCM required before measuring (minimum envelope window). */
  private static readonly BRIDGE_ALIGN_MIN_BYTES = 480 * 192;
  /** Strong single-segment correlation that stands on its own. */
  private static readonly BRIDGE_ALIGN_STRONG_CORR = 0.65;
  /** Weaker correlation accepted only when both segments agree on the offset. */
  private static readonly BRIDGE_ALIGN_AGREE_CORR = 0.15;
  /** Consecutive track-start failures, to avoid silently draining the queue. */
  private playFailures = 0;
  /** Tracks skipped in a row because they could not start (backend down). */
  private consecutiveSkips = 0;
  /** A start failed because the voice link was not Ready. The automatic rejoin
   *  must resume the track even though the failure path paused the queue. */
  private resumeOnReconnect = false;
  /** Set by an explicit pause and cleared only by a deliberate play/resume/nav.
   *  Background autoplay/mood refills must never enqueue or start while true. */
  private pausedByUser = false;
  /** Pending retry of a track that failed to start. */
  private startRetryTimer: NodeJS.Timeout | null = null;
  /** A start that neither played nor errored (a superseded/blocked play) must
   *  not leave the room silent forever; re-issue it once after this long. */
  private startWatchdog: NodeJS.Timeout | null = null;
  /** True while advancing because a stream ended on its own (keeps the xfade seek). */
  private fromNaturalEnd = false;
  private spotifyProgress: NodeJS.Timeout | null = null;
  /** PCM bytes seen on the previous progress tick (genuine-end detection). */
  private lastSpotifyBytes = 0;
  /** Uri of the Spotify track whose feed we already re-issued once. A second
   *  stall for the SAME track means the re-issue did not restore audio, so we
   *  stop re-issuing and play the YouTube match instead of sitting in silence. */
  private stallReissueUri: string | null = null;
  /** When the current Spotify track started â€” used to sanity-check the PCM-derived
   *  position against real time (a stale counter can report "past the end" while
   *  the listener is still hearing the song, which used to cut tracks short). */
  private spotifyTrackStartedAt = 0;
  private spotifyRetry: NodeJS.Timeout | null = null;
  /** Consecutive 429 retries, drives the backoff so we can't re-drain the daily quota. */
  private spotifyRetryAttempts = 0;
  private positionTimer: NodeJS.Timeout | null = null;
  /** Last time the Spotify-feed stall recovery re-issued playback (debounce). */
  private lastStallRecoveryAt = 0;
  /** URI + timestamp of the last play() start, to ignore a duplicate play() for
   *  the same track fired within milliseconds (an end-timer racing a stream-end
   *  tears down each other's PCM feed, leaving silence the watchdog then
   *  "recovers" by restarting the track from the top). */
  private lastPlayUri: string | null = null;
  private lastPlayStartedAt = 0;
  private currentUri: string | null = null;
  /** Repeat-loop breaker: uri + count of consecutive replays that produced
   *  almost no audio. A dead stream used to be able to replay itself forever,
   *  which the panel showed as a track stuck looping at 0â€“1s. */
  private fastReplayUri: string | null = null;
  private fastReplayCount = 0;
  /** Device we last successfully issued Spotify commands to (librespot). */
  private spotifyDeviceId?: string;
  /** Once Spotify reports an app-quota 429, avoid repeating the command for a
   *  while; Spotify tracks can continue through the YouTube fallback meanwhile. */
  private spotifyPlaybackBlockedUntil = 0;
  /** Video of the server-side stream (YouTube or Spotify-fallback). */
  private currentVideo: ResolvedVideo | null = null;
  /** SponsorBlock segments for the current YouTube track (empty otherwise). */
  private sponsorSkips: SkipSegment[] = [];
  /** Per-guild SponsorBlock toggle (default on). */
  private sponsorEnabled = true;

  setSponsorBlock(on: boolean): void {
    this.sponsorEnabled = Boolean(on);
    if (!this.sponsorEnabled) this.sponsorSkips = [];
  }
  /** YouTube videoId of the last-started server-side stream. Used to prevent
   *  a Spotifyâ†’YouTube fallback from accidentally replaying the exact same
   *  video that just finished. */
  private lastYoutubeVideoId: string | null = null;
  /** The queue track that `lastYoutubeVideoId` belonged to, so a RESTART of the
   *  same track isn't mistaken for the next track resolving to the same upload. */
  private lastYoutubeVideoUri = '';
  /** Source of the track being left behind (drives visualizer PIP cleanup). */
  private lastSource: MediaSource | null = null;
  /** True while a Spotify track is being played via YouTube (no Spotify device). */
  private spotifyFallback = false;
  private resampler: ChildProcess | null = null;
  /** Resamplers whose stdio listeners are already attached (one write per chunk). */
  private pcmBound = new WeakSet<ChildProcess>();
  /**
   * Every resampler child that has not exited yet. `resampler` tracks only the
   * current one, so a child abandoned by an error path used to keep its
   * live-audio slot forever: the pool filled with idle ffmpeg processes and
   * every new track died with "Process queue timeout".
   */
  private readonly pcmChildren = new Set<ChildProcess>();
  /** The PCM writer belonging to each bound resampler, so it can be re-installed. */
  private pcmWriters = new WeakMap<ChildProcess, (data: Buffer) => boolean>();
  /** Which resampler's writer is currently installed on librespot (see setPcmHandler). */
  private pcmHandlerOwner: ChildProcess | null = null;
  /**
   * Handler installed on librespot between resamplers: swallows PCM but keeps
   * the shared frame aligner's carry in step, so the next resampler starts on
   * a 4-byte stereo-frame boundary instead of byte-shifted noise.
   */
  private readonly drainSpotifyPcm = (data: Buffer): boolean => {
    this.pcmAligner.push(data);
    return true;
  };
  /**
   * Generation of the resampler that SHOULD be current. A spawn resolves
   * asynchronously; without this a second startSpotifyFeed() while the first
   * spawn is in flight spawned a second ffmpeg. Only `this.resampler` was ever
   * killed, so the extra one lived (and held a live-audio slot) until the
   * process restarted, and whichever resolved last owned the PCM handler.
   */
  private resamplerGen = 0;
  /** A resampler spawn is in flight; don't start another one. */
  private resamplerStarting = false;
  /** Rate limit for forwarding the resampler's stderr. */
  private lastResamplerStderrAt = 0;
  /** Frame-aligns the decoder byte stream before the resampler writer (see
   *  pcmFrames.ts). Controller-level, NOT per-resampler: alignment is a
   *  property of the continuous decoder stream, and must survive a resampler
   *  swap â€” a whole aligned chunk dropped during the swap stays aligned. */
  private pcmAligner = new PcmFrameAligner();
  /**
   * Independent liveness supervisor for the Spotify PCM feed. The stall watchdog
   * only looks while `expectingPcm` is armed; when that flag goes missing (a
   * torn-down stream, a replaced resampler, a source switch mid-track) the queue
   * keeps reporting "playing" with the position climbing from librespot's own
   * byte counter while the room hears silence. This samples the transport
   * directly instead of trusting a flag, and repairs in escalating steps.
   */
  private feedSupervisor: NodeJS.Timeout | null = null;
  private feedTrackUri: string | null = null;
  private feedDrySince = 0;
  private feedRepairs = 0;
  /** Throttle for rebuilds requested by PCM arriving with no mix stream. */
  private lastOrphanRepairAt = 0;
  private lastFeedRepairAt = 0;
  /** How long a feed may go without depositing a single chunk before it counts as dry. */
  private static readonly FEED_DRY_MS = 12_000;
  /** A dry reading must persist this long before the first repair (absorbs seeks/joins). */
  private static readonly FEED_CONFIRM_MS = 8_000;
  /** Minimum spacing between repairs, so an escalation cannot spin. */
  private static readonly FEED_REPAIR_GAP_MS = 15_000;
  /** uri -> resolved video, so a preloaded next track starts instantly. */
  private streamCache = new Map<string, ResolvedVideo>();
  /** URIs with a prefetch resolver running, so warm passes never duplicate work. */
  private prefetching = new Set<string>();
  /** When each cached stream URL was resolved (the file's savedAt is this too). */
  private streamCacheAt = new Map<string, number>();
  private static readonly STREAM_CACHE_MAX = 500;
  /** Debounced save of streamCache to disk (restart / requeue instant start). */
  private cacheSaveTimer: NodeJS.Timeout | null = null;
  /** Tempo factor for /upbeat & /slowed (1 = normal; 1.25 = Nightcore, 0.85 = slowed). */
  private speedFactor = 1;
  /** Bass boost gain in dB (0 = off). */
  private bassBoostDb = 0;
  /** Session EQ preset ('flat' adds nothing). */
  private eqPreset = 'flat';
  /** True when loudness normalization (loudnorm, -14 LUFS) is active. */
  private loudnormOn = true;
  /** Ambient intermission (queue-end): a quiet curated lo-fi track, looping. */
  private ambientActive = false;
  private ambientQueryIdx = 0;
  private static readonly AMBIENT_QUERIES = [
    'ambient music mix',
    'lofi hip hop mix',
    'chill ambient study music',
    'downtempo chill mix',
  ];
  /** Invalidates in-flight play() calls when skip/previous/stop changes the cursor. */
  private playGeneration = 0;
  /** Spotify track URIs refused by go-librespot (region/catalog restriction) and when we learned that. */
  private readonly unplayableSpotifyUris = new Map<string, number>();
  /** Poll timer watching a just-issued Spotify track until the device confirms it or refuses it. */
  private unplayableTimer: ReturnType<typeof setTimeout> | null = null;
  /** Alternative Spotify releases already tried for the current failing track (guards against release loops). */
  private unplayableAltKey = '';
  private readonly unplayableAltTried = new Set<string>();
  private unplayableRecoveryActive = false;
  /** True while this session holds the shared native Spotify device. */
  private librespotClaimed = false;
  private lastMultiGuildDeviceWarnAt = 0;
  /**
   * Timestamp until which a track start is considered in flight. The stall
   * watchdog used to fire while a natural-advance play() was still resolving
   * (device lookup, DAVE handshake): state.track still held the OLD track, so
   * its resync dragged the queue cursor back and re-issued the old song â€”
   * both plays then ran concurrently and listeners heard the new track start,
   * swap back, and restart. Recovery bails while a start is resolving.
   */
  private startGuardUntil = 0;
  /** Position to resume from after a stall-driven Spotify re-issue, so a
   *  dried-up feed continues where it stopped instead of restarting at 0. */
  private stallResumeMs = 0;
  private stallResumeUri: string | null = null;
  /** Cumulative number of tracks that have started playing. */
  tracksPlayed = 0;

  /** Measures energy/tempo/key from the audio we decode for each track. */
  private featureCollector = new LocalFeatureCollector();

  constructor(
    private queue: QueueManager,
    private sendVisualizer: SendFn,
    private voice: AudioTransport,
    private librespot: SpotifyBackend | null = null,
  ) {
    this.loadStreamCache();
    // When the voice link drops mid-track and comes back, resume the current
    // track where it left off instead of letting the queue silently skip it.
    this.voice.setOnVoiceReconnect(() => {
      void this.resumeAfterReconnect();
    });
    // Joining a fresh voice link must not inherit a resampler/feed from the
    // previous channel or an orphaned session: that leftover competed with the
    // first track and was heard as garbled, sped-up audio (2026-12-31).
    this.voice.setOnVoiceLinkJoined?.(() => {
      this.stopSpotifyFeed();
      this.resetContentClock();
    });
    // Measure what we play, so `V@shuffle smart|arc|key` can order the tracks the
    // feature mirror does not know (see audioFeatures.ts).
    this.voice.setFeatureTap((data) => this.featureCollector.feed(data));
    // A stream refused at byte 0 used to end with the queue silently skipping to
    // the next track â€” indistinguishable from a short song. Name the track and
    // the reason instead, so the owner can actually fix the cookies.
    this.voice.setOnStreamRefused((detail) => {
      const track = this.queue.getCurrentTrack();
      console.warn(`[playback] stream refused for "${track?.name ?? 'unknown track'}" (${detail})`);
      // googlevideo URLs are bound to the proxy exit that minted them. A 403 at
      // byte 0 means the cached URL is dead (or its exit rotated); dropping it
      // here lets the next play/resolve mint a fresh URL instead of replaying
      // the same refused stream forever.
      if (track?.uri) {
        this.streamCache.delete(track.uri);
        this.streamCacheAt.delete(track.uri);
      }
      if (this.onStreamRefused) this.onStreamRefused(detail, track?.name, track?.source);
    });
    if (typeof this.voice.setOnAudioBad === 'function') {
      this.voice.setOnAudioBad((detail, trackName) => {
        this.lastAudioBadAt = Date.now();
        const named = trackName ?? this.playingTrack()?.name ?? this.queue.getState().track?.name ?? 'unknown track';
        console.warn(`[playback] audio bad for "${named}" â€” ${detail}`);
        if (this.onAudioBad) this.onAudioBad(detail, named);
      });
    }
    // Independent feed liveness: the stall watchdog is disarmed whenever
    // `expectingPcm` goes missing, which is exactly when a Spotify track plays on
    // silently. This watches the transport itself and repairs the feed.
    this.startFeedSupervisor();
  }

  /**
   * Called by VoiceManager once the voice link recovers (including the
   * automatic rejoin after a dropped link). Re-arm the source so the queue
   * picks up where it left off instead of waiting for a play press: the
   * Spotify feed is restarted, a server stream is re-issued and seeked, all
   * through reattachAfterRejoin().
   */
  private async resumeAfterReconnect(): Promise<void> {
    const state = this.queue.getState();
    const pending = this.resumeOnReconnect;
    if (!state.playing && !pending) return;
    const track = state.track;
    if (!track) return;
    const pos = state.positionMs ?? 0;
    if (track.durationMs && pos >= track.durationMs - 1500) return;
    this.resumeOnReconnect = false;
    console.log(`[playback] voice link recovered â€” resuming "${track.name}" from ${Math.round(pos / 1000)}s`);
    if (!state.playing) this.queue.setState({ playing: true });
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
    try {
      // Rebuilds the feed for whichever source is current (Spotify PCM or the
      // ffmpeg stream) and seeks back to the audible position.
      await this.reattachAfterRejoin();
    } catch (err) {
      console.warn(`[playback] resume after reconnect failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Load previously resolved stream URLs from disk. YouTube stream URLs are
   * signed and decay in a few hours, so anything older than the TTL (or that
   * failed to carry a URL) is dropped â€” a restart then starts instant for
   * recently-played tracks instead of re-running yt-dlp.
   */
  loadStreamCache(): void {
    try {
      const file = path.join(config.dataDir, 'stream-cache.json');
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Array<{
        uri: string;
        savedAt: number;
        video: ResolvedVideo;
      }>;
      const cutoff = Date.now() - PLAYBACK_CACHE_TTL_MS;
      let restored = 0;
      for (const entry of raw) {
        if (!entry || !entry.video || !entry.video.streamUrl) continue;
        if (entry.savedAt < cutoff) continue;
        // A URL whose own `expire` stamp has passed can only 403 â€” drop it.
        const expire = Number(/[?&]expire=(\d+)/.exec(entry.video.streamUrl)?.[1] ?? 0);
        if (expire > 0 && expire * 1000 < Date.now()) continue;
        this.streamCache.set(entry.uri, entry.video);
        this.streamCacheAt.set(entry.uri, entry.savedAt);
        restored++;
      }
      if (restored > 0) console.log(`[playback] restored ${restored} cached stream URL(s)`);
    } catch (err) {
      console.warn(`[playback] could not load stream cache: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Debounced persist of the resolved-stream cache (dedupes across a burst). */
  scheduleCacheSave(): void {
    if (this.cacheSaveTimer) clearTimeout(this.cacheSaveTimer);
    this.cacheSaveTimer = setTimeout(() => {
      this.cacheSaveTimer = null;
      try {
        const cutoff = Date.now() - PLAYBACK_CACHE_TTL_MS;
        const rows: Array<{ uri: string; savedAt: number; video: ResolvedVideo }> = [];
        for (const [uri, video] of this.streamCache) {
          if (!video.streamUrl) continue;
          // savedAt must be when the URL was RESOLVED, not when we saved the
          // file. Using the save time refreshed the age of every entry on every
          // save, so a stale (IP-bound) URL never expired and kept 403ing.
          rows.push({ uri, savedAt: this.streamCacheAt.get(uri) ?? Date.now(), video });
        }
        // Keep the file small: only retain entries still inside the TTL.
        const fresh = rows.filter((r) => Date.now() - r.savedAt < PLAYBACK_CACHE_TTL_MS);
        writeJsonAtomicSync(path.join(config.dataDir, 'stream-cache.json'), fresh, 0);
      } catch (err) {
        console.warn(`[playback] could not persist stream cache: ${err instanceof Error ? err.message : err}`);
      }
    }, 4000);
    this.cacheSaveTimer!.unref?.();
  }

  /**
   * Warm the YouTube match for a Spotify track in the background. Called when a
   * feed stalls, so the fallback that usually follows has its stream URL ready
   * instead of spending another ~7s resolving against YouTube's anti-bot wall.
   */
  /** A cached video entry only when it is still inside the signed-URL TTL. */
  private freshCachedVideo(uri: string): ResolvedVideo | undefined {
    const video = this.streamCache.get(uri);
    if (!video) return undefined;
    return streamCacheEntryIsFresh(this.streamCacheAt.get(uri)) ? video : undefined;
  }

  /** A cached stream URL only when it is still inside the signed-URL TTL. */
  private freshStreamUrl(uri: string): string | undefined {
    return this.freshCachedVideo(uri)?.streamUrl;
  }

  private async resolveYoutubeMatch(track: TrackInfo): Promise<ResolvedVideo | null> {
    const query = `${track.name} ${(track.artists ?? []).join(' ')}`.trim();
    if (!query) return null;
    return searchAndResolveYoutube(query, {
      name: track.name,
      artists: track.artists,
      durationMs: track.durationMs,
    });
  }

  private prefetchYoutubeMatch(current: TrackInfo): void {
    if (this.freshStreamUrl(current.uri)) return;
    const query = `${current.name} ${(current.artists ?? []).join(' ')}`.trim();
    if (!query) return;
    void searchAndResolveYoutube(query, {
      name: current.name,
      artists: current.artists,
      durationMs: current.durationMs,
    })
      .then((video) => {
        if (video?.streamUrl) this.cacheSet(current.uri, video);
      })
      .catch(() => {
        /* the fallback will try again if it ever needs to */
      });
  }

  /** Set a cache entry and schedule its persistence. */
  cacheSet(uri: string, video: ResolvedVideo): void {
    this.streamCache.set(uri, video);
    this.streamCacheAt.set(uri, Date.now());
    if (this.streamCache.size > PlaybackController.STREAM_CACHE_MAX) {
      const firstKey = this.streamCache.keys().next().value;
      if (firstKey !== undefined) {
        this.streamCache.delete(firstKey);
        this.streamCacheAt.delete(firstKey);
      }
    }
    this.scheduleCacheSave();
  }

  /** Public read accessor for the resolved-stream cache (used by tests + status). */
  cachedStream(uri: string): ResolvedVideo | undefined {
    return this.streamCache.get(uri);
  }

  /** Callback fired when a track finishes (or is skipped). Useful for Endless Wave auto-queue. */
  onTrackEnd: ((endedTrack: TrackInfo) => void) | null = null;
  /** Fired only when the current track is abandoned early (manual skip / jump /
   *  voteskip) â€” never on a natural end. Lets the mini-games tell "played
   *  through" from "the room skipped it". */
  onTrackSkipped: ((skippedTrack: TrackInfo) => void) | null = null;
  /** Set while advancing due to a natural end, so next() can tell the two apart. */
  private naturalAdvance = false;
  /** Callback fired when the queue runs dry (last track ended, nothing to advance). */
  onQueueEnd: (() => void) | null = null;
  /** Callback fired when playback stops because several tracks in a row failed
   *  to start, or because a repeat loop was abandoned. Optional detail lets the
   *  notice say which. */
  onPlaybackStalled: ((detail?: string) => void) | null = null;
  /** Callback fired when a stream is refused before its first byte or dies after
   *  retries are exhausted. Distinct from a stall: the queue and bot are fine —
   *  the media source is the problem. `source` lets the notice give source-specific
   *  advice (Suno cookie/proxy vs YouTube cookies/PO token). */
  onStreamRefused: ((detail: string, trackName?: string, source?: string) => void) | null = null;
  /** Callback fired when the outgoing PCM stream looks like sustained broadband
   *  noise instead of decoded audio (e.g. a bad decode or an encryption mismatch). */
  onAudioBad: ((detail: string, trackName?: string) => void) | null = null;
  /** Wall-clock of the last broadband-noise report, for /health. */
  lastAudioBadAt: number | null = null;

  /** Surface sustained-noise detections to the bridge / UI so they can be acted on. */
  setOnAudioBad(cb: ((detail: string, trackName?: string) => void) | null): void {
    this.onAudioBad = cb ?? null;
  }

  /** Route visualizer-targeted state messages (only the primary session broadcasts). */
  setSendVisualizer(fn: SendFn): void {
    this.sendVisualizer = fn;
  }

  /** Kick off stream-URL resolution in the background the moment a track is
   *  queued. play() then starts the instant the voice-channel join completes
   *  instead of serially waiting 5-20s on yt-dlp afterwards. The YouTube
   *  resolver dedupes by query key, so play() reuses this exact resolve. */
  prefetchStream(track: ResolvedTrack | TrackInfo): void {
    if ((track as ResolvedTrack).streamUrl) return;
    // Skip a warm entry, but REFRESH a stale one: the URL is bound to the proxy
    // exit that minted it, so one resolved long ago can 403 when it finally plays.
    if (this.streamCache.has(track.uri) && streamCacheEntryIsFresh(this.streamCacheAt.get(track.uri))) {
      return;
    }
    const uri = track.uri;
    // Several warm passes can name the same track (advance, preload timer, a
    // panel add). Without this, each one spawns its own resolver.
    if (this.prefetching.has(uri)) return;
    this.prefetching.add(uri);
    void (async () => {
      try {
        let video: ResolvedVideo | null = null;
        if (track.source === 'youtube') {
          video = await resolveYoutubeVideo(uri.replace('youtube:video:', ''));
        } else if (track.source === 'apple') {
          video = await resolveApplePlayback(track);
        } else if (track.source === 'soundcloud') {
          video = await resolveSoundcloudVideo(soundcloudUriToUrl(uri));
        } else if (track.source === 'spotify') {
          // Only worth pre-resolving YouTube when the Spotify device can't play it.
          if (config.spotifyPreferYoutube || !this.librespot?.isRunning()) {
            const query = `${track.name} ${(track.artists ?? []).join(' ')}`.trim();
            video = await searchAndResolveYoutube(query, {
              name: track.name,
              artists: track.artists,
              durationMs: track.durationMs,
              // Background preload: nobody is waiting, so let the accuracy path
              // check more candidates instead of settling for the fast-path hit.
              patienceMs: 30_000,
            });
          }
        }
        if (video) this.cacheSet(uri, video);
      } catch (err) {
        console.warn(`[playback] prefetch failed for ${uri}:`, err instanceof Error ? err.message : err);
      } finally {
        this.prefetching.delete(uri);
      }
    })();
  }

  /** Feed the live PCM spectrum analyzer (only the primary session should). */
  setAnalyzerTap(enabled: boolean): void {
    this.voice.setSpectrumTap(enabled ? (data) => analyzer.feedPcm(data) : null);
  }

  /** Repeat-current-track mode (natural ends replay instead of advancing). */
  setRepeat(on: boolean): void {
    const changed = this.queue.getState().repeat !== on;
    this.queue.setState({ repeat: on });
    if (changed) console.log(`[playback] repeat ${on ? 'on' : 'off'}`);
  }

  private clearEndTimer(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.endUri = null;
    this.clearOverlayHandoff();
  }

  private clearPreloadTimer(): void {
    if (this.preloadTimer) {
      clearTimeout(this.preloadTimer);
      this.preloadTimer = null;
    }
  }

  private clearOverlayDelay(): void {
    if (this.overlayDelayTimer) {
      clearTimeout(this.overlayDelayTimer);
      this.overlayDelayTimer = null;
    }
  }

  private clearOverlayHandoff(): void {
    if (this.overlayHandoffTimer) clearTimeout(this.overlayHandoffTimer);
    this.overlayHandoffTimer = null;
    this.overlayHandoffUri = null;
  }

  private clearOverlayDrain(): void {
    if (this.overlayDrainTimer) clearTimeout(this.overlayDrainTimer);
    this.overlayDrainTimer = null;
    this.overlayDrainUri = null;
  }

  private clearCrossfadeTimer(): void {
    if (this.crossfadeTimer) {
      clearTimeout(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
    if (this.sequentialFadeTimer) {
      clearTimeout(this.sequentialFadeTimer);
      this.sequentialFadeTimer = null;
    }
    this.clearOverlayDelay();
    this.preRenderGen++;
    this.preRenderedHead = null;
    this.preRenderTask = null;
  }

  /** Keep the panel progress in sync while a server-side stream is playing. */
  private startPositionTracker(): void {
    this.stopPositionTracker();
    const currentUri = this.queue.getState().track?.uri;
    this.positionTimer = setInterval(() => {
      if (!this.usingServerStream()) {
        this.stopPositionTracker();
        return;
      }
      const state = this.queue.getState();
      if (!state.playing) return;
      if (state.track?.uri !== currentUri) {
        // Track changed, stop this tracker (a new one will start for the new track)
        this.stopPositionTracker();
        return;
      }
      const positionMs = this.voice.getPositionMs();
      // SponsorBlock: jump over a segment the moment the playhead enters it.
      // The 250 ms tail avoids a skip loop at the boundary.
      const skip = this.sponsorEnabled
        ? this.sponsorSkips.find((s) => positionMs >= s.startMs && positionMs < s.endMs - 250)
        : undefined;
      if (skip) {
        console.log(`[sponsorblock] skipping ${skip.category} ${Math.round((skip.endMs - skip.startMs) / 1000)}s`);
        this.seek(skip.endMs);
        return;
      }
      this.queue.setState({ positionMs });
    }, 2000);
  }

  private stopPositionTracker(): void {
    if (this.positionTimer) {
      clearInterval(this.positionTimer);
      this.positionTimer = null;
    }
  }

  /** Trust the known track length only when a stream runs *egregiously* long
   *  (a wrong/album-length match). A metadata duration that is merely a little
   *  short must never cut a song's tail off. */
  private cappedDuration(videoMs: number, trackMs: number): number {
    if (!trackMs || trackMs <= 0) return videoMs || 0;
    if (!videoMs || videoMs <= 0) return trackMs;
    if (videoMs > trackMs * 2 + 60_000) return trackMs + 30_000;
    return videoMs;
  }

  private scheduleEnd(durationMs: number, positionMs: number): void {
    this.clearEndTimer();
    // Reaching here means the track actually started â€” clear the failure streak.
    this.playFailures = 0;
    this.consecutiveSkips = 0;
    // `positionMs` is NATIVE track position (voice.getPositionMs() already
    // includes any start seek, and the librespot counter is seeded with
    // initialPositionMs). Adding currentStartOffsetMs here as well double-counted
    // it on seeks and fallbacks.
    const effectivePosition = positionMs;
    const remaining = Math.max(0, durationMs - effectivePosition);
    if (remaining <= 0) return;
    // The ffmpeg stream's natural onEnd is the authoritative advance for
    // server streams; this timer is only a fallback for when that never fires.
    // For the Spotify (go-librespot -> PulseAudio -> parec) path there IS no
    // ffmpeg onEnd, and our position is estimated from captured PCM, which runs
    // AHEAD of what the listener actually hears by the buffer depth â€” so
    // advancing at durationMs clips the ending. +6s lets the buffered tail drain.
    // With a crossfade armed the fade/overlay already covers the tail, so the
    // handoff must land ON the track end. The old flat +6 s buffer (for the
    // Spotify PCM estimate) left a full crossfade length of silence after the
    // fade finished â€” the "song cuts out, pause, next song" bug.
    const tailBufferMs = handoffBufferMs(this.xfadeMs);
    const wait = Math.min(remaining + tailBufferMs, 6 * 60 * 60 * 1000);
    // Resolve the PLAYING track (state.track), not the cursor: endUri must match
    // the track this timer was armed for, or onTrackMaybeEnded rejects it.
    const scheduled = this.queue.getState().track ?? this.queue.getCurrentTrack();
    const trackS = Math.round((scheduled?.durationMs ?? 0) / 1000);
    const videoS = Math.round((this.currentVideo?.durationMs ?? 0) / 1000);
    console.log(
      `[playback] end scheduled in ${Math.round(wait / 1000)}s Â· metadata=${trackS}s video=${videoS}s` +
        `${videoS <= 0 ? ' (video duration UNKNOWN)' : ''}`,
    );
    this.endUri = scheduled?.uri ?? null;
    const timer = setTimeout(() => {
      // Token guard: only the currently armed timer may advance the track.
      if (this.endTimer !== timer) return;
      this.endTimer = null;
      this.onTrackMaybeEnded();
    }, wait);
    this.endTimer = timer;
    this.scheduleCrossfade(durationMs, positionMs);
  }

  /**
   * Opt-in (CROSSFADE_OVERLAP) true crossfade: shortly before `durationMs`, decode
   * the next decoded-source track's head and overlay it (ramped up) on the
   * current track's tail (which step A already fades out). The natural end then
   * hands off with a seek of `crossfadeMs` so the head is not replayed.
   * Spotify and unresolved/HLS next tracks keep the step-A fade.
   */
  private scheduleCrossfade(durationMs: number, positionMs: number): void {
    this.clearCrossfadeTimer();
    // Runtime, per-guild setting (0 = off). The env vars only seed the default.
    const xfadeMs = this.xfadeMs;
    // Scheduling is always safe â€” a true overlap blend fires when the incoming
    // track has a decodable URL (YouTube/local/etc.); otherwise startCrossfade
    // falls back to a sequential volume fade (Spotifyâ†’Spotify via librespot,
    // which plays one track at a time and has no second stream to blend in).
    if (!canCrossfade(xfadeMs)) {
      this.xfadePhase = 'idle';
      return;
    }
    const snapshot = this.queue.getSnapshot();
    const next = snapshot.tracks[snapshot.currentIndex + 1];
    if (!next) {
      this.xfadePhase = 'idle';
      return;
    }
    // Warm the next track's stream NOW â€” minutes ahead of the blend. The blend
    // needs a decodable URL at the very end of this track, but the normal
    // preload only resolves it shortly before it plays, so waiting until the
    // blend to look it up meant it was never there. Resolving early is free:
    // the resolver dedupes by query, so play() reuses this exact result.
    if (!this.freshStreamUrl(next.uri) && next.source !== 'local') {
      // prefetchStream deliberately skips Spotify tracks while librespot is
      // running (the device plays them natively) â€” but a Spotifyâ†’Spotify
      // blend needs a decodable head, and only the YouTube match provides
      // one. Warm that explicitly, minutes ahead, so the blend fires instead
      // of always degrading to the sequential dip.
      if (next.source === 'spotify') this.prefetchYoutubeMatch(next);
      else this.prefetchStream(next);
    }
    const outgoingUri = this.queue.getCurrentTrack()?.uri ?? null;
    // `positionMs` is already native track position (see scheduleEnd).
    const plan = planCrossfade(durationMs, positionMs, 0, xfadeMs);
    if (!plan) return;
    // A real blend is coming, and it replaces the baked tail fade for BOTH sides
    // of the handoff:
    //   - the OUTGOING track must play at full level to its end, because the
    //     blend sums the incoming head ON TOP of it. Letting ffmpeg ramp the
    //     outgoing side to zero over the same window means the sum loses that
    //     half and the handoff audibly dips instead of blending.
    //   - the INCOMING stream must not bake its own fade-out for the NEXT
    //     handoff either; that is scheduled when it starts.
    // Both are one-shot, so a stream that never gets a blend keeps its fade-out.
    this.voice.suppressCurrentTailFade(Math.max(0, durationMs - positionMs));
    this.crossfadeTimer = setTimeout(
      () => {
        this.crossfadeTimer = null;
        // The queue can be edited during the (up to several minute) wait. The
        // planned handoff then belongs to a track that is no longer next, so
        // degrade to a plain fade instead of mixing the wrong song in.
        if (!this.nextIsStill(outgoingUri, next)) {
          this.voice.fadeOutResource(xfadeMs);
          return;
        }
        void this.startCrossfade(outgoingUri, next, xfadeMs);
      },
      Math.min(plan.waitMs, 6 * 60 * 60 * 1000),
    );
    this.crossfadeTimer.unref?.();
    this.xfadePhase = 'armed';
    // Render the blend head in the background NOW (minutes ahead of the window)
    // so startCrossfade uses ready PCM instead of waiting on yt-dlp/ffmpeg.
    this.kickPrerenderHead(outgoingUri, next, xfadeMs);
  }

  /**
   * True while the handoff this crossfade was planned for still exists: the
   * same track is playing AND `next` is still the one right after it.
   *
   * Checking only the current track was not enough â€” reordering or removing the
   * upcoming track leaves the current one unchanged while `next` becomes stale,
   * and the blend then overlays a song that is no longer coming up.
   */
  private nextIsStill(outgoingUri: string | null, next: TrackInfo): boolean {
    if (!outgoingUri || this.queue.getCurrentTrack()?.uri !== outgoingUri) return false;
    const snapshot = this.queue.getSnapshot();
    return snapshot.tracks[snapshot.currentIndex + 1]?.uri === next.uri;
  }

  /** The URL to decode the incoming head from, waiting briefly if the early
   *  prefetch is still in flight. Null when it never materialises. */
  private async resolveBlendUrl(outgoingUri: string | null, next: TrackInfo): Promise<string | null> {
    const pick = (): string | undefined =>
      this.freshStreamUrl(next.uri) ?? (next.source === 'local' ? next.filePath : undefined);
    let url = pick();
    if (!url && next.source === 'soundcloud') {
      // Lazy SoundCloud playlist entries have no pre-cached stream URL (and their
      // queued name can still be a bare numeric id that fails YouTube search).
      // Resolve the SoundCloud source itself — fast and immune to YouTube 429/403.
      const sc = await Promise.race([
        resolveSoundcloudVideo(soundcloudUriToUrl(next.uri)).catch(() => null),
        new Promise<null>((r) => {
          const t = setTimeout(() => r(null), 12_000);
          t.unref?.();
        }),
      ]);
      if (sc?.streamUrl && this.nextIsStill(outgoingUri, next)) return sc.streamUrl;
    }
    for (let i = 0; i < 8 && !url; i++) {
      await new Promise((r) => setTimeout(r, 250));
      // The queue may have changed while we waited â€” never blend over the wrong
      // song, and never blend a track that stopped being next.
      if (!this.nextIsStill(outgoingUri, next)) return null;
      url = pick();
    }
    return url ?? null;
  }

  /** Start pre-rendering the planned blend head in the background (idempotent). */
  private kickPrerenderHead(outgoingUri: string | null, next: TrackInfo, xfadeMs: number): void {
    if (!outgoingUri || !canCrossfade(xfadeMs)) return;
    if (this.preRenderTask && this.preRenderTask.uri === next.uri && this.preRenderTask.xfadeMs === xfadeMs) return;
    const gen = this.preRenderGen;
    const task: NonNullable<PlaybackController['preRenderTask']> = {
      uri: next.uri,
      xfadeMs,
      ratio: 1,
      outTempo: null,
      promise: Promise.resolve(),
    };
    task.promise = this.prerenderHead(outgoingUri, next, xfadeMs, gen, task)
      .catch(() => {
        /* pre-render is an optimisation â€” live decode still runs as fallback */
      })
      .finally(() => {
        if (this.preRenderTask?.promise === task.promise) this.preRenderTask = null;
      });
    this.preRenderTask = task;
  }

  /**
   * Decode the next track's blend head + bridge ahead of time so the crossfade
   * window itself never blocks on YouTube resolution or ffmpeg decoding.
   * Aborts cleanly if the queue, crossfade setting or target track changed.
   */
  private async prerenderHead(
    outgoingUri: string,
    next: TrackInfo,
    xfadeMs: number,
    gen: number,
    task?: NonNullable<PlaybackController['preRenderTask']>,
  ): Promise<void> {
    const fresh = (): boolean => gen === this.preRenderGen && this.nextIsStill(outgoingUri, next);
    if (!fresh()) return;
    const pickUrl = (): string | undefined =>
      this.freshStreamUrl(next.uri) ?? (next.source === 'local' ? next.filePath : undefined);
    let url = pickUrl();
    // streamCache may still be resolving from the prefetch kicked above. Proxied
    // resolves routinely take 10-30 s and can fail through a whole anti-bot
    // rotation before landing (the 45 s cap used to give up seconds before the
    // URL arrived, leaving quick cuts bridgeless). Poll for up to 10 min — the
    // loop is unref'd and aborts the moment the plan goes stale.
    for (let i = 0; !url && i < 600 && fresh(); i++) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, 1000);
        t.unref?.();
      });
      url = pickUrl();
    }
    if (!url || !fresh()) return;

    const current = this.queue.getCurrentTrack();
    const [outMeta, inMeta] = await Promise.all([this.trackAudioMeta(current), this.trackAudioMeta(next)]);
    if (!fresh()) return;
    const ratio = tempoMatchRatio(outMeta.tempo, inMeta.tempo);
    // Spotify loads for 1-3 s after the blend ends. Decode an extra tail from
    // the SAME head so the post-overlay bridge covers that load gap; because it
    // is contiguous with the overlay (not a second 12 s decode from a different
    // YouTube cut), it cannot restart or drift the incoming song.
    const bridgeMs = next.source === 'spotify' && !this.spotifyFallback ? PlaybackController.BRIDGE_MAX_MS : 0;
    const decode = this.voice.decodeHeadPcm(url, xfadeMs + bridgeMs, ratio);
    if (task) {
      task.ratio = ratio;
      task.outTempo = outMeta.tempo;
      task.decode = decode;
    }
    let pcm = await decode;
    // A fresh-looking cached URL can still be rejected (403) if its exit IP
    // rotated. Invalidate it, resolve a new match once, and retry the head —
    // pre-render runs minutes ahead, so this is the safe place to absorb it.
    if (!pcm && fresh() && next.source !== 'local') {
      this.streamCache.delete(next.uri);
      this.streamCacheAt.delete(next.uri);
      const video = await this.resolveYoutubeMatch(next).catch(() => null);
      if (video?.streamUrl && fresh()) {
        this.cacheSet(next.uri, video);
        if (task) task.decode = this.voice.decodeHeadPcm(video.streamUrl, xfadeMs + bridgeMs, ratio);
        pcm = await (task?.decode ?? this.voice.decodeHeadPcm(video.streamUrl, xfadeMs + bridgeMs, ratio));
      }
    }
    if (!pcm || !fresh()) return;
    this.preRenderedHead = { uri: next.uri, xfadeMs, bridgeMs, ratio, outTempo: outMeta.tempo, pcm };
    console.log(
      `[playback] crossfade: pre-rendered "${next.name}" head (${Math.round(pcm.length / 192)}ms, ratio x${ratio.toFixed(3)})` +
        `${camelotPairLabel(outMeta, inMeta) ? ` [${camelotPairLabel(outMeta, inMeta)}]` : ''}`,
    );
  }

  private async startCrossfade(
    outgoingUri: string | null,
    next: TrackInfo,
    xfadeMs: number,
    durationMs?: number,
  ): Promise<void> {
    const bridgeMs = next.source === 'spotify' && !this.spotifyFallback ? PlaybackController.BRIDGE_MAX_MS : 0;
    if (!outgoingUri) return;

    // Keys decide whether an overlap blend sounds harmonic or like a clash.
    // Unknown keys never block a blend (keysClash returns false for null).
    const currentTrack = this.queue.getCurrentTrack() ?? undefined;
    const [outMeta, inMeta] = await Promise.all([this.trackAudioMeta(currentTrack), this.trackAudioMeta(next)]);
    if (!this.nextIsStill(outgoingUri, next)) {
      if (this.queue.getCurrentTrack()?.uri === outgoingUri) this.voice.fadeOutResource(xfadeMs);
      return;
    }
    const durMs = durationMs && durationMs > 0 ? durationMs : (currentTrack?.durationMs ?? 0);
    // Use the pre-rendered head if it is ready (or share its in-flight decode if
    // it already started decoding): no second ffmpeg spawn at crossfade time.
    // If pre-render is still polling for a URL we do NOT wait on it â€” decode live.
    const task = this.preRenderTask;
    let head: Buffer | null = null;
    let ratio = tempoMatchRatio(outMeta.tempo, inMeta.tempo);
    let outTempo: number | null = outMeta.tempo;
    const pr = this.preRenderedHead;
    if (pr && pr.uri === next.uri && pr.xfadeMs === xfadeMs && pr.bridgeMs === bridgeMs) {
      head = pr.pcm;
      ratio = pr.ratio;
      outTempo = pr.outTempo;
      this.preRenderedHead = null;
      console.log(`[playback] crossfade: using pre-rendered head for "${next.name}"`);
    } else if (task && task.uri === next.uri && task.xfadeMs === xfadeMs && task.decode) {
      const timeout = new Promise<null>((r) => {
        const t = setTimeout(() => r(null), 2500);
        t.unref?.();
      });
      head = await Promise.race([task.decode, timeout]);
      ratio = task.ratio;
      outTempo = task.outTempo;
    } else {
      // No ready head for a native Spotify track: do the short 350 ms dip now
      // rather than waiting on live YouTube resolution inside the window.
      const known = next.source === 'local' ? next.filePath : this.freshStreamUrl(next.uri);
      if (!known && next.source === 'spotify') {
        console.log(`[playback] crossfade: sequential fade for "${next.name}" (librespot has one stream)`);
        this.noteCrossfadeFallback('no decodable head', next);
        this.sequentialFade(next, xfadeMs, outgoingUri);
        return;
      }
      const url = await this.resolveBlendUrl(outgoingUri, next);
      if (!url) {
        console.log(`[playback] crossfade: sequential fade for "${next.name}" (no blend stream)`);
        this.noteCrossfadeFallback('no blend stream', next);
        if (this.queue.getCurrentTrack()?.uri === outgoingUri) {
          this.sequentialFade(next, xfadeMs, outgoingUri);
        }
        return;
      }
      outTempo = outMeta.tempo;
      ratio = tempoMatchRatio(outMeta.tempo, inMeta.tempo);
      head = await this.voice.decodeHeadPcm(url, xfadeMs + bridgeMs, ratio);
      if (!head && next.source !== 'local' && !url.toLowerCase().endsWith('.m3u8') && !url.includes('.m3u8?')) {
        // Cached googlevideo URL 403'd (exit rotated) — re-resolve once and retry.
        this.streamCache.delete(next.uri);
        this.streamCacheAt.delete(next.uri);
        const freshVideo = await Promise.race([
          this.resolveYoutubeMatch(next).catch(() => null),
          new Promise<null>((r) => {
            const t = setTimeout(() => r(null), 8_000);
            t.unref?.();
          }),
        ]);
        if (freshVideo?.streamUrl && this.nextIsStill(outgoingUri, next)) {
          this.cacheSet(next.uri, freshVideo);
          head = await this.voice.decodeHeadPcm(freshVideo.streamUrl, xfadeMs + bridgeMs, ratio);
        }
      }
    }
    if (!head) {
      console.log(`[playback] crossfade head unavailable — sequential fade for "${next.name}"`);
      this.noteCrossfadeFallback('head unavailable', next);
      if (this.queue.getCurrentTrack()?.uri === outgoingUri) {
        this.sequentialFade(next, xfadeMs, outgoingUri);
      }
      return;
    }
    // The queue may have changed while decoding â€” don't mix over the wrong song.
    if (!this.nextIsStill(outgoingUri, next)) {
      if (this.queue.getCurrentTrack()?.uri === outgoingUri) {
        this.voice.fadeOutResource(xfadeMs);
      }
      return;
    }
    // Adaptive length within the user's cap: compatible keys & energy get the
    // full cap; a key step or energy jump shortens the overlap.
    const adapt = adaptiveCrossfadeMs(xfadeMs, outMeta, inMeta);
    // The head may be shorter than the planned blend (partial decode): never
    // claim to have played more head than exists.
    const blendMs = Math.min(adapt.ms, Math.floor(head.length / 192));
    const blendBytes = blendMs * 192;
    const blend = head.subarray(0, blendBytes);
    // Beat-align the incoming head to the outgoing track's grid. Tempo
    // matching alone leaves two tracks at the same BPM half a beat apart,
    // which listeners hear as "sloppy" rather than "blended". With the overlay
    // ending at the track's end, the outgoing position where it starts is
    // known exactly (duration - blendMs).
    let padMs = 0;
    if (outTempo && durMs > 0) {
      const firstBeat = bestBeatPhaseMs(onsetEnvelopePcm(blend, 48_000, 2), outTempo);
      padMs = beatPadMs({
        outgoingPositionMs: Math.max(0, durMs - blendMs),
        bpm: outTempo,
        incomingFirstBeatMs: firstBeat,
      });
    }
    const built = buildCrossfadeOverlay(blend, blendMs, padMs);
    const actualBlendMs = built.blendMs;
    padMs = built.padMs;
    const overlay = built.pcm;
    const consumedNativeMs = handoffOffsetMs(actualBlendMs, padMs, ratio);
    this.pendingXfadeSeekMs = consumedNativeMs;
    // The overlay played the head; librespot still needs 1-3 s to load the same
    // content. Keep the contiguous tail of the decoded head as a bridge so the
    // room keeps hearing the incoming song instead of a pause + restart.
    const bridgeTail = Math.min(head.length - built.bridgeOffsetBytes, Math.max(0, Math.round(bridgeMs * 192)));
    this.pendingBridge =
      bridgeMs > 0 && bridgeTail >= PlaybackController.BRIDGE_SLICE_BYTES
        ? {
            uri: next.uri,
            pcm: head.subarray(built.bridgeOffsetBytes, built.bridgeOffsetBytes + bridgeTail),
            startMs: consumedNativeMs,
            ratio,
          }
        : null;
    this.xfadePhase = 'blending';
    this.xfadeCounters.blends++;
    this.xfadeLast = {
      at: Date.now(),
      outgoing: currentTrack?.name ?? null,
      incoming: next.name,
      blendMs: actualBlendMs,
      bridgeMs: this.pendingBridge ? Math.round(this.pendingBridge.pcm.length / 192) : 0,
      fallback: null,
      spotifyLoadMs: null,
      alignmentMs: null,
      gapMs: null,
      completed: false,
    };
    // Schedule the overlay against the outgoing track's real PCM content when we
    // can (native Spotify: exact frame; ffmpeg streams: VoiceManager's content
    // clock). A wall-clock timer starts it while librespot/ffmpeg is still
    // loading or pads/adaptive shorten it, so it ends before the track does and
    // the incoming audio drops out mid-blend (heard as a skip).
    let scheduledAt = `${(durMs / 1000).toFixed(1)}s`;
    if (this.trackContentUri === outgoingUri && durMs > 0) {
      // Immediate mix-stream overlay. Waiting for the live librespot content
      // frontier can sit seconds behind metadata under load/backpressure; the
      // blend then started and sat silent before the handoff. The overlay starts
      // now, fades the outgoing side, and pendingBridge below covers librespot's
      // load. armOverlayHandoff is the wall-clock safety guard for a stalled feed.
      this.voice.queueSfxPcm(overlay, { fadeOutMusic: true });
      this.armOverlayHandoff(outgoingUri, overlay.length / 192);
      scheduledAt = `mix-stream overlay ${(overlay.length / 192 / 1000).toFixed(3)}s + bridge`;
    } else if (durMs > 0 && xfadeMs > overlay.length / 192) {
      // Non-native outgoing stream: the wall timer fired at (track end - xfade),
      // but adaptive blends and pads can be shorter. Wait the difference so the
      // overlay ends with the track instead of 3+ s early (the next song's
      // audio cut out mid-blend).
      const waitMs = Math.max(0, xfadeMs - overlay.length / 192);
      this.clearOverlayDelay();
      const t = setTimeout(() => {
        this.overlayDelayTimer = null;
        // The queue can change during the wait just as it can before the blend
        // decodes: a reorder must not mix the wrong song over the tail.
        if (!this.nextIsStill(outgoingUri, next)) return;
        if (this.queue.getCurrentTrack()?.uri === outgoingUri) {
          this.voice.queueSfxPcm(overlay, { fadeOutMusic: true });
        }
      }, waitMs);
      t.unref?.();
      this.overlayDelayTimer = t;
      scheduledAt = `${(waitMs / 1000).toFixed(1)}s delay`;
    } else {
      this.voice.queueSfxPcm(overlay, { fadeOutMusic: true });
    }
    console.log(
      `[playback] crossfade: blending "${next.name}" over the last ${(actualBlendMs / 1000).toFixed(1)}s` +
        `${adapt.reason ? ` (adaptive from ${(xfadeMs / 1000).toFixed(1)}s: ${adapt.reason})` : ''}` +
        `${ratio !== 1 ? ` (tempo x${ratio.toFixed(3)})` : ''}` +
        `${padMs !== 0 ? ` (beat-aligned ${padMs > 0 ? '+' : ''}${padMs}ms)` : ''} — next starts ${(this.pendingXfadeSeekMs / 1000).toFixed(1)}s in` +
        ` (${scheduledAt})`,
    );
  }

  /**
   * No decodable head to blend with (the usual Spotifyâ†’Spotify case): ramp
   * the outgoing track toward silence and hand off the moment it lands. For
   * a Spotify next track that dip is kept SHORT â€” at most 900ms, timed to
   * end at the track's end â€” because a full-length fade to zero plus
   * librespot's start latency is the "song dies, quiet gap, next song" the
   * room hears. The delay only applies when this blend really was armed
   * near the end (remaining within a few fade windows); anything else
   * starts the fade now. Never fades a track that is no longer current.
   */
  private sequentialFade(
    next: TrackInfo,
    xfadeMs: number,
    outgoingUri: string | null,
    planWindowMs: number = xfadeMs,
  ): void {
    // Never leave two pending sequential fades armed (they would stack their
    // volume ramps and their handoffs).
    if (this.sequentialFadeTimer) {
      clearTimeout(this.sequentialFadeTimer);
      this.sequentialFadeTimer = null;
    }
    // Keep the no-bridge dip brief: a 900 ms fade-out followed by librespot's
    // load gap was heard as the song stopping before the next one starts.
    const fadeMs = Math.min(xfadeMs, next.source === 'spotify' ? 350 : 900);
    const outgoing = this.queue.getCurrentTrack();
    const durMs = outgoing?.durationMs ?? 0;
    const start = (): void => {
      this.sequentialFadeTimer = null;
      if (!this.queue.getState().playing || this.voice.isPaused?.()) return;
      if (outgoingUri && this.queue.getCurrentTrack()?.uri !== outgoingUri) return;
      this.voice.fadeOutResource(fadeMs, () => this.handoffAfterFade(next));
    };
    if (fadeMs >= planWindowMs) {
      start();
      return;
    }
    // Time the fade from the live content position instead of waiting for a
    // metadata endFrame inside outgoing PCM (device can stop decoding earlier
    // because of pre-roll backlog). handoffAfterFade hands off immediately
    // once the fade reaches silence.
    const st = this.queue.getState();
    const posMs =
      this.nativeContentMs(outgoingUri) ??
      (st.positionMs ?? 0) + Math.max(0, Date.now() - (st.updatedAt || Date.now()));
    const remaining = (outgoing?.durationMs ?? 0) - posMs;
    const delay = remaining > fadeMs && remaining < planWindowMs * 3 ? remaining - fadeMs : 0;
    if (delay > 0) {
      const t = setTimeout(start, delay);
      t.unref?.();
      this.sequentialFadeTimer = t;
    } else {
      start();
    }
  }

  /**
   * Write native-Spotify PCM that is actually going into the mix stream, and
   * apply any content-anchored crossfade overlay/fade at the exact frame it was
   * scheduled for. `trackContentFrame` is the outgoing content position of the
   * next sample to write.
   */
  private feedOutgoingPcm(d: Buffer): boolean {
    if (!this.trackContentUri) return this.voice.feedPcm(d);
    let data = d;
    let ok = true;
    while (data.length >= 4) {
      const frame = Math.round(this.trackContentFrame);
      const cue = this.contentCue && this.contentCue.uri === this.trackContentUri ? this.contentCue : null;
      if (!cue) {
        const frames = Math.floor(data.length / 4);
        ok = this.voice.feedPcm(data) && ok;
        this.trackContentFrame = frame + frames;
        data = Buffer.alloc(0);
        break;
      }
      const chunkFrames = Math.floor(data.length / 4);
      const boundaries: number[] = [];
      if (cue.overlay) {
        const ovFrames = Math.floor(cue.overlay.length / 4);
        if (frame < cue.overlayStartFrame) boundaries.push(cue.overlayStartFrame);
        if (frame < cue.overlayStartFrame + ovFrames) boundaries.push(cue.overlayStartFrame + ovFrames);
      }
      if (cue.fadeStartFrame !== null && frame < cue.fadeStartFrame) boundaries.push(cue.fadeStartFrame);
      if (!cue.ended && frame < cue.endFrame) boundaries.push(cue.endFrame);
      let segFrames = chunkFrames;
      for (const b of boundaries) {
        if (b > frame) segFrames = Math.min(segFrames, b - frame);
      }
      if (segFrames <= 0) segFrames = chunkFrames;
      let seg = data.subarray(0, segFrames * 4);
      if (cue.fadeStartFrame !== null && cue.fadeMs > 0 && frame + segFrames > cue.fadeStartFrame) {
        const fStart = cue.fadeStartFrame;
        const fFrames = Math.max(1, Math.round(cue.fadeMs * 48));
        const faded = Buffer.from(seg);
        const from = Math.max(0, fStart - frame);
        for (let i = from; i < segFrames; i++) {
          const progress = Math.max(0, Math.min(1, (frame + i - fStart) / fFrames));
          const g = Math.cos((progress * Math.PI) / 2);
          const li = i * 4;
          faded.writeInt16LE(clampPcm(seg.readInt16LE(li) * g), li);
          faded.writeInt16LE(clampPcm(seg.readInt16LE(li + 2) * g), li + 2);
        }
        seg = faded;
      }
      if (cue.overlay) {
        const oStart = cue.overlayStartFrame;
        const ovFrames = Math.floor(cue.overlay.length / 4);
        const ovFrom = Math.max(0, frame - oStart);
        const ovTo = Math.min(ovFrames, frame + segFrames - oStart);
        if (ovTo > ovFrom) {
          const mixed = Buffer.from(seg);
          for (let k = ovFrom; k < ovTo; k++) {
            const si = (oStart + k - frame) * 4;
            const oi = k * 4;
            if (si < 0 || si + 3 >= mixed.length) continue;
            // Complementary equal-power: the outgoing side fades out (cos) over
            // the overlay window while the incoming overlay (already equal-power
            // faded in when built) rises. Summing both at full level bumped
            // loudness mid-blend and cut the outgoing tail abruptly at the cue
            // end — heard as a light skip toward the end of the crossfade.
            const t = ovFrames > 1 ? Math.min(1, Math.max(0, k / (ovFrames - 1))) : 1;
            const og = Math.cos((t * Math.PI) / 2);
            mixed.writeInt16LE(clampPcm(seg.readInt16LE(si) * og + cue.overlay.readInt16LE(oi)), si);
            mixed.writeInt16LE(clampPcm(seg.readInt16LE(si + 2) * og + cue.overlay.readInt16LE(oi + 2)), si + 2);
          }
          seg = mixed;
        }
      }
      ok = this.voice.feedPcm(seg) && ok;
      this.trackContentFrame = frame + segFrames;
      data = data.subarray(segFrames * 4);
      if (this.contentCue === cue && frame + segFrames >= cue.endFrame) {
        cue.ended = true;
        this.contentCue = null;
        this.trackContentUri = null;
        // Natural content end (or a scheduled key-clash handoff): the outgoing
        // track's last sample just entered the stream. For a sequential fade
        // (no blend head available), the outgoing PCM is already at silence:
        // mute the shared resource so startSpotifyFeed eases the NEXT track in
        // over 400 ms instead of snapping it to full level after the load gap.
        if (cue.fadeStartFrame !== null && cue.overlay === null) this.voice.fadeOutResource(0);
        this.onTrackMaybeEnded();
        return ok;
      }
    }
    if (data.length > 0) ok = this.voice.feedPcm(data) && ok;
    return ok;
  }

  /** Arm the outgoing content clock for a native Spotify track. */
  private beginNativeContent(uri: string, positionMs: number): void {
    // A new track (or a seek re-issue) restarts the decoder stream at a frame
    // boundary: drop any carried partial frame from the previous stream here,
    // the one place a reset cannot desync a live stream.
    this.pcmAligner.reset();
    // Upstream FIFO reader: drop its carried partial frame + buffered backlog
    // too. A byte phase lost at a track switch/join otherwise persists in the
    // long-lived go-librespot process and garbles every following track.
    this.librespot?.resyncPcmStream?.();
    this.trackContentUri = uri;
    this.trackContentFrame = Math.max(0, Math.round(positionMs * 48));
    this.contentCue = null;
    // A drain timer belongs to the track being left; a new content clock must
    // never inject silence into the new track's feed.
    this.clearOverlayDrain();
  }

  /** Forget the outgoing content clock and any pending content cue. */
  private resetContentClock(): void {
    this.trackContentUri = null;
    this.trackContentFrame = 0;
    this.contentCue = null;
    this.clearOverlayDelay();
    this.clearOverlayHandoff();
    this.clearOverlayDrain();
  }

  /**
   * Heard-content position (ms) of a native Spotify track â€” the mix-stream feed
   * frontier, which is what crossfade/end timers must be planned against. The
   * device byte counter runs ~preRoll ahead while a bridge pre-roll is draining.
   * Returns null when the content clock is not tracking `uri`.
   */
  private nativeContentMs(uri: string | null | undefined): number | null {
    if (!uri || this.trackContentUri !== uri) return null;
    return Math.max(0, Math.round(this.trackContentFrame / 48));
  }

  /**
   * Re-aim an armed crossfade (and the end timer) at whatever is next in the
   * queue now. Called when tracks are inserted right after the current track
   * (e.g. `V@mix` play-next stacking): without this the already-armed timer
   * still pointed at the old next track, failed `nextIsStill` and fell back to
   * a bare volume fade instead of blending into the mix.
   */
  refreshCrossfadePlan(): void {
    // Only re-aim a blend whose timer has NOT fired yet. Once crossfadeTimer is
    // null the blend is already running (or deliberately skipped) â€” scheduling
    // another one here would stack two overlays on the same tail.
    if (!this.crossfadeTimer) return;
    const st = this.queue.getState();
    if (!st.playing || this.voice.isPaused?.() || !st.track) return;
    if (!canCrossfade(this.xfadeMs)) return;
    const dur = st.durationMs || st.track.durationMs || 0;
    if (!dur) return;
    const pos = Math.max(0, this.nativeContentMs(st.track.uri) ?? (this.voice.getPositionMs() || st.positionMs || 0));
    this.scheduleEnd(dur, pos);
  }

  /**
   * After a blended handoff onto a Spotify track, seek the device past the
   * head that was already heard as the overlay â€” otherwise the intro plays
   * twice (once from YouTube, once from Spotify). Best-effort: backends
   * without seek simply replay the head.
   */
  private seekAfterCrossfade(xfadeSeekMs: number): void {
    if (xfadeSeekMs <= 0 || !this.librespot?.seekMs) return;
    void this.librespot.seekMs(xfadeSeekMs).catch((err: unknown) => {
      console.warn(`[playback] crossfade seek failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * Start the handoff bridge for the track that just started, if the crossfade
   * decoded one for it. The bridge plays the incoming track's head (from the
   * cached YouTube match) straight into the mix stream at realtime pace, so
   * the room keeps hearing the song while librespot loads the Spotify track.
   * It hands over as soon as Spotify's own PCM arrives.
   */
  private startBridgeFor(current: TrackInfo): void {
    const pb = this.pendingBridge;
    this.pendingBridge = null;
    if (!pb || pb.uri !== current.uri) return;
    if ((current.source ?? 'spotify') !== 'spotify' || this.spotifyFallback) return;
    if (pb.pcm.length < PlaybackController.BRIDGE_SLICE_BYTES) return;
    this.stopBridge();
    this.bridgePcm = pb.pcm;
    this.bridgeFullPcm = pb.pcm;
    this.bridgeAlignMeasured = false;
    this.bridgeAlignOffsetMs = 0;
    this.bridgeUri = current.uri;
    this.bridgeStartMs = pb.startMs;
    this.bridgeRatio = pb.ratio;
    this.bridgePlayedMs = 0;
    // Tell the device to start this far into the track: the bridge plays that
    // exact pre-roll from the decoded head, so when Spotify's PCM arrives its
    // content is already lined up with the bridge frontier.
    const bridgeAudioMs = pb.pcm.length / 192;
    const reserveMs = PlaybackController.BRIDGE_FADE_MS + 200;
    const desiredPlayedMs = PlaybackController.BRIDGE_PREROLL_MS / pb.ratio;
    const preRollPlayedMs = Math.max(0, Math.min(desiredPlayedMs, bridgeAudioMs - reserveMs));
    const trackRemainMs =
      current.durationMs && current.durationMs > 0 ? Math.max(0, current.durationMs - pb.startMs - 1000) : Infinity;
    this.bridgePreRollContentMs = Math.min(Math.round(preRollPlayedMs * pb.ratio), trackRemainMs);
    this.bridgeSpotifyStartMs = pb.startMs + this.bridgePreRollContentMs;
    this.bridgeSpotifyBaseMs = this.bridgeSpotifyStartMs;
    this.bridgeSpotifyInputEndMs = this.bridgeSpotifyStartMs;
    this.bridgeClockAt = Date.now();
    this.bridgeFedMs = 0;
    this.bridgeFadeLeft = 0;
    this.bridgeArmed = false;
    this.bridgePausedAt = 0;
    this.bridgeAlignMeasured = false;
    this.bridgeAlignOffsetMs = 0;
    this.bridgeAlignLastTryBytes = 0;
    this.bridgeAlignInconclusiveLogged = false;
    this.bridgeSpotifyQueue = [];
    this.bridgeSpotifyBytes = 0;
    this.bridgeStartedAt = Date.now();
    this.bridgeFirstPcmAt = 0;
    this.xfadePhase = 'bridging';
    this.xfadeCounters.bridges++;
    if (this.xfadeLast) this.xfadeLast.bridgeMs = Math.round(pb.pcm.length / 192);
    const t = setInterval(() => this.bridgeTick(), 20);
    t.unref?.();
    this.bridgeTimer = t;
    console.log(
      `[playback] crossfade bridge: covering the librespot start of "${current.name}" with ` +
        `${Math.round(pb.pcm.length / 192)}ms of head (device pre-roll ${this.bridgePreRollContentMs}ms)`,
    );
  }

  /**
   * Bridge entry point for Spotify's resampler output while a bridge is live.
   * Returns true when the chunk was consumed (buffered or delivered); callers
   * do not write to `voice.feedPcm` themselves when this returns true.
   */
  private routeSpotifyPcm(d: Buffer): boolean {
    if (!this.bridgePcm && !this.bridgeDraining) return false;
    if (d.length === 0) return true;
    // Before the device has been re-issued for the new track, whatever the
    // resampler emits is the old track's tail (or the pre-roll) â€” the bridge
    // already covers this moment, so drop it instead of queuing it as the new
    // track's head.
    if (!this.bridgeArmed) return true;
    if (this.bridgeFirstPcmAt === 0) {
      this.bridgeFirstPcmAt = Date.now();
      const loadMs = Math.max(0, this.bridgeFirstPcmAt - this.bridgeStartedAt);
      this.xfadeCounters.loadSamples++;
      this.xfadeCounters.loadTotalMs += loadMs;
      this.xfadeCounters.loadMaxMs = Math.max(this.xfadeCounters.loadMaxMs, loadMs);
      if (this.xfadeLast) this.xfadeLast.spotifyLoadMs = loadMs;
    }
    const frames = Math.floor(d.length / 4);
    if (frames === 0) return true;
    const chunk = d.subarray(0, frames * 4);
    if (this.bridgeSpotifyQueue.length === 0) {
      // With the pre-roll every chunk after arm starts at the offset the device
      // was given (or continues contiguously from the previous chunk).
      this.bridgeSpotifyBaseMs = this.bridgeSpotifyInputEndMs;
    }
    this.bridgeSpotifyQueue.push(chunk);
    this.bridgeSpotifyBytes += chunk.length;
    this.bridgeSpotifyInputEndMs += frames / 48;
    if (this.bridgeDraining) {
      // Draining and realtime-paced: the queue depth should hover at preRoll.
      // A runaway backlog (device faster than the drainer) means content the
      // stream frontier already passed â€” drop only the covered part rather
      // than flushing live audio.
      if (this.bridgeSpotifyBytes > PlaybackController.BRIDGE_SONG_BUFFER_MAX_BYTES) {
        this.trimBridgeSpotifyToContent(Math.round(this.trackContentFrame / 48));
      }
      return true;
    }
    // Defensive cap: if something keeps the fade from starting (bridgeArmed never
    // became true), hand over rather than growing an unbounded audio backlog.
    if (this.bridgeSpotifyBytes > PlaybackController.BRIDGE_SONG_BUFFER_MAX_BYTES) {
      this.finishBridgeHandover();
    }
    return true;
  }

  /**
   * Drop already-covered native content from the front of the queued Spotify
   * PCM. Only queued bytes are dropped (the stream is realtime â€” asking for
   * content that has not arrived yet only leaves a permanent gap).
   */
  private trimBridgeSpotifyToContent(targetMs: number): void {
    let dropFrames = Math.round((targetMs - this.bridgeSpotifyBaseMs) * 48);
    if (dropFrames <= 0) return;
    while (dropFrames > 0 && this.bridgeSpotifyQueue.length > 0) {
      const head = this.bridgeSpotifyQueue[0];
      const headFrames = Math.floor(head.length / 4);
      const takeFrames = Math.min(headFrames, dropFrames);
      const takeBytes = takeFrames * 4;
      if (takeFrames === headFrames) this.bridgeSpotifyQueue.shift();
      else this.bridgeSpotifyQueue[0] = head.subarray(takeBytes);
      this.bridgeSpotifyBytes -= takeBytes;
      this.bridgeSpotifyBaseMs += takeFrames / 48;
      dropFrames -= takeFrames;
    }
  }

  /** Take exactly `bytes` from the Spotify bridge queue, or null if short. */
  private takeBridgeSpotify(bytes: number): Buffer | null {
    if (this.bridgeSpotifyBytes < bytes) return null;
    const out = Buffer.allocUnsafe(bytes);
    let written = 0;
    while (written < bytes && this.bridgeSpotifyQueue.length > 0) {
      const head = this.bridgeSpotifyQueue[0];
      const take = Math.min(head.length, bytes - written);
      head.copy(out, written, 0, take);
      written += take;
      if (take === head.length) this.bridgeSpotifyQueue.shift();
      else this.bridgeSpotifyQueue[0] = head.subarray(take);
    }
    this.bridgeSpotifyBytes -= bytes;
    this.bridgeSpotifyBaseMs += bytes / 192;
    return out;
  }

  /**
   * Native-content position at the end of the incoming audio the bridge has
   * already written to the mix stream.
   */
  private bridgeFrontierMs(): number {
    return this.bridgeStartMs + this.bridgePlayedMs * this.bridgeRatio;
  }

  /** Stop the bridge after flushing any Spotify PCM already queued for it. */
  private finishBridgeHandover(): void {
    // Hard gap guard: the bridge ran out before Spotify produced ANY audio.
    // Do not sit in silence waiting for a dead load - count it and carry the
    // song on the YouTube match from the bridge frontier instead.
    if (this.bridgeFirstPcmAt === 0 && this.bridgeSpotifyBytes === 0) {
      const frontier = this.bridgeFrontierMs();
      const gapMs = Math.max(0, Date.now() - this.bridgeStartedAt);
      this.xfadeCounters.bridgeGaps++;
      this.xfadePhase = 'fallback';
      if (this.xfadeLast) {
        this.xfadeLast.fallback = 'bridge ran dry';
        this.xfadeLast.gapMs = gapMs;
        this.xfadeLast.completed = false;
      }
      const cur = this.queue.getCurrentTrack();
      this.stopBridge();
      console.warn(
        `[playback] crossfade bridge ran ${Math.round(gapMs / 1000)}s without Spotify audio - ` +
          `falling back to YouTube at ${Math.round(frontier / 1000)}s`,
      );
      if (cur && (cur.source ?? 'spotify') === 'spotify' && this.queue.getState().playing) {
        void this.playYoutubeFallback(cur, this.playGeneration, frontier).catch((err) => {
          console.warn(`[playback] gap-guard fallback failed: ${err instanceof Error ? err.message : err}`);
        });
      }
      return;
    }
    if (!this.bridgeAlignMeasured) this.measureBridgeAlignment(true);
    const frontier = this.bridgeFrontierMs();
    if (this.bridgeSpotifyBaseMs < frontier) {
      const covered = this.bridgeSpotifyBaseMs + this.bridgeSpotifyBytes / 192;
      if (covered >= frontier) this.trimBridgeSpotifyToContent(frontier);
      else if (this.bridgeSpotifyBytes > 0) {
        // Late load: the queued PCM is behind the bridge frontier. Drop the
        // obsolete part but keep the newest bytes flowing instead of chasing a
        // moving target forever.
        this.trimBridgeSpotifyToContent(covered);
      }
    }
    const remaining = this.bridgeSpotifyQueue.splice(0);
    this.bridgeSpotifyBytes = 0;
    // The stream's next sample is the Spotify PCM at the bridge's frontier;
    // align the track-content clock there before flushing (any queued frames
    // continue at native 1x from that point).
    this.trackContentFrame = Math.round(Math.max(0, frontier) * 48);
    // Node's write() buffers in order even past HWM (never drops), but respect
    // backpressure: if the mix stream filled up, pause the resampler stdout
    // until the stream drains (setStreamDrain resumes it).
    let full = false;
    for (const buf of remaining) {
      this.trackContentFrame += Math.floor(buf.length / 4);
      if (!this.voice.feedPcm(buf)) full = true;
    }
    this.stopBridge();
    this.xfadePhase = 'handed-over';
    if (this.xfadeLast) this.xfadeLast.completed = true;
    if (full && this.resampler?.stdout && !this.resampler.stdout.isPaused()) {
      this.voice.setFeedBackpressured?.(true);
      this.resampler.stdout.pause();
    }
  }

  /**
   * Measure where the queued Spotify PCM actually sits against the bridge head,
   * instead of trusting the requested device start position. The first frames
   * to reach the queue pass through the FIFO reader (500 ms burst budget) and
   * the resampler, both of which still hold previous-track audio at the switch;
   * the decoder adds priming; the YouTube match may not start where the Spotify
   * track does. Any of those shifts the queue head by hundreds of ms while every
   * counter here insists it is aligned — heard as the incoming song stopping
   * abruptly and repeating at the hand-over. Envelope correlation between the
   * queue head and the bridge head (same song, tempo-matched) finds the true
   * offset; the existing trim/gate logic then aligns on measured truth. Runs
   * once per bridge, when enough Spotify PCM is queued; falls back to the
   * assumed position when the match is inconclusive (different edit/master).
   */
  private measureBridgeAlignment(force = false): void {
    if (this.bridgeAlignMeasured || !this.bridgeFullPcm || !this.bridgeArmed) return;
    const minBytes = force
      ? PlaybackController.BRIDGE_ALIGN_MIN_BYTES
      : PlaybackController.BRIDGE_ALIGN_WINDOW_MS * 192;
    if (this.bridgeSpotifyBytes < minBytes) return;
    // Retry only once more data has arrived (up to the full window); once the
    // queue depth is stable, keep the verdict until the deadline forces one.
    if (!force && this.bridgeSpotifyBytes < this.bridgeAlignLastTryBytes + 320 * 192) return;
    this.bridgeAlignLastTryBytes = this.bridgeSpotifyBytes;
    const full = this.bridgeFullPcm;
    const ratio = this.bridgeRatio;
    const startMs = this.bridgeStartMs;
    const assumedBase = this.bridgeSpotifyBaseMs;
    const BIN_MS = 5;
    const BIN_FRAMES = 240;
    // Snapshot the first ~800 ms of the queue without consuming it.
    const devWant = Math.min(this.bridgeSpotifyBytes, PlaybackController.BRIDGE_ALIGN_WINDOW_MS * 192);
    const dev = Buffer.allocUnsafe(devWant);
    let written = 0;
    for (const chunk of this.bridgeSpotifyQueue) {
      if (written >= devWant) break;
      const take = Math.min(chunk.length, devWant - written);
      chunk.copy(dev, written, 0, take);
      written += take;
    }
    const devEnv = pcmEnvelope(dev, 0, Math.floor(devWant / 4), BIN_FRAMES);
    if (devEnv.length < 96) return; // need at least 480 ms of device PCM; retry as it grows
    // Bridge envelope in stretched time over the content range the search needs.
    const searchMs = PlaybackController.BRIDGE_ALIGN_SEARCH_MS;
    const loNative = assumedBase - searchMs;
    const hiNative = assumedBase + searchMs + PlaybackController.BRIDGE_ALIGN_WINDOW_MS;
    const sLoMs = Math.max(0, (loNative - startMs) / ratio);
    const sHiMs = Math.min(full.length / 192, (hiNative - startMs) / ratio);
    const sLoFrame = Math.floor(sLoMs * 48);
    const sFrames = Math.min(full.length / 4 - sLoFrame, Math.floor((sHiMs - sLoMs) * 48));
    if (sFrames < BIN_FRAMES * 80) {
      this.bridgeAlignMeasured = true;
      console.warn('[playback] crossfade bridge: alignment measurement skipped — bridge head too short');
      return;
    }
    const bridgeEnv = pcmEnvelope(full, sLoFrame, sFrames, BIN_FRAMES);
    // Log-domain envelopes: raw RMS is dominated by the loudest hits, which
    // different loudness normalization shifts around; log energy keeps the
    // beat structure comparable across encodes (measured live: raw-RMS
    // correlations sat at 0.43-0.66 on real transitions).
    const devRaw = Float64Array.from(devEnv);
    const bridgeRaw = Float64Array.from(bridgeEnv);
    for (let i = 0; i < devEnv.length; i++) devEnv[i] = Math.log1p(devEnv[i]);
    for (let i = 0; i < bridgeEnv.length; i++) bridgeEnv[i] = Math.log1p(bridgeEnv[i]);
    // Onset envelopes: positive log-energy differences (attacks) lock across
    // encodes where sustained levels do not. Production correlations on log
    // RMS sat at 0.14-0.66, with agreeing segments (Balcony -495ms) rejected
    // only on score; onset flux emphasizes exactly the transients that agree.
    for (let i = devEnv.length - 1; i >= 1; i--) devEnv[i] = Math.max(0, devEnv[i] - devEnv[i - 1]);
    if (devEnv.length) devEnv[0] = 0;
    for (let i = bridgeEnv.length - 1; i >= 1; i--) bridgeEnv[i] = Math.max(0, bridgeEnv[i] - bridgeEnv[i - 1]);
    if (bridgeEnv.length) bridgeEnv[0] = 0;
    const bridgeBinAt = (nativeMs: number): number => {
      const stretchedMs = (nativeMs - startMs) / ratio;
      return Math.floor((stretchedMs - sLoMs) / BIN_MS);
    };
    // Search one device segment [segStartBin, segStartBin+binCount) against the
    // bridge envelope for every candidate actual queue-head position. Segment A
    // is the full 800 ms window; segment B is its second half — when the queue
    // head is mostly previous-track tail, B (past the tail) can still lock, and
    // agreement between the two is strong evidence on its own.
    const searchSegment = (
      segStartBin: number,
      binCount: number,
    ): { delta: number; corr: number; zeroCorr: number } => {
      let bestDelta = 0;
      let bestCorr = -2;
      let zeroCorr = -2;
      for (let delta = -searchMs; delta <= searchMs; delta += BIN_MS) {
        let n = 0;
        let sD = 0;
        let sB = 0;
        let sDD = 0;
        let sBB = 0;
        let sDB = 0;
        for (let j = 0; j < binCount; j++) {
          const devBin = segStartBin + j;
          const b = bridgeBinAt(assumedBase + delta + devBin * BIN_MS);
          if (b < 0 || b >= bridgeEnv.length) continue;
          const d = devEnv[devBin];
          const v = bridgeEnv[b];
          n++;
          sD += d;
          sB += v;
          sDD += d * d;
          sBB += v * v;
          sDB += d * v;
        }
        if (n < Math.max(40, Math.floor(binCount * 0.65))) continue;
        const denom = Math.sqrt(Math.max(0, sDD - (sD * sD) / n) * Math.max(0, sBB - (sB * sB) / n));
        if (denom <= 0) continue;
        const corr = (sDB - (sD * sB) / n) / denom;
        // Near-ties resolve toward the assumed position (delta 0): periodic
        // music produces alias peaks a beat away with nearly equal scores, and
        // the requested start is the prior when the evidence cannot separate them.
        const clearWin = corr > bestCorr + 0.03;
        const nearTie = corr >= bestCorr - 0.03 && Math.abs(delta) < Math.abs(bestDelta);
        if (corr > bestCorr) bestCorr = corr;
        if (clearWin || nearTie) bestDelta = delta;
        if (delta === 0) zeroCorr = corr;
      }
      return { delta: bestDelta, corr: bestCorr, zeroCorr };
    };
    const bins = devEnv.length;
    const half = Math.floor(bins / 2);
    const segA = searchSegment(0, bins);
    const segB = searchSegment(half, bins - half);
    // 5 ms bins: agreeing estimates can differ by tens of ms from correlation
    // noise (production: -575 vs -540 ms, 35 ms apart, was rejected as
    // "disagreeing" and forced an unfitted handover).
    const agree = Math.abs(segA.delta - segB.delta) <= 60;
    const strong = PlaybackController.BRIDGE_ALIGN_STRONG_CORR;
    const weak = PlaybackController.BRIDGE_ALIGN_AGREE_CORR;
    let chosen: { delta: number; corr: number } | null = null;
    // A non-zero correction must clearly beat the requested-start prior
    // (delta 0). On repetitive tracks every beat offset correlates somewhat;
    // a peak that only edges out delta 0 by noise is a beat alias, not proof
    // the device started somewhere else.
    const beatsZero = (s: { corr: number; zeroCorr: number }): boolean =>
      s.zeroCorr < -1 || s.corr >= s.zeroCorr + 0.08;
    if (agree && Math.min(segA.corr, segB.corr) >= (force ? 0.08 : weak)) {
      chosen = segA.corr >= segB.corr ? segA : segB;
    } else if (segA.corr >= strong && segA.corr >= segB.corr + 0.15 && beatsZero(segA)) {
      chosen = segA;
    } else if (segB.corr >= strong && segB.corr >= segA.corr + 0.15 && beatsZero(segB)) {
      chosen = segB;
    } else if (segA.corr >= 0.45 && segA.corr >= segB.corr + 0.05 && beatsZero(segA)) {
      // Full-window correlation is strong enough on its own; the half-window
      // segment can lock onto a beat-alias peak and disagree.
      chosen = segA;
    } else if (segB.corr >= 0.45 && segB.corr > segA.corr + 0.05 && beatsZero(segB)) {
      chosen = segB;
    }
    const fmt = (c: number): string => (c > -1 ? c.toFixed(2) : 'n/a');
    if (chosen) {
      this.bridgeAlignMeasured = true;
      this.bridgeAlignOffsetMs = chosen.delta;
      if (this.xfadeLast) this.xfadeLast.alignmentMs = chosen.delta;
      this.bridgeSpotifyBaseMs += chosen.delta;
      this.bridgeSpotifyInputEndMs += chosen.delta;
      console.log(
        `[playback] crossfade bridge: measured alignment ${chosen.delta >= 0 ? '+' : ''}${chosen.delta}ms ` +
          `(corr ${fmt(chosen.corr)}, segments ${fmt(segA.corr)}/${fmt(segB.corr)}, window ${bins * BIN_MS}ms) — queue head corrected to device content`,
      );
    } else {
      // Silence-prefix fallback: when both signals start quiet (decoder priming,
      // intro silence), aligning the first-audible bins is unambiguous even when
      // envelope correlation is inconclusive.
      const firstActive = (env: Float64Array, thr: number): number => {
        for (let i = 0; i < env.length; i++) if (env[i] > thr) return i;
        return -1;
      };
      const maxOf = (env: Float64Array): number => {
        let m = 0;
        for (let i = 0; i < env.length; i++) if (env[i] > m) m = env[i];
        return m;
      };
      const d0 = firstActive(devRaw, maxOf(devRaw) * 0.08);
      const b0 = firstActive(bridgeRaw, maxOf(bridgeRaw) * 0.08);
      let silenceDelta: number | null = null;
      if (d0 >= 20 && b0 >= 20) {
        const bridgeFirstNative = startMs + (sLoMs + b0 * BIN_MS) * ratio;
        const delta = Math.round(bridgeFirstNative - (assumedBase + d0 * BIN_MS));
        if (Math.abs(delta) <= searchMs) silenceDelta = delta;
      }
      if (silenceDelta !== null) {
        this.bridgeAlignMeasured = true;
        this.bridgeAlignOffsetMs = silenceDelta;
        this.bridgeSpotifyBaseMs += silenceDelta;
        this.bridgeSpotifyInputEndMs += silenceDelta;
        console.log(
          `[playback] crossfade bridge: silence-prefix alignment ${silenceDelta >= 0 ? '+' : ''}${silenceDelta}ms ` +
            `(device quiet ${d0 * BIN_MS}ms, bridge quiet ${b0 * BIN_MS}ms; segments ${fmt(segA.corr)}/${fmt(segB.corr)}) — queue head corrected to device content`,
        );
      } else if (force) {
        // Last chance before the bridge runs out: commit the requested device
        // start position so the handover uses the normal fade/drain path
        // instead of cutting the bridge and flushing a backlog. Prefer delta 0
        // when the evidence is weak/periodic instead of applying an alias.
        this.bridgeAlignMeasured = true;
        console.log(
          `[playback] crossfade bridge: alignment still inconclusive at bridge end (segments ${fmt(segA.corr)} @ ${segA.delta}ms, ${fmt(segB.corr)} @ ${segB.delta}ms, zero ${fmt(segA.zeroCorr)}) ` +
            `— using requested device start position`,
        );
      } else if (!this.bridgeAlignInconclusiveLogged) {
        this.bridgeAlignInconclusiveLogged = true;
        console.log(
          `[playback] crossfade bridge: alignment inconclusive with ${bins * BIN_MS}ms window (segments ${fmt(segA.corr)} @ ${segA.delta}ms, ${fmt(segB.corr)} @ ${segB.delta}ms) ` +
            `— waiting for more device PCM`,
        );
      }
    }
  }

  /**
   * The bridgeâ†’Spotify fade finished with the queue head sitting exactly on the
   * bridge frontier. Switch from "bridge plays, Spotify queues" to "queue drains
   * at realtime into the mix stream". The backlog (~preRoll) stays inside
   * `bridgeSpotifyQueue` at a constant depth, so the content clock keeps
   * advancing at 1x and no latency is added to the stream â€” flushing the queue
   * here instead would push preRoll of audio into the stream buffer at once and
   * every bridged track would leave the room another ~1.5 s behind.
   */
  private beginSpotifyDrain(): void {
    this.bridgePcm = null;
    this.bridgeFullPcm = null;
    this.bridgeDraining = true;
    console.log(
      `[playback] crossfade bridge: handed over to Spotify â€” draining ` +
        `${Math.round(this.bridgeSpotifyBytes / 192)}ms of pre-roll at realtime`,
    );
  }

  /** Feed due slices of the queued Spotify PCM once the bridge has faded out. */
  private drainSpotifyQueue(dueMs: number): void {
    for (let i = 0; i < 25; i++) {
      if (!this.bridgeDraining) return; // stopped or handed over mid-loop
      if (this.bridgeSpotifyBytes === 0) return; // waiting on the device
      if (this.bridgeFedMs >= dueMs) return;
      const take = Math.min(PlaybackController.BRIDGE_SLICE_BYTES, this.bridgeSpotifyBytes);
      const sp = this.takeBridgeSpotify(take);
      if (!sp || sp.length === 0) return;
      this.bridgeFedMs += sp.length / 192;
      // Through feedOutgoingPcm, not voice.feedPcm: the content clock advances
      // here and any armed crossfade cue for this track still applies. It can
      // reach the track's content end and advance the queue mid-loop; the
      // bridgeDraining check above makes that safe.
      const ok = this.feedOutgoingPcm(sp);
      if (!ok) this.voice.setFeedBackpressured?.(true);
    }
  }

  /** Feed bridge/Spotify output; hand over cleanly once Spotify is producing. */
  private bridgeTick(): void {
    // A user pause must not burn the bridge away silently, and resuming must not
    // burst all the bridge audio that "came due" while paused.
    if (this.voice.isPaused?.()) {
      if (this.bridgePausedAt === 0) this.bridgePausedAt = Date.now();
      return;
    }
    if (this.bridgePausedAt > 0) {
      this.bridgeClockAt += Date.now() - this.bridgePausedAt;
      this.bridgePausedAt = 0;
    }
    // Pace by the wall clock instead of one slice per timer tick (timers never
    // fire early, so one slice per tick starves the player), with a small lead.
    const dueMs = Date.now() - this.bridgeClockAt + PlaybackController.BRIDGE_LEAD_MS;
    if (this.bridgeDraining) {
      this.drainSpotifyQueue(dueMs);
      return;
    }
    for (let i = 0; i < 25; i++) {
      if (!this.bridgePcm || this.bridgePcm.length < PlaybackController.BRIDGE_SLICE_BYTES) {
        this.finishBridgeHandover();
        return;
      }
      if (this.bridgeFedMs >= dueMs) return;
      const frontier = this.bridgeFrontierMs();
      if (this.bridgeArmed) {
        // Measure the queue head's true content offset before trusting any
        // alignment arithmetic below (retries with more PCM, forced near the
        // bridge end so a handover always happens through the fade path).
        const bridgeLeftMs = this.bridgePcm ? this.bridgePcm.length / 192 : 0;
        this.measureBridgeAlignment(bridgeLeftMs <= 1_500);
        // Drop Spotify content the bridge has already covered, and remember
        // where the queued PCM's head sits relative to the bridge frontier.
        if (this.bridgeSpotifyBaseMs < frontier) {
          const covered = this.bridgeSpotifyBaseMs + this.bridgeSpotifyBytes / 192;
          if (covered >= frontier) this.trimBridgeSpotifyToContent(frontier);
          else if (covered < frontier - 500 && this.bridgeSpotifyBytes > 0) {
            // Far behind (slow load): keep queued audio rather than chasing the
            // frontier forever; fade later from where it actually is.
          }
        }
        // Start the bridgeâ†’Spotify crossfade only once real Spotify audio is in
        // hand at the same content position as the bridge frontier: the head of
        // the queue has to sit ON the frontier (not before/after it), otherwise
        // the fade mixes two different moments of the song.
        const aligned = Math.abs(this.bridgeSpotifyBaseMs - frontier) <= 1.5;
        if (
          this.bridgeFadeLeft === 0 &&
          this.bridgeAlignMeasured &&
          aligned &&
          this.bridgeSpotifyBytes >= PlaybackController.BRIDGE_FADE_TRIGGER_BYTES
        ) {
          this.bridgeFadeLeft = PlaybackController.BRIDGE_FADE_MS;
        }
      }
      const slice = this.bridgePcm.subarray(0, PlaybackController.BRIDGE_SLICE_BYTES);
      this.bridgePcm = this.bridgePcm.subarray(slice.length);
      const wasFading = this.bridgeFadeLeft > 0;
      let finishedFade = false;
      if (wasFading) {
        // Keep the Spotify queue's head on the bridge frontier for each slice.
        const curFrontier = this.bridgeFrontierMs();
        if (Math.abs(this.bridgeSpotifyBaseMs - curFrontier) > 0.5) {
          this.trimBridgeSpotifyToContent(curFrontier);
        }
        const sp = this.takeBridgeSpotify(slice.length);
        if (sp) {
          const t = 1 - Math.max(0, this.bridgeFadeLeft) / PlaybackController.BRIDGE_FADE_MS;
          const ga = equalPowerOut(t);
          const gb = equalPowerIn(t);
          const mixed = Buffer.allocUnsafe(slice.length);
          for (let j = 0; j + 1 < slice.length; j += 2) {
            const v = Math.round(slice.readInt16LE(j) * ga + sp.readInt16LE(j) * gb);
            mixed.writeInt16LE(Math.max(-32768, Math.min(32767, v)), j);
          }
          this.voice.feedPcm(mixed);
          this.bridgeFadeLeft -= 20;
          finishedFade = this.bridgeFadeLeft <= 0;
        } else {
          // Spotify momentarily starved mid-fade: keep the bridge sounding at its
          // current level rather than dropping to silence. If Spotify has been
          // silent for a full second the fade is stale â€” unwind back to bridge.
          this.voice.feedPcm(slice);
          if (this.lastSpotifyPcmAt === 0 || Date.now() - this.lastSpotifyPcmAt > 1000) {
            this.bridgeFadeLeft = 0;
          }
        }
      } else {
        this.voice.feedPcm(slice);
      }
      this.bridgePlayedMs += slice.length / 192;
      this.bridgeFedMs += slice.length / 192;
      // The bridge plays tempo-stretched audio: one played frame advances the
      // native timeline by `bridgeRatio` frames.
      this.trackContentFrame += (slice.length / 4) * this.bridgeRatio;
      if (finishedFade) {
        this.beginSpotifyDrain();
        return;
      }
      if (!this.bridgePcm || this.bridgePcm.length < PlaybackController.BRIDGE_SLICE_BYTES) {
        this.finishBridgeHandover();
        return;
      }
    }
  }

  /**
   * Keep a content-anchored blend audible if librespot's PCM ends before the
   * metadata end. The watchdog only asks for silence after the real feed has
   * been quiet long enough that this is EOF/backlog loss, never while PCM is
   * still flowing; then the remaining overlay is played over generated silence
   * and the cue's normal end handoff fires.
   */
  private armOverlayDrain(outgoingUri: string): void {
    this.clearOverlayDrain();
    this.overlayDrainUri = outgoingUri;
    const tick = (): void => {
      if (this.overlayDrainUri !== outgoingUri) return;
      const st = this.queue.getState();
      if (!st.playing || st.track?.uri !== outgoingUri || this.voice.isPaused?.()) {
        // Pausing must not consume blend frames; re-check after resume.
        this.overlayDrainTimer = setTimeout(tick, 250);
        this.overlayDrainTimer.unref?.();
        return;
      }
      const cue = this.contentCue;
      if (!cue || cue.uri !== outgoingUri || cue.ended || !cue.overlay) {
        this.clearOverlayDrain();
        return;
      }
      const silenceSincePcm = this.lastSpotifyPcmAt > 0 ? Date.now() - this.lastSpotifyPcmAt : Number.POSITIVE_INFINITY;
      if (silenceSincePcm < 1200) {
        this.overlayDrainTimer = setTimeout(tick, 250);
        this.overlayDrainTimer.unref?.();
        return;
      }
      // 20 ms of silence through the same content writer: it mixes exactly the
      // next slice of the overlay, advances the cue, and ends the track when the
      // blend reaches its end frame.
      this.feedOutgoingPcm(Buffer.alloc(20 * 192));
      if (this.contentCue === cue && !cue.ended) {
        this.overlayDrainTimer = setTimeout(tick, 20);
        this.overlayDrainTimer.unref?.();
      } else {
        this.clearOverlayDrain();
      }
    };
    this.overlayDrainTimer = setTimeout(tick, 250);
    this.overlayDrainTimer.unref?.();
  }

  /**
   * Hand off once a native-Spotify crossfade overlay has drained, without
   * waiting on outgoing PCM reaching metadata endFrame. Pause-safe: while the
   * user has the track paused it re-checks later without advancing the track.
   */
  private armOverlayHandoff(outgoingUri: string, overlayMs: number): void {
    this.clearEndTimer();
    if (this.contentCue?.uri === outgoingUri) this.contentCue = null;
    this.trackContentUri = null;
    this.overlayHandoffUri = outgoingUri;
    let deadline = Date.now() + overlayMs + 1_500;
    const check = (): void => {
      if (this.overlayHandoffUri !== outgoingUri) return;
      const st = this.queue.getState();
      if (!st.playing || st.track?.uri !== outgoingUri) {
        this.clearOverlayHandoff();
        return;
      }
      if (this.voice.isPaused?.()) {
        deadline = Date.now() + 1_500;
        this.overlayHandoffTimer = setTimeout(check, 200);
        this.overlayHandoffTimer.unref?.();
        return;
      }
      const remainingSfx = this.voice.getSfxOverlayRemainingMs?.() ?? 0;
      // Hand over exactly when the blend overlay has drained (the outgoing side
      // is at zero by then). The fresh stream starts on the next play(), and
      // the same-head bridge covers Spotify's load - so the old track can never
      // come back before the new one starts. The wall deadline is a safety net
      // for a stalled/cleared feed.
      if (remainingSfx <= 0 || Date.now() >= deadline) {
        this.clearOverlayHandoff();
        this.contentCue = null;
        this.trackContentUri = null;
        // Drop the old stream/held-silence state before advancing. Otherwise a
        // Spotify->Spotify handoff reuses the muted stream and the old tail
        // either leaks back or mutes the bridge.
        this.voice.stopStream();
        this.onTrackMaybeEnded();
        return;
      }
      this.overlayHandoffTimer = setTimeout(check, 40);
      this.overlayHandoffTimer.unref?.();
    };
    this.overlayHandoffTimer = setTimeout(check, Math.max(40, overlayMs - 400));
    this.overlayHandoffTimer.unref?.();
  }

  /** The device has been re-issued for the bridged track: later PCM is the incoming one. */
  private armBridge(spotifyPosMs?: number): void {
    if (!this.bridgePcm) return;
    const base =
      typeof spotifyPosMs === 'number' && Number.isFinite(spotifyPosMs) && spotifyPosMs >= 0
        ? Math.round(spotifyPosMs)
        : this.bridgeSpotifyStartMs;
    // Everything queued before the device actually switched tracks is old-track
    // tail/priming; drop it so only incoming-track PCM enters the queue, and
    // anchor its assumed content position to /status's reported position.
    this.bridgeSpotifyQueue = [];
    this.bridgeSpotifyBytes = 0;
    this.bridgeSpotifyBaseMs = base;
    this.bridgeSpotifyInputEndMs = base;
    this.bridgeArmed = true;
    this.lastSpotifyPcmAt = 0;
  }

  /**
   * go-librespot's /player/play returns as soon as the load job is submitted —
   * the OLD track keeps playing into the FIFO for another 1–2 s while it loads.
   * Arming immediately queued seconds of old-track audio as if it were the
   * incoming song (low correlation, bogus offsets). Poll /status until the
   * incoming track is actually active, then flush and arm.
   */
  private scheduleBridgeArm(uri: string, generation: number): void {
    if (!this.bridgePcm) return;
    const lib = this.librespot as unknown as { getState?: () => Promise<unknown> } | null;
    const getState = lib?.getState ? lib.getState.bind(lib) : undefined;
    if (!getState) {
      this.armBridge();
      return;
    }
    const startedAt = Date.now();
    const check = async (): Promise<void> => {
      if (generation !== this.playGeneration || !this.bridgePcm || this.bridgeArmed) return;
      type StatusShape = { track?: { uri?: string }; paused?: boolean; buffering?: boolean; position?: number };
      let st: StatusShape | null = null;
      try {
        st = (await getState()) as StatusShape | null;
      } catch {
        st = null;
      }
      if (generation !== this.playGeneration || !this.bridgePcm || this.bridgeArmed) return;
      if (st && st.track?.uri === uri && !st.paused && !st.buffering) {
        const posMs = st.position;
        this.bridgeArmTimer = setTimeout(() => {
          this.bridgeArmTimer = null;
          if (generation !== this.playGeneration || !this.bridgePcm) return;
          this.armBridge(posMs);
        }, 80);
        this.bridgeArmTimer.unref?.();
        return;
      }
      if (Date.now() - startedAt >= 6_000) {
        console.warn(
          `[playback] crossfade bridge: device never reported incoming track active — arming bridge on requested start`,
        );
        this.armBridge();
        return;
      }
      this.bridgeArmTimer = setTimeout(() => {
        this.bridgeArmTimer = null;
        void check();
      }, 80);
      this.bridgeArmTimer.unref?.();
    };
    void check();
  }

  /** Stop the bridge (a skip, a stop, or a completed hand-over). */
  private stopBridge(): void {
    if (this.bridgeArmTimer) clearTimeout(this.bridgeArmTimer);
    this.bridgeArmTimer = null;
    if (this.bridgeTimer) clearInterval(this.bridgeTimer);
    this.bridgeTimer = null;
    this.bridgePcm = null;
    this.bridgeFullPcm = null;
    this.bridgeAlignMeasured = false;
    this.bridgeAlignOffsetMs = 0;
    this.bridgeAlignLastTryBytes = 0;
    this.bridgeAlignInconclusiveLogged = false;
    this.bridgeDraining = false;
    this.bridgeUri = null;
    this.bridgeFadeLeft = 0;
    this.bridgeArmed = false;
    this.bridgeStartMs = 0;
    this.bridgeRatio = 1;
    this.bridgePlayedMs = 0;
    this.bridgeSpotifyStartMs = 0;
    this.bridgeSpotifyBaseMs = 0;
    this.bridgeSpotifyInputEndMs = 0;
    this.bridgePreRollContentMs = 0;
    this.bridgeClockAt = 0;
    this.bridgeFedMs = 0;
    this.bridgePausedAt = 0;
    this.bridgeSpotifyQueue = [];
    this.bridgeSpotifyBytes = 0;
  }

  /**
   * The sequential crossfade has ramped the outgoing track to zero. Hand off
   * NOW instead of waiting for the end timer: the tail is already inaudible,
   * so the only thing left between songs is the next track's start latency.
   */
  private handoffAfterFade(next: TrackInfo): void {
    if (this.voice.isPaused?.()) return;
    if (!this.queue.getState().playing) return;
    // The cursor can drift while the fade runs; hand off from what is audible.
    this.resyncCursorToPlaying();
    const cur = this.playingTrack();
    if (!cur || cur.uri === next.uri) return;
    const snap = this.queue.getSnapshot();
    // A skip or an edit during the fade wins: only hand off to the track that
    // still follows the one we just faded.
    if (snap.tracks[snap.currentIndex + 1]?.uri !== next.uri) return;
    console.log(`[playback] crossfade: tail of "${cur.name}" is inaudible â€” handing off to "${next.name}" early`);
    this.naturalAdvance = true;
    this.next(true);
    this.naturalAdvance = false;
    if (this.onTrackEnd) this.onTrackEnd(cur);
  }

  /**
   * Tempo / key / energy for crossfading, from ANY source.
   *
   * Local measured features (feature-store.json, measured from the actual audio
   * we played) win for tempo and key: they cover YouTube/local/Apple tracks that
   * have no Spotify ID and match the exact version being played. When local
   * data is incomplete we fill gaps from Spotify / ReccoBeats via
   * getAudioFeatures (cached, batched) with a short timeout. Never uses
   * metadata-guessed `estimatedFeatures` for tempo/key.
   */
  private async trackAudioMeta(track: TrackInfo | undefined): Promise<TrackAudioMeta> {
    if (!track?.uri) return { tempo: null, key: null, mode: null, energy: null };
    const hit = this.audioMetaCache.get(track.uri);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.meta;

    const local = getMeasuredFeatures(track.uri);
    const spId = extractSpotifyId(track.uri);
    const localComplete =
      !!local &&
      typeof local.tempo === 'number' &&
      local.tempo > 0 &&
      typeof local.key === 'number' &&
      local.key >= 0 &&
      local.key < 12;

    let api: Partial<import('./spotify.js').AudioFeatures> | null = null;
    if (spId && !localComplete) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const map = await Promise.race([
          getAudioFeatures([spId]).catch(() => new Map<string, import('./spotify.js').AudioFeatures>()),
          new Promise<Map<string, import('./spotify.js').AudioFeatures>>((resolve) => {
            timer = setTimeout(() => resolve(new Map()), 1200);
            timer.unref?.();
          }),
        ]);
        api = map.get(spId) ?? null;
      } catch {
        api = null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const num = (v: unknown, pred: (n: number) => boolean): number | null =>
      typeof v === 'number' && Number.isFinite(v) && pred(v) ? v : null;
    const localTempo = num(local?.tempo, (n) => n > 0);
    const localKey = num(local?.key, (n) => n >= 0 && n < 12);
    const meta: TrackAudioMeta = {
      tempo: localTempo ?? num(api?.tempo, (n) => n > 0),
      key: localKey ?? num(api?.key, (n) => n >= 0 && n < 12),
      mode:
        localKey !== null
          ? (num(local?.mode, (n) => n === 0 || n === 1) ?? 1)
          : (num(api?.mode, (n) => n === 0 || n === 1) ?? 1),
      energy: num(local?.energy, (n) => n >= 0) ?? num(api?.energy, (n) => n >= 0),
    };
    this.audioMetaCache.set(track.uri, { meta, at: Date.now() });
    while (this.audioMetaCache.size > 400) {
      const oldest = this.audioMetaCache.keys().next().value;
      if (oldest === undefined) break;
      this.audioMetaCache.delete(oldest);
    }
    return meta;
  }

  /** Tempo (BPM) for any track with local measured or Spotify features. */
  private async trackTempo(track: TrackInfo | undefined): Promise<number | null> {
    return (await this.trackAudioMeta(track)).tempo;
  }

  /** Pre-resolve the next track's stream URL so it can start with no yt-dlp delay. */
  private schedulePreload(durationMs: number, positionMs: number): void {
    this.clearPreloadTimer();
    const snapshot = this.queue.getSnapshot();
    const nextTrack = snapshot.tracks[snapshot.currentIndex + 1];
    if (!nextTrack) return;
    const nextIsYt =
      nextTrack.source === 'youtube' ||
      nextTrack.source === 'suno' ||
      nextTrack.source === 'soundcloud' ||
      nextTrack.source === 'apple';
    // In prefer-YouTube mode a running librespot is irrelevant â€” Spotify tracks
    // still play via YouTube, so they need the same preload warming.
    const nextIsSpotifyFallback =
      nextTrack.source === 'spotify' && (config.spotifyPreferYoutube || !this.librespot?.isRunning());
    // A crossfade into a Spotify track blends its YouTube head (and bridges the
    // start with it). Warm that match HERE, at the start of the current track,
    // leaving minutes for a proxied resolve instead of the seconds the blend
    // itself has.
    if (nextTrack.source === 'spotify' && this.xfadeMs > 0 && this.librespot?.isRunning()) {
      this.prefetchYoutubeMatch(nextTrack);
      return;
    }
    if (!nextIsYt && !nextIsSpotifyFallback) return;
    // Warm it NOW rather than only shortly before the handoff. A proxied resolve
    // routinely takes 20-30s, so starting it at PRELOAD_LEAD_MS often finished
    // late and the room heard a ~27s gap between tracks (the previous track's
    // end, then silence, then the next start). Resolving at the start of the
    // current track leaves minutes of slack, and play() reuses the result
    // because prefetchStream fills the same streamCache play() reads.
    this.prefetchStream(nextTrack);
    const remaining = Math.max(0, durationMs - positionMs);
    if (remaining <= 0) return;
    const wait = Math.min(Math.max(remaining - PRELOAD_LEAD_MS, 2000), 6 * 60 * 60 * 1000);
    this.preloadTimer = setTimeout(() => {
      this.preloadTimer = null;
      this.preloadNextTrack(nextTrack);
    }, wait);
  }

  private async preloadNextTrack(track: TrackInfo): Promise<void> {
    // Nothing to do when the early warm already produced a URL that is still
    // fresh; re-resolve when it is missing or has aged out.
    if (this.streamCache.has(track.uri) && streamCacheEntryIsFresh(this.streamCacheAt.get(track.uri))) {
      return;
    }
    try {
      if (track.source === 'youtube') {
        const video = await resolveYoutubeVideo(track.uri.replace('youtube:video:', ''));
        this.cacheSet(track.uri, video);
      } else if (track.source === 'spotify' || track.source === 'apple') {
        const query = `${track.name} ${(track.artists ?? []).join(' ')}`.trim();
        const video = await searchAndResolveYoutube(query, {
          name: track.name,
          artists: track.artists,
          durationMs: track.durationMs,
        });
        if (video) this.cacheSet(track.uri, video);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[vaporzr] preload failed for ${track.name}: ${msg}`);
    }
  }

  private onTrackMaybeEnded(): void {
    const state = this.queue.getState();
    if (!state.playing) return;
    // The PLAYING track is authoritative â€” not the queue cursor. Resolving this
    // through the cursor made a drifted cursor a silent no-op here, so the track
    // never advanced and the bot stayed quiet until the user skipped.
    const current = this.playingTrack();
    if (!current) return;
    // Only advance if we're still on the track this timer was scheduled for.
    if (this.endUri && current.uri !== this.endUri) return;
    // Put the cursor back on the playing track first, so the next track is the
    // one that follows it rather than whatever the cursor had drifted to.
    this.resyncCursorToPlaying();
    const ended = { ...current };
    const elapsedS = Math.round(
      (state.positionMs + (state.playing ? Math.max(0, Date.now() - (state.updatedAt || Date.now())) : 0)) / 1000,
    );
    const metaS = Math.round((current.durationMs || 0) / 1000);
    console.log(
      `[playback] ended "${current.name}" after ~${elapsedS}s of ${metaS}s` +
        `${metaS > 0 && elapsedS < metaS - 45 ? ' â† CUT SHORT' : ''}`,
    );
    if (state.repeat) {
      this.replayCurrent(elapsedS * 1000, current.durationMs ?? 0);
      return;
    }
    this.naturalAdvance = true;
    // A natural end must keep the blend's seek: the incoming head already
    // played as an overlay, and dropping the seek replays it from 0.
    this.next(true);
    this.naturalAdvance = false;
    if (this.onTrackEnd) this.onTrackEnd(ended);
  }

  /** Replay the current track from the top (repeat mode). A stream that dies
   *  right after starting must not replay itself forever: after three
   *  near-empty replays, stop repeating and report it instead of looping at 0s. */
  private replayCurrent(elapsedMs = 0, durationMs = 0): void {
    const cur = this.playingTrack() ?? this.queue.getCurrentTrack();
    if (!cur) {
      this.next();
      return;
    }
    // "Near-empty" = it ended within a few seconds of starting, well before a
    // normal track could. Genuinely short tracks (jingles, samples) are exempt.
    const nearEmpty = elapsedMs < 5_000 && durationMs > 10_000;
    if (nearEmpty) {
      if (this.fastReplayUri === cur.uri) this.fastReplayCount++;
      else {
        this.fastReplayUri = cur.uri;
        this.fastReplayCount = 1;
      }
    } else {
      this.fastReplayUri = null;
      this.fastReplayCount = 0;
    }
    if (this.fastReplayCount >= 3) {
      console.warn(
        `[playback] "${cur.name}" ended within ${Math.round(elapsedMs / 1000)}s ${this.fastReplayCount} times â€” stopping the repeat loop`,
      );
      this.fastReplayUri = null;
      this.fastReplayCount = 0;
      this.clearEndTimer();
      this.stopPositionTracker();
      this.queue.setState({ repeat: false, playing: false, positionMs: 0 });
      this.voice.stopStream();
      this.sendVisualizer({ type: 'cmd', command: 'stop' });
      this.onPlaybackStalled?.(
        `âš ï¸ **Playback stopped** â€” **${cur.name}** kept ending before it produced any audio (bad stream or unavailable source). Repeat was switched off; try \`V@p\` again or re-link the source.`,
      );
      // Reserve the last failed track.
      this.queue.setState({ track: cur });
      return;
    }
    this.queue.setState({ positionMs: 0 });
    void this.play().catch((err) => {
      console.warn(`[playback] repeat replay failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  private currentSource(): MediaSource {
    return this.queue.getCurrentTrack()?.source ?? 'spotify';
  }

  /**
   * The track the audio layer is actually on. `queue.getCurrentTrack()` is the
   * CURSOR and can drift ahead of the audio (a cursor move whose play never
   * started); `state.track` is set by play() and is the authoritative
   * "now playing". Every end-of-track decision must resolve this way.
   */
  private playingTrack(): TrackInfo | undefined {
    return this.queue.getState().track;
  }

  /**
   * Re-point the queue cursor at the track that is actually playing. The end
   * timer, the Spotify natural-end check and the stall recovery all resolve the
   * current track through the cursor, so once it has drifted ahead they all bail
   * â€” the track never advances and the bot stays silent until the user skips.
   * Cheap no-op when already in sync. Only called right before advancing (never
   * mid-start), so it cannot fight a play that is still resolving.
   */
  private resyncCursorToPlaying(): void {
    const playing = this.playingTrack();
    if (!playing) return;
    const snap = this.queue.getSnapshot();
    if (snap.tracks[snap.currentIndex]?.uri === playing.uri) return;
    if (this.queue.focusUri(playing.uri)) {
      console.warn(
        `[playback] queue cursor had drifted off the playing track â€” re-synced to "${playing.name}" (index ${this.queue.getSnapshot().currentIndex})`,
      );
    }
  }

  /**
   * Measure the track that just finished from the audio we decoded for it, and
   * attach the result to its queue entry.
   *
   * Smart shuffle and Endless Wave both read `estimatedFeatures`, so this is what
   * lets `V@shuffle smart|arc|key` order a track the feature mirror does not know
   * â€” measured from what actually played, for free, with no third party. Called
   * before every advance, so a skipped track still contributes what it played.
   */
  private flushLocalFeatures(): void {
    const track = this.queue.getState().track ?? this.queue.getCurrentTrack();
    const est = this.featureCollector.estimate();
    this.featureCollector.reset();
    if (!est || !track) return;
    const feats = toAudioFeatures(est, track.durationMs ?? 0);
    this.queue.attachEstimatedFeatures(track.uri, feats);
    // Also keep it on disk, keyed by uri: smart shuffle's key/arc modes read
    // measured features for tracks the mirror does not know, and without this
    // the measurement died with the process â€” every restart re-asked the
    // mirror and got nothing again.
    rememberMeasuredFeatures(track.uri, feats);
    console.log(
      `[features] measured "${track.name}" â€” energy ${est.energy.toFixed(2)} Â· ` +
        `${Math.round(est.tempo)} BPM Â· key ${est.key < 0 ? 'unknown' : `${est.key}${est.mode === 1 ? ' major' : ' minor'}`}`,
    );
  }

  /** True while audio is coming through the bot's own ffmpeg stream. */
  private usingServerStream(): boolean {
    const src = this.currentSource();
    return (
      src === 'youtube' ||
      src === 'local' ||
      src === 'direct' ||
      src === 'suno' ||
      src === 'soundcloud' ||
      src === 'apple' ||
      this.spotifyFallback
    );
  }

  /** Advance to the next track once a server-side stream naturally ends. */
  private serverStreamOnEnd(): () => void {
    const uri = this.currentUri;
    // The stream we are attached to dies with this generation. A skip bumps the
    // generation, so a late onEnd from the torn-down stream can no longer replay
    // or advance the track the user just selected.
    const generation = this.playGeneration;
    // Capture the track that is ending BEFORE we advance the queue, so the
    // Endless Wave onTrackEnd hook can record it (YouTube/SoundCloud/etc. paths
    // don't go through the position-timer and would otherwise never trigger EW).
    const endedTrack = this.queue.getCurrentTrack() ?? null;
    return () => {
      if (generation !== this.playGeneration) return;
      if (this.currentUri !== uri) return;
      if (this.spotifyFallback) {
        this.spotifyFallback = false;
      }
      // Panel/playlist actions can move the queue cursor without moving the
      // audible track. Advancing from that stale cursor can run straight off
      // the tail and strand every track that followed the one actually playing.
      // Match the timer and Spotify natural-end paths: the audible track is
      // authoritative at the handoff.
      this.resyncCursorToPlaying();
      const repeatTrack = this.queue.getCurrentTrack();
      if (this.queue.getState().repeat && repeatTrack) {
        this.replayCurrent(Date.now() - this.lastPlayStartedAt, repeatTrack.durationMs ?? 0);
        return;
      }
      this.naturalAdvance = true;
      this.next(true);
      this.naturalAdvance = false;
      if (this.onTrackEnd && endedTrack) this.onTrackEnd(endedTrack);
    };
  }

  async play(): Promise<void> {
    // A deliberate start (user or recovery) supersedes any pending auto-resume.
    this.resumeOnReconnect = false;
    this.pausedByUser = false;
    this.startFeedSupervisor();
    const current = this.queue.getCurrentTrack();
    if (!current) return;
    // Watch this start even if the duplicate guard below ignores it: a start
    // that is silently dropped leaves the queue paused with nobody to retry.
    this.armStartWatchdog(current.uri);
    // Duplicate-start guard: an end-timer racing a stream-end (or a resume) can
    // call play() twice for the same track within a few milliseconds. Two
    // concurrent starts tear down each other's Spotify PCM feed, leaving ~30s of
    // silence that the stall watchdog then "recovers" by restarting the track
    // from the top â€” heard as the song cutting out and replaying. Let the first
    // start win; do NOT bump playGeneration here, or the in-flight start would
    // cancel itself.
    //
    // The window was 750 ms, which the end-of-track timer and the stall recovery
    // can and do overlap during a Spotify rate-limit/429 storm â€” the natural end
    // fires, the next track stalls because its stream can't resolve, the stall
    // watchdog calls play() for the SAME old track (stuck cursor), and both end
    // up within 2 seconds of each other. Widening to 4 s is harmless because the
    // only legitimate same-track replay is repeat mode, which is checked below.
    const now = Date.now();
    if (this.lastPlayUri === current.uri && now - this.lastPlayStartedAt < 4000 && !this.queue.getState().repeat) {
      console.log(
        `[playback] ignoring duplicate play() for "${current.name}" (${now - this.lastPlayStartedAt}ms after start)`,
      );
      return;
    }
    this.lastPlayUri = current.uri;
    this.lastPlayStartedAt = now;
    // Cover the whole start path (DAVE wait, device resolution, URL resolve):
    // stall recovery must not fire against the outgoing track while this runs.
    this.startGuardUntil = now + 20_000;
    // A re-issue of the SAME track must keep the second-strike marker; a genuine
    // move to a different track clears it.
    if (this.stallReissueUri && this.stallReissueUri !== current.uri) this.stallReissueUri = null;
    // Measure this track from scratch (see flushLocalFeatures).
    this.featureCollector.reset();
    const generation = ++this.playGeneration;
    // The queue is taking the sink back. Decks set this flag while they own
    // the PCM feed, and nothing cleared it when the user returned to the
    // queue â€” so stall recovery, the feed supervisor and the orphan rebuild
    // all stayed disabled and a feed that died at a handoff stayed silent
    // until someone pressed play again (2026-12-19 live logs).
    this.voice.setDeckEngaged?.(false);
    this.stopAmbient();
    this.clearSpotifyRetry();
    this.applyAudioFx();
    // Consume a pending crossfade handoff (set only on a natural end): the next
    // decoded track starts partway in, because its head already played as an
    // overlay on the outgoing track.
    const xfadeSeek = this.pendingXfadeSeekMs;
    this.pendingXfadeSeekMs = 0;
    // A stall re-issue also starts partway in. Prefer the crossfade offset when
    // both exist; go-librespot can apply the start position in the same call
    // that loads the track (a later seek is ignored while it is still loading).
    const stallSeek =
      xfadeSeek <= 0 && this.stallResumeMs > 0 && this.stallResumeUri === current.uri ? this.stallResumeMs : 0;
    const initialPositionMs = xfadeSeek > 0 ? xfadeSeek : stallSeek;
    this.currentStartOffsetMs = xfadeSeek > 0 ? xfadeSeek : 0;
    if (this.currentStartOffsetMs > 0 && current.source !== 'spotify')
      this.voice.setStreamOffset(this.currentStartOffsetMs);
    if (!this.voice.isJoined()) {
      throw new Error("I'm not in a voice channel. Join one and try again.");
    }
    // Do not push a stream into a link whose listeners cannot decode it yet.
    // VoiceManager resolves this once the link is Ready and â€” when E2EE (DAVE) is
    // on â€” the DAVE session is established. Starting early is what leaves early
    // audio undecryptable for listeners until they leave and rejoin. A transport
    // without a voice link (web PCM fan-out) omits the method and returns here.
    if (this.voice.waitForAudioReady) {
      const audioReady = await this.voice.waitForAudioReady();
      if (!audioReady) {
        throw new Error('The voice link is still connecting â€” give it a moment and try again.');
      }
    }
    console.log(
      `[playback] start "${current.name}" (source=${current.source ?? '?'}${this.currentStartOffsetMs > 0 ? `, offset=${this.currentStartOffsetMs}ms` : ''})`,
    );
    this.tracksPlayed++;
    // Any bridge/drain left running belongs to the track being left â€” a stall
    // re-issue re-enters play() without passing through next().
    this.stopBridge();
    this.clearOverlayHandoff();
    // Arm the outgoing content clock: crossfade overlays and the end handoff
    // anchor to the PCM actually fed into the mix stream (48 kHz frames), not
    // to wall timers that drift with librespot's load latency. Non-Spotify
    // sources have no per-frame content clock â€” overlays ride on VoiceManager.
    if ((current.source ?? 'spotify') === 'spotify') {
      this.beginNativeContent(current.uri, initialPositionMs);
    } else {
      this.resetContentClock();
    }
    // The bridge starts feeding BEFORE resolveSpotifyDevice() and
    // startSpotifyFeed() finish. If the player/stream went Idle at the outgoing
    // track's end, the later startSpotifyFeed() rebuilds the mix stream ~60 ms
    // into the bridge and drops its head — "audio player went Idle while PCM
    // was expected" + "PCM feed arrived with no active stream" followed by an
    // orphan rebuild (2026-12-26 handoffs). Make the raw feed live FIRST so the
    // bridge never writes into a stream that is about to be torn down.
    if (
      this.pendingBridge?.uri === current.uri &&
      (current.source ?? 'spotify') === 'spotify' &&
      (!this.voice.isRawFeedActive() || !(this.voice.isPlayerLive?.() ?? true))
    ) {
      this.startSpotifyFeed();
    }
    // If the crossfade decoded a bridge for this track, start it NOW: the gap
    // it covers begins here (the outgoing tail is at its end), not after the
    // Spotify device round-trips. It is a no-op for every other source.
    this.startBridgeFor(current);

    if (current.source !== 'spotify') {
      // Detach the PCM feed while we still own the shared librespot device. The
      // old order released ownership first, so stopSpotifyFeed() skipped
      // setPcmHandler() and the previous track's resampler stayed wired to the
      // FIFO; its writer then re-claimed librespot and ran alongside local
      // ffmpeg stdout, interleaving PCM into the room as garble (2026-12-28).
      this.stopSpotifyFeed();
      this.releaseLibrespot();
    }
    if (current.source === 'youtube') {
      await this.playYoutube(current, generation);
      return;
    }

    if (current.source === 'local') {
      await this.playLocal(current);
      return;
    }

    if (current.source === 'direct') {
      await this.playDirect(current);
      return;
    }

    if (current.source === 'suno') {
      await this.playSuno(current, generation);
      return;
    }

    if (current.source === 'soundcloud') {
      await this.playSoundcloud(current, generation);
      return;
    }

    if (current.source === 'apple') {
      await this.playApple(current, generation);
      return;
    }

    // Spotify: prefer the bot's own librespot device. If it's unavailable,
    // fall back to YouTube.
    this.spotifyFallback = false;
    this.stopPositionTracker();
    if (
      this.lastSource === 'youtube' ||
      this.lastSource === 'local' ||
      this.lastSource === 'suno' ||
      this.lastSource === 'soundcloud' ||
      this.lastSource === 'apple' ||
      this.spotifyFallback
    ) {
      this.sendVisualizer({ type: 'cmd', command: 'stop' });
    }
    const device = await this.resolveSpotifyDevice();
    if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
    if (device) {
      this.spotifyDeviceId = device.id;
      this.currentUri = current.uri;
      // Proactively confirm the device is registered before issuing play. A
      // cheap local ping for go-librespot (restart only if it's actually gone),
      // so we usually avoid the 404-and-retry path entirely.
      if (this.librespot?.ensureDevice) {
        try {
          await this.librespot.ensureDevice();
        } catch {
          /* fall through â€” the play attempt below has its own retry */
        }
        if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
      }
      if (device.viaLibrespot) {
        // Prime the PCM feed before issuing play so no initial audio is dropped.
        this.startSpotifyFeed();
      }
      // A pending bridge plays the first preRoll of content itself, so the
      // device starts preRoll deeper into the track: its first PCM lines up
      // with the bridge frontier with no fast-forward/skip.
      const deviceStartMs = initialPositionMs + this.bridgePreRollContentMs;
      if (this.isUnplayableSpotifyUri(current.uri)) {
        void this.recoverUnplayableSpotify(current, generation, current.uri);
        return;
      }
      try {
        const positionedByPlay = await this.playOnDevice(device.id, current.uri, deviceStartMs);
        if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) {
          // A newer start already owns the shared Spotify device — pausing here
          // used to pause THAT track underneath the room.
          return;
        }
        this.spotifyRetryAttempts = 0;
        this.seekStallResume(current.uri, positionedByPlay);
        if (!positionedByPlay) this.seekAfterCrossfade(deviceStartMs);
        this.scheduleBridgeArm(current.uri, generation);
        this.watchSpotifyTrackLoad(current, generation, current.uri);
      } catch (err) {
        if (err instanceof SpotifyError && err.status === 404 && this.librespot?.ensureDevice) {
          // Device not registered (usually librespot mid-reconnect). Re-register
          // and retry the SAME track once before falling back to YouTube, so a
          // transient hiccup doesn't cascade into the fallback path.
          console.warn(`[playback] device not active â€” re-registering and retrying "${current.name}"`);
          try {
            this.stopSpotifyFeed();
            this.voice.stopStream();
            await this.librespot.ensureDevice();
            if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
            this.startSpotifyFeed();
            const positionedByPlay = await this.playOnDevice(device.id, current.uri, deviceStartMs);
            if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) {
              // Do not pause the shared device on behalf of a superseded start.
              return;
            }
            this.spotifyRetryAttempts = 0;
            this.seekStallResume(current.uri, positionedByPlay);
            if (!positionedByPlay) this.seekAfterCrossfade(deviceStartMs);
            this.scheduleBridgeArm(current.uri, generation);
            this.watchSpotifyTrackLoad(current, generation, current.uri);
          } catch (retryErr) {
            this.stopSpotifyFeed();
            this.voice.stopStream();
            console.warn(
              `[playback] re-register/retry failed (${retryErr instanceof Error ? retryErr.message : retryErr}) â€” YouTube fallback for "${current.name}"`,
            );
            this.spotifyDeviceId = undefined;
            this.spotifyPlaybackBlockedUntil = Date.now() + 90 * 1000;
            await this.playYoutubeFallback(current, generation);
            return;
          }
        } else if (err instanceof SpotifyError && err.status === 404) {
          // Classic librespot (no ensureDevice): short block, then YouTube.
          this.stopSpotifyFeed();
          this.voice.stopStream();
          this.spotifyDeviceId = undefined;
          this.spotifyPlaybackBlockedUntil = Date.now() + 90 * 1000;
          console.warn(`[playback] device not active â€” YouTube fallback for "${current.name}"`);
          await this.playYoutubeFallback(current, generation);
          return;
        } else if (err instanceof SpotifyError && err.status === 429) {
          this.stopSpotifyFeed();
          this.voice.stopStream();
          this.spotifyDeviceId = undefined;
          console.warn(`[playback] Spotify app quota is rate-limited â€” using YouTube fallback for "${current.name}"`);
          await this.playYoutubeFallback(current, generation);
          return;
        } else if (err instanceof SpotifyError && !err.status) {
          this.stopSpotifyFeed();
          this.voice.stopStream();
          console.warn(`[playback] no Spotify OAuth token â€” using YouTube fallback for "${current.name}"`);
          this.spotifyDeviceId = undefined;
          this.spotifyPlaybackBlockedUntil = Date.now() + 10 * 60 * 1000;
          await this.playYoutubeFallback(current, generation);
          return;
        } else {
          this.stopSpotifyFeed();
          this.voice.stopStream();
          throw err;
        }
      }
      // Seed position, progress and the end/crossfade timers at initialPositionMs
      // (crossfade offset or stall-resume offset), not 0: starting the PCM byte
      // counter at 0 when the device started at 8 s made the next crossfade fire
      // 8 s late, and a stall re-issue @ 156 s scheduled its end 220 s later.
      this.queue.setState({
        playing: true,
        track: current,
        durationMs: current.durationMs,
        positionMs: initialPositionMs,
        source: 'spotify',
      });
      this.scheduleEnd(current.durationMs, initialPositionMs);
      this.schedulePreload(current.durationMs, initialPositionMs);
      if (device.viaLibrespot) {
        // The byte counter seeds at the DEVICE's start position (which is
        // preRoll deeper when a bridge is covering the head): captured bytes
        // then map onto device content, and startSpotifyProgress converts them
        // back to heard content via the feed frontier.
        if (deviceStartMs > 0) this.librespot?.setPositionMs?.(deviceStartMs);
        else this.librespot?.resetPosition();
        this.lastSpotifyBytes = this.librespot?.getPcmBytes() ?? 0;
        this.spotifyTrackStartedAt = Date.now() - initialPositionMs;
        this.startSpotifyProgress();
      }
      return;
    }

    await this.playYoutubeFallback(current, generation, initialPositionMs);
  }

  /**
   * Fire-and-forget play that can never leave an unhandled rejection. If a
   * track can't start (no device / no YouTube match / network blip), skip it
   * and keep the queue moving instead of stalling silently.
   */
  private safePlay(): void {
    void this.play().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      // A voice link that is not Ready cannot carry audio for ANY track â€” not
      // even the one that just failed. Counting that as start failures skipped
      // through whole playlists during a UDP flap ("the queue skips itself to
      // the end and stops"), and the not-joined branch then wiped the
      // now-playing card. Pause instead: the supervisor re-arms the link and a
      // play press resumes from the cursor.
      const linkReady = typeof this.voice.isConnectionReady === 'function' ? this.voice.isConnectionReady() : true;
      if (!linkReady) {
        this.playFailures = 0;
        this.consecutiveSkips = 0;
        this.clearStartRetry();
        // Remember that this pause was the link, not the user: the automatic
        // rejoin resumes the same track instead of waiting for a play press.
        this.resumeOnReconnect = true;
        console.warn(`[playback] voice link not Ready â€” pausing instead of skipping (${msg})`);
        this.clearEndTimer();
        this.clearPreloadTimer();
        this.clearCrossfadeTimer();
        this.stopPositionTracker();
        this.clearSpotifyRetry();
        this.pauseSpotifyAny();
        this.queue.setState({ playing: false });
        this.voice.stopStream();
        this.sendVisualizer({ type: 'cmd', command: 'stop' });
        if (this.onPlaybackStalled)
          this.onPlaybackStalled('The voice link dropped â€” the queue is paused. Press play to resume.');
        return;
      }
      this.playFailures++;
      console.warn(`[playback] track failed to start (${this.playFailures} in a row): ${msg}`);
      if (!this.voice.isJoined()) {
        // Not a track problem â€” leave the queue untouched for when we join, but
        // keep the current track: wiping it made the queue look cleared and the
        // resume-after-reconnect path had nothing to resume.
        this.stopAll();
        this.queue.setState({ playing: false });
        if (this.onPlaybackStalled)
          this.onPlaybackStalled('Left the voice channel â€” the queue is intact. Press play to resume.');
        return;
      }
      // A transient hiccup (Spotify device re-registering, a slow DAVE handshake,
      // a yt-dlp 403) must not end a set. Retry the SAME track twice with a
      // backoff before deciding it cannot play.
      if (this.playFailures <= 2) {
        const delay = this.playFailures === 1 ? 2_000 : 5_000;
        const name = this.queue.getCurrentTrack()?.name ?? 'track';
        console.warn(`[playback] retrying "${name}" in ${delay}ms`);
        this.clearStartRetry();
        this.startRetryTimer = setTimeout(() => {
          this.startRetryTimer = null;
          // Clear the duplicate-start marker: this IS a deliberate restart of the
          // same track, so play()'s 4s same-uri guard must not swallow the retry.
          this.lastPlayUri = null;
          this.safePlay();
        }, delay);
        this.startRetryTimer.unref?.();
        return;
      }
      // Three strikes on one track: skip it. A bad RUN (five in a row) used to
      // stop the whole queue, which is exactly what "the playlist stops on its
      // own" looked like: one unplayable cluster near the top and the rest of a
      // perfectly good playlist never played. Skip the bad run instead; pause
      // only when the run reaches the end of the queue.
      this.playFailures = 0;
      this.consecutiveSkips++;
      if (this.consecutiveSkips >= 5) {
        this.consecutiveSkips = 0;
        const snap = this.queue.getSnapshot();
        if (snap.currentIndex < snap.tracks.length - 1) {
          console.warn('[playback] 5 consecutive tracks failed to start â€” skipping past the bad run');
          this.clearStartRetry();
          this.startRetryTimer = setTimeout(() => {
            this.startRetryTimer = null;
            this.lastPlayUri = null;
            this.next();
          }, 1500);
          this.startRetryTimer.unref?.();
          return;
        }
        console.warn('[playback] the last tracks failed to start â€” pausing instead of stopping');
        this.stopAll();
        this.queue.setState({ playing: false });
        if (this.onPlaybackStalled) this.onPlaybackStalled();
        return;
      }
      this.next();
    });
  }

  private clearStartRetry(): void {
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
  }

  /**
   * Watch a track start. If the queue says this track is current but neither
   * `playing` nor an error arrived after 25s, the start was superseded or
   * blocked somewhere and nothing else will retry it. Re-issue it (with the
   * duplicate-start marker cleared) so the queue keeps moving. A real pause
   * clears the watchdog, so this can never undo a deliberate stop.
   */
  private armStartWatchdog(uri: string): void {
    this.clearStartWatchdog();
    this.startWatchdog = setTimeout(() => {
      this.startWatchdog = null;
      const st = this.queue.getState();
      if (st.playing || !st.track || st.track.uri !== uri) return;
      // A queue that has genuinely finished must stay stopped. Without this,
      // the watchdog replayed the last track forever (position kept restarting
      // at 0) because the cursor deliberately stays on the final track.
      if (this.queue.isPlayedThrough()) return;
      // A retry that started a moment ago owns the track; let it finish.
      if (Date.now() - this.lastPlayStartedAt < 10_000) return;
      console.warn(`[playback] "${st.track.name}" did not start after 25s â€” retrying`);
      this.lastPlayUri = null;
      this.safePlay();
    }, 25_000);
    this.startWatchdog.unref?.();
  }

  private clearStartWatchdog(): void {
    if (this.startWatchdog) {
      clearTimeout(this.startWatchdog);
      this.startWatchdog = null;
    }
  }

  /**
   * Re-mint a YouTube stream URL, retrying the transient anti-bot wall (which
   * "usually lands on a clean exit" on a later attempt) before giving up. A
   * mid-track stream failure used to refresh once, hit the wall, and kill the
   * song; retrying the refresh keeps the track alive.
   */
  private async refreshYoutubeUrl(videoId: string, cacheUri?: string): Promise<string> {
    let lastErr: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const v = await resolveYoutubeVideo(videoId);
        if (v.streamUrl) {
          // Publish the re-minted URL so a later user play (or crossfade head
          // pre-render) does not pick the refused URL back out of streamCache.
          if (cacheUri) this.cacheSet(cacheUri, v);
          return v.streamUrl;
        }
      } catch (err) {
        lastErr = err;
      }
      if (i < 2) await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
    throw lastErr instanceof Error ? lastErr : new Error('could not refresh YouTube stream URL');
  }

  /** Server-side YouTube via ffmpeg straight into the voice channel. */
  private async playYoutube(current: TrackInfo, generation: number): Promise<void> {
    this.spotifyFallback = false;
    this.sponsorSkips = [];
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    try {
      const cached = this.freshCachedVideo(current.uri);
      let video = cached;
      if (!video && current.streamUrl) {
        video = {
          videoId: current.uri.replace('youtube:video:', ''),
          uri: current.uri,
          name: current.name,
          artists: current.artists,
          album: current.album,
          durationMs: current.durationMs,
          image: current.image,
          source: 'youtube',
          streamUrl: current.streamUrl,
          channel: current.artists[0] ?? 'YouTube',
          thumbnail: current.image,
        };
      }
      if (!video) {
        video = await resolveYoutubeVideo(current.uri.replace('youtube:video:', ''));
      }
      // A slow YouTube resolve (5-17s) can outlive its play(): if a newer play()
      // has superseded us, bail BEFORE starting a stream. Otherwise the stale
      // resolve started a stream that the newer play immediately replaced,
      // restarting the track from 0 â€” the audible mid-song cut-out.
      if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
      this.currentUri = current.uri;
      this.currentVideo = video;
      this.lastYoutubeVideoId = video.videoId;
      this.queue.setState({
        playing: true,
        track: { ...current, image: video.image ?? current.image },
        durationMs: video.durationMs,
        positionMs: this.currentStartOffsetMs,
        source: 'youtube',
      });
      this.voice.playFfmpegUrl(video.streamUrl!, {
        durationMs: video.durationMs,
        volume: this.queue.getState().volume,
        onEnd: this.serverStreamOnEnd(),
        retries: 4,
        refreshUrl: () => this.refreshYoutubeUrl(video.videoId, current.uri),
      });
      this.scheduleEnd(video.durationMs, this.currentStartOffsetMs);
      this.schedulePreload(video.durationMs, this.currentStartOffsetMs);
      this.startPositionTracker();
      // SponsorBlock is best-effort: fetch in the background and ignore a slow
      // or offline API. Segments apply on the next position tick.
      if (this.sponsorEnabled) {
        void fetchSkipSegments(video.videoId).then((segments) => {
          if (this.sponsorEnabled && this.currentVideo?.videoId === video.videoId) this.sponsorSkips = segments;
        });
      }
      this.sendVisualizer({ type: 'cmd', command: 'stop' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendVisualizer({ type: 'cmd', command: 'stop' });
      throw new Error(`Could not start YouTube track: ${msg}`);
    }
  }

  /** No Spotify device available â€” play the track's YouTube match instead. */
  private async playYoutubeFallback(current: TrackInfo, generation: number, resumeMs = 0): Promise<void> {
    const t0 = Date.now();
    console.log(
      `[playback] ${config.spotifyPreferYoutube ? 'prefer-YouTube mode' : 'no Spotify device'} â€” resolving "${current.name}" via YouTube`,
    );
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    // The Spotify content clock (if armed) belongs to the abandoned device
    // path; the ffmpeg stream overlays ride on VoiceManager from here.
    this.resetContentClock();
    let video: ResolvedVideo | null | undefined = this.freshCachedVideo(current.uri);
    if (!video) {
      const query = `${current.name} ${(current.artists ?? []).join(' ')}`.trim();
      video = await searchAndResolveYoutube(query, {
        name: current.name,
        artists: current.artists,
        durationMs: current.durationMs,
      });
      console.log(`[playback] youtube fallback resolve took ${Date.now() - t0}ms for "${current.name}"`);
    }
    if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
    if (!video) {
      throw new SpotifyError(`No Spotify device available and no YouTube match for "${current.name}".`);
    }
    // If the fallback resolves to the exact same YouTube video that just
    // played, treat it as a duplicate and skip. This prevents "the next song"
    // from being the same audio when Spotify recommendations/search return a
    // different track URI that happens to map to the same upload.
    // The guard must NOT fire when this is a RESTART of the same queue track
    // (stall recovery re-resolves it and always gets the same video) â€” that made
    // every stall recovery fail and eventually stopped playback entirely.
    const restartingSameTrack = this.lastYoutubeVideoUri === current.uri;
    if (!restartingSameTrack && this.lastYoutubeVideoId && video.videoId === this.lastYoutubeVideoId) {
      console.warn(
        `[playback] fallback for "${current.name}" resolved to the same YouTube video (${video.videoId}) as the previous track â€” skipping`,
      );
      throw new SpotifyError(`Skipping "${current.name}" â€” it resolves to the same audio as the previous track.`);
    }
    this.currentUri = current.uri;
    this.currentVideo = video;
    this.lastYoutubeVideoId = video.videoId;
    this.lastYoutubeVideoUri = current.uri;
    this.spotifyFallback = true;
    // Server-side YouTube stream is independent of librespot — let go of the device.
    this.releaseLibrespot();
    const durationMs = this.cappedDuration(video.durationMs, current.durationMs);
    // A stall-triggered fallback resumes where the Spotify feed died instead of
    // replaying the whole song (heard as the track "skipping back to the
    // beginning"). Keep a 1s tail so a stall at the very end does not seek past
    // the last decodable frame and end the track instantly.
    const seekMs = youtubeFallbackResumeMs(durationMs, resumeMs);
    if (seekMs > 0) {
      console.log(`[playback] youtube fallback resumes "${current.name}" at ${Math.round(seekMs / 1000)}s`);
    }
    this.queue.setState({
      playing: true,
      track: current,
      durationMs,
      positionMs: seekMs,
      source: 'youtube',
    });
    this.voice.playFfmpegUrl(video.streamUrl!, {
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
      retries: 4,
      refreshUrl: () => this.refreshYoutubeUrl(video.videoId),
      seekMs,
      durationMs,
    });
    this.scheduleEnd(durationMs, seekMs);
    this.schedulePreload(durationMs, seekMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  /** Server-side playback of a locally-uploaded file (e.g. a .wav) via ffmpeg. */
  private async playLocal(current: TrackInfo): Promise<void> {
    const generation = this.playGeneration;
    const filePath = current.filePath;
    if (!filePath) throw new Error(`No local file path for "${current.name}".`);
    this.spotifyFallback = false;
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    const durationMs = (await probeLocalDuration(filePath)) ?? current.durationMs;
    // Probing can take a moment; if a new play()/skip superseded us, starting the
    // stream now would overrun the track the user actually selected.
    if (generation !== this.playGeneration) return;
    this.currentUri = current.uri;
    this.queue.setState({
      playing: true,
      track: { ...current, durationMs },
      durationMs,
      positionMs: this.currentStartOffsetMs,
      source: 'local',
    });
    this.voice.playFfmpegUrl(filePath, {
      durationMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
      retries: 4,
      refreshUrl: () => Promise.resolve(filePath),
    });
    this.scheduleEnd(durationMs, this.currentStartOffsetMs);
    this.schedulePreload(durationMs, this.currentStartOffsetMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  /** Server-side playback of a direct audio/video file URL via ffmpeg. */
  private async playDirect(current: TrackInfo): Promise<void> {
    const generation = this.playGeneration;
    if (!current.streamUrl) throw new Error(`No stream URL for "${current.name}".`);
    this.spotifyFallback = false;
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    const durationMs = (await probeDuration(current.streamUrl)) ?? current.durationMs;
    // Same guard as playLocal: a superseded probe must not start over the track
    // the user moved on to.
    if (generation !== this.playGeneration) return;
    this.currentUri = current.uri;
    this.queue.setState({
      playing: true,
      track: current,
      durationMs,
      positionMs: this.currentStartOffsetMs,
      source: 'direct',
    });
    this.voice.playFfmpegUrl(current.streamUrl, {
      durationMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
      retries: 4,
      refreshUrl: () => Promise.resolve(current.streamUrl!),
    });
    this.scheduleEnd(durationMs, this.currentStartOffsetMs);
    this.schedulePreload(durationMs, this.currentStartOffsetMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  private async playSuno(current: TrackInfo, generation: number): Promise<void> {
    const uuid = current.uri.replace('suno:', '');
    // Suno's CDN kills long-lived streams mid-track ("Invalid data found" while
    // demuxing), so play a downloaded copy: reuse it when present, otherwise
    // resolve (the resolver ffprobes candidates) and cache the audio locally.
    let localPath = await cachedSunoAudio(uuid);
    const video: ResolvedVideo | null = localPath
      ? null
      : await resolveSuno(uuid).catch((err) => {
          console.warn(`[suno] resolve failed: ${err instanceof Error ? err.message : err}`);
          return null;
        });
    if (!localPath) {
      if (!video) throw new Error(`Could not resolve the Suno clip "${current.name}".`);
      this.cacheSet(current.uri, video);
      localPath = await cacheSunoAudio(uuid, video.streamUrl!).catch((err) => {
        console.warn(
          `[suno] could not cache the clip (${err instanceof Error ? err.message : err}) â€” streaming instead`,
        );
        return null;
      });
    }
    if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
    this.spotifyFallback = false;
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    const durationMs = this.cappedDuration(video?.durationMs ?? current.durationMs, current.durationMs);
    this.currentUri = current.uri;
    this.currentVideo = video;
    this.queue.setState({
      playing: true,
      track: {
        ...current,
        name: video?.name ?? current.name,
        artists: video?.artists ?? current.artists,
        durationMs,
      },
      durationMs,
      positionMs: this.currentStartOffsetMs,
      source: 'suno',
    });
    const source = localPath ?? video!.streamUrl!;
    this.voice.playFfmpegUrl(source, {
      durationMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
      // Only needed while streaming â€” a downloaded copy can't expire.
      ...(localPath ? {} : { refreshUrl: () => resolveSuno(uuid).then((v) => v.streamUrl) }),
    });
    this.scheduleEnd(durationMs, this.currentStartOffsetMs);
    this.schedulePreload(durationMs, this.currentStartOffsetMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  private async playSoundcloud(current: TrackInfo, generation: number): Promise<void> {
    let video = this.freshCachedVideo(current.uri);
    if (!video && current.streamUrl) {
      video = {
        videoId: current.uri.replace('soundcloud:', ''),
        uri: current.uri,
        name: current.name,
        artists: current.artists,
        album: current.album,
        durationMs: current.durationMs,
        image: current.image,
        source: 'soundcloud',
        streamUrl: current.streamUrl,
        channel: current.artists[0] ?? 'SoundCloud',
        thumbnail: current.image,
      };
    }
    if (!video) {
      video = await resolveSoundcloudVideo(soundcloudUriToUrl(current.uri));
      this.cacheSet(current.uri, video);
    }
    if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
    this.spotifyFallback = false;
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    const durationMs = this.cappedDuration(video.durationMs, current.durationMs);
    this.currentUri = current.uri;
    this.currentVideo = video;
    this.queue.setState({
      playing: true,
      track: { ...current, name: video.name, artists: video.artists, durationMs },
      durationMs,
      positionMs: this.currentStartOffsetMs,
      source: 'soundcloud',
    });
    this.voice.playFfmpegUrl(video.streamUrl!, {
      durationMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
    });
    this.scheduleEnd(durationMs, this.currentStartOffsetMs);
    this.schedulePreload(durationMs, this.currentStartOffsetMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  /** Apple Music tracks carry metadata only â€” play the YouTube match. */
  private async playApple(current: TrackInfo, generation: number): Promise<void> {
    let video = this.freshCachedVideo(current.uri);
    if (!video) {
      const match = await resolveApplePlayback(current);
      if (!match) {
        throw new Error(`No playable match found for Apple Music track "${current.name}".`);
      }
      video = match;
      this.cacheSet(current.uri, video);
    }
    if (generation !== this.playGeneration || this.queue.getCurrentTrack()?.uri !== current.uri) return;
    this.spotifyFallback = false;
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.pauseSpotifyAny();
    const durationMs = this.cappedDuration(video.durationMs, current.durationMs);
    this.currentUri = current.uri;
    this.currentVideo = video;
    this.queue.setState({
      playing: true,
      track: { ...current, name: video.name, artists: video.artists, durationMs },
      durationMs,
      positionMs: this.currentStartOffsetMs,
      source: 'apple',
    });
    this.voice.playFfmpegUrl(video.streamUrl!, {
      durationMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
    });
    this.scheduleEnd(durationMs, this.currentStartOffsetMs);
    this.schedulePreload(durationMs, this.currentStartOffsetMs);
    this.startPositionTracker();
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
  }

  // ---- DJ soundboard ----

  /** Live crossfade length (ms, 0 = off). Applies from the next track onward. */
  setCrossfade(ms: number): void {
    this.xfadeMs = Math.max(0, Math.min(15_000, Math.round(ms)));
  }

  isDjEnabled(guildId: string): boolean {
    return dj.isEnabled(guildId);
  }

  setDjEnabled(guildId: string, on: boolean): void {
    if (dj.isEnabled(guildId) === on) {
      // Nothing changed â€” say so loudly. A panel that shows "off" while the
      // server still holds "on" is how "I turned DJ sounds off and they kept
      // playing" (2026-12-15) went unexplained.
      console.log(`[sfx] DJ soundboard already ${on ? 'on' : 'off'} for ${guildId} â€” no change`);
      return;
    }
    dj.setEnabled(guildId, on);
    console.log(`[sfx] DJ soundboard ${on ? 'on' : 'off'} for ${guildId}`);
    // Switching the soundboard off should silence the hit that is already
    // playing, not just the next one.
    if (!on) this.voice.clearSfxOverlay?.();
  }

  listSoundEffects(): SfxSound[] {
    return dj.list();
  }

  /**
   * Mix a sound effect over the current audio. Returns false if unavailable.
   *
   * `guildId` is what makes the per-server soundboard toggle real. Before
   * 2026-12-15 this checked nothing, so auto-hype and any stale panel/Electron
   * surface could keep firing effects after the operator switched DJ sounds
   * off â€” heard as random DJ noises over the music with the panel saying "off".
   * Every play is logged with its origin, so a mystery sound can be traced to
   * the surface that asked for it.
   */
  async playSoundEffect(id: string, opts: { guildId?: string; source?: string } = {}): Promise<boolean> {
    if (!this.voice.isJoined()) return false;
    if (!sfxById(id)) return false;
    const via = opts.source ?? 'panel';
    if (opts.guildId && !dj.isEnabled(opts.guildId)) {
      console.log(`[sfx] "${id}" ignored (via ${via}) â€” DJ soundboard is off for ${opts.guildId}`);
      return false;
    }
    const pcm = await dj.getPcm(id);
    if (!pcm) return false;
    this.voice.queueSfxPcm(pcm);
    console.log(`[sfx] "${id}" (via ${via})`);
    return true;
  }

  /** Restart the current server-side stream from a new position. */
  private seekServerStream(positionMs: number): void {
    if (this.currentSource() === 'local') {
      const track = this.queue.getCurrentTrack();
      if (!track?.filePath) return;
      this.voice.playFfmpegUrl(track.filePath, {
        durationMs: track.durationMs,
        seekMs: positionMs,
        volume: this.queue.getState().volume,
        onEnd: this.serverStreamOnEnd(),
      });
      return;
    }
    const video = this.currentVideo;
    if (!video) return;
    this.voice.playFfmpegUrl(video.streamUrl!, {
      durationMs: video.durationMs,
      seekMs: positionMs,
      volume: this.queue.getState().volume,
      onEnd: this.serverStreamOnEnd(),
      retries: 4,
      refreshUrl: () => this.refreshYoutubeUrl(video.videoId),
    });
  }

  /** True while this controller is the current owner of the shared librespot device. */
  private ownsLibrespot(): boolean {
    return this.librespotClaimed && this.librespot !== null && librespotOwners.get(this.librespot) === this;
  }

  /** Claim the shared Spotify device if free, already ours, or its previous owner is no longer playing native Spotify. */
  private tryClaimLibrespot(): boolean {
    if (!this.librespot) return false;
    const current = librespotOwners.get(this.librespot);
    if (current === this) {
      this.librespotClaimed = true;
      return true;
    }
    if (current && current.isUsingLibrespotNow()) return false;
    librespotOwners.set(this.librespot, this);
    this.librespotClaimed = true;
    return true;
  }

  private isUsingLibrespotNow(): boolean {
    if (!this.ownsLibrespot() || this.spotifyFallback) return false;
    const st = this.queue.getState();
    if (!st.playing || this.voice.isPaused?.()) return false;
    return (st.track?.source ?? 'spotify') === 'spotify';
  }

  private releaseLibrespot(): void {
    if (this.librespot && librespotOwners.get(this.librespot) === this) {
      librespotOwners.delete(this.librespot);
    }
    this.librespotClaimed = false;
  }

  private resolveSpotifyDevice(): Promise<{ id: string; name?: string; viaLibrespot: boolean } | null> {
    if (!this.librespot?.enabled) return Promise.resolve(null);
    // YouTube-first mode plays Spotify requests via the YouTube fallback, so no
    // Spotify API calls (device commands) happen at all.
    if (config.spotifyPreferYoutube) return Promise.resolve(null);
    if (Date.now() < this.spotifyPlaybackBlockedUntil) return Promise.resolve(null);
    // librespot process must actually be running before we try sending it a
    // Spotify Connect command â€” otherwise the API call wastes ~300-500 ms
    // failing with a 404 before falling back to YouTube.
    if (!this.librespot.isRunning()) return Promise.resolve(null);
    // One native Spotify device exists for the whole bot. If another server's
    // session is actively playing through it, play this server's Spotify track
    // via its own isolated YouTube/ffmpeg stream instead of stealing the device.
    if (!this.tryClaimLibrespot()) {
      if (Date.now() - this.lastMultiGuildDeviceWarnAt > 30_000) {
        this.lastMultiGuildDeviceWarnAt = Date.now();
        console.log('[playback] native Spotify device busy in another server — playing via YouTube in this server');
      }
      return Promise.resolve(null);
    }
    // go-librespot (soloist backend) plays through its own local HTTP API, so no
    // Web API device command / OAuth token is needed.
    if (this.librespot.playUri) {
      return Promise.resolve({ id: 'go-librespot', name: config.librespotDeviceName, viaLibrespot: true });
    }
    // librespot registers its Connect device with id = SHA1(device name), so we
    // don't need to hit the rate-limited /me/player/devices endpoint at all.
    const name = config.librespotDeviceName;
    const id = librespotDeviceId(name);
    return Promise.resolve({ id, name, viaLibrespot: true });
  }

  /** Start a track on the active backend: go-librespot's local API, or the
   *  Spotify Web API device command for librespot-org. */
  private async playOnDevice(deviceId: string, uri: string, positionMs = 0): Promise<boolean> {
    if (this.librespot?.playUri) {
      const ok = await this.librespot.playUri(uri, positionMs > 0 ? { positionMs } : undefined);
      if (!ok) throw new SpotifyError('go-librespot could not start playback.');
      return positionMs > 0;
    }
    await spotifyPlay(deviceId, [uri]);
    return false;
  }

  /** True (and cached for 6h) when go-librespot logged Spotify refusing this track URI. */
  private isUnplayableSpotifyUri(uri: string): boolean {
    const reported = this.librespot?.getUnplayableUris?.();
    if (reported) {
      const now = Date.now();
      for (const u of reported) {
        if (!this.unplayableSpotifyUris.has(u)) this.unplayableSpotifyUris.set(u, now);
      }
    }
    const at = this.unplayableSpotifyUris.get(uri);
    if (!at) return false;
    if (Date.now() - at > 6 * 60 * 60_000) {
      this.unplayableSpotifyUris.delete(uri);
      return false;
    }
    return true;
  }

  /**
   * `/player/play` on go-librespot returns 200 as soon as the load job is queued.
   * When Spotify refuses the track ("media is restricted"), the daemon retries it
   * ~50x in a second and parks itself at `paused: true, track: null` — the bot then
   * sat on a silent timer, re-issuing the same dead URI every stall window and
   * rebuilding an empty mix stream every few seconds. Watch for the daemon's
   * refusal lines right after issuing play so a refused release swaps to a
   * playable Spotify release (or YouTube) in ~1 s instead of ~60 s.
   */
  private watchSpotifyTrackLoad(track: TrackInfo, generation: number, uri: string): void {
    if (!this.librespot?.getUnplayableUris) return;
    if (this.unplayableTimer) clearTimeout(this.unplayableTimer);
    this.unplayableTimer = null;
    const startedAt = Date.now();
    const check = (): void => {
      this.unplayableTimer = null;
      if (generation !== this.playGeneration) return;
      if (this.queue.getCurrentTrack()?.uri !== uri) return;
      if (this.isUnplayableSpotifyUri(uri)) {
        void this.recoverUnplayableSpotify(track, generation, uri);
        return;
      }
      if (Date.now() - startedAt >= 8_000) return;
      this.unplayableTimer = setTimeout(check, 250);
      this.unplayableTimer.unref?.();
    };
    this.unplayableTimer = setTimeout(check, 150);
    this.unplayableTimer.unref?.();
  }

  /** Find a different Spotify track release of the same song (region/catalog restrictions are per-release). */
  private async findAlternativeSpotifyTrack(track: TrackInfo): Promise<ResolvedTrack | null> {
    // The original bad URI + at most 2 alternate Spotify releases, then YouTube.
    if (this.unplayableAltTried.size > 2) return null;
    const query = `${track.name} ${(track.artists ?? []).join(' ')}`.trim();
    let results: ResolvedTrack[];
    try {
      results = await searchTracks(query, 10);
    } catch (err) {
      console.warn(
        `[playback] Spotify alternative search failed for "${track.name}": ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
    const candidates = results.filter(
      (r) =>
        r.uri.startsWith('spotify:track:') &&
        !this.unplayableAltTried.has(r.uri) &&
        !this.isUnplayableSpotifyUri(r.uri),
    );
    if (candidates.length === 0) return null;
    const targetDur = track.durationMs || 0;
    candidates.sort(
      (a, b) => Math.abs((a.durationMs || targetDur) - targetDur) - Math.abs((b.durationMs || targetDur) - targetDur),
    );
    return candidates[0];
  }

  /**
   * Recover a Spotify URI that Spotify refuses to stream: swap the current queue
   * item to another playable release of the same track and restart cleanly at
   * the position reached, or fall back to YouTube when no release plays.
   */
  private async recoverUnplayableSpotify(track: TrackInfo, generation: number, badUri: string): Promise<void> {
    if (generation !== this.playGeneration || this.unplayableRecoveryActive) return;
    if (this.queue.getCurrentTrack()?.uri !== badUri) return;
    if (this.unplayableTimer) {
      clearTimeout(this.unplayableTimer);
      this.unplayableTimer = null;
    }
    this.unplayableRecoveryActive = true;
    this.unplayableSpotifyUris.set(badUri, Date.now());
    try {
      const key = `${track.name.toLowerCase()}|${(track.artists?.[0] ?? '').toLowerCase()}`;
      if (this.unplayableAltKey !== key) {
        this.unplayableAltKey = key;
        this.unplayableAltTried.clear();
      }
      this.unplayableAltTried.add(badUri);

      const pos = Math.max(0, Math.min(track.durationMs || 0, this.queue.getState().positionMs ?? 0));
      const alt = await this.findAlternativeSpotifyTrack(track);
      if (generation !== this.playGeneration) return;

      if (!alt) {
        console.warn(`[playback] no playable Spotify release for "${track.name}" — falling back to YouTube`);
        try {
          await this.playYoutubeFallback(track, generation, pos);
        } catch (err) {
          console.warn(
            `[playback] YouTube fallback after unplayable Spotify track failed: ${err instanceof Error ? err.message : err}`,
          );
          if (generation === this.playGeneration) this.next();
        }
        return;
      }

      const nextTrack: TrackInfo = {
        ...track,
        uri: alt.uri,
        name: alt.name || track.name,
        artists: alt.artists?.length ? alt.artists : track.artists,
        album: alt.album || track.album,
        durationMs: alt.durationMs || track.durationMs,
      };
      console.warn(
        `[playback] Spotify refused release ${badUri} for "${track.name}" — switching to playable release ${alt.uri}`,
      );
      this.queue.updateCurrentTrack(nextTrack);
      // Pass the duplicate-start guard and resume from where playback had reached.
      this.lastPlayUri = null;
      this.stallResumeMs = pos;
      this.stallResumeUri = nextTrack.uri;
      this.queue.setState({ playing: true });
      this.unplayableRecoveryActive = false;
      await this.play();
    } finally {
      this.unplayableRecoveryActive = false;
    }
  }

  /** After a stall-driven re-issue, seek the resumed track back to where it
   *  dried up so the listener hears continuity instead of a restart. Only
   *  fires when the track being played is the one that stalled (a skip in
   *  between cancels it). */
  private seekStallResume(currentUri: string, alreadyPositioned = false): void {
    if (this.stallResumeMs <= 0 || this.stallResumeUri !== currentUri) return;
    const ms = this.stallResumeMs;
    this.stallResumeMs = 0;
    this.stallResumeUri = null;
    // go-librespot applied the starting position atomically in /player/play.
    if (alreadyPositioned) return;
    if (!this.librespot?.seekMs) return;
    void this.librespot.seekMs(ms).catch((err) => {
      console.warn(`[playback] stall resume seek failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** Pause Spotify playback on whichever backend is active. */
  private pauseSpotifyAny(): void {
    // Never pause the shared Spotify device on behalf of a session that is not
    // using it (YouTube fallback, server stream) — another server may own it.
    if (this.librespot) {
      if (!this.ownsLibrespot()) return;
    } else if (this.spotifyFallback || (this.queue.getState().track?.source ?? 'spotify') !== 'spotify') {
      return;
    }
    if (this.librespot?.pausePlayback) {
      void this.librespot.pausePlayback();
      return;
    }
    // Web-API fallback. This used to call itself recursively, which blew the
    // stack whenever no backend supported pause â€” leaving the old track playing
    // (the "previous song keeps playing after stop/clear" bug).
    const dev = this.spotifyDeviceId;
    if (dev) {
      void import('@vaporzr/core/spotify').then((m) => m.spotifyPause(dev)).catch(() => {});
    }
  }

  /**
   * Wire a resampler child to librespot and to the transport stream. Idempotent
   * per child: the listeners are attached once (a second `data` listener would
   * write every chunk twice â€” audible as doubled, clipping audio), but the PCM
   * handler is re-installed every call, so a cleared handler is repaired without
   * rebuilding ffmpeg.
   */
  private attachSpotifyPcm(ff: ChildProcess): void {
    if (!this.pcmBound.has(ff)) {
      this.pcmBound.add(ff);
      const fIn = ff.stdin!;
      const fOut = ff.stdout!;
      // ffmpeg can be killed or crash mid-stream (e.g. during a skip); without
      // error handlers a broken-pipe write here would take down the whole bot.
      fIn.on('error', (err) => {
        console.warn(`[playback] resampler stdin error: ${err instanceof Error ? err.message : err}`);
        if (this.resampler === ff) this.resampler = null;
        // Kill it: nulling the reference alone left the child (and its limiter
        // slot) alive forever, blocked on a pipe nobody writes to.
        try {
          ff.kill();
        } catch {
          /* already gone */
        }
        this.librespot?.pauseSocket();
      });
      fOut.on('error', (err) => {
        console.warn(`[playback] resampler stdout error: ${err instanceof Error ? err.message : err}`);
        if (this.resampler === ff) this.resampler = null;
        try {
          ff.kill();
        } catch {
          /* already gone */
        }
        this.librespot?.pauseSocket();
      });
      // ffmpeg's stderr was discarded, so a resampler that died on a bad pipe
      // or an unsupported sample format left no trace at all. Keep a throttled
      // line so the next incident names its cause.
      ff.stderr?.on('data', (d: Buffer) => {
        const line = d.toString().trim();
        if (!line) return;
        const now = Date.now();
        if (now - this.lastResamplerStderrAt < 10_000) return;
        this.lastResamplerStderrAt = now;
        console.warn(`[playback] resampler: ${line.slice(0, 200)}`);
      });
      fIn.on('drain', () => this.librespot?.resumeSocket());
      // Resampler output is s16le: a chunk that is not a whole number of
      // stereo frames (a truncated final chunk from a killed ffmpeg, a short
      // pipe read) byte-shifts every later sample in the CONTINUOUS mix
      // stream into broadband noise. Carry the partial frame like the
      // librespot FIFO reader does.
      const outAligner = new PcmFrameAligner();
      fOut.on('data', (d: Buffer) => {
        // A resampler that is no longer the current one must never write into
        // the live mix stream. Its stdout handler stays attached after a swap,
        // so a stale leftover being killed (SIGTERM flush, hard exit) could
        // interleave old audio - or a byte-shifted final chunk - into what
        // listeners hear as the new track starts (2026-12-25 "jumbled audio").
        if (this.resampler !== ff) return;
        const out = outAligner.push(d);
        if (out.length === 0) return;
        // Spotify itself is producing audio again - the handoff bridge (see
        // startBridgeFor) watches this to know when to hand over.
        this.lastSpotifyPcmAt = Date.now();
        // While the bridge is playing, it is the sole writer into the mix
        // stream and mixes Spotify's audio in sample-by-sample.
        if (this.routeSpotifyPcm(out)) return;
        const ok = this.feedOutgoingPcm(out);
        if (!ok) {
          // The mix stream is full, not starved: tell the cushion so it does
          // not take this pause for a dry feed and push silence into the
          // backlog (audible as the music pausing every few seconds).
          this.voice.setFeedBackpressured?.(true);
          fOut.pause();
        }
      });
      ff.on('error', (err) => console.warn(`[playback] resampler error: ${err.message}`));
      ff.on('exit', (code, signal) => {
        this.pcmWriters.delete(ff);
        if (this.resampler === ff) this.resampler = null;
        // The handler installed on librespot may still belong to this dead
        // child: every later PCM chunk is then written into a destroyed pipe
        // and silently dropped (the old writer returned true for a stale ff),
        // while go-librespot's position keeps climbing and the room hears
        // nothing. Name it and let the feed re-arm instead.
        if (this.pcmHandlerOwner === ff) {
          this.pcmHandlerOwner = null;
          // Device handed to another session (or released): this exit must not
          // install the drain handler over the new owner's writer, nor re-arm.
          // Doing so swallowed/reshaped the live feed (2026-12-29 garble).
          if (!this.ownsLibrespot()) {
            console.log(
              `[playback] Spotify resampler exited (code ${code ?? signal ?? '?'}) - device no longer owned, leaving handler alone`,
            );
            return;
          }
          console.warn(`[playback] Spotify resampler exited (code ${code ?? signal ?? '?'}) - re-arming the feed`);
          // Keep draining librespot's FIFO through the frame aligner while the
          // replacement resampler spawns. Detaching the handler outright
          // dropped an arbitrary number of bytes during that gap; an odd count
          // left every later sample byte-shifted â€” white noise to the room.
          this.librespot?.setPcmHandler(this.drainSpotifyPcm);
          const t = setTimeout(() => {
            const st = this.queue.getState();
            if (!st.playing) return;
            if ((st.track?.source ?? 'spotify') !== 'spotify' || this.spotifyFallback) return;
            this.startSpotifyFeed();
          }, 0);
          t.unref?.();
        } else {
          console.log(`[playback] Spotify resampler exited (code ${code ?? signal ?? '?'})`);
        }
      });
      // Set up stream drain handler now that ff is available
      this.voice.setStreamDrain(() => {
        if (this.resampler === ff && ff.stdout && ff.stdout.isPaused()) {
          this.voice.setFeedBackpressured?.(false);
          ff.stdout.resume();
        }
      });
      this.pcmWriters.set(ff, (data) => {
        // Frame-align BEFORE any drop decision: pipe reads arrive with
        // arbitrary byte counts, and dropping a non-multiple-of-4 chunk at a
        // resampler swap byte-shifted the rest of the stream into white
        // noise. Aligned chunks can be dropped whole safely.
        data = this.pcmAligner.push(data);
        if (data.length === 0) return true;
        if (ff.stdin?.destroyed) return true;
        // A resampler that is no longer the current one is normally a skip's
        // leftover and gets killed by stopSpotifyFeed. Never write into it and
        // never re-arm/re-claim librespot from here: that callback can run after
        // playback moved to local ffmpeg, where a second resampler feeding the
        // same mix stream interleaves PCM and garbles the audio (2026-12-28).
        if (this.resampler !== ff) return true;
        return ff.stdin?.write(data) ?? true;
      });
    }
    const writer = this.pcmWriters.get(ff);
    if (writer) {
      // This child is taking over the FIFO reader, so any other live resampler
      // is a leftover: it would keep its live-audio slot until the process
      // exits, and enough of them wedge every later spawn.
      const stale = killStaleResamplers(ff);
      if (stale > 0) {
        console.warn(`[playback] killed ${stale} stale Spotify resampler(s) before taking over the feed`);
      }
      this.librespot?.setPcmHandler(writer);
      this.pcmHandlerOwner = ff;
    }
  }

  /** Resample librespot's 44.1 kHz PCM to 48 kHz and feed the voice channel. */
  private startSpotifyFeed(): void {
    // Source guard (2026-12-29 garble): this feed must never (re)claim the
    // shared librespot device while the cursor track is a server-side source.
    // Stale re-arms (resampler exit handler, feed supervisor, orphan rebuild,
    // stall recovery) can fire while a YouTube/local/SoundCloud play() is still
    // resolving and would run a Spotify resampler into the same mix stream as
    // that track's ffmpeg - heard as sped-up interleaved garble. The cursor is
    // authoritative here (it moves before play() resolves); state.track can
    // still name the outgoing Spotify track during the handoff.
    if (this.spotifyFallback) return;
    const src = this.queue.getCurrentTrack()?.source ?? this.queue.getState().track?.source;
    if ((src ?? 'spotify') !== 'spotify') return;
    if (!this.ownsLibrespot() && !this.tryClaimLibrespot()) return;
    this.startFeedSupervisor();
    // A live mix stream is not enough: if the AudioPlayer behind it has gone
    // Idle (its resource ended), resuming it plays nothing while the feed still
    // accepts PCM. That state survived every "repair" and was only fixed by a
    // manual skip (2026-12-16: 7 minutes of silence on one track). Rebuild the
    // stream whenever either half is not live.
    const streamLive = this.voice.isRawFeedActive();
    const playerLive = this.voice.isPlayerLive?.() ?? true;
    if (streamLive && playerLive) {
      // Spotifyâ†’Spotify skip: keep the live feed stream so audio doesn't cut
      // out and replay the previous track's tail while the next one loads.
      this.voice.resume();
    } else {
      if (streamLive && !playerLive) {
        console.warn('[playback] mix stream was live but the player had gone idle â€” rebuilding it');
      }
      this.voice.startStream();
    }
    this.voice.setExpectingPcm(true);
    // A sequential crossfade ramps the shared resource to zero and the resume
    // path never recreates it, so the next track would start muted. Ease back
    // in when that happened; otherwise just re-assert the queue volume.
    if (this.voice.wasFadedOut?.()) this.voice.fadeInResource?.(400);
    else this.voice.setVolume(this.queue.getState().volume);
    // Rebuild immediately when the resampler keeps feeding a stream that
    // disappeared, instead of waiting for the supervisor's next dry reading.
    this.voice.setOnFeedOrphaned?.(() => this.onFeedOrphaned());
    if (!this.librespot) return;
    // The bot owns this device's volume. Spotify Connect lets an external
    // client (phone app, web player) change a Connect device's volume directly,
    // and nothing else re-asserts ours â€” so a stray change silently leaves us
    // near-mute while the panel still shows the saved level (observed: the
    // device sitting at 1% with the UI reading 50). Re-apply the queue's volume
    // on every Spotify track start so an external change self-corrects.
    const vol = this.queue.getState().volume;
    void this.librespot.setVolume?.(vol);
    // Classic librespot exposes no control-channel volume setter (setVolume is
    // go-librespot only), so an external Spotify client can leave this device at
    // 0% â€” the queue and NP advance while the output is pure silence. The Web
    // API works for every Connect device, so re-assert the queue volume here on
    // every track start.
    if (this.spotifyDeviceId) void spotifySetVolume(this.spotifyDeviceId, vol).catch(() => {});
    let ff = this.resampler;
    // One spawn at a time: the old code checked only `this.resampler`, which is
    // null until the async spawn resolves, so overlapping starts spawned
    // several ffmpeg resamplers. Only the last was ever tracked/killed.
    if (!ff && !this.resamplerStarting) {
      // We own the one native Spotify device here, so any other live resampler
      // is an orphan (e.g. from a left channel or a failed close). Kill it
      // BEFORE spawning instead of racing it after the new one is wired.
      const stale = killStaleResamplers(null);
      if (stale > 0) {
        console.warn(`[playback] killed ${stale} stale Spotify resampler(s) before spawning a new feed`);
      }
      this.pcmAligner.reset();
      this.resamplerStarting = true;
      const gen = ++this.resamplerGen;
      spawnFfmpeg(
        RESAMPLE_ARGS(this.audioFxFilter()),
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          longLived: true,
        },
        // The resampler is a live pipeline for the whole Spotify session, not a
        // transcode job: keep it out of the transcode pool.
        liveAudioLimiter,
      )
        .then((spawnedFf) => {
          this.resamplerStarting = false;
          this.pcmChildren.add(spawnedFf);
          trackResampler(spawnedFf);
          spawnedFf.once('exit', () => this.pcmChildren.delete(spawnedFf));
          // A stop (or a newer start) happened while spawning: this child is
          // already obsolete, and installing it would hijack the PCM handler.
          if (gen !== this.resamplerGen || this.resampler) {
            try {
              spawnedFf.kill();
            } catch {
              /* already gone */
            }
            return;
          }
          ff = spawnedFf;
          this.resampler = ff;
          this.attachSpotifyPcm(ff);
        })
        .catch((err: unknown) => {
          this.resamplerStarting = false;
          // A full live pool must not become an unhandled rejection; Spotify will
          // fall through to its normal stall/re-issue handling.
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[playback] could not start the Spotify resampler: ${msg}`);
          this.resampler = null;
        });
    } else if (ff) {
      // A live resampler whose consumer went away (a handled stdout error, a
      // cleared handler) drops every chunk while librespot keeps decoding â€” the
      // panel counts the song as playing and the room hears nothing. Re-attach
      // instead of trusting that the existing pipeline is still wired.
      this.attachSpotifyPcm(ff);
    }
    this.voice.setStallRecovery(() => {
      // A deck set owns the sink outright. Re-issuing the queue track here tears
      // down the very stream the deck mixer is writing into â€” which produced a
      // loop of "no chunks â†’ watchdog â†’ decoder killed â†’ no chunks".
      if (!stallRecoveryAllowed(this.voice.isDeckEngaged?.())) {
        console.log('[playback] stall recovery skipped â€” decks own the PCM feed');
        return;
      }
      this.librespot?.resumeSocket();
      const r = this.resampler;
      if (r?.stdout && r.stdout.isPaused()) r.stdout.resume();
      // Socket resume alone can't revive a dead Spotify session (SESSION_DELETED
      // churn): re-issue the current track so play() re-takes the device or
      // falls back to YouTube. Debounced so a burst of stall warnings doesn't
      // hammer the play path.
      const state = this.queue.getState();
      const playing = state.track;
      if (!playing) return;
      // A track start is still resolving (device lookup, DAVE handshake): the
      // "playing" track is the OUTGOING one, and re-issuing it here is what made
      // listeners hear the new track start, swap back to the old one, and then
      // restart. Skip this round â€” the watchdog re-fires if the feed is still
      // dry once the start settles.
      if (Date.now() < this.startGuardUntil) {
        console.log(`[playback] stall recovery deferred â€” a track start is still resolving ("${playing.name}")`);
        return;
      }
      // A cursor that drifted off the playing track is why this used to do
      // nothing at all: the source/duration lookups below then referred to the
      // wrong track.
      this.resyncCursorToPlaying();
      const pos = state.positionMs ?? 0;
      const dur = playing.durationMs ?? 0;
      // Near the end of the track the FIFO feed legitimately runs dry while the
      // buffered tail drains â€” so do NOT re-seek (that used to replay the tail
      // after the queue had ended). But a SUSTAINED dry feed here (this only
      // fires after ~30s without PCM) means the end-of-track advance never
      // fired: advance instead of waiting forever â€” that waiting is exactly what
      // "the song stops near the end and only a skip fixes it" was.
      if (dur > 0 && pos >= dur - 8_000) {
        if (state.playing && this.currentUri === playing.uri) {
          console.warn(`[playback] feed dry at the end of "${playing.name}" â€” advancing instead of waiting`);
          this.naturalAdvance = true;
          this.next();
          this.naturalAdvance = false;
        }
        return;
      }
      if (state.playing && (playing.source ?? 'spotify') === 'spotify' && !this.spotifyFallback) {
        // Spotify refused this URI outright: re-issuing it on the stall timer
        // just made the room pause again — swap release / fall back right away.
        if (this.isUnplayableSpotifyUri(playing.uri)) {
          void this.recoverUnplayableSpotify(playing, this.playGeneration, playing.uri);
          return;
        }
        // Second stall for the same track: the re-issue did not restore the
        // feed, so re-issuing again would only buy more silence. Play the
        // YouTube match instead so the song actually comes back.
        if (this.stallReissueUri === playing.uri) {
          this.stallReissueUri = null;
          console.warn(`[playback] Spotify feed stalled again â€” falling back to YouTube for "${playing.name}"`);
          void this.playYoutubeFallback(playing, this.playGeneration, pos).catch((err) => {
            console.warn(`[playback] stall fallback failed: ${err instanceof Error ? err.message : err}`);
          });
          return;
        }
        const now = Date.now();
        if (!this.lastStallRecoveryAt || now - this.lastStallRecoveryAt > 20_000) {
          this.lastStallRecoveryAt = now;
          this.stallReissueUri = playing.uri;
          // Resume from the last known position so a feed recovery doesn't
          // restart the track from the top (heard as the song looping).
          this.stallResumeMs = pos;
          this.stallResumeUri = playing.uri;
          console.warn(`[playback] Spotify feed stalled â€” re-issuing "${playing.name}" @ ${Math.round(pos / 1000)}s`);
          this.sendVisualizer({ type: 'cmd', command: 'stop' });
          // The session just failed once: give the retry the short watchdog so a
          // dead device falls through to YouTube in seconds, not another 20s.
          this.voice.expectFirstChunkSoon?.();
          // Resolve the YouTube match in parallel with the retry: by the time the
          // retry fails (or the next stall lands) the URL is warm.
          this.prefetchYoutubeMatch(playing);
          void this.play().catch((err) => {
            console.warn(`[playback] stall re-issue failed: ${err instanceof Error ? err.message : err}`);
          });
        }
      }
    });
  }

  /**
   * The resampler delivered PCM while the mix stream was gone. Rebuild the feed
   * now rather than waiting for the supervisor's next dry reading; throttled so
   * a burst of chunks costs one rebuild.
   */
  private onFeedOrphaned(): void {
    const now = Date.now();
    if (now - this.lastOrphanRepairAt < 3_000) return;
    const state = this.queue.getState();
    if (!state.playing || !state.track) return;
    if (this.voice.isPaused?.()) return;
    if (this.spotifyFallback || (state.track.source ?? 'spotify') !== 'spotify') return;
    if (!stallRecoveryAllowed(this.voice.isDeckEngaged?.())) return;
    // Rebuild the mix stream/resource right away — including while Spotify is
    // still loading the track. Leaving stream=null until PCM trickled in caused
    // 4-5s silences after handoffs, and the keepalive cushion rides the load now.
    this.lastOrphanRepairAt = now;
    console.warn(`[playback] mix stream ended while playing "${state.track.name}" — rebuilding the feed`);
    this.startSpotifyFeed();
  }

  private stopSpotifyFeed(): void {
    this.stopBridge();
    this.voice.setOnFeedOrphaned?.(null);
    // Only the device owner may touch the global librespot PCM handler; a second
    // guild on YouTube/SoundCloud must never steal another server's audio pipe.
    if (this.ownsLibrespot()) {
      this.librespot?.setPcmHandler(this.drainSpotifyPcm);
      // The device is exclusively ours: kill every registered resampler, not
      // only the one currently stored in `this.resampler`. An orphan alive
      // here could later be mistaken for the live feed.
      const stale = killStaleResamplers(null);
      if (stale > 0) console.warn(`[playback] killed ${stale} stale Spotify resampler(s) while stopping the feed`);
    }
    this.pcmHandlerOwner = null;
    // Invalidate any spawn still in flight: it resolves after this stop and
    // would otherwise install itself as the resampler (and re-take the PCM
    // handler) of a feed that was deliberately torn down.
    this.resamplerGen++;
    // NOTE: no pcmAligner.reset() here. The aligner is per continuous decoder
    // stream; resetting it mid-stream (feed repairs stop+start the feed on the
    // SAME track) re-phases every following frame by the dropped carry and
    // byte-shifts the rest of the track into broadband noise. The reset that
    // belongs to a new decoder stream lives in beginNativeContent().
    this.voice.setExpectingPcm(false);
    this.voice.setStreamDrain(null);
    this.voice.setFeedBackpressured?.(false);
    if (this.resampler) {
      try {
        this.resampler.kill();
      } catch {
        /* ignore */
      }
      this.resampler = null;
    }
    // Anything else still alive from an earlier spawn (an error path that
    // dropped the reference) would hold a live-audio slot forever.
    for (const child of this.pcmChildren) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
  }

  /** Build the `-af` stage for session audio FX from the current state. */
  private audioFxFilter(): string {
    return buildAudioFxChain({
      eq: this.eqPreset,
      loudnorm: this.loudnormOn,
      bassBoostDb: this.bassBoostDb,
      speedFactor: this.speedFactor,
    });
  }

  /** Push the current FX state into the voice layer (used on each stream start). */
  private applyAudioFx(): void {
    this.voice.setAudioFx(this.audioFxFilter());
  }

  /**
   * Set tempo plus pitch for the current session (/upbeat, /slowed, /normal).
   * Applied by re-issuing the current track after adjusting the ffmpeg chains,
   * while preserving our playback position.
   */
  setSpeed(factor: number): void {
    const safe = clampSpeedFactor(factor);
    if (safe !== factor) {
      console.warn(`[playback] ignoring out-of-band speed ${factor} — clamped to ${safe}`);
    } else if (safe !== 1) {
      console.log(`[playback] explicit speed set to x${safe}`);
    }
    this.speedFactor = safe;
    this.queue.setState({ speed: safe === 1 ? undefined : safe });
    this.applyAudioFx();
    this.restartCurrent();
  }

  /** Toggle-style bass boost (adds a low-shelf to the session's ffmpeg chain). */
  setBassBoost(db: number): void {
    this.bassBoostDb = db;
    this.queue.setState({ bassBoost: db > 0 ? db : undefined });
    this.applyAudioFx();
    this.restartCurrent();
  }

  /** Set the session EQ preset ('flat' clears it). Applied from the next stream. */
  setEq(preset: string): boolean {
    if (!isEqPreset(preset)) return false;
    this.eqPreset = preset;
    this.queue.setState({ eq: preset === 'flat' ? undefined : preset });
    this.applyAudioFx();
    this.restartCurrent();
    return true;
  }

  /** Toggle loudness normalization (-14 LUFS to match Spotify's level). */
  setLoudnorm(on: boolean): void {
    this.loudnormOn = on;
    // Persist the explicit boolean: a dropped key would read back as "never
    // set" and the on-by-default rule would quietly undo `V@norm off`.
    this.queue.setState({ loudnorm: on });
    this.applyAudioFx();
    this.restartCurrent();
  }

  /** Re-apply audio FX by restarting the current track from its position. */
  private restartCurrent(): void {
    // Bass/speed are applied to the ffmpeg chain of the NEXT stream. We never
    // restart the current track: on the Spotify raw feed the resampler rebuild
    // can break the PCM feed, and on ffmpeg streams the seek + re-resolve can
    // stall the song - both read to the user as "the song stopped".
    this.applyAudioFx();
  }

  /** Queue-end intermission: play a quiet curated lo-fi/ambient track, looping
   *  until a real track resumes. Falls back to silence if it can't resolve. */
  async startAmbient(): Promise<void> {
    if (this.ambientActive) return;
    this.ambientActive = true;
    await this.playAmbientLoop();
  }

  private async playAmbientLoop(): Promise<void> {
    if (!this.ambientActive) return;
    const queries = PlaybackController.AMBIENT_QUERIES;
    const q = queries[this.ambientQueryIdx % queries.length];
    this.ambientQueryIdx++;
    try {
      const v = await searchAndResolveYoutube(q, {});
      if (!v?.streamUrl || !this.ambientActive) {
        this.ambientActive = false;
        return;
      }
      this.voice.playFfmpegUrl(v.streamUrl, {
        durationMs: v.durationMs,
        onEnd: () => {
          if (this.ambientActive) void this.playAmbientLoop();
        },
        refreshUrl: () => this.refreshYoutubeUrl(v.videoId),
      });
    } catch {
      this.ambientActive = false;
    }
  }

  /** Stop the ambient intermission (a real track is starting). */
  stopAmbient(): void {
    this.ambientActive = false;
  }

  /**
   * Keep the panel's progress in sync and advance on natural end, all from
   * locally decoded PCM bytes â€” no /me/player polling, so no rate-limit drain.
   */
  private startSpotifyProgress(): void {
    // Clear only the interval â€” deliberately NOT via stopSpotifyProgress(), which
    // zeroes spotifyTrackStartedAt. That timestamp is the wall-clock baseline for
    // the "position is ahead of real time" guard below, and every caller sets it
    // immediately before calling this, so zeroing it here disabled the guard
    // completely. With the guard dead, a librespot feed that had decoded ahead of
    // the listener made the byte-derived position read as "finished" while audio
    // was still playing â€” the song cutting out before its end.
    if (this.spotifyProgress) {
      clearInterval(this.spotifyProgress);
      this.spotifyProgress = null;
    }
    this.spotifyProgress = setInterval(() => {
      const state = this.queue.getState();
      // Resolve the PLAYING track, not the cursor: they can diverge, and the
      // cursor's source/duration then never match the librespot position, so the
      // natural-end branch below never fires.
      const playing = state.track;
      if (!playing || (playing.source ?? 'spotify') !== 'spotify' || this.spotifyFallback) return;
      if (!state.playing) return;
      const dur = playing.durationMs ?? 0;
      const bytes = this.librespot?.getPcmBytes() ?? 0;
      // Prefer the content clock (the mix-stream feed frontier) over the device
      // byte counter: with a bridge pre-roll draining, the device finishes
      // decoding ~1.5 s before the room hears the end, and a byte-derived
      // position fired the natural-end branch while the buffered tail was still
      // playing. When no content clock is tracking this track, fall back to the
      // byte counter as before.
      let pos =
        this.trackContentUri === playing.uri
          ? Math.max(0, Math.round(this.trackContentFrame / 48))
          : (this.librespot?.getPositionMs() ?? 0);
      // The position is derived from captured PCM bytes. After a reconnect (or a
      // rebuilt resampler) that counter can be stale and report a spot far past
      // the real playback point â€” which used to fire the "track ended" branch
      // while the listener was still hearing the song, cutting it off early.
      // Sanity-check it against wall-clock and resync instead of advancing.
      const elapsed = this.spotifyTrackStartedAt > 0 ? Date.now() - this.spotifyTrackStartedAt : 0;
      if (elapsed > 0 && pos > elapsed + 5000) {
        console.warn(
          `[playback] Spotify position ${Math.round(pos / 1000)}s is ahead of real time ${Math.round(elapsed / 1000)}s â€” resyncing`,
        );
        this.librespot?.setPositionMs(elapsed);
        pos = elapsed;
      }
      this.queue.setState({ positionMs: pos });
      // Only advance once librespot has actually stopped producing (track
      // genuinely ended) â€” the position catches the real end, not 2s early.
      // And only when the WALL CLOCK agrees the track is nearly over: the byte
      // counter can outrun the listener (a rebuilt feed, a stale counter from a
      // previous track), and advancing on it alone cut the song off ~40s in
      // (2026-12-21: "queue ended" while "Hook" was still playing).
      const wallNearEnd = elapsed >= 0 && elapsed >= dur - 3000;
      // A content-anchored crossfade cue owns this track's end: it fires at the
      // exact content frame and advances the queue. The ticker must not race it
      // â€” an early advance here cut the blend off 2 s before it finished.
      const cueOwnsEnd = this.contentCue?.uri === playing.uri || this.overlayHandoffUri === playing.uri;
      if (dur > 0 && pos >= dur - 2000 && bytes === this.lastSpotifyBytes && wallNearEnd && !cueOwnsEnd) {
        this.clearEndTimer();
        console.log(
          `[playback] Spotify track ended â€” position ${Math.round(pos / 1000)}s of ${Math.round(dur / 1000)}s (natural end)`,
        );
        this.resyncCursorToPlaying();
        this.naturalAdvance = true;
        this.next(true);
        this.naturalAdvance = false;
        if (this.onTrackEnd) this.onTrackEnd(playing);
        return;
      }
      this.lastSpotifyBytes = bytes;
    }, 2000);
  }

  private stopSpotifyProgress(): void {
    if (this.spotifyProgress) {
      clearInterval(this.spotifyProgress);
      this.spotifyProgress = null;
    }
    // No Spotify track is being tracked any more, so the wall-clock guard is off.
    this.spotifyTrackStartedAt = 0;
  }

  /** Start the feed supervisor (idempotent; cheap when nothing is playing). */
  private startFeedSupervisor(): void {
    if (this.feedSupervisor) return;
    this.feedSupervisor = setInterval(() => this.feedTick(), 5000);
    this.feedSupervisor.unref?.();
  }

  private stopFeedSupervisor(): void {
    if (this.feedSupervisor) {
      clearInterval(this.feedSupervisor);
      this.feedSupervisor = null;
    }
    this.feedTrackUri = null;
    this.feedDrySince = 0;
    this.feedRepairs = 0;
  }

  private feedTick(): void {
    const state = this.queue.getState();
    const track = this.playingTrack() ?? state.track;
    const isSpotify = !!track && (track.source ?? 'spotify') === 'spotify' && !this.spotifyFallback;
    // Decks own the sink (a live set), so a quiet queue track is expected.
    if (
      !state.playing ||
      !track ||
      !isSpotify ||
      this.voice.isPaused?.() ||
      !stallRecoveryAllowed(this.voice.isDeckEngaged?.())
    ) {
      this.resetFeedWatch();
      return;
    }
    const live =
      (this.voice.hasLiveStream?.() ?? this.voice.isRawFeedActive()) && (this.voice.isPlayerLive?.() ?? true);
    const raw = live ? this.voice.msSinceLastChunk?.() : null;
    // An undefined reading is a transport that cannot measure (no watchdog):
    // treat it as dry rather than assuming audio is flowing.
    const age: number | null = raw === undefined ? Number.POSITIVE_INFINITY : raw;
    const dry = !live || age === null || !Number.isFinite(age) || age >= PlaybackController.FEED_DRY_MS;
    if (!dry) {
      this.resetFeedWatch();
      return;
    }
    if (this.feedTrackUri !== track.uri) {
      this.feedTrackUri = track.uri;
      this.feedRepairs = 0;
      this.feedDrySince = 0;
    }
    const now = Date.now();
    if (this.feedDrySince === 0) this.feedDrySince = now;
    if (now - this.feedDrySince < PlaybackController.FEED_CONFIRM_MS) return;
    if (now - this.lastFeedRepairAt < PlaybackController.FEED_REPAIR_GAP_MS) return;
    this.lastFeedRepairAt = now;
    this.feedRepairs++;
    this.repairSpotifyFeed(track, live, age);
  }

  private resetFeedWatch(): void {
    this.feedDrySince = 0;
    this.feedRepairs = 0;
  }

  /**
   * Escalating repair for a Spotify track that is "playing" without depositing
   * audio: nudge the existing pipeline, then rebuild it, then re-issue the track.
   * Every step re-arms the short first-chunk window so a fix is confirmed quickly.
   */
  private repairSpotifyFeed(track: TrackInfo, live: boolean, age: number | null): void {
    const attempt = this.feedRepairs;
    const dryFor = age === null || !Number.isFinite(age) ? 'no stream' : `${Math.round(age / 1000)}s`;
    console.warn(
      `[playback] Spotify feed is dry (${dryFor}) on "${track.name}" â€” repair attempt ${attempt}` +
        `${live ? '' : ' (stream missing)'}` +
        ` (resampler ${this.resampler ? 'alive' : 'none'}, handler ${this.pcmHandlerOwner ? 'bound' : 'none'})`,
    );
    if (attempt === 1) {
      if (!live) {
        // The mix stream itself is gone (a leave/rejoin raced a track start).
        // Rebuild it and re-attach the resampler in one step.
        this.startSpotifyFeed();
        return;
      }
      this.librespot?.resumeSocket();
      const r = this.resampler;
      if (r?.stdout?.isPaused()) r.stdout.resume();
      if (r) {
        this.attachSpotifyPcm(r);
        this.voice.expectFirstChunkSoon?.();
      } else {
        this.startSpotifyFeed();
      }
      return;
    }
    if (attempt === 2) {
      // Rebuild both halves of the pipeline from scratch.
      this.stopSpotifyFeed();
      this.startSpotifyFeed();
      return;
    }
    if (attempt <= 4) {
      // A fresh pipeline still carried nothing: re-take the device / re-issue the
      // track, which is what a manual skip used to fix.
      void this.play().catch((err) => {
        console.warn(`[playback] feed repair re-issue failed: ${err instanceof Error ? err.message : err}`);
      });
      return;
    }
    if (attempt === 5) {
      // Two clean pipeline rebuilds and a re-issue all produced silence. Carry the
      // song on the YouTube match instead of leaving the room quiet, from where
      // the listener actually was.
      const pos = this.queue.getState().positionMs ?? 0;
      void this.playYoutubeFallback(track, this.playGeneration, pos).catch((err) => {
        console.warn(`[playback] feed repair fallback failed: ${err instanceof Error ? err.message : err}`);
      });
      return;
    }
    if (attempt % 5 === 0) {
      console.warn(`[playback] Spotify feed still dry on "${track.name}" after ${attempt} repairs`);
    }
  }

  /**
   * Re-arm the audio feed after the voice connection has been re-established.
   * A leave+rejoin tears down the Discord audio stream; for the Spotify path
   * that means the PCM feed must be restarted and its position baseline reset,
   * otherwise the track plays on from a wedged counter â€” audible as silence,
   * which the stall watchdog then reacts to. For the ffmpeg paths the stream is
   * re-issued from the current position.
   */
  async reattachAfterRejoin(): Promise<void> {
    if (!this.queue.getState().playing) return;
    // The cursor can have drifted; every source lookup below goes through it.
    this.resyncCursorToPlaying();
    const cur = this.playingTrack();
    if (!cur) return;
    if ((cur.source ?? 'spotify') === 'spotify' && !this.spotifyFallback) {
      this.startSpotifyFeed();
      const posMs = this.queue.getState().positionMs ?? 0;
      if (posMs > 0) this.librespot?.setPositionMs?.(posMs);
      else this.librespot?.resetPosition();
      this.lastSpotifyBytes = this.librespot?.getPcmBytes() ?? 0;
      this.spotifyTrackStartedAt = Date.now() - posMs;
      this.scheduleEnd(cur.durationMs, posMs);
      this.startSpotifyProgress();
      console.log('[playback] re-armed the Spotify feed after rejoining voice');
      return;
    }
    // Server-stream sources: the ffmpeg stream died with the connection, so
    // re-issue it and seek back to where the listener was.
    const pos = this.queue.getState().positionMs ?? 0;
    console.log(`[playback] re-issuing the stream after rejoining voice (seek ${Math.round(pos / 1000)}s)`);
    try {
      await this.play();
      if (pos > 0) this.seek(pos);
    } catch (err) {
      console.warn(`[playback] re-issue after rejoin failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Spotify's app quota is exhausted (429). Keep the track queued as the current
   * track and retry the play command once Spotify's window clears, so the user
   * doesn't have to babysit the wait.
   */
  private deferSpotifyPlay(deviceId: string, current: TrackInfo, waitSec: number, generation: number): void {
    this.clearSpotifyRetry();
    this.spotifyDeviceId = deviceId;
    this.currentUri = current.uri;
    this.voice.cancelIdleLeave();
    this.queue.setState({
      playing: true,
      track: current,
      durationMs: current.durationMs,
      positionMs: 0,
      source: 'spotify',
    });
    console.warn(
      `[playback] Spotify rate-limited â€” will retry "${current.name}" in ${Math.max(1, Math.ceil(waitSec / 60))} min`,
    );
    this.spotifyRetry = setTimeout(async () => {
      this.spotifyRetry = null;
      if (this.currentUri !== current.uri || this.playGeneration !== generation) return;
      try {
        await spotifyPlay(deviceId, [current.uri]);
      } catch (err) {
        if (this.currentUri !== current.uri) return;
        if (err instanceof SpotifyError && err.status === 429) {
          this.deferSpotifyPlay(deviceId, current, err.retryAfter ?? this.nextRetryWait(), generation);
          return;
        }
        if (err instanceof SpotifyError && err.status === 404) {
          this.spotifyDeviceId = undefined;
          await this.playYoutubeFallback(current, generation).catch(() => {});
          return;
        }
        if (err instanceof SpotifyError && !err.status) {
          console.warn(
            `[playback] deferred Spotify start: no OAuth token â€” using YouTube fallback for "${current.name}"`,
          );
          this.spotifyDeviceId = undefined;
          await this.playYoutubeFallback(current, generation).catch(() => {});
          return;
        }
        console.warn(`[playback] deferred Spotify start failed: ${err instanceof Error ? err.message : String(err)}`);
        this.next();
        return;
      }
      this.spotifyRetryAttempts = 0;
      if (this.currentUri !== current.uri) return;
      this.startSpotifyFeed();
      this.librespot?.resetPosition();
      this.lastSpotifyBytes = 0;
      this.spotifyTrackStartedAt = Date.now();
      this.scheduleEnd(current.durationMs, 0);
      this.schedulePreload(current.durationMs, 0);
      this.startSpotifyProgress();
      console.log(`[playback] started "${current.name}" after rate-limit wait`);
    }, waitSec * 1000);
    this.spotifyRetry!.unref?.();
  }

  private clearSpotifyRetry(): void {
    if (this.spotifyRetry) {
      clearTimeout(this.spotifyRetry);
      this.spotifyRetry = null;
    }
  }

  /** Backoff for 429 retries: 1, 2, 4, â€¦ min, capped at 1h so we can't re-drain the daily quota. */
  private nextRetryWait(): number {
    const attempts = Math.max(0, this.spotifyRetryAttempts++);
    return Math.min(3600, 60 * 2 ** attempts);
  }

  /** Consecutive stall-restarts of one track; see resume(). */
  private stallRestartUri: string | null = null;
  private stallRestartCount = 0;

  playAt(index: number): boolean {
    console.log(`[playback] playAt(${index}) requested`);
    this.resumeOnReconnect = false;
    this.clearCrossfadeTimer();
    this.stopBridge();
    this.pendingBridge = null;
    this.pendingXfadeSeekMs = 0;
    this.currentStartOffsetMs = 0;
    this.clearOverlayDrain();
    this.voice.setStreamOffset(0);
    this.voice.cancelTailFade?.();
    const tracks = this.queue.getSnapshot().tracks;
    if (index < 0 || index >= tracks.length) return false;
    // focusUri moves the cursor in EITHER direction. The old forward-only walk
    // meant "play this row" on anything already passed silently did nothing â€”
    // so a stuck queue could not be recovered from the panel at all.
    if (!this.queue.focusUri(tracks[index].uri)) return false;
    this.pausedByUser = false;
    this.safePlay();
    return true;
  }

  next(keepXfade = false): void {
    // Name the exact caller in the log so an early/unexpected skip is traceable
    // (a skip at 40s into a 3-minute track previously left no clue who called it).
    const frames = (new Error().stack ?? '')
      .split('\n')
      .slice(2, 7)
      .map((l) => l.trim());
    const caller = frames.find((f) => !f.includes('playback.ts')) ?? frames[0] ?? 'unknown';
    const outName = this.queue.getCurrentTrack()?.name ?? 'none';
    console.log(`[playback] next() keepXfade=${keepXfade} leaving "${outName}" via ${caller.slice(0, 180)}`);
    this.resumeOnReconnect = false;
    this.pausedByUser = false;
    // A handoff bridge belongs to the track being left; a skip or the natural
    // advance must never keep feeding it over the next song.
    this.stopBridge();
    if (!keepXfade) this.voice.cancelTailFade?.();
    this.flushLocalFeatures();
    this.playGeneration++;
    this.clearPreloadTimer();
    this.clearCrossfadeTimer();
    this.clearOverlayHandoff();
    this.clearOverlayDrain();
    // A manual skip invalidates a pending crossfade seek; a natural end keeps it.
    if (!keepXfade) this.pendingXfadeSeekMs = 0;
    if (!keepXfade) this.pendingBridge = null;
    this.lastSource = this.currentSource();
    // Remember what was playing: if this advance wasn't a natural end, the track
    // was abandoned early (skip / jump / voteskip) â€” the mini-games need to know.
    const outgoing = this.queue.getCurrentTrack();
    const wasNatural = this.naturalAdvance;
    if (!this.queue.next()) {
      // A stray end event after the queue already finished must not re-run the
      // teardown (it logged "queue ended" five times in 45s on 2026-12-16) and,
      // worse, bump playGeneration under a track the user had just queued.
      if (this.queue.isPlayedThrough() && !this.queue.getState().playing) {
        return;
      }
      // Genuine end of queue (natural end, or a skip past the last track).
      // Record it so a later add appends and takes over instead of being
      // mistaken for an idle add and inserted at the front.
      this.queue.markPlayedThrough();
      // A crossfade armed for a handoff that will never happen must not survive
      // into the next track added later â€” it would start that song mid-way in.
      this.pendingXfadeSeekMs = 0;
      const snap = this.queue.getSnapshot();
      const endedName = snap.tracks[snap.currentIndex]?.name ?? 'unknown track';
      console.log(
        `[playback] queue ended at "${endedName}" (index ${snap.currentIndex} of ${snap.tracks.length}) â€” nothing left to play`,
      );
      this.clearStartWatchdog();
      this.clearEndTimer();
      this.currentUri = null;
      this.spotifyFallback = false;
      this.sendVisualizer({ type: 'cmd', command: 'stop' });
      this.pauseSpotifyAny();
      this.stopSpotifyFeed();
      this.stopSpotifyProgress();
      this.stopPositionTracker();
      this.clearSpotifyRetry();
      // Keep the last track + the queue list visible when it runs out â€” only flip
      // off "playing". Wiping `track` here made the queue look like it had been
      // cleared, when really the user just reached the end and wants to replay.
      this.queue.setState({ playing: false });
      this.voice.stopStream();
      if (this.onQueueEnd) this.onQueueEnd();
      return;
    }
    this.clearEndTimer();
    const nextTrack = this.queue.getCurrentTrack();
    if (nextTrack) {
      // Publish the moved cursor before async Spotify/yt-dlp resolution finishes.
      this.queue.setState({
        playing: false,
        track: nextTrack,
        durationMs: nextTrack.durationMs,
        positionMs: 0,
        source: nextTrack.source,
      });
    }
    // The room abandoned the outgoing track before it finished.
    if (!wasNatural && outgoing && outgoing.uri !== nextTrack?.uri && this.onTrackSkipped) {
      this.onTrackSkipped(outgoing);
    }
    this.warmCacheAround(this.queue.getSnapshot().currentIndex);
    this.safePlay();
  }

  /**
   * Warm the stream-resolution cache around a queue index so a fast manual
   * skip / playlist advance doesn't stall on a fresh yt-dlp resolve. The
   * just-landed track may already be mid-resolve by play(), so only the
   * FOLLOWING ones are prefetched. Three deep is enough to cover a skip burst
   * without hogging the resolver; prefetchStream dedupes warm and in-flight
   * entries.
   */
  private warmCacheAround(index: number): void {
    const snapshot = this.queue.getSnapshot();
    const last = Math.min(snapshot.tracks.length - 1, index + 3);
    for (let i = index + 1; i <= last; i++) {
      const t = snapshot.tracks[i];
      if (t && !this.freshCachedVideo(t.uri)) this.prefetchStream(t);
    }
  }

  previous(): void {
    this.resumeOnReconnect = false;
    this.pausedByUser = false;
    this.flushLocalFeatures();
    this.playGeneration++;
    this.clearPreloadTimer();
    this.clearCrossfadeTimer();
    this.stopBridge();
    this.pendingBridge = null;
    this.pendingXfadeSeekMs = 0;
    this.currentStartOffsetMs = 0;
    this.voice.setStreamOffset(0);
    this.voice.cancelTailFade?.();
    this.lastSource = this.currentSource();
    this.queue.previous();
    this.clearEndTimer();
    this.warmCacheAround(this.queue.getSnapshot().currentIndex);
    this.safePlay();
  }

  /** True after an explicit pause until the user resumes, plays, skips or stops. */
  isUserPaused(): boolean {
    return this.pausedByUser;
  }

  pause(): void {
    // A user pause must never be undone by a later voice reconnect or watchdog.
    this.resumeOnReconnect = false;
    this.pausedByUser = true;
    this.clearStartWatchdog();
    this.clearEndTimer();
    this.clearPreloadTimer();
    this.clearCrossfadeTimer();
    this.pendingXfadeSeekMs = 0;
    this.voice.cancelTailFade?.();
    this.clearSpotifyRetry();
    if (this.usingServerStream()) {
      this.stopPositionTracker();
      this.queue.setState({ playing: false });
    } else if (this.spotifyDeviceId) {
      this.pauseSpotifyAny();
      this.voice.setExpectingPcm(false);
      this.queue.setState({ playing: false });
    }
    this.voice.pause();
  }

  /** Resume playback. If the stream has stalled (ffmpeg died), re-stream from
   *  the current position instead of just unpausing a dead pipe. */
  async resume(): Promise<void> {
    if (!this.voice.isJoined()) {
      console.warn('[playback] resume ignored â€” not in a voice channel');
      return;
    }
    this.pausedByUser = false;
    // Same takeover as play(): resuming the queue means the queue owns the
    // sink again, so a stale deck flag must not keep recovery disabled.
    this.voice.setDeckEngaged?.(false);
    // Stall recovery: stream died but voice is still connected â€” re-play from position.
    // (Position 0 counts too â€” a track that never produced audio must restart.)
    if (this.voice.isStalled()) {
      const state = this.queue.getState();
      const pos = state.positionMs || this.voice.getPositionMs();
      const track = state.track;
      if (track) {
        // A stream that dies immediately will keep dying â€” the source is bad,
        // not the link. Give up after a few tries and SKIP it. Retrying the
        // same corpse forever is what left a full queue playing silence.
        if (this.stallRestartUri === track.uri) this.stallRestartCount++;
        else {
          this.stallRestartUri = track.uri;
          this.stallRestartCount = 1;
        }
        if (this.stallRestartCount > 3) {
          console.warn(`[playback] "${track.name}" failed to start ${this.stallRestartCount} times â€” skipping it`);
          this.stallRestartUri = null;
          this.stallRestartCount = 0;
          this.next();
          return;
        }
        console.log(`[playback] stall detected â€” restarting "${track.name}" from ${Math.round(pos / 1000)}s`);
        this.sendVisualizer({ type: 'cmd', command: 'stop' });
        try {
          // A stall is usually a dropped Spotify dealer link, which also
          // unregisters the device. Re-register it before re-issuing so recovery
          // plays on Spotify instead of falling back to YouTube.
          await this.librespot?.ensureDevice?.();
        } catch {
          /* ignore */
        }
        try {
          await this.play();
          // seek to where we left off
          if (pos > 0) this.seek(pos);
          return;
        } catch (err) {
          console.warn(`[playback] stall recovery failed: ${err instanceof Error ? err.message : err}`);
          // Fall through to normal resume as last resort.
        }
      }
    }
    if (this.usingServerStream()) {
      this.voice.resume();
      const state = this.queue.getState();
      const pos = this.voice.getPositionMs();
      this.queue.setState({ playing: true, positionMs: pos });
      if (state.track) this.scheduleEnd(state.durationMs, pos);
      this.schedulePreload(state.durationMs, pos);
      this.startPositionTracker();
      return;
    }
    if (this.spotifyDeviceId && (this.ownsLibrespot() || !this.librespot)) {
      if (this.librespot?.resumePlayback) void this.librespot.resumePlayback();
      else void spotifyResume(this.spotifyDeviceId).catch(() => {});
      const state = this.queue.getState();
      this.queue.setState({ playing: true });
      if (state.track) this.scheduleEnd(state.durationMs, state.positionMs);
      this.schedulePreload(state.durationMs, state.positionMs);
      this.voice.setExpectingPcm(true);
      this.voice.resume();
      return;
    }
    // No Spotify device handle (a 404 re-register, a librespot restart or the
    // YouTube fallback can drop it). The old code fell through to
    // voice.resume() and returned, unpausing an empty pipe: play/pause from the
    // panel looked dead and stayed silent. Resolve a device and start the
    // selected track instead.
    const idle = this.queue.getState();
    if (idle.track) {
      console.log(`[playback] resume without a Spotify device â€” restarting "${idle.track.name}"`);
      // Put the cursor back on the playing track so play() doesn't start the
      // track after it when the cursor has drifted.
      this.resyncCursorToPlaying();
      // Bypass the duplicate-start guard: the failed start is exactly why we
      // are here, and it may have been under 4s ago.
      this.lastPlayUri = null;
      try {
        await this.play();
        return;
      } catch (err) {
        console.warn(`[playback] resume restart failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    this.voice.resume();
  }

  async toggle(): Promise<void> {
    const state = this.queue.getState();
    if (state.playing) this.pause();
    else await this.resume();
  }

  /** The YouTube id currently (or just) playing. The video proxy is necessarily
   *  credential-free (the Activity iframe cannot carry a cookie), so this is the
   *  allowlist that keeps it from being an open yt-dlp trigger. */
  currentYoutubeId(): string | null {
    return this.currentVideo?.videoId ?? this.lastYoutubeVideoId;
  }

  seek(positionMs: number): void {
    const state = this.queue.getState();
    // Callers are remote (panel, bridge, Discord): the value can arrive as a
    // string, null or NaN. Unvalidated it reached ffmpeg as `-ss NaN` and
    // setTimeout as `NaN` (which fires immediately), skipping the track.
    const pos = clampSeekMs(positionMs, state.durationMs);
    if (pos === null) return;
    // A manual seek leaves the hand-off context behind: cancel any bridge,
    // pending crossfade offset or tail fade so timers/PCM match the new position.
    this.stopBridge();
    this.pendingBridge = null;
    this.clearCrossfadeTimer();
    this.pendingXfadeSeekMs = 0;
    this.currentStartOffsetMs = 0;
    this.voice.setStreamOffset(0);
    this.voice.cancelTailFade?.();
    if (this.usingServerStream()) {
      this.seekServerStream(pos);
      this.queue.setState({ positionMs: pos });
    } else if (this.spotifyDeviceId && (this.ownsLibrespot() || !this.librespot)) {
      if (this.librespot?.seekMs) void this.librespot.seekMs(pos);
      else void spotifySeek(this.spotifyDeviceId, pos).catch(() => {});
      this.librespot?.setPositionMs(pos);
      // Re-arm the content clock at the seeked position so a later crossfade
      // anchors to the stream the room actually hears from here on.
      if (state.track && (state.track.source ?? 'spotify') === 'spotify') {
        this.beginNativeContent(state.track.uri, pos);
      } else {
        this.resetContentClock();
      }
      // Rebase the wall-clock baseline too. The progress ticker treats a
      // position that runs ahead of "wall-clock since the track started" as a
      // stale byte counter and resyncs it back down â€” which clobbered this
      // deliberate seek: a stall restart from 103s got reset to ~2s, so the
      // panel bar read ~100s low and the end-of-track log reported a false
      // "CUT SHORT". The guard still catches a genuinely stale counter.
      this.spotifyTrackStartedAt = Date.now() - pos;
      this.queue.setState({ positionMs: pos });
    }
    if (state.playing) this.scheduleEnd(state.durationMs, pos);
    this.schedulePreload(state.durationMs, pos);
  }

  volume(vol: number): void {
    const v = Math.max(0, Math.min(100, vol));
    if (this.usingServerStream()) {
      this.voice.setVolume(v);
    } else if (this.librespot?.setVolume) {
      // go-librespot applies volume through its own local API.
      void this.librespot.setVolume(v);
    } else if (this.spotifyDeviceId) {
      void spotifySetVolume(this.spotifyDeviceId, v).catch(() => {});
    }
    this.queue.setState({ volume: v });
  }

  shuffle(enabled: boolean): void {
    this.queue.setState({ shuffle: enabled });
    if (enabled) {
      this.queue.shuffleUpcoming();
      if (this.currentSource() === 'spotify' && this.spotifyDeviceId) {
        void spotifySetShuffle(this.spotifyDeviceId, enabled).catch(() => {});
      }
    }
  }

  /** Live crossfade state and cumulative transition health, for /health + panel. */
  crossfadeStatus(): CrossfadeTelemetry {
    const c = this.xfadeCounters;
    return {
      enabled: this.xfadeMs > 0,
      xfadeMs: this.xfadeMs,
      phase: this.xfadePhase,
      last: this.xfadeLast ? { ...this.xfadeLast } : null,
      counters: {
        blends: c.blends,
        bridges: c.bridges,
        fallbackFades: c.fallbackFades,
        bridgeGaps: c.bridgeGaps,
        loadSamples: c.loadSamples,
        loadAvgMs: c.loadSamples > 0 ? Math.round(c.loadTotalMs / c.loadSamples) : null,
        loadMaxMs: c.loadMaxMs > 0 ? c.loadMaxMs : null,
      },
    };
  }

  private noteCrossfadeFallback(reason: string, next?: TrackInfo): void {
    this.xfadePhase = 'fallback';
    this.xfadeCounters.fallbackFades++;
    this.xfadeLast = {
      at: Date.now(),
      outgoing: this.queue.getCurrentTrack()?.name ?? null,
      incoming: next?.name ?? null,
      blendMs: 0,
      bridgeMs: 0,
      fallback: reason,
      spotifyLoadMs: null,
      alignmentMs: null,
      gapMs: null,
      completed: false,
    };
  }

  /** Current session tempo factor (1 = normal; 1.25 = Nightcore; 0.85 = slowed). */
  getSpeed(): number {
    return this.speedFactor;
  }

  /** Current bass-boost gain in dB (0 = off). */
  getBassBoost(): number {
    return this.bassBoostDb;
  }

  /** Current EQ preset id. */
  getEq(): string {
    return this.eqPreset;
  }

  /** True when loudness normalization is active. */
  getLoudnorm(): boolean {
    return this.loudnormOn;
  }

  /**
   * Adopt audio settings from a restored persisted state (speed, bass, EQ,
   * loudnorm). Applies to the next stream only â€” never restarts the current
   * track â€” so restoring can never stall playback.
   */
  adoptAudioState(state: { speed?: number; bassBoost?: number; eq?: string; loudnorm?: boolean }): void {
    if (typeof state.speed === 'number' && Number.isFinite(state.speed) && state.speed > 0) {
      this.speedFactor = clampSpeedFactor(state.speed);
      if (this.speedFactor !== 1) {
        console.log(`[playback] restored session speed x${this.speedFactor} (raw ${state.speed})`);
      }
    }
    if (typeof state.bassBoost === 'number' && state.bassBoost > 0) this.bassBoostDb = state.bassBoost;
    if (state.eq && isEqPreset(state.eq)) this.eqPreset = state.eq;
    // On unless a saved session explicitly turned it off.
    this.loudnormOn = state.loudnorm !== false;
    this.applyAudioFx();
  }

  /** Hard reset: stop playback and put the session's audio modes back to normal. */
  resetEverything(): void {
    this.stopAll();
    this.speedFactor = 1;
    this.bassBoostDb = 0;
    this.eqPreset = 'flat';
    this.loudnormOn = true;
    this.applyAudioFx();
    this.queue.clear();
    this.queue.setState({
      speed: undefined,
      bassBoost: undefined,
      eq: undefined,
      loudnorm: true,
      volume: 50,
      shuffle: false,
      repeat: false,
    });
    this.voice.setVolume(50);
  }

  /**
   * Failsafe restart (panel button / `V@failsafe` / `V@p restart`): hard-stop
   * every playback path, reset audio modes, and remember the current
   * track/position so the caller can rebuild the voice link and restart it.
   * Unlike resetEverything() the queue is preserved - this is the emergency
   * "it garbled / paused and won't start" button, not a clear.
   */
  failsafeReset(): { track: TrackInfo | null; positionMs: number } {
    const st = this.queue.getState();
    const track = this.playingTrack() ?? this.queue.getCurrentTrack() ?? st.track ?? null;
    const elapsed = st.playing ? Math.max(0, Date.now() - (st.updatedAt || Date.now())) : 0;
    let positionMs = Math.max(0, (st.positionMs || 0) + elapsed);
    const dur = track?.durationMs ?? st.durationMs ?? 0;
    if (dur > 4000 && positionMs >= dur - 1500) positionMs = Math.max(0, dur - 4000);
    this.stopAll();
    this.releaseLibrespot();
    // Clear every stuck-start marker so the restart cannot be swallowed by the
    // duplicate-start guard, the stall watchdog window, or a stale resume plan.
    this.startGuardUntil = 0;
    this.lastPlayUri = null;
    this.lastPlayStartedAt = 0;
    this.stallResumeMs = 0;
    this.stallResumeUri = null;
    this.stallRestartUri = null;
    this.stallRestartCount = 0;
    this.speedFactor = 1;
    this.bassBoostDb = 0;
    this.eqPreset = 'flat';
    this.loudnormOn = true;
    this.applyAudioFx();
    this.queue.setState({
      playing: false,
      speed: undefined,
      bassBoost: undefined,
      eq: undefined,
      loudnorm: true,
      volume: 50,
      shuffle: false,
      repeat: false,
    });
    this.voice.setVolume(50);
    this.voice.clearSfxOverlay?.();
    console.warn(`[playback] failsafe reset - saved "${track?.name ?? 'nothing'}" @ ${Math.round(positionMs / 1000)}s`);
    return { track, positionMs };
  }

  /** Restart the track saved by failsafeReset() (after the voice link rebuild). */
  restartAfterFailsafe(ctx: { track: TrackInfo | null; positionMs: number }): Promise<void> {
    if (!ctx.track) return Promise.resolve();
    if ((ctx.track.source ?? 'spotify') === 'spotify' && !this.spotifyFallback) {
      // play() honours the stall-resume offset as its start position.
      this.stallResumeMs = ctx.positionMs;
      this.stallResumeUri = ctx.track.uri;
    }
    return this.play().then(() => {
      if (ctx.positionMs > 1000 && (ctx.track?.source ?? 'spotify') !== 'spotify') {
        try {
          this.seek(ctx.positionMs);
        } catch {
          /* starting from the top is acceptable on a failed seek */
        }
      }
    });
  }

  /** Stop everything (queue cleared). */
  stopAll(): void {
    this.xfadePhase = 'idle';
    this.bridgeStartedAt = 0;
    this.bridgeFirstPcmAt = 0;
    this.resumeOnReconnect = false;
    this.pausedByUser = false;
    this.stopBridge();
    this.stopAmbient();
    this.clearOverlayHandoff();
    this.resetContentClock();
    this.stopFeedSupervisor();
    this.clearStartWatchdog();
    this.flushLocalFeatures();
    this.playGeneration++;
    this.clearEndTimer();
    this.clearPreloadTimer();
    this.clearCrossfadeTimer();
    this.clearStartRetry();
    this.playFailures = 0;
    this.consecutiveSkips = 0;
    this.pendingXfadeSeekMs = 0;
    this.pendingBridge = null;
    this.currentStartOffsetMs = 0;
    this.voice.cancelTailFade?.();
    this.streamCache.clear();
    this.streamCacheAt.clear();
    this.spotifyFallback = false;
    this.lastSource = null;
    this.sendVisualizer({ type: 'cmd', command: 'stop' });
    this.pauseSpotifyAny();
    this.stopSpotifyFeed();
    this.stopSpotifyProgress();
    this.stopPositionTracker();
    this.voice.stopStream();
  }
}

/** Read a local media file's duration via ffmpeg (killed as soon as it's known). */
function probeLocalDuration(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    let stderr = '';
    spawnFfmpeg(['-hide_banner', '-i', filePath, '-f', 'null', '-'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
      .then((proc) => {
        const done = (): void => {
          clearTimeout(timer);
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
        };
        const timer = setTimeout(() => {
          done();
          resolve(parseDuration(stderr));
        }, 5000);
        timer.unref?.();
        proc.stderr?.on('data', (d) => {
          stderr += d.toString();
          const ms = parseDuration(stderr);
          if (ms !== null) {
            done();
            resolve(ms);
          }
        });
        proc.on('exit', () => {
          clearTimeout(timer);
          resolve(parseDuration(stderr));
        });
        proc.on('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
      })
      .catch(() => resolve(null));
  });
}

function parseDuration(stderr: string): number | null {
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
  if (!m) return null;
  return (+m[1] * 3600 + +m[2] * 60 + parseFloat(m[3])) * 1000;
}
