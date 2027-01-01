import {
  AudioPlayer,
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnection,
  VoiceConnectionStatus,
  type AudioResource,
  type DiscordGatewayAdapterCreator,
} from '@discordjs/voice';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { config } from '@vaporzr/core/config';
import {
  DAVE_STALE_TRANSITION_MS,
  DAVE_HOLD_MAX_MS,
  DaveOutputGate,
  daveSendSafe,
  shouldReconnectDave,
} from './daveGate.js';
import { tailFadeSeconds } from '@vaporzr/core/crossfade';
import type { AudioTransport } from '@vaporzr/core/transport';
import { youtubeProxyHops } from '@vaporzr/core/youtube';
import { safeFetch } from '@vaporzr/core/net';
import { liveAudioLimiter, spawnWithLimiter } from '@vaporzr/core/processLimiter';
import { createMusicResource, type LoadNative } from './opusStream.js';
import { normalizeCapturePcm } from './capture.js';
import { analyzePcmWindow, lag1Correlation, type PcmWindowStats } from './audioHealth.js';
import { startMediaRangeProxy, type MediaRangeProxy } from './mediaRangeProxy.js';

/** How long an ffmpeg-backed stream may produce no audio while the player is
 *  running before the watchdog treats it as wedged. */
export const STREAM_IDLE_REAP_MS = 20_000;

/** A stream that delivered this much audio earns a fresh retry budget; an
 *  intermittent CDN 403 during a multi-hour set must not exhaust a track's
 *  retries and kill the rest of the set. */
export const STREAM_RETRY_RESET_AUDIO_MS = 60_000;

/**
 * Should the watchdog kill this server-side stream?
 *
 * A live stream that has produced no PCM for the whole window while the player
 * is running is wedged on a full stdout pipe: it would hold a live-audio ffmpeg
 * slot until the 30-minute hard ceiling, and a few of those starve every other
 * source with "Process queue timeout". Paused streams are excluded — ffmpeg
 * blocking on backpressure while nobody is listening is expected.
 */
export function shouldReapIdleStream(input: {
  hasStream: boolean;
  paused: boolean;
  idleMs: number;
  limitMs?: number;
}): boolean {
  if (!input.hasStream || input.paused) return false;
  return input.idleMs > (input.limitMs ?? STREAM_IDLE_REAP_MS);
}

/** Spawn the voice stream's ffmpeg from the live-audio pool (long-lived). */
async function spawnFfmpeg(
  args: string[],
  options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv; stdio?: any } = {},
): Promise<ChildProcess> {
  return spawnWithLimiter(
    liveAudioLimiter,
    () =>
      spawn(config.ffmpegPath, args, { windowsHide: true, ...options }) as ChildProcess & {
        on: (event: string, cb: (...args: any[]) => void) => void;
      },
    (proc) => {
      // Additional cleanup if needed
    },
    // Live-audio processes (the voice stream, a playlist mix render) can run
    // past 30 minutes by design; the limiter's hard ceiling must not kill them
    // mid-stream. They all have explicit teardown paths.
    0,
  );
}

/** The slice of an opusscript decoder the Weasel ear pipeline uses. */
interface OpusScriptLike {
  decode(packet: Buffer): Buffer;
}
type OpusScriptCtor = new (rate: number, channels: number, app?: number) => OpusScriptLike;

/** One-shot packet dump so a decode failure can be analysed offline. */
let dumpWritten = false;
function dumpUndecodablePackets(packets: Buffer[]): void {
  if (dumpWritten || packets.length === 0) return;
  dumpWritten = true;
  try {
    const parts: Buffer[] = [];
    for (const p of packets) {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(p.length, 0);
      parts.push(len, p);
    }
    const file = path.join(config.dataDir, 'opus-dump.bin');
    fs.writeFileSync(file, Buffer.concat(parts));
    console.warn(`[weasel] ears: wrote ${packets.length} undecodable packet(s) to ${file} for analysis`);
  } catch (err) {
    console.warn('[weasel] ears: packet dump failed —', err instanceof Error ? err.message : err);
  }
}

/**
 * The slice of a discord.js voice channel the bitrate negotiation needs, kept
 * structural so VoiceManager stays free of discord.js state (it is unit-tested
 * and integration-tested without a client).
 */
export interface VoiceChannelTarget {
  bitrate: number;
  guild: { premiumTier: number };
  setBitrate(bitrate: number): Promise<unknown>;
}

/** Discord's per-tier voice bitrate ceiling, in bits per second. */
export function maxVoiceBitrate(premiumTier: number): number {
  if (premiumTier >= 3) return 384_000;
  if (premiumTier === 2) return 256_000;
  if (premiumTier === 1) return 128_000;
  return 96_000;
}

/**
 * User-Agent used when the bot itself (Node fetch) pulls a media stream.
 * googlevideo rejects plain client UAs, so we present a browser-like one.
 */
const STREAM_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/** Hard ceiling for one ranged media fetch — a stalled proxy socket aborts
 *  instead of hanging a track start forever. */
const MEDIA_REQUEST_TIMEOUT_MS = 15_000;
/** ffmpeg's I/O timeout for URLs it fetches itself (microseconds, so 20s). */
const MEDIA_IO_TIMEOUT_US = 20_000_000;

/**
 * What the voice gateway's close code 4017 means.
 *
 * Discord made E2EE/DAVE mandatory for all non-stage voice calls on
 * 2026-03-01: a client whose Identify advertises `max_dave_protocol_version: 0`
 * (what `daveEncryption: false` sends) is closed with 4017 before op 2 Ready,
 * so the link never gets a UDP endpoint and can never reach Ready.
 */
const VOICE_DAVE_REQUIRED =
  'Discord now requires end-to-end encryption (DAVE) on voice calls, and the bot is connecting with it disabled (VOICE_DAVE=0). Unset VOICE_DAVE to join.';

/**
 * Joins a Discord voice channel and streams raw PCM (48 kHz, stereo, Int16)
 * forwarded from the local loopback capture. The bot shows up as a normal
 * VC member and is the audio source for everyone in the channel.
 */
/**
 * Rolling detector over successive PCM windows. Emits `onAudioBad` when enough
 * consecutive windows exceed the broadband-noise thresholds, so a bad source
 * (or a broken decode) is named instead of shipping raw garbage to Discord.
 */
export class PcmIntegrityMonitor {
  private readonly windowBytes: number;
  private readonly noiseRms: number;
  private readonly noiseZcr: number;
  private readonly onBad: (stats: PcmWindowStats, buffer: Buffer) => void;
  private readonly onGood: () => void;
  private streak = 0;
  private noiseStreak = 0;
  /**
   * Hysteresis latch: once two consecutive slices measure as noise the gate
   * mutes and stays muted until two consecutive slices measure good. Without
   * it, an alternating garbage/music stream (byte-shifted PCM interleaved with
   * fragments) reset the streak on every good slice and shipped every other
   * bad slice to listeners as white noise over the song (2026-12-31).
   */
  private muted = false;
  private goodStreak = 0;

  constructor(
    options: {
      /** Analysis slice length in ms of AUDIO (not wall clock). Default 250. */
      windowMs?: number;
      sampleRate?: number;
      channels?: number;
      noiseRms?: number;
      noiseZcr?: number;
      onBad?: (stats: PcmWindowStats, buffer: Buffer) => void;
      onGood?: () => void;
    } = {},
  ) {
    const sampleRate = options.sampleRate ?? 48000;
    const channels = options.channels ?? 2;
    const windowMs = options.windowMs ?? 250;
    this.windowBytes = Math.max(4, Math.round((sampleRate * windowMs) / 1000) * channels * 2);
    this.noiseRms = options.noiseRms ?? 4000;
    this.noiseZcr = options.noiseZcr ?? 0.42;
    this.onBad = options.onBad ?? (() => {});
    this.onGood = options.onGood ?? (() => {});
  }

  /** Classify one slice and advance the streak. Fires onBad/onGood per slice. */
  private sliceVerdict(slice: Buffer): 'noise' | 'good' {
    const stats = analyzePcmWindow(slice);
    this.streak++;
    // Garbage (white noise, compressed bytes as PCM, byte-shifted samples) is
    // also uncorrelated sample-to-sample; music never is, however loud or
    // bright. Requiring near-zero lag-1 correlation keeps loud songs from
    // ever being gated while still catching decode garbage at moderate RMS.
    const isNoise =
      stats.samples > 0 &&
      stats.rms > this.noiseRms &&
      stats.zeroCrossings / stats.samples > this.noiseZcr &&
      lag1Correlation(slice) < 0.2;
    if (isNoise) {
      this.noiseStreak++;
      this.goodStreak = 0;
      this.onBad(stats, slice);
      // One noisy-looking window is not proof — a distorted or heavily limited
      // track can look like this for 250 ms. Gate from the second consecutive
      // window: a real stall is still silenced (and still counted for recovery),
      // while music is never cut for one unlucky window. Once latched, stay
      // muted until two consecutive good windows (see `muted`).
      if (this.noiseStreak >= 2) this.muted = true;
      return this.muted ? 'noise' : 'good';
    }
    this.noiseStreak = 0;
    if (this.muted) {
      this.goodStreak++;
      this.onGood();
      if (this.goodStreak >= 2) {
        this.muted = false;
        this.goodStreak = 0;
        return 'good';
      }
      return 'noise';
    }
    // Any non-noise window (normal music, speech, or true silence) breaks the
    // streak. Firing onGood only for digital silence let isolated bad windows
    // accumulate over an entire session until a spurious auto-skip.
    this.onGood();
    return 'good';
  }

  /**
   * Analyse a chunk in fixed-size audio slices. Returns 'noise' when the
   * LAST slice is gated noise. The streak counts slices, never wall-clock
   * gaps: realtime pipe reads arrive every ~341 ms, and the previous
   * gap-based reset therefore fired on every chunk — noise was logged
   * forever but never gated, and listeners heard white noise (2026-12-15).
   */
  feed(buffer: Buffer): 'noise' | 'good' {
    let verdict: 'noise' | 'good' = 'good';
    for (let off = 0; off < buffer.length; off += this.windowBytes) {
      verdict = this.sliceVerdict(buffer.subarray(off, Math.min(off + this.windowBytes, buffer.length)));
    }
    return verdict;
  }

  /**
   * Like feed(), but returns the chunk with gated slices replaced by silence
   * of the same length — sample-accurate, so a chunk that is half music and
   * half garbage keeps its music. Returns the input untouched when nothing
   * was gated.
   */
  feedToBuffer(buffer: Buffer): Buffer {
    const gated: Array<[number, number]> = [];
    for (let off = 0; off < buffer.length; off += this.windowBytes) {
      const end = Math.min(off + this.windowBytes, buffer.length);
      if (this.sliceVerdict(buffer.subarray(off, end)) === 'noise') gated.push([off, end]);
    }
    if (gated.length === 0) return buffer;
    const out = Buffer.from(buffer);
    for (const [off, end] of gated) out.fill(0, off, end);
    return out;
  }

  reset(): void {
    this.streak = 0;
    this.noiseStreak = 0;
    this.muted = false;
    this.goodStreak = 0;
  }
}

export class VoiceManager implements AudioTransport {
  private connection: VoiceConnection | null = null;
  private player: AudioPlayer | null = null;
  private stream: Transform | null = null;
  private resource: AudioResource | null = null;
  private ffmpeg: ChildProcess | null = null;
  /** Loopback range server currently feeding a seeked HTTP stream to ffmpeg. */
  private rangeProxy: MediaRangeProxy | null = null;
  /** Remaining 48 kHz stereo Int16 PCM of a sound effect to mix over the music. */
  private sfxBuffer: Buffer | null = null;
  /** Crossfade overlay: fade outgoing music from full gain to silence across this many frames. */
  private sfxFadeOutFrames = 0;
  private sfxFadeOutDone = 0;
  /** The fade-out overlay finished; keep music at zero until the next stream/handoff. */
  private sfxFadeHeld = false;
  /** Bumped whenever a stream is replaced so stale ffmpeg onEnd callbacks no-op. */
  private streamToken = 0;
  private streamStartTime = 0;
  private pausedPositionMs = 0;
  private channelId: string | null = null;
  /** Guild and adapter of the last join, so an emergency reconnect can
   *  rebuild the link without the caller having to supply them again. */
  private lastGuildId: string | null = null;
  private lastAdapterCreator: DiscordGatewayAdapterCreator | null = null;
  /** Channel of the last join. Kept through an unexpected drop so the bot can
   *  rejoin on its own; cleared by an explicit leave. */
  private lastChannelId: string | null = null;
  /** The channel object from the original join, so a rejoin can re-negotiate the
   *  same bitrate (without it the encoder falls back to 96k, not the channel's). */
  private lastChannelTarget: VoiceChannelTarget | undefined;
  /** Pending auto-rejoin after a dropped link. */
  private rejoinTimer: NodeJS.Timeout | null = null;
  private rejoinAttempts = 0;
  /**
   * Monotonic token for the current join/leave lifecycle. Any older join still
   * waiting on bitrate negotiation or a voice handshake sees a mismatch and
   * bows out without touching the newer connection (or its adapter entry).
   */
  private joinSeq = 0;
  /**
   * The join currently establishing a link. Same-channel callers share it, so
   * two commands firing together cannot create competing voice sessions whose
   * `destroy()` calls delete each other's Discord voice adapter registration.
   */
  private joinInFlight: { seq: number; guildId: string; channelId: string; promise: Promise<boolean> } | null = null;
  /** Wakes the current waitForReady immediately when leave()/a new join supersedes it. */
  private cancelJoinWait: (() => void) | null = null;
  private paused = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastChunkAt = 0;
  /** Last real PCM chunk accepted by feedPcm — never overwritten by watchdog/setExpectingPcm resets. */
  private lastRealPcmAt = 0;
  /** Last time the ffmpeg-backed stream actually delivered stdout bytes. Used by
   *  the watchdog to spot a child wedged on a full pipe. */
  private lastStreamChunkAt = 0;
  private chunksSinceLog = 0;
  private bytesSinceLog = 0;
  /** True while the playback feed is expected to push PCM (arm/disarm from playback.ts). */
  private expectingPcm = false;
  /** The mix stream's DAVE output gate is holding audio for the E2EE handshake.
   *  That is silence by design, not a stalled feed: the watchdog must not
   *  "recover" it by re-issuing the track (which restarts the handshake). */
  private daveHolding = false;
  /** Whether the CURRENT feed has ever delivered a PCM chunk. A track that has
   *  produced nothing never actually started, so it gets a shorter stall window. */
  private everGotPcm = false;
  /** Optional tap on every PCM chunk (audio:pcm broadcast to visualizer windows). */
  private pcmTap: ((data: Buffer) => void) | null = null;
  /** Dedicated spectrum-analyzer feed — independent of pcmTap so both coexist. */
  private spectrumTap: ((data: Buffer) => void) | null = null;
  /** Local audio-feature measurement feed — its own slot so the analyzer tap
   *  (which is only installed for the visualizer) cannot starve it. */
  private featureTap: ((data: Buffer) => void) | null = null;
  /** Called when the active stream's write buffer drains (resume a paused source). */
  private onStreamDrain: (() => void) | null = null;
  /** Called after repeated stall warnings to try un-sticking the feed chain. */
  private onStallRecovery: (() => void) | null = null;
  private stallWarnings = 0;
  /** Called by playback when the voice link recovers to a Ready state. */
  private onVoiceReconnect: (() => void) | null = null;
  /** Called once a freshly joined link is Ready, before playback resumes. */
  private onVoiceLinkJoined: (() => void) | null = null;
  /** Called when a stream is refused before its first byte (YouTube 401/403),
   *  so playback can say WHY a track died instead of skipping it silently. */
  private onStreamRefused: ((detail: string) => void) | null = null;
  /** Periodic supervisor that force-rejoins a stuck voice link (bounded). */
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectStrikes = 0;
  private forcedRejoins = 0;
  private audioReadyAt = 0;
  private audioReadySettleMs = 250;
  private badAudioCount = 0;
  private badAudioStartMs = 0;
  private audioHealth: PcmIntegrityMonitor | null = null;
  /** Callback invoked when the monitor detects sustained non-audio (noise) in the stream. */
  private onAudioBad?: (detail: string, trackName?: string) => void;
  private voiceLinkDown = false;
  /** Loudness applied to every new audio resource (0–100). */
  private volumePercent = 100;
  /** Opus bitrate the current channel can carry, in bits/s. */
  private opusBitrate = 96_000;
  /** The channel's bitrate as last observed (null = never negotiated). */
  private channelBitrate: number | null = null;
  /** Why the last attempt to raise the channel bitrate failed, if it did. */
  private raiseError: string | null = null;
  /** The guild's boost tier when the bitrate was negotiated. */
  private boostTier: number | null = null;
  /** Told once per join when the channel caps quality below what the guild allows. */
  private onQualityWarning?: (q: { channelKbps: number; ceilingKbps: number }) => void;
  /** Warn once, not per track, when the native encoder is missing. */
  private opusFallbackWarned = false;

  /**
   * Whether the current voice session uses DAVE/E2EE encryption.
   *
   * On by default and effectively mandatory: Discord closes a voice socket that
   * advertises `max_dave_protocol_version: 0` (what `daveEncryption: false`
   * sends) with code 4017 "E2EE/DAVE protocol required", so the link never
   * reaches Ready. See `config.voiceDaveEnabled`.
   */
  private daveEncryption = config.voiceDaveEnabled;
  /**
   * True once this connection has been shown not to be E2EE (protocol 0, or no
   * session object at all after the grace period). Lets every later stream open
   * the output gate immediately instead of paying the grace on each track.
   * Reset whenever a connection is (re)established.
   */
  private daveConfirmedOff = false;
  /**
   * Cumulative DAVE gate behaviour since boot, surfaced on /health. `overflows`
   * above zero means the handshake stalled long enough to drop audio — the
   * symptom that used to be hidden behind "it just sounds bad".
   */
  private daveGateTelemetry = {
    opens: 0,
    overflows: 0,
    maxWaitMs: 0,
    lastOverflowAt: null as number | null,
    /** Packets withheld at send time because the session lost readiness mid-stream. */
    blockedPackets: 0,
    lastBlockedAt: null as number | null,
  };
  /** When the voice link was last re-signalled to restart a stalled DAVE handshake. */
  private lastDaveReconnectAt = 0;
  /**
   * First sighting of an un-executed MLS transition. A commit normally executes
   * within a second; a pending window this long means the execute message was
   * lost and the bot is encrypting with a group key the listeners have moved off
   * — the stale-epoch desync that reads as static while `ready` stays true.
   * `null` while no transition is pending.
   */
  private pendingTransitionSince: number | null = null;
  /**
   * Last few voice-link lifecycle events, newest last, surfaced on /health.
   *
   * A failed join used to be completely opaque from outside the host: the
   * voice socket can be closed by Discord with a code (4017 = E2EE required,
   * 4006 = session invalid, 4014 = kicked) that `@discordjs/voice` swallows
   * into a silent Signalling→Connecting loop, so the only visible symptom was
   * "it joined, then left, then timed out". Recording the codes here means the
   * next incident is diagnosable from `/health` alone.
   */
  private voiceLog: { at: number; event: string }[] = [];
  /** Close code of the most recent voice socket close, for fail-fast decisions. */
  private lastVoiceCloseCode: number | null = null;
  /** Active sequential volume fade-out (sequential crossfade fallback). */
  private fadeOutTimer: NodeJS.Timeout | null = null;
  /** Active fade-in after a completed fade-out (see fadeInResource). */
  private fadeInTimer: NodeJS.Timeout | null = null;
  /** A fade-out ran to zero and nothing has restored the level since. */
  private fadedOut = false;
  /** One-shot SFX resource currently owning the player, if any. */
  private standaloneSfxResource: AudioResource | null = null;
  /** One-shot seek (ms) applied to the next decoded stream — crossfade handoff. */
  private streamOffsetMs = 0;
  /** Extra ffmpeg `-af` stage for session audio FX (e.g. nightcore/slowed/bass),
   *  appended after loudness normalization + fade-in. Empty when neutral. */
  private audioFx = '';
  /** Tail fade-out (seconds) applied to every decoded stream; 0 = hard cut. */
  private fadeOutSec = 2.5;
  /**
   * When > 0, the stream playing now was told a crossfade owns its tail, so the
   * baked fade-out is replaced by the blend. Measured as "this stream has at
   * least this much playtime left", which lets a stale flag from a finished
   * stream be ignored instead of silently stripping the fade from the next one.
   */
  private suppressFadeIfRemainingMs = 0;
  /** Ducking: lower the music while channel members are speaking. */
  private duckAuto: ((userId: string) => boolean) | null = null;
  /**
   * How far the music drops under an overlay or a live speaker.
   *
   * This used to be 0.25, which reads as "the track stopped and a voice played"
   * rather than "the DJ talked over the record". 0.30 (≈ −10.5 dB) keeps the
   * kick and hats audible under a drop — enough bed that the voice sits *in* the
   * mix, and enough room that a calm HAL reading is not buried by it.
   */
  private duckFactor = 0.3;
  /** Ramped version of duckFactor applied sample-by-sample; 1 = untouched. */
  private duckGain = 1;
  private duckRampTimer: ReturnType<typeof setInterval> | null = null;
  private duckHoldMs = 700;
  private duckSpeakers = new Set<string>();
  private duckTimer: NodeJS.Timeout | null = null;
  /** Music stays ducked until this timestamp (used over TTS announcements). */
  private duckForceUntil = 0;
  /** Optional voice-channel utterance listener (`v@w listen on`). */
  private voiceListenHandler: ((userId: string, pcmMono48k: Buffer) => void) | null = null;
  private activeVoiceCaptures = new Set<string>();
  /** Cached `opusscript` decoder loader (resolved when the ears are armed). */
  private opusScriptLoad: Promise<OpusScriptCtor | null> | null = null;
  /** Cached factory for the per-capture Opus decoder (native preferred). */
  private opusDecoderFactory: Promise<(() => OpusScriptLike) | null> | null = null;

  /** True when the voice connection is alive but a SERVER-SIDE stream has died
   *  (ffmpeg crashed, pipe broken, etc.) — resume should re-stream instead of unpause.
   *
   *  The Spotify PCM feed has no ffmpeg at all, so `ffmpeg === null` is its
   *  NORMAL state. Treating that as a stall made every resume() during a Spotify
   *  track restart the song from the top — heard as a mid-song cut-out and
   *  replay. Only report a stall when we are NOT on the PCM feed. */
  isStalled(): boolean {
    return this.isJoined() && !this.paused && this.ffmpeg === null && !this.expectingPcm;
  }

  /** Auto-leave after this long with nothing playing. */
  static readonly IDLE_LEAVE_MS = 30 * 60 * 1000;
  /** ~1 second of 48 kHz stereo s16 PCM so bursts don't cause stutter. */
  static readonly STREAM_HIGH_WATER_MARK = 192_000;

  constructor(private onVoiceChange?: (joined: boolean, channelId: string | null) => void) {
    this.audioHealth = new PcmIntegrityMonitor({
      noiseRms: config.audioHealthNoiseRms,
      noiseZcr: config.audioHealthNoiseZcr,
      onBad: (stats) => {
        const detail = `broadband noise (RMS ${Math.round(stats.rms)}, ZCR ${(stats.zeroCrossings / stats.samples).toFixed(2)})`;
        console.warn(`[voice] audio monitor: ${detail}`);
        this.onAudioBad?.(detail);
        // Deliberately no recovery here. A noisy window means the bytes are
        // garbage, not that the feed stopped — re-issuing the track on this
        // signal is what made songs restart, skip and cut into the next one.
        // A dead feed has its own detector: the no-PCM watchdog above.
      },
    });
  }

  setPcmTap(cb: ((data: Buffer) => void) | null): void {
    this.pcmTap = cb;
  }

  /**
   * Called once per join when the channel could not be raised to the guild's
   * ceiling. That is the one quality problem a listener cannot diagnose from
   * inside Discord — the bot sounds worse and nothing says why.
   */
  setOnQualityWarning(cb: ((q: { channelKbps: number; ceilingKbps: number }) => void) | null): void {
    this.onQualityWarning = cb ?? undefined;
  }

  /** Session audio FX (nightcore/slowed/bass) applied to the next stream. */
  setAudioFx(fx: string): void {
    this.audioFx = fx;
  }

  /** Set the tail fade-out (seconds) applied to streams started from now on. */
  setFadeOut(sec: number): void {
    this.fadeOutSec = Math.max(0, Math.min(15, sec));
  }

  /**
   * Drop the baked tail fade from the stream that is playing now, because a real
   * crossfade is handling this handoff instead.
   *
   * The ffmpeg `afade=t=out` and the blend describe the same moment and they
   * stack: the blend sums the incoming head on top of the outgoing audio, so if
   * ffmpeg is already ramping that audio to zero the sum loses half the mix and
   * the handoff dips or cuts out. `minRemainingMs` guards against a stale call
   * landing on a stream that has already moved on.
   */
  suppressCurrentTailFade(minRemainingMs: number): void {
    this.suppressFadeIfRemainingMs = Math.max(0, Math.round(minRemainingMs));
  }

  /** Set a one-shot start offset (ms) for the next decoded stream (crossfade). */
  setStreamOffset(ms: number): void {
    this.streamOffsetMs = Math.max(0, ms);
  }

  /** Feed the bot-side spectrum analyzer (separate slot from setPcmTap). */
  setSpectrumTap(cb: ((data: Buffer) => void) | null): void {
    this.spectrumTap = cb;
  }

  /** Feed the local audio-feature collector (separate slot from the analyzer). */
  setFeatureTap(cb: ((data: Buffer) => void) | null): void {
    this.featureTap = cb;
  }

  /** Re-point the join/leave notification (the bridge wires the primary session). */
  setOnVoiceChange(cb: (joined: boolean, channelId: string | null) => void): void {
    this.onVoiceChange = cb;
  }

  isJoined(): boolean {
    return this.connection !== null && this.connection.state.status !== VoiceConnectionStatus.Destroyed;
  }

  /** True only when the link is Ready — the state that can carry audio. A
   *  Disconnected/Connecting link still passes `isJoined()` (the auto-resume
   *  poll needs that), but it must never satisfy an "already in voice" check:
   *  doing so made V@p reply "Added to queue" while a dead link swallowed the
   *  join and the bot never appeared in the channel. */
  isConnectionReady(): boolean {
    return this.connection?.state.status === VoiceConnectionStatus.Ready;
  }

  /** While a deck set owns the PCM sink, the queue's stall recovery must not re-issue a track. */
  private deckEngaged = false;
  setDeckEngaged(engaged: boolean): void {
    this.deckEngaged = engaged;
  }
  isDeckEngaged(): boolean {
    return this.deckEngaged;
  }
  /** Rate-limited diagnostic for "deck feeding into a stream that was torn down". */
  private lastNoStreamWarnAt = 0;
  /** Rate-limited rebuild request when PCM arrives with no mix stream. */
  private lastOrphanedAt = 0;
  private onFeedOrphaned?: () => void;

  /**
   * Starvation cushion for the mix stream. @discordjs/voice stops the player
   * after 5 consecutive empty reads (100 ms, its `maxMissedFrames` default).
   * At a track hand-off the outgoing PCM can stop a beat or two before the
   * end timer fires (go-librespot re-loads the track right before its end),
   * and that gap used to Idle the player, tear the stream down and drop the
   * incoming track's blend overlay mid-fade — a hole exactly where the
   * crossfade should land. While PCM is expected but absent, feed 20 ms of
   * silence instead: the player rides the gap out and `mixSfx` finishes the
   * pending overlay over it. A real chunk, the cap, or a torn-down stream
   * ends it; a longer outage still falls through to the Idle → orphan rebuild
   * unchanged. The silence deliberately bypasses `feedPcm`, so `lastChunkAt`
   * stays stale and the feed supervisor still sees the dry feed.
   */
  /** Arm delay: just over the player's 100 ms miss window, so a real gap is confirmed. */
  private static readonly KEEPALIVE_ARM_MS = 60;
  /** Silence cadence while cushioning a gap (one player tick). */
  private static readonly KEEPALIVE_TICK_MS = 20;
  /** Frames written at once when the player first runs dry (buffer vs timer jitter). */
  private static readonly KEEPALIVE_BURST_FRAMES = 5;
  /** Hard stop: longer than this is a real outage, not a hand-off gap. */
  private static readonly KEEPALIVE_MAX_MS = 10_000;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  /** When the current cushioned gap started (0 = not cushioning). */
  private keepAliveSince = 0;
  /** True once silence has started filling this gap (keep a lead until PCM returns). */
  private keepAlivePrimed = false;
  /**
   * True while the PCM feed's stdout is paused because the mix stream's
   * writable buffer is full (see PlaybackController.attachSpotifyPcm). The
   * feed is queued, not dry, so the cushion must not write silence into it.
   */
  private feedBackpressured = false;

  /** Current link state name for logs and /diag ('none' without a connection). */
  connectionStatus(): string {
    return this.connection?.state.status ?? 'none';
  }

  /**
   * True while the AudioPlayer has a resource that is not Idle. A live stream
   * with an Idle player is the silent-but-"healthy" state the feed supervisor
   * must treat as broken: chunks go in, nothing comes out.
   */
  isPlayerLive(): boolean {
    return !!this.player && this.player.state.status !== AudioPlayerStatus.Idle;
  }

  /** Playback registers this to rebuild the feed when PCM arrives with no stream. */
  setOnFeedOrphaned(cb: (() => void) | null): void {
    this.onFeedOrphaned = cb ?? undefined;
  }

  getChannelId(): string | null {
    return this.channelId;
  }

  /**
   * True while a mix stream is attached and writable, whoever feeds it. This is
   * the "can anything still reach listeners" question, independent of ffmpeg.
   */
  hasLiveStream(): boolean {
    return this.stream !== null && !this.stream.destroyed && !this.stream.writableEnded && this.stream.writable;
  }

  /**
   * True while a live raw PCM feed stream is active (Spotify via librespot).
   * Server-side ffmpeg streams have this.ffmpeg set, so they return false.
   */
  isRawFeedActive(): boolean {
    return this.ffmpeg === null && this.hasLiveStream();
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Age of the last PCM chunk that reached the mix stream, or null when there is
   * nothing to measure (no stream, or paused). `expectingPcm` being false while
   * the queue reports "playing" is exactly why the stall watchdog used to stay
   * quiet through a silent track — this is the clock the feed supervisor reads
   * instead of trusting that flag.
   */
  msSinceLastChunk(): number | null {
    if (this.paused) return null;
    if (!this.hasLiveStream()) return null;
    if (this.lastChunkAt <= 0) return Number.POSITIVE_INFINITY;
    return Date.now() - this.lastChunkAt;
  }

  /** Feed liveness for /health: is audio actually moving into the stream? */
  feedDiagnostics(): {
    expectingPcm: boolean;
    stream: boolean;
    paused: boolean;
    player: string | null;
    msSinceChunk: number | null;
    everGotPcm: boolean;
  } {
    const age = this.msSinceLastChunk();
    return {
      expectingPcm: this.expectingPcm,
      stream: this.hasLiveStream(),
      paused: this.paused,
      player: this.player?.state.status ?? null,
      msSinceChunk: age === null || !Number.isFinite(age) ? age : Math.round(age),
      everGotPcm: this.everGotPcm,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Start the auto-leave countdown; call this whenever playback goes idle. */
  private armIdleLeave(): void {
    this.clearIdleTimer();
    if (!this.isJoined()) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isJoined()) {
        console.log('[voice] no audio for 30 minutes — leaving automatically');
        this.leave();
      }
    }, VoiceManager.IDLE_LEAVE_MS);
    // A 30-minute timer must not keep the process (or a test runner) alive.
    this.idleTimer.unref?.();
  }

  /** Cancel the idle auto-leave (e.g. while waiting out a Spotify rate-limit window). */
  cancelIdleLeave(): void {
    this.clearIdleTimer();
  }

  async join(
    guildId: string,
    channelId: string,
    adapterCreator: DiscordGatewayAdapterCreator,
    channel?: VoiceChannelTarget,
  ): Promise<boolean> {
    const inflight = this.joinInFlight;
    if (inflight && inflight.guildId === guildId && inflight.channelId === channelId) {
      return inflight.promise;
    }
    // A scheduled rejoin sets rejoinAttempts; capture it before leave() clears
    // the timer state so the success path can tell playback to resume and a
    // failed attempt keeps backing off instead of retrying every 2s.
    const recovering = this.voiceLinkDown || this.rejoinAttempts > 0;
    const attemptCount = this.rejoinAttempts;
    this.clearRejoin();
    this.leave();
    this.rejoinAttempts = attemptCount;
    const seq = this.joinSeq;
    const prevChannelId = this.lastChannelId;
    this.lastChannelId = channelId;
    // Keep the retained live channel object when a caller joins without one
    // (rejoins pass it back explicitly): refreshChannelBitrate reads its
    // CURRENT bitrate at every stream start, so a channel raised in Discord
    // while the bot sits in it takes effect on the next track instead of
    // waiting for a rejoin. A different channel without a target drops it.
    if (channel) this.lastChannelTarget = channel;
    else if (prevChannelId !== channelId) this.lastChannelTarget = undefined;
    this.daveEncryption = config.voiceDaveEnabled;
    this.daveConfirmedOff = false;
    // A transition pending on the OLD connection says nothing about the new one.
    this.pendingTransitionSince = null;
    this.lastVoiceCloseCode = null;
    const promise = this.performJoin(seq, guildId, channelId, adapterCreator, channel, recovering);
    this.joinInFlight = { seq, guildId, channelId, promise };
    try {
      return await promise;
    } finally {
      if (this.joinInFlight?.seq === seq) this.joinInFlight = null;
    }
  }

  /**
   * Establish one voice session. Every await checks `joinSeq`: a newer join or
   * an explicit leave invalidates this attempt, and it must not destroy a newer
   * connection (whose destroy would delete the guild's live adapter entry).
   */
  private async performJoin(
    seq: number,
    guildId: string,
    channelId: string,
    adapterCreator: DiscordGatewayAdapterCreator,
    channel: VoiceChannelTarget | undefined,
    recovering: boolean,
  ): Promise<boolean> {
    // Negotiate the bitrate BEFORE connecting: the encoder is built when the
    // first track starts, and a channel raised afterwards would only take effect
    // for listeners on the next track.
    await this.resolveChannelBitrate(channel);
    if (this.joinSeq !== seq) return false;
    const connect = (): VoiceConnection => {
      const connection = joinVoiceChannel({
        channelId,
        guildId,
        adapterCreator,
        selfDeaf: false,
        daveEncryption: config.voiceDaveEnabled,
      });
      this.connection = connection;
      this.channelId = channelId;
      this.lastGuildId = guildId;
      this.lastAdapterCreator = adapterCreator;
      this.watchVoiceLink(connection);
      return connection;
    };
    const waitForReady = (connection: VoiceConnection): Promise<void> =>
      new Promise((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const cleanup = (): void => {
          if (timer) clearTimeout(timer);
          connection.off(VoiceConnectionStatus.Ready, onReady);
          connection.off(VoiceConnectionStatus.Disconnected, onDisconnected);
          connection.off(VoiceConnectionStatus.Destroyed, onDestroyed);
          if (this.cancelJoinWait === cancel) this.cancelJoinWait = null;
        };
        const settle = (finish: () => void): void => {
          if (settled) return;
          settled = true;
          cleanup();
          finish();
        };
        const onReady = (): void => settle(resolve);
        const onDisconnected = (): void => {
          const code = this.lastVoiceCloseCode;
          settle(() =>
            reject(
              new Error(
                code === 4017 ? VOICE_DAVE_REQUIRED : `Voice connection disconnected${code ? ` (${code})` : ''}.`,
              ),
            ),
          );
        };
        const onDestroyed = (): void => settle(() => reject(new Error('Voice connection was destroyed.')));
        const cancel = (): void => settle(() => reject(new Error('Voice join superseded.')));
        this.cancelJoinWait = cancel;
        connection.once(VoiceConnectionStatus.Ready, onReady);
        connection.once(VoiceConnectionStatus.Disconnected, onDisconnected);
        connection.once(VoiceConnectionStatus.Destroyed, onDestroyed);
        // Discord's voice gateway can be slow when the machine's DNS/network is
        // flaky. A brief connect blip used to burn all three attempts in ~60s
        // and make the bot leave the channel, so give each attempt a generous
        // window and back off further between them below.
        timer = setTimeout(() => {
          // Name the state we were stuck in. A socket closed with 4017 never
          // reaches Disconnected — @discordjs/voice quietly re-signals — so
          // without this the timeout is the only trace and says nothing.
          const close = this.lastVoiceCloseCode === null ? '' : `, last close ${this.lastVoiceCloseCode}`;
          settle(() =>
            reject(new Error(`Timed out joining the voice channel (stuck in "${connection.state.status}"${close}).`)),
          );
        }, 30_000);
        timer.unref?.();
      });

    let connection = connect();
    // Keep trying across a transient Discord connect blip instead of giving up
    // and leaving the channel. Five attempts with growing backoff ride out the
    // ~1-2 min timeouts seen on datacenter links; the reconnect supervisor (armed
    // on success) keeps a flaky link alive afterwards. Only a genuinely dead
    // endpoint should ever surface a failure to the caller.
    const attempts = 5;
    for (let attempt = 1; ; attempt++) {
      try {
        await waitForReady(connection);
        break;
      } catch (err) {
        // Superseded by leave() or another join: leave the new link alone.
        if (this.joinSeq !== seq) return false;
        // 4017 is a policy rejection, not a blip: retrying just makes the user
        // wait three more minutes for the same answer.
        const fatal = this.lastVoiceCloseCode === 4017;
        if (attempt >= attempts || fatal) {
          // Do NOT leave here: a transient blip must not look like "the bot
          // joined then left". Keep the last connection so the reconnect
          // supervisor can drive further recovery while the queue stays intact.
          console.warn(
            `[voice] voice link never reached Ready after ${attempt} attempt(s) ` +
              `(${err instanceof Error ? err.message : err}) — keeping the session for recovery`,
          );
          this.voiceLinkDown = true;
          // Wire the player + handlers even on this path so the supervisor's
          // forced rejoins can actually put audio on the connection once the
          // link recovers — otherwise recovery reaches Ready but stays silent.
          this.wireConnection(connection);
          this.armReconnectSupervisor(guildId, channelId, adapterCreator);
          throw err;
        }
        console.warn(`[voice] join attempt ${attempt} failed (${err instanceof Error ? err.message : err}) — retrying`);
        try {
          connection.destroy();
        } catch {
          /* ignore */
        }
        const delay = attempt === 1 ? 2_000 : attempt === 2 ? 5_000 : 10_000;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, delay);
          t.unref?.();
        });
        if (this.joinSeq !== seq) return false;
        connection = connect();
      }
    }
    if (this.joinSeq !== seq) return false;

    // A new voice link is a clean slate: let playback detach any stale Spotify
    // feed/resampler before it can write into the new stream.
    this.onVoiceLinkJoined?.();
    this.wireConnection(connection);

    this.onVoiceChange?.(true, channelId);
    console.log(`[voice] joined voice channel ${channelId}`);
    this.armIdleLeave();
    this.startWatchdog();
    await this.waitForAudioReady();
    if (this.joinSeq !== seq) return false;
    this.armReconnectSupervisor(guildId, channelId, adapterCreator);
    if (recovering) {
      // The link died mid-track and this is the automatic rejoin. Tell playback
      // to re-arm the source so the queue picks up where it left off instead of
      // waiting for someone to press play (the 15-minute silence).
      this.voiceLinkDown = false;
      console.log('[voice] link recovered — resuming the current track');
      this.onVoiceReconnect?.();
    }
    return true;
  }

  /**
   * Subscribe the player to a voice connection and install its handlers.
   * Shared by the success path and the "never reached Ready" recovery path so a
   * connection kept alive for recovery is fully wired to produce audio once the
   * link comes back — a recovered-but-silent connection is indistinguishable
   * from a dead one to everyone in the channel.
   */
  private wireConnection(connection: VoiceConnection): void {
    if (!this.player) {
      this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
      this.player.on('error', (e) => {
        // A killed ffmpeg's tail packet can still hit the player after a
        // skip/stop. If the errored resource is not the current one, the
        // transition already replaced it — log nothing and, crucially, do NOT
        // stopStream() (that would tear down the NEW stream).
        const res = (e as { resource?: AudioResource | null }).resource;
        if (res && res !== this.resource) return;
        if (/write after end/.test(e.message)) return; // expected mid-teardown
        console.error('[voice] player error:', e.message);
        this.stopStream();
      });
      this.player.on('stateChange', (oldState, newState) => {
        // Only clear our stream/resource pointers when the resource that actually
        // ended is the one we started (a stale Idle from a stopped resource must
        // not clobber the pointers of a newer stream).
        if (newState.status === AudioPlayerStatus.Idle) {
          const endedResource = (oldState as { resource?: AudioResource | undefined }).resource;
          if (endedResource === this.resource) {
            // Name the teardown instead of leaving a silent stream behind: this
            // is the moment the mix stream stops being playable.
            if (this.expectingPcm) {
              console.warn(
                '[voice] audio player went Idle while PCM was expected — the mix stream is no longer playing' +
                  ` (cushion=${this.keepAliveTimer ? 'armed' : 'off'}, backpressured=${this.feedBackpressured}, ` +
                  `lastRealPcm=${this.lastRealPcmAt ? Date.now() - this.lastRealPcmAt : 'never'}ms)`,
              );
            }
            this.stream = null;
            this.resource = null;
            // Tell playback right away instead of waiting for the next PCM
            // chunk to trip the orphaned-feed signal: at a track handoff the
            // resource can end while the new track's feed is already flowing,
            // and those chunks were dropped (and logged as orphaned) while
            // the room heard silence until the supervisor's next tick.
            if (this.expectingPcm) this.onFeedOrphaned?.();
          } else if (endedResource && endedResource === this.standaloneSfxResource) {
            // A one-shot SFX (or mic drop) played on its own resource while the
            // music stream was not flowing. When it ends, hand the player back
            // to the music stream instead of leaving it Idle: PCM would keep
            // being accepted with nothing playing it.
            this.standaloneSfxResource = null;
            if (this.resource && !this.paused) this.player?.play(this.resource);
          }
        }
      });
    }
    connection.subscribe(this.player);
    this.attachHandlers(connection);
  }

  /** Playback registers this to be told when a downed voice link recovers to Ready. */
  setOnVoiceReconnect(cb: (() => void) | null): void {
    this.onVoiceReconnect = cb;
  }

  /** Playback registers this to clear stale audio feeds when a new voice link is Ready. */
  setOnVoiceLinkJoined(cb: (() => void) | null): void {
    this.onVoiceLinkJoined = cb;
  }

  /**
   * Emergency recovery behind the panel's "Audio Fix" button.
   *
   * A listener reporting white noise or garbled audio cannot say which layer is
   * at fault — a wedged DAVE handshake and a torn-down feed sound the same from
   * the outside. Rather than guess, this rebuilds the whole send path: fresh
   * voice session (new DAVE negotiation, new Opus encoder), then asks playback
   * to re-issue the current track from where it was left. The queue is never
   * touched, so the room hears a short gap, not a cleared set.
   */
  async forceReconnect(): Promise<boolean> {
    const guildId = this.lastGuildId;
    const adapter = this.lastAdapterCreator;
    // After an unexpected drop `channelId` is cleared but `lastChannelId` is
    // kept; Audio Fix must work from either.
    const channelId = this.channelId ?? this.lastChannelId;
    if (!guildId || !adapter || !channelId) {
      console.warn('[voice] audio fix requested, but there is no channel to rejoin');
      return false;
    }
    console.log(`[voice] audio fix requested — rebuilding the voice link in ${channelId}`);
    // join() tears the old link down itself and re-negotiates from scratch.
    const ok = await this.join(guildId, channelId, adapter, this.lastChannelTarget);
    // Buffered audio died with the old link; re-issue so the room is not left
    // silent. The re-issue path is debounced, so a double-tap is harmless.
    this.onStallRecovery?.();
    return ok;
  }

  /**
   * Failsafe restart (panel button / `V@failsafe`): tear the voice link, player
   * and stream down completely - including any wedged DAVE/session state -
   * then rejoin the same channel from scratch. Returns false when there is no
   * channel to rejoin; the transport is still left fully reset either way.
   */
  async hardResetAndRejoin(): Promise<boolean> {
    const guildId = this.lastGuildId;
    const adapter = this.lastAdapterCreator;
    const channelId = this.channelId ?? this.lastChannelId;
    const target = this.lastChannelTarget;
    this.sfxBuffer = null;
    this.sfxFadeOutFrames = 0;
    this.sfxFadeOutDone = 0;
    this.sfxFadeHeld = false;
    this.leave();
    if (!guildId || !adapter || !channelId) {
      console.warn('[voice] failsafe reset - no channel remembered, staying out of voice');
      return false;
    }
    console.log(`[voice] failsafe restart - rebuilding the voice link in ${channelId}`);
    try {
      return await this.join(guildId, channelId, adapter, target);
    } catch (err) {
      console.warn(`[voice] failsafe rejoin failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Playback registers this to hear about a stream that was refused before a
   * single byte arrived. That is an authorization answer from the CDN (stale
   * YouTube cookies / missing PO token), and retrying or silently skipping the
   * track hides a real, fixable failure.
   */
  setOnStreamRefused(cb: ((detail: string) => void) | null): void {
    this.onStreamRefused = cb;
  }

  /**
   * Watches the live connection. Logs state transitions and, on a recovery to
   * Ready, notifies playback so an interrupted track can resume instead of the
   * queue silently skipping. Also rides out Disconnected; tears down only when
   * the library's own reconnect attempts fizzle.
   */
  private attachHandlers(connection: VoiceConnection): void {
    this.installDaveSendGuard(connection);
    // Voice-activity ducking: the receiver's speaking map fires per user with
    // no audio decoding, so we can cheaply dip the music whenever anyone talks.
    if (!(connection as unknown as { __vzDuck?: boolean }).__vzDuck) {
      (connection as unknown as { __vzDuck?: boolean }).__vzDuck = true;
      connection.receiver.speaking.on('start', (userId) => {
        if (this.duckAuto?.(userId)) this.noteSpeaker(userId, true);
        if (this.voiceListenHandler) this.captureUserUtterance(connection, userId);
      });
      connection.receiver.speaking.on('end', (userId) => this.noteSpeaker(userId, false));
    }
    connection.on('stateChange', (oldS, newS) => {
      if (newS.status === oldS.status) return;
      const reason =
        newS.status === VoiceConnectionStatus.Disconnected
          ? (newS as unknown as { reason?: string }).reason
          : undefined;
      console.log(`[voice] conn ${oldS.status} → ${newS.status}${reason ? ` (reason=${reason})` : ''}`);
      if (newS.status === VoiceConnectionStatus.Ready && oldS.status !== VoiceConnectionStatus.Ready) {
        // DAVE (E2EE) state matters for capture: when no DAVE session is ready,
        // @discordjs/voice passes inbound frames through still encrypted, which
        // no Opus decoder can read.
        const net = (newS as unknown as { networking?: { state?: { dave?: unknown; protocolVersion?: number } } })
          .networking;
        const daveOn = Boolean(net?.state?.dave);
        console.log(
          `[voice] dave ${daveOn ? `session active (protocol v${net?.state?.protocolVersion ?? '?'})` : 'off (transport encryption only)'}`,
        );
        if (this.voiceLinkDown) {
          this.voiceLinkDown = false;
          this.forcedRejoins = 0;
          this.reconnectStrikes = 0;
          console.log('[voice] voice link recovered');
          this.onVoiceReconnect?.();
        }
      }
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.connection !== connection) return;
      void (async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          // A newer join/leave may have replaced this connection while we
          // waited; destroying the stale one would delete the live adapter.
          if (this.connection !== connection) return;
          console.warn('[voice] voice connection dropped — reconnecting');
          connection.destroy();
          // Keep lastChannelId (only an explicit leave clears it): the bot
          // must rejoin on its own. The old code stopped right here, which is
          // why a dropped link left the room silent until someone pressed
          // play minutes later.
          this.connection = null;
          this.voiceLinkDown = true;
          this.stopStream();
          this.player?.stop();
          this.clearIdleTimer();
          this.stopReconnectSupervisor();
          this.scheduleRejoin();
        }
      })();
    });
  }

  /**
   * A ready connection is otherwise never watched again: a mid-play UDP drop
   * leaves @discordjs/voice stuck flapping between Signalling and Connecting
   * forever — every stream fails, the queue "skips" through the playlist, and
   * the bot sits in VC producing nothing. If the link hasn't reached Ready in
   * ~30s this forces a brand-new voice session; after several forced attempts
   * it gives up, leaves, and notifies playback via voice:update panels.
   */
  private armReconnectSupervisor(
    guildId: string,
    channelId: string,
    adapterCreator: DiscordGatewayAdapterCreator,
  ): void {
    this.clearReconnectChecks();
    this.reconnectStrikes = 0;
    this.forcedRejoins = 0;
    this.reconnectTimer = setInterval(() => {
      const c = this.connection;
      if (!c || c.state.status === VoiceConnectionStatus.Destroyed) {
        // The link was torn down (a drop the library could not ride out). Do not
        // just stop watching: rejoin the channel and let the success path tell
        // playback to resume. An explicit leave clears lastChannelId, so this is
        // a no-op then.
        this.stopReconnectSupervisor();
        this.scheduleRejoin();
        return;
      }
      const st = c.state.status;
      if (st === VoiceConnectionStatus.Ready) {
        this.reconnectStrikes = 0;
        this.voiceLinkDown = false;
        return;
      }
      this.voiceLinkDown = true;
      this.reconnectStrikes++;
      if (this.reconnectStrikes < 6) return; // give the library's own reconnect ~30s
      this.reconnectStrikes = 0;
      if (this.forcedRejoins >= 4) {
        // Leaving the channel used to be the answer here, which is why a flaky
        // UDP path looked like "the bot keeps leaving". A dead link is not a
        // reason to abandon a queue: back off and keep trying. Only an explicit
        // stop/leave tears the session down.
        this.forcedRejoins = 0;
        console.warn('[voice] voice link still down after repeated rejoins — backing off and retrying');
        return;
      }
      this.forcedRejoins++;
      console.warn(`[voice] voice link stuck — forcing fresh voice session (attempt ${this.forcedRejoins}/4)`);
      try {
        c.destroy();
      } catch {
        /* ignore */
      }
      const conn = joinVoiceChannel({
        channelId,
        guildId,
        adapterCreator,
        selfDeaf: false,
        daveEncryption: config.voiceDaveEnabled,
      });
      this.connection = conn;
      this.channelId = channelId;
      this.attachHandlers(conn);
      if (this.player) conn.subscribe(this.player);
    }, 5_000);
    this.reconnectTimer.unref?.();
  }

  private stopReconnectSupervisor(): void {
    this.clearReconnectChecks();
  }

  /**
   * Rejoin the last channel after the link was torn down. Backs off 2s → 60s
   * and keeps trying for as long as the queue has a channel, so a transient
   * voice-server failure cannot leave the room silent until someone presses
   * play. An explicit `leave()` cancels this and clears the channel.
   */
  private scheduleRejoin(): void {
    if (this.rejoinTimer) return;
    // If a live connection is still trying (Signalling/Connecting), that is the
    // supervisor's job — creating a second voice session would fight it.
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) return;
    const guildId = this.lastGuildId;
    const adapter = this.lastAdapterCreator;
    const channelId = this.lastChannelId;
    if (!guildId || !adapter || !channelId) return;
    this.voiceLinkDown = true;
    const attempt = this.rejoinAttempts++;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5));
    console.warn(
      `[voice] link down — rejoining channel ${channelId} in ${Math.round(delay / 1000)}s (attempt ${attempt + 1})`,
    );
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null;
      if (this.isConnectionReady()) {
        this.rejoinAttempts = 0;
        return;
      }
      if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) return;
      void this.join(guildId, channelId, adapter, this.lastChannelTarget)
        .then(() => {
          this.rejoinAttempts = 0;
        })
        .catch((err) => {
          console.warn(`[voice] rejoin failed: ${err instanceof Error ? err.message : err}`);
          this.scheduleRejoin();
        });
    }, delay);
    this.rejoinTimer.unref?.();
  }

  private clearRejoin(): void {
    if (this.rejoinTimer) {
      clearTimeout(this.rejoinTimer);
      this.rejoinTimer = null;
    }
    this.rejoinAttempts = 0;
  }

  private clearReconnectChecks(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setInterval(() => {
      if (!this.isJoined()) return;
      if (this.chunksSinceLog > 0) {
        const hadStall = this.stallWarnings > 0;
        const mb = (this.bytesSinceLog / (1024 * 1024)).toFixed(2);
        this.chunksSinceLog = 0;
        this.bytesSinceLog = 0;
        this.lastChunkAt = Date.now();
        this.stallWarnings = 0;
        this.everGotPcm = true;
        if (hadStall) {
          console.log(`[voice] streaming OK (recovered) — ${mb} MB since stall`);
        }
      } else if (this.ffmpeg) {
        // Server-side stream: silence between tracks is normal, so no stall
        // warning. But a stream that produces NOTHING while the player runs is
        // wedged on a full stdout pipe — it would hold its live-audio slot until
        // the 30-minute hard ceiling, and enough of those starve every source
        // ("Process queue timeout" on Suno, uploads and YouTube alike). Kill it
        // so the normal exit handler can retry or advance the queue.
        const idleMs = Date.now() - this.lastStreamChunkAt;
        if (shouldReapIdleStream({ hasStream: true, paused: this.paused, idleMs })) {
          console.warn(
            `[voice] ffmpeg produced no audio for ${Math.round(idleMs / 1000)}s — ` +
              `killing the wedged child to free its slot`,
          );
          this.lastStreamChunkAt = Date.now();
          try {
            this.ffmpeg.kill('SIGKILL');
          } catch {
            /* already gone; the exit handler still runs */
          }
        }
      } else if (
        this.expectingPcm &&
        !this.daveHolding &&
        Date.now() - this.lastChunkAt > (this.everGotPcm ? 10_000 : 8_000)
      ) {
        // The Spotify FIFO feed has no ffmpeg onEnd and briefly runs dry at
        // track boundaries; a short gap is normal once audio has started, so a
        // track that HAS played waits for a sustained outage (2 warnings) before
        // re-issuing — that lets the end-of-track advance win instead of being
        // pre-empted by a re-seek. 10s per warning (not 15s) keeps the worst
        // case under ~20s: a stalled feed used to mean a full minute of silence.
        //
        // A track that has produced NOTHING has not started at all (dead
        // librespot session, unregistered device). Waiting 30s there is just 30s
        // of silence in the room, so a single 8s window triggers recovery.
        const windowMs = this.everGotPcm ? 10_000 : 8_000;
        console.warn(
          `[voice] WARNING: expected audio but no chunks received in ${windowMs / 1000}s — stream may be stalled`,
        );
        this.lastChunkAt = Date.now();
        this.stallWarnings++;
        if (this.stallWarnings >= (this.everGotPcm ? 2 : 1)) {
          this.stallWarnings = 0;
          this.onStallRecovery?.();
        }
      }
    }, 5000);
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  /** Drop a queued SFX/TTS overlay immediately (used when the soundboard is switched off). */
  clearSfxOverlay(): void {
    this.sfxFadeOutFrames = 0;
    this.sfxFadeOutDone = 0;
    this.sfxFadeHeld = false;
    if (!this.sfxBuffer) return;
    this.sfxBuffer = null;
    this.applyVolumeToResource();
  }

  /** Unmixed milliseconds of queued overlay (crossfade head / SFX) still in the buffer. */
  getSfxOverlayRemainingMs(): number {
    return this.sfxBuffer && this.sfxBuffer.length > 0 ? Math.ceil(this.sfxBuffer.length / 192) : 0;
  }

  /** Arm/disarm the "audio expected" watchdog, set by the playback feed. */
  setExpectingPcm(expected: boolean): void {
    const wasExpecting = this.expectingPcm;
    this.expectingPcm = expected;
    if (expected) {
      // Only a fresh false→true arm resets the clock/stall counters. Re-arming an
      // already-armed feed (every startSpotifyFeed / orphan rebuild) used to wipe
      // lastChunkAt and everGotPcm, hiding a feed that had produced zero audio.
      if (!wasExpecting) {
        this.lastChunkAt = Date.now();
        this.everGotPcm = false;
        this.stallWarnings = 0;
      }
      // Start the starvation cushion clock even when no PCM has arrived yet:
      // otherwise a feed rebuilt into silence had no keepalive at all.
      if (!this.paused && this.hasLiveStream() && !this.keepAliveTimer) {
        this.keepAliveTimer = setTimeout(() => this.keepAliveTick(), VoiceManager.KEEPALIVE_ARM_MS);
        this.keepAliveTimer.unref?.();
      }
    } else {
      this.clearKeepAlive();
      this.stallWarnings = 0;
    }
  }

  /**
   * Treat the feed as brand new again. Called before a stall re-issue: the
   * previous take already proved the session was sick, so this one gets the
   * short (8s, single-warning) window instead of another full 20s of silence.
   */
  expectFirstChunkSoon(): void {
    this.lastChunkAt = Date.now();
    this.everGotPcm = false;
    this.stallWarnings = 0;
  }

  leave(): void {
    // Invalidate any in-flight join first and wake it if it is waiting on the
    // voice handshake, so it cannot later destroy the next connection/adapter.
    this.joinSeq++;
    this.joinInFlight = null;
    this.cancelJoinWait?.();
    this.cancelJoinWait = null;
    this.clearIdleTimer();
    this.clearWatchdog();
    this.stopReconnectSupervisor();
    // An explicit leave must stop any pending automatic rejoin.
    this.clearRejoin();
    this.voiceLinkDown = false;
    // Speaker 'end' events are delivered by the connection; once it is gone a
    // missed one would leave the next join ducked forever.
    this.duckSpeakers.clear();
    this.stopStream();
    this.onVoiceChange?.(false, null);
    if (this.player) {
      this.player.stop();
      this.player = null;
    }
    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        /* already destroyed */
      }
      this.connection = null;
    }
    this.channelId = null;
    this.lastChannelId = null;
    this.lastChannelTarget = undefined;
    const caller = new Error().stack?.split('\n').slice(2, 4).join(' | ').trim() ?? 'unknown';
    console.log(`[voice] left voice channel (via: ${caller})`);
  }

  /**
   * Negotiate the Opus bitrate for this channel.
   *
   * Discord's default channel bitrate is 64 kbps, and the encoder used to run at
   * libopus's own default (~64 kbps) regardless — so a boosted server's extra
   * bandwidth went unused. Raise the channel to the guild's ceiling (best effort:
   * needs Manage Channels) and remember what we can actually encode at.
   */
  private async resolveChannelBitrate(channel?: VoiceChannelTarget): Promise<void> {
    const ceiling = maxVoiceBitrate(channel?.guild?.premiumTier ?? 0);
    const wanted = config.voiceOpusBitrate > 0 ? Math.min(config.voiceOpusBitrate, maxVoiceBitrate(3)) : ceiling;
    let current = channel ? channel.bitrate : Math.min(wanted, 96_000);
    this.raiseError = null;
    this.boostTier = channel?.guild?.premiumTier ?? null;

    if (channel && config.voiceRaiseChannelBitrate && current < wanted) {
      const before = current;
      let lastErr: unknown = null;
      // A single transient DNS/connect blip used to lock the whole session at the
      // channel's old cap — which on a quiet channel is 20 kbps, audibly awful.
      // Retry, but BOUND each attempt: discord.js REST uses undici's 10s connect
      // timeout, so three unanswered attempts used to stall the join for ~30s
      // before the voice connection even started ("joined late"). A raise is
      // best-effort quality — never let it hold the channel hostage.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const pending = channel.setBitrate(wanted) as Promise<{ bitrate?: number } | undefined>;
          pending.catch(() => {}); // a late rejection after the race must not be unhandled
          const updated = await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              const t = setTimeout(() => reject(new Error('bitrate negotiation timed out')), 4_000);
              t.unref?.();
            }),
          ]);
          current = updated?.bitrate ?? wanted;
          lastErr = null;
          console.log(`[voice] channel bitrate ${Math.round(before / 1000)} -> ${Math.round(current / 1000)} kbps`);
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 2) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 500);
              t.unref?.();
            });
          }
        }
      }
      if (lastErr) {
        // Missing Manage Channels is normal on a server you don't administer;
        // encoding at the channel's existing cap is the correct fallback.
        this.raiseError = lastErr instanceof Error ? lastErr.message : String(lastErr);
        console.warn(
          `[voice] could not raise channel bitrate to ${Math.round(wanted / 1000)} kbps ` +
            `(${this.raiseError}) - using the channel's current cap of ${Math.round(current / 1000)} kbps`,
        );
      }
    }

    this.channelBitrate = channel ? current : null;
    // The channel's bitrate is a hard cap: without Manage Channels we cannot
    // exceed it, and no client can. Encoding above it used to rely on Discord
    // downmixing the excess, but on a channel already below libopus's floor
    // (e.g. 32 kbps) the overshoot reads as packet loss rather than fidelity.
    // Match the channel exactly: the listener gets what the channel allows,
    // cleanly, and a raised or boosted channel still gets its full ceiling.
    this.opusBitrate = Math.min(wanted, current);
    // A channel below its ceiling that we were not allowed to raise is the one
    // silent quality loss left: the listener hears the channel cap, not the
    // encoder. Say so once, with the number that fixes it.
    if (this.raiseError && channel && current < wanted) {
      this.onQualityWarning?.({
        channelKbps: Math.round(current / 1000),
        ceilingKbps: Math.round(wanted / 1000),
      });
    }
    if (config.voiceOpusEncoder !== 'off') {
      console.log(
        `[voice] opus target ${Math.round(this.opusBitrate / 1000)} kbps ` +
          `(channel ${Math.round(current / 1000)} kbps, boost tier ${channel?.guild?.premiumTier ?? 0})`,
      );
    }
  }

  /**
   * Test seam: overrides where `makeResource` gets its Opus encoder. Null (the
   * default) means the normal native-module probe, so production is untouched.
   */
  private opusLoader: LoadNative | null = null;
  setOpusLoader(load: LoadNative | null): void {
    this.opusLoader = load;
  }

  /**
   * Wrap a PCM stream in an audio resource.
   *
   * Preferred path: encode Opus here at the negotiated bitrate and hand
   * @discordjs/voice finished frames, which also skips its own encoder (~50 JS
   * encodes/second per guild). Falls back to raw PCM when the native module is
   * missing: lower quality, but it still plays.
   */
  /**
   * Re-read the channel's CURRENT bitrate from the retained live channel
   * object and re-aim the encoder at it. Join-time negotiation alone meant
   * a channel raised in Discord while the bot was already sitting in it
   * never took effect — the encoder stayed at the join-time cap (e.g.
   * 46 kbps) across every track until a rejoin, heard as a quality drop
   * that raising the channel slider did not fix. Cheap and local (no REST):
   * discord.js patches the cached channel object on ChannelUpdate.
   */
  private refreshChannelBitrate(): void {
    const channel = this.lastChannelTarget;
    if (!channel || !(channel.bitrate > 0)) return;
    const ceiling = maxVoiceBitrate(channel.guild?.premiumTier ?? 0);
    const wanted = config.voiceOpusBitrate > 0 ? Math.min(config.voiceOpusBitrate, maxVoiceBitrate(3)) : ceiling;
    const next = Math.min(wanted, channel.bitrate);
    this.channelBitrate = channel.bitrate;
    this.boostTier = channel.guild?.premiumTier ?? this.boostTier;
    if (next !== this.opusBitrate) {
      console.log(
        `[voice] opus target ${Math.round(this.opusBitrate / 1000)} -> ${Math.round(next / 1000)} kbps ` +
          `(channel now ${Math.round(channel.bitrate / 1000)} kbps)`,
      );
      this.opusBitrate = next;
    }
  }

  private makeResource(pcm: Readable): AudioResource {
    this.refreshChannelBitrate();
    if (config.voiceOpusEncoder !== 'off') {
      const encoded = createMusicResource(pcm, {
        bitrate: this.opusBitrate,
        fec: config.voiceOpusFec,
        loadNative: this.opusLoader ?? undefined,
      });
      if (encoded) return encoded;
      if (!this.opusFallbackWarned) {
        this.opusFallbackWarned = true;
        console.warn('[voice] native @discordjs/opus unavailable - falling back to raw PCM (lower quality)');
      }
    }
    return createAudioResource(pcm, { inputType: StreamType.Raw, inlineVolume: true });
  }

  /** Encoder and channel bitrate in bits/s, for /diag and /health. */
  opusStatus(): {
    encoder: number;
    channel: number | null;
    boostTier: number | null;
    raiseError: string | null;
  } {
    return {
      encoder: this.opusBitrate,
      channel: this.channelBitrate,
      boostTier: this.boostTier,
      raiseError: this.raiseError,
    };
  }

  /** DAVE output-gate counters, for /health and the watchdog. */
  daveGateStatus(): {
    opens: number;
    overflows: number;
    maxWaitMs: number;
    lastOverflowAt: number | null;
    blockedPackets: number;
    lastBlockedAt: number | null;
  } {
    return { ...this.daveGateTelemetry };
  }

  /**
   * Ask the voice server for a fresh session when the E2EE handshake never
   * settles. `rejoin()` re-sends the voice-state payload, which gives Discord a
   * reason to hand back a new voice session — and with it a new DAVE session —
   * without destroying the player or the queue. Audio keeps arriving; the gate
   * holds it until the new handshake finishes, so the listener hears a pause
   * instead of static or the rest of the set in silence.
   *
   * At most once every five minutes: a genuinely broken handshake must not turn
   * into a rejoin loop against Discord's voice servers.
   */
  private recoverDaveHandshake(): void {
    const connection = this.connection;
    if (!connection) return;
    const now = Date.now();
    const go = shouldReconnectDave({
      encryptionOn: this.daveEncryption,
      connectionStatus: connection.state.status,
      lastReconnectAt: this.lastDaveReconnectAt,
      now,
    });
    if (!go) return;
    this.lastDaveReconnectAt = now;
    try {
      const sent = connection.rejoin();
      console.warn(
        `[voice] DAVE handshake stalled — ${sent ? 're-signalled' : 'could not re-signal'} the voice link ` +
          `(state: ${connection.state.status})`,
      );
    } catch (err) {
      console.warn(`[voice] DAVE reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Last line of defence against plaintext on a DAVE channel. Wraps the
   * connection's `prepareAudioPacket` — the single point every outgoing packet
   * passes through — and withholds the packet whenever the live DAVE session
   * cannot encrypt it. @discordjs/voice would otherwise ship it unencrypted,
   * which DAVE listeners hear as static. Costs a brief dropout, never noise.
   */
  private installDaveSendGuard(connection: VoiceConnection): void {
    const link = connection as unknown as {
      __vzSendGuard?: boolean;
      prepareAudioPacket: (packet: Buffer) => unknown;
    };
    if (link.__vzSendGuard) return;
    link.__vzSendGuard = true;
    const original = link.prepareAudioPacket.bind(connection);
    let blocking = false;
    link.prepareAudioPacket = (packet: Buffer): unknown => {
      const safe = daveSendSafe({ encryptionOn: this.daveEncryption, session: this.daveSessionState() });
      if (safe) {
        if (blocking) {
          blocking = false;
          console.log('[voice] DAVE send guard released — encryption is ready again');
        }
        return original(packet);
      }
      this.daveGateTelemetry.blockedPackets++;
      this.daveGateTelemetry.lastBlockedAt = Date.now();
      if (!blocking) {
        blocking = true;
        console.warn('[voice] DAVE session not ready — withholding packets at send time (silence, never static)');
      }
      return undefined;
    };
  }

  /** Create a fresh streaming resource. Safe to call repeatedly. */
  startStream(): void {
    if (!this.player) return;
    this.clearIdleTimer();
    this.stopStream();
    const stream = this.makeMixStream();
    this.stream = stream;
    this.streamStartTime = Date.now();
    this.pausedPositionMs = 0;
    this.everGotPcm = false;
    this.daveHolding = false;
    this.feedBackpressured = false;
    const resource = this.makeResource(stream);
    this.resource = resource;
    this.applyVolumeToResource();
    this.player.play(resource);
    this.paused = false;
  }

  /** Crossfade two source URLs into one continuous mix (ffmpeg acrossfade). */
  async playMix(
    urlA: string,
    urlB: string,
    opts: { crossfadeSec?: number; volume?: number; cleanup?: string[] } = {},
  ): Promise<void> {
    if (!this.player) return;
    this.clearIdleTimer();
    this.stopStream();
    const d = Math.max(2, Math.min(20, opts.crossfadeSec ?? 6));
    const filter =
      `[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a0];` +
      `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a1];` +
      `[a0][a1]acrossfade=d=${d}:c1=tri:c2=tri[out]`;
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      urlA,
      '-i',
      urlB,
      '-filter_complex',
      filter,
      '-map',
      '[out]',
      '-vn',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-f',
      's16le',
      'pipe:1',
    ];
    const proc = await spawnFfmpeg(args, { windowsHide: true });
    this.ffmpeg = proc;
    this.streamStartTime = Date.now();
    this.pausedPositionMs = 0;
    const stream = this.makeMixStream();
    this.stream = stream;
    proc.stdout?.on('data', (d) => {
      this.chunksSinceLog++;
      this.bytesSinceLog += d.length;
    });
    proc.stderr?.on('data', (d) => {
      const l = d.toString().trim();
      if (l) console.warn(`[voice] mix: ${l.slice(0, 200)}`);
    });
    proc.stdout?.pipe(stream);
    const resource = this.makeResource(stream);
    this.resource = resource;
    if (opts.volume !== undefined) this.volumePercent = opts.volume;
    this.applyVolumeToResource();
    this.player.play(resource);
    this.paused = false;
    proc.on('exit', () => {
      if (this.ffmpeg === proc) this.ffmpeg = null;
      for (const f of opts.cleanup ?? []) {
        try {
          fs.rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    });
    console.log(`[voice] crossfade mix started (${d}s)`);
  }

  /** Set the callback fired when the active stream can accept more PCM again. */
  setStreamDrain(cb: (() => void) | null): void {
    this.onStreamDrain = cb;
  }

  /** Feed stdout paused/resumed for mix-stream backpressure (PCM queued, not dry). */
  setFeedBackpressured(paused: boolean): void {
    this.feedBackpressured = paused;
    if (!paused) {
      // The feed is draining again; if the gap continues from here the cap
      // should count from now, not from while audio was still queued.
      this.keepAliveSince = 0;
    }
  }

  /** Set the callback fired after repeated "audio expected but none received" warnings. */
  setStallRecovery(cb: (() => void) | null): void {
    this.onStallRecovery = cb;
  }

  /** Set the callback fired when the PCM monitor detects sustained broadband
    noise in the outgoing stream. */
  setOnAudioBad(cb: ((detail: string, trackName?: string) => void) | null): void {
    this.onAudioBad = cb ?? undefined;
  }

  /** Resolve once the voice link can actually carry audio: Ready, and — when E2EE
    (DAVE) is on — with the DAVE session established. This is what prevents audio
    from being pushed into a link whose listeners cannot decode it yet (the "only
    audible after leaving and rejoining" symptom). */
  async waitForAudioReady(timeoutMs = config.voiceDaveReadyTimeoutMs): Promise<boolean> {
    const conn = this.connection;
    if (!conn || conn.state.status === VoiceConnectionStatus.Destroyed) return false;
    if (conn.state.status !== VoiceConnectionStatus.Ready) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (this.connection?.state.status === VoiceConnectionStatus.Ready) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (this.connection?.state.status !== VoiceConnectionStatus.Ready) return false;
    }
    if (!this.daveEncryption) return true;
    // E2EE is on. @discordjs/voice only encrypts once the underlying davey
    // session reports `ready`; until then it sends the frame as PASSTHROUGH,
    // and DAVE-enabled clients decode those plaintext bytes as if they were
    // ciphertext — heard as broadband noise. So the gate must wait for genuine
    // readiness, not merely for the session object to exist.
    const start = Date.now();
    const deadline = start + timeoutMs;
    // How long to wait for a DAVE session to appear at all before concluding it
    // is simply not E2EE (protocol 0), where plain frames are correct.
    while (Date.now() < deadline) {
      const dave = this.daveSessionState();
      if (dave) {
        // protocolVersion 0 = DAVE negotiated as off for this channel.
        if (dave.protocolVersion === 0 || dave.ready) {
          const waited = Date.now() - start;
          this.daveConfirmedOff = dave.protocolVersion === 0;
          if (waited > 500) console.log(`[voice] DAVE ready after ${waited}ms (protocol v${dave.protocolVersion})`);
          return true;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const pending = this.daveSessionState();
    // Never mark this channel "not encrypted" because the session is missing or
    // slow: only the server's own protocolVersion can say that. The output gate
    // keeps holding audio until the handshake completes, so this costs silence,
    // never static.
    console.warn(
      `[voice] DAVE session not ready after ${timeoutMs}ms (session=${
        pending ? `v${pending.protocolVersion} ready=${pending.ready}` : 'absent'
      }) — starting the track with the output gate closed`,
    );
    // The link itself is Ready, so audio can still flow: @discordjs/voice sends
    // passthrough frames until the session settles and encrypts from then on.
    // Returning false here made play() throw, which left the track queued with
    // no audio and no "playing" indicator — a slow MLS handshake must delay the
    // first frames, not cancel the song.
    return true;
  }

  /**
   * Read live DAVE readiness out of @discordjs/voice's networking state.
   * The wrapper exposes `protocolVersion`; the real encrypt/decrypt readiness
   * flag lives on the inner davey session (`session.ready`).
   *
   * `reinitializing`, `voicePrivacyCode` and `lastTransitionId` are included so
   * a stale-epoch desync — the one failure the send guard cannot see, because
   * `ready` stays true while the group key is out of date — is visible from
   * /health instead of only audible as static.
   */
  private daveSessionState(): {
    ready: boolean;
    protocolVersion: number;
    reinitializing: boolean;
    privacyCode: boolean;
    lastTransitionId: number | null;
    /** True once a committed MLS transition has sat un-executed too long. */
    staleTransition: boolean;
    /** Transitions committed but not yet executed (0 = group key is current). */
    pendingTransitions: number;
  } | null {
    // /health calls this for a guild session that may not be in a voice
    // channel at all, so `connection` can be null. Dereferencing it threw, and
    // the process-wide uncaughtException handler swallowed the throw *after*
    // the /health socket was opened — the endpoint then hung instead of
    // answering. No connection means no session; say so.
    if (!this.connection) return null;
    const link = this.connection as unknown as {
      state?: {
        networking?: {
          state?: {
            dave?: {
              protocolVersion?: number;
              ready?: boolean;
              reinitializing?: boolean;
              voicePrivacyCode?: string | null;
              lastTransitionId?: number;
              /** Wrapper only: commits received but not yet executed. */
              pendingTransitions?: { size?: number };
              session?: { ready?: boolean; protocolVersion?: number };
            };
          };
        };
      };
    };
    const dave = link.state?.networking?.state?.dave;
    if (!dave) return null;
    // A commit that never executes means the group moved on without this bot:
    // frames encrypted with the previous key decode as static. Track how long
    // the transition has been pending and flag it once it is stale.
    const pendingCount = Number(dave.pendingTransitions?.size ?? 0);
    let staleTransition = false;
    if (pendingCount > 0) {
      if (this.pendingTransitionSince == null) this.pendingTransitionSince = Date.now();
      staleTransition = Date.now() - this.pendingTransitionSince >= DAVE_STALE_TRANSITION_MS;
    } else {
      this.pendingTransitionSince = null;
    }
    return {
      protocolVersion: dave.protocolVersion ?? dave.session?.protocolVersion ?? 0,
      ready: dave.session?.ready === true || dave.ready === true,
      reinitializing: dave.reinitializing === true,
      privacyCode: typeof dave.voicePrivacyCode === 'string' && dave.voicePrivacyCode.length > 0,
      lastTransitionId: typeof dave.lastTransitionId === 'number' ? dave.lastTransitionId : null,
      staleTransition,
      pendingTransitions: pendingCount,
    };
  }

  /**
   * Live DAVE session snapshot for /health.
   *
   * `enabled` is whether this manager believes the link is E2EE; the rest is the
   * actual negotiated session. A `ready: true` with `reinitializing: true`, or a
   * `protocolVersion: 1` with `privacyCode: false`, is the shape of a desync
   * that still encrypts (and so still sounds like static) — the reason this is
   * exposed rather than inferred.
   */
  daveSessionStatus(): {
    enabled: boolean;
    protocolVersion: number | null;
    ready: boolean | null;
    reinitializing: boolean | null;
    privacyCode: boolean | null;
    lastTransitionId: number | null;
    pendingTransitions: number | null;
    staleTransition: boolean | null;
  } {
    const dave = this.daveSessionState();
    return {
      enabled: this.daveEncryption && !this.daveConfirmedOff,
      protocolVersion: dave?.protocolVersion ?? null,
      ready: dave?.ready ?? null,
      reinitializing: dave?.reinitializing ?? null,
      privacyCode: dave?.privacyCode ?? null,
      lastTransitionId: dave?.lastTransitionId ?? null,
      pendingTransitions: dave?.pendingTransitions ?? null,
      staleTransition: dave?.staleTransition ?? null,
    };
  }

  /**
   * Record voice-link lifecycle events for `/health`.
   *
   * `@discordjs/voice` hides the interesting part of a failed join: the voice
   * socket's close code (4017 E2EE required, 4006 bad session, 4014 kicked) is
   * turned into a silent Signalling→Connecting retry loop, so all the caller
   * ever sees is a timeout. Keeping the last few events (and the last close
   * code) makes the next incident readable from outside the host.
   */
  private noteVoiceEvent(event: string): void {
    this.voiceLog.push({ at: Date.now(), event });
    if (this.voiceLog.length > 24) this.voiceLog.shift();
  }

  /** Watch a freshly created connection's state and voice-socket close codes. */
  private watchVoiceLink(connection: VoiceConnection): void {
    connection.on('stateChange', (oldState, newState) => {
      if (oldState.status === newState.status) return;
      const close =
        newState.status === VoiceConnectionStatus.Disconnected &&
        'closeCode' in newState &&
        typeof newState.closeCode === 'number'
          ? ` (close ${newState.closeCode})`
          : '';
      this.noteVoiceEvent(`${oldState.status} -> ${newState.status}${close}`);
    });
    try {
      // The networking object is replaced on every re-signal, so this catches
      // the close codes of the initial attempt — which is the one that matters
      // for a policy rejection like 4017.
      const networking = (
        connection as unknown as { state?: { networking?: { on?: (e: string, f: (code: number) => void) => void } } }
      ).state?.networking;
      networking?.on?.('close', (code: number) => {
        this.lastVoiceCloseCode = code;
        const hint = code === 4017 ? ' E2EE/DAVE required' : code === 4006 ? ' session invalid' : '';
        this.noteVoiceEvent(`voice socket closed (${code}${hint})`);
      });
    } catch {
      /* internal shape changed — diagnostics are best-effort, never fatal */
    }
  }

  /** Voice-link diagnostics for /health: current state plus recent events. */
  voiceDiagnostics(): {
    status: string | null;
    networkingCode: number | null;
    lastCloseCode: number | null;
    log: { at: number; event: string }[];
  } {
    const connection = this.connection;
    const networking = (connection as unknown as { state?: { networking?: { state?: { code?: unknown } } } } | null)
      ?.state?.networking?.state;
    return {
      status: connection?.state.status ?? null,
      networkingCode: typeof networking?.code === 'number' ? networking.code : null,
      lastCloseCode: this.lastVoiceCloseCode,
      log: this.voiceLog.slice(-12),
    };
  }

  /** Mix a short sound effect (48 kHz stereo Int16 PCM) over the current audio. */
  queueSfxPcm(data: Buffer, opts?: { fadeOutMusic?: boolean }): void {
    if (!this.player || data.length === 0) return;
    const armFade = (): void => {
      if (!opts?.fadeOutMusic) return;
      this.sfxFadeHeld = false;
      this.sfxFadeOutFrames = Math.max(1, Math.floor(data.length / 4));
      this.sfxFadeOutDone = 0;
    };
    const streamFlowing = Boolean(
      this.stream &&
      !this.paused &&
      this.player.state.status === AudioPlayerStatus.Playing &&
      // A deck set owns the sink outright: its chunks only stop when the decks
      // are paused, and stealing the player in that moment drops the whole set.
      // The queued-music path can be between tracks, so it checks freshness.
      (this.expectingPcm || (this.lastChunkAt > 0 && Date.now() - this.lastChunkAt < 2500)),
    );
    if (streamFlowing) {
      this.sfxBuffer = this.sfxBuffer ? Buffer.concat([this.sfxBuffer, data]) : data;
      armFade();
      this.applyVolumeToResource();
      return;
    }
    if (
      this.stream &&
      !this.paused &&
      !this.stream.writableEnded &&
      this.player.state.status === AudioPlayerStatus.Playing
    ) {
      // A crossfade overlay must never be appended to the music stream as raw
      // PCM: that replaces the mix (no outgoing fade, no sample summing) and is
      // heard as a doubled/jumbled transition when the feed is momentarily dry.
      // Hold it in the mixer instead; the next real/cushion chunk mixes it.
      if (opts?.fadeOutMusic) {
        this.sfxBuffer = this.sfxBuffer ? Buffer.concat([this.sfxBuffer, data]) : data;
        armFade();
        this.applyVolumeToResource();
        return;
      }
      this.sfxBuffer = null;
      this.sfxFadeOutFrames = 0;
      this.sfxFadeOutDone = 0;
      this.sfxFadeHeld = false;
      this.stream.write(data);
      return;
    }
    // No music stream is actively flowing (idle, paused, or between tracks):
    // play the clip directly on the AudioPlayer so mic drops and SFX are heard.
    // Except when DAVE still cannot encrypt — a standalone resource bypasses the
    // mix-stream gate, and plaintext here is static to every listener. Hold the
    // clip instead; it is mixed into the next stream chunk.
    if (this.daveEncryption && !this.daveConfirmedOff) {
      const dave = this.daveSessionState();
      const ready = Boolean(dave && (dave.protocolVersion === 0 || dave.ready));
      if (!ready) {
        this.sfxBuffer = this.sfxBuffer ? Buffer.concat([this.sfxBuffer, data]) : data;
        armFade();
        console.warn('[voice] sound effect held back: DAVE is not ready (it would be static)');
        return;
      }
    }
    this.sfxBuffer = null;
    this.sfxFadeOutFrames = 0;
    this.sfxFadeOutDone = 0;
    this.sfxFadeHeld = false;
    const standalone = Readable.from(data);
    const res = this.makeResource(standalone);
    res.volume?.setVolume(this.volumePercent / 100);
    // Remember it: when this one-shot ends, the player must go back to the
    // music stream (see the Idle handler) instead of staying idle.
    this.standaloneSfxResource = res;
    this.clearIdleTimer();
    this.player.play(res);
  }

  /** Sum two Int16 PCM chunks sample-by-sample (clamped), consuming the SFX tail. */
  private mixSfx(chunk: Buffer): Buffer {
    const sfx = this.sfxBuffer;
    if (!sfx || sfx.length === 0) {
      this.sfxBuffer = null;
      if (this.sfxFadeHeld) return Buffer.alloc(chunk.length);
      this.sfxFadeOutFrames = 0;
      this.sfxFadeOutDone = 0;
      return chunk;
    }
    const out = Buffer.allocUnsafe(chunk.length);
    const mixSamples = Math.floor(Math.min(chunk.length, sfx.length) / 2);
    // Duck the music under the SFX/voice overlay while keeping the overlay at
    // full level (ducking resource.volume instead would quiet the voice too).
    const musicScale = this.isDucking() ? this.duckGain : 1;
    const fadeFrames = this.sfxFadeOutFrames;
    for (let i = 0; i < mixSamples; i++) {
      let scale = musicScale;
      if (fadeFrames > 0) {
        // Equal-power complementary ramp: the incoming overlay rises while
        // the outgoing track falls to silence by the last overlay frame.
        const frame = this.sfxFadeOutDone + (i >> 1);
        const t = fadeFrames > 1 ? Math.min(1, frame / (fadeFrames - 1)) : 1;
        scale *= Math.cos((t * Math.PI) / 2);
      }
      const a = Math.round(chunk.readInt16LE(i * 2) * scale);
      const b = sfx.readInt16LE(i * 2);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, a + b)), i * 2);
    }
    if (fadeFrames > 0) this.sfxFadeOutDone += Math.floor(mixSamples / 2);
    if (mixSamples * 2 < chunk.length) {
      if (fadeFrames > 0) {
        // The fade reached zero at the overlay end: keep the rest of this
        // chunk silent too instead of leaking outgoing music back at full gain.
        out.fill(0, mixSamples * 2, chunk.length - (chunk.length % 2));
      } else if (musicScale < 1) {
        const totalSamples = Math.floor(chunk.length / 2);
        for (let i = mixSamples; i < totalSamples; i++) {
          out.writeInt16LE(Math.round(chunk.readInt16LE(i * 2) * musicScale), i * 2);
        }
      } else {
        chunk.copy(out, mixSamples * 2, mixSamples * 2);
      }
    }
    // allocUnsafe leaves any byte the loops above did not touch as garbage; an
    // odd trailing byte shipped to the encoder is an audible click. Copy it
    // (or zero it when the fade is holding silence).
    if (chunk.length % 2 !== 0) out[chunk.length - 1] = fadeFrames > 0 ? 0 : chunk[chunk.length - 1];
    this.sfxBuffer = sfx.length > mixSamples * 2 ? sfx.subarray(mixSamples * 2) : null;
    if (!this.sfxBuffer) {
      if (fadeFrames > 0) this.sfxFadeHeld = true;
      this.sfxFadeOutFrames = 0;
      this.sfxFadeOutDone = 0;
      this.applyVolumeToResource();
    }
    return out;
  }

  /** The audio pipeline: holds PCM until DAVE can encrypt it, mixes sound effects
   *  in, then taps the analyzer, then feeds the player. */
  private makeMixStream(): Transform {
    let gateTimer: NodeJS.Timeout | null = null;

    const finish = (chunk: Buffer): Buffer => {
      // A broadband-noise slice is decode garbage from a failed source (a
      // stalled Spotify feed, a torn-down ffmpeg), never music — left alone it
      // reached listeners as harsh static until the watchdog recovered. Gate
      // bad slices to silence of the same length (per-slice, so a mixed chunk
      // keeps its music); the monitor still counts the bad slices, so stall
      // recovery fires exactly as before.
      // Mix the overlay (crossfade blend head, sound effects) BEFORE the
      // integrity monitor so what gets checked is what listeners hear. The
      // monitor used to run on the music chunk alone, which let a bad overlay
      // through untouched.
      const mixed = this.mixSfx(chunk);
      const out = this.audioHealth?.feedToBuffer(mixed) ?? mixed;
      this.pcmTap?.(out);
      this.spectrumTap?.(out);
      this.featureTap?.(out);
      return out;
    };

    // The only way audio reaches the encoder. While DAVE cannot encrypt it,
    // substitute silence of the same length (the send-time guard also blocks
    // packets leaving) and never buffer audio. Buffering starved the AudioPlayer
    // to Idle in ~100 ms — none of the held chunks reached the encoder — and then
    // dumped up to 8 s of stale PCM when the handshake settled, heard as a jump
    // or overlap at a crossfade.
    const gate = new DaveOutputGate({
      live: true,
      encryptionOn: () => this.daveEncryption && !this.daveConfirmedOff,
      session: () => this.daveSessionState(),
      onOpen: (waitedMs) => {
        this.daveGateTelemetry.opens++;
        this.daveGateTelemetry.maxWaitMs = Math.max(this.daveGateTelemetry.maxWaitMs, waitedMs);
        if (waitedMs > 750) console.log(`[voice] DAVE gate opened after ${waitedMs}ms`);
      },
      onOverflow: () => {
        this.daveGateTelemetry.overflows++;
        this.daveGateTelemetry.lastOverflowAt = Date.now();
        console.warn(
          `[voice] DAVE still not ready after ${Math.round(gate.stats().waitedMs / 1000) || `>${Math.round(DAVE_HOLD_MAX_MS / 1000)}`}s — keeping silence and asking for a fresh voice session`,
        );
        // Asking the voice server for a fresh session restarts a stuck handshake
        // (recoverDaveHandshake enforces the 5-minute cooldown).
        this.recoverDaveHandshake();
      },
    });

    const clearGateTimer = (): void => {
      if (gateTimer) clearTimeout(gateTimer);
      gateTimer = null;
    };

    const emit = (chunks: Buffer[]): void => {
      for (const buf of chunks) {
        if (stream.destroyed) return;
        stream.push(finish(buf));
      }
    };

    /** Poll while holding for the 3s log and the handshake-recovery timeout. */
    let holdSince = 0;
    let holdLogged = false;
    const armGate = (): void => {
      if (gateTimer || stream.destroyed) return;
      gateTimer = setTimeout(() => {
        gateTimer = null;
        if (stream.destroyed) return;
        // A hold that lasts seconds is invisible from outside otherwise: the
        // room is silent while every counter says playing. Name the DAVE state
        // once per hold so the next incident says WHY it waited.
        if (holdSince > 0 && !holdLogged && Date.now() - holdSince > 3000) {
          holdLogged = true;
          const d = this.daveSessionState();
          console.warn(
            `[voice] DAVE still not ready after 3s — holding audio (session=${
              d ? `v${d.protocolVersion} ready=${d.ready} pending=${d.pendingTransitions}` : 'absent'
            })`,
          );
        }
        gate.drain();
        this.daveHolding = gate.holding;
        if (!gate.holding) {
          holdSince = 0;
          holdLogged = false;
        }
        if (gate.holding) armGate();
      }, 100);
      gateTimer.unref?.();
    };

    const stream: Transform = new Transform({
      highWaterMark: VoiceManager.STREAM_HIGH_WATER_MARK,
      transform: (chunk, _enc, cb) => {
        if (stream.writableEnded || stream.destroyed) {
          // The stream is gone; releasing the callback lets the pipe drain
          // instead of wedging an upstream write forever.
          cb();
          return;
        }
        const pcm = gate.pushLive(chunk as Buffer);
        this.daveHolding = gate.holding;
        if (gate.holding) {
          if (holdSince === 0) holdSince = Date.now();
          armGate();
        } else {
          clearGateTimer();
          holdSince = 0;
          holdLogged = false;
        }
        emit([pcm]);
        cb();
      },
    });
    stream.on('close', clearGateTimer);

    stream.on('drain', () => {
      this.onStreamDrain?.();
    });
    // A late chunk from a killed ffmpeg can still race a just-ended stream.
    // Swallow it instead of letting an unhandled 'error' take the process down.
    // ERR_STREAM_WRITE_AFTER_END and ERR_STREAM_PREMATURE_CLOSE are the normal
    // signature of a skip/stop tearing the pipe down — expected, not noise.
    stream.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      const msg = err instanceof Error ? err.message : String(err);
      if (
        code.startsWith('ERR_STREAM_WRITE_AFTER_END') ||
        code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        /premature close|write after end/i.test(msg)
      )
        return;
      if (err) console.warn(`[voice] mix stream error: ${msg}`);
    });
    return stream;
  }

  /**
   * Stream a URL (yt-dlp direct link) into the VC via ffmpeg → 48 kHz stereo PCM.
   *
   * For http(s) URLs the media is downloaded by Node itself and piped into
   * ffmpeg's stdin: googlevideo 403s ffmpeg's own HTTPS client (TLS
   * fingerprinting) and rejects requests without a `Range` header — Node's
   * fetch with `Range: bytes=0-` satisfies both. ffmpeg never touches the
   * network for streamed URLs.
   *
   * googlevideo intermittently answers 403 for signed stream URLs (YouTube's
   * anti-scraping throttle). When `refreshUrl` is provided the stream is
   * transparently re-resolved and retried a bounded number of times, so a
   * flaky 403 doesn't kill the track.
   */
  async playFfmpegUrl(
    url: string,
    opts: {
      seekMs?: number;
      volume?: number;
      onEnd?: () => void;
      retries?: number;
      refreshUrl?: () => Promise<string>;
      /** Track length, used to schedule the tail fade-out. */
      durationMs?: number;
    } = {},
  ): Promise<void> {
    if (!this.player) {
      console.warn('[voice] not in a voice channel — cannot stream');
      return Promise.resolve();
    }
    this.clearIdleTimer();
    this.stopStream();
    const token = this.streamToken;
    const startedAt = Date.now();
    // Consume a one-shot start offset (a crossfade hands off partway into the
    // incoming track). Explicit opts.seekMs (resume) always wins.
    const requestedSeekMs = opts.seekMs ?? this.streamOffsetMs;
    this.streamOffsetMs = 0;
    console.log(
      `[voice] stream start ${requestedSeekMs > 0 ? `(seek ${requestedSeekMs}ms) ` : ''}retries=${opts.retries ?? 0} refresh=${opts.refreshUrl ? 'yes' : 'no'} · ${String(url).slice(0, 96).replace(/\s+/g, ' ')}`,
    );
    const isHttp = /^https?:\/\//i.test(url);
    // Set when this attempt was refused before a single byte arrived. A 403 at
    // byte 0 means YouTube will not serve this session's audio at all (stale
    // cookies / missing PO token) — very different from a signed URL expiring
    // mid-track, and it must not be retried into oblivion or skipped silently.
    const refusal = { detail: '' };
    // HLS playlists (SoundCloud serves .m3u8) must be demuxed by ffmpeg itself —
    // piping the playlist bytes into stdin produces noise, not audio.
    const isHls = isHttp && /\.m3u8(\?|$)/i.test(url);
    // googlevideo stream URLs are IP-bound to the IP that resolved them, so
    // when YouTube traffic is proxied, ffmpeg must fetch through that same
    // proxy (node's fetch can't honor http_proxy). For those URLs ffmpeg
    // reads the URL directly — the env below carries the proxy.
    const useYtProxy = !!config.youtubeProxy && /googlevideo\.com\//.test(url);
    // Suno's CDN blocks datacenter IPs too — when a Suno proxy is configured,
    // ffmpeg fetches the cdn1.suno.ai URL through it.
    const useSunoProxy = !!config.sunoProxy && /cdn1\.suno\.ai\//.test(url);
    // Suno's real media is a public CloudFront m4a: let ffmpeg fetch it directly
    // (piping MP4 through stdin can fail when the moov atom isn't at the front).
    const isSunoMedia = /(^|[./])cloudfront\.net\//.test(url) && /\/clip\//.test(url);
    // googlevideo stream URLs are IP-bound to the IP that resolved them. ffmpeg
    // fetching them through http_proxy frequently lands on a DIFFERENT exit than
    // the resolver did (the provider hands out dual-stack exits per client), so
    // the stream 403s. Node's fetch through a pooled ProxyAgent has matched the
    // resolver's exit consistently, so googlevideo now goes through it — same
    // proxy, same timeouts, one code path.
    const fetchSelf = isHttp && !isHls && !useSunoProxy && !isSunoMedia;
    // stdin is not seekable. A seeked HTTP source used to decode/discard from
    // byte 0, which for a long set meant downloading the whole track from the
    // start and going silent for minutes. Expose it through a loopback range
    // server instead so ffmpeg can seek with Range requests while Node still
    // does the upstream fetch/route matching.
    const seekViaProxy = fetchSelf && requestedSeekMs > 0;
    let rangeProxy: MediaRangeProxy | null = null;
    const closeRangeProxy = (): void => {
      if (!rangeProxy) return;
      rangeProxy.close();
      if (this.rangeProxy === rangeProxy) this.rangeProxy = null;
    };
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (seekViaProxy) {
      try {
        rangeProxy = await startMediaRangeProxy({
          fetchRange: (range, signal) =>
            this.mediaFetch(url, {
              headers: { 'User-Agent': STREAM_USER_AGENT, Range: range },
              signal,
            }),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[voice] could not start range proxy: ${msg}`);
        if (token === this.streamToken) opts.onEnd?.();
        return;
      }
      // A newer play() may have superseded this one while the proxy was binding.
      if (token !== this.streamToken) {
        rangeProxy.close();
        return;
      }
      this.rangeProxy = rangeProxy;
      args.push('-ss', String(requestedSeekMs / 1000));
      args.push('-rw_timeout', String(MEDIA_IO_TIMEOUT_US));
      args.push('-i', rangeProxy.url);
    } else if (fetchSelf) {
      args.push('-i', 'pipe:0');
    } else {
      if (requestedSeekMs) args.push('-ss', String(requestedSeekMs / 1000));
      // A connection that opens but never delivers used to hang the track start
      // indefinitely — which looks exactly like "the bot didn't respond".
      // rw_timeout makes ffmpeg give up on stalled I/O so the refresh/resume
      // path can take over instead.
      if (isHttp) args.push('-rw_timeout', String(MEDIA_IO_TIMEOUT_US));
      args.push('-i', url);
    }
    args.push('-vn', '-ac', '2', '-ar', '48000');
    // Normalization stage (config.audioNormFilter). Default is a transparent peak
    // limiter; override with AUDIO_NORM_FILTER (e.g. a loudnorm) if you want
    // cross-source loudness matching at the cost of some gain-riding.
    const filters = [config.audioNormFilter, 'afade=t=in:st=0:d=0.4'];
    // Tail fade so a track eases out instead of cutting off. Sits downstream of
    // the normalize stage; skipped for very short tracks, resumes near the end, or when off.
    //
    // A scheduled crossfade already fades this track out — its own equal-power
    // ramp, summed over the outgoing audio AFTER this filter chain. Baking an
    // afade-out here as well stacks the two, so the sum loses the outgoing half
    // and the handoff dips or cuts out early. tailFadeSeconds() encodes that
    // decision (and the staleness guard) so it is unit-tested, not re-derived here.
    const remainMs = opts.durationMs && opts.durationMs > 0 ? opts.durationMs - requestedSeekMs : 0;
    const fade = tailFadeSeconds(this.fadeOutSec, remainMs, this.suppressFadeIfRemainingMs);
    this.suppressFadeIfRemainingMs = 0;
    if (fade > 0 && opts.durationMs && opts.durationMs > 0) {
      const remainSec = (opts.durationMs - requestedSeekMs) / 1000;
      if (remainSec > fade + 0.5) {
        filters.push(`afade=t=out:st=${(remainSec - fade).toFixed(3)}:d=${fade}`);
      }
    }
    if (this.audioFx) filters.push(this.audioFx);
    args.push('-af', filters.join(','));
    args.push('-f', 's16le', 'pipe:1');

    // Strip ambient proxy vars (Windows system proxies break yt-dlp/ffmpeg),
    // then re-add ours for proxied YouTube fetches — ffmpeg's http protocol
    // reads the lowercase `http_proxy` env and CONNECT-tunnels https.
    const ffEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().endsWith('_proxy')));
    if (useYtProxy) ffEnv.http_proxy = config.youtubeProxy;
    else if (useSunoProxy) ffEnv.http_proxy = config.sunoProxy;
    let proc: ChildProcess;
    try {
      proc = await spawnFfmpeg(args, { windowsHide: true, env: ffEnv });
    } catch (err) {
      // The live pool can still be exhausted (many guilds streaming, or a wedged
      // child the watchdog has not reaped yet). Never let that surface as an
      // unhandled rejection: say why and let playback advance.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[voice] could not start stream: ${msg}`);
      closeRangeProxy();
      opts.onEnd?.();
      return;
    }
    if (token !== this.streamToken) {
      closeRangeProxy();
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      return;
    }
    this.ffmpeg = proc;
    this.lastStreamChunkAt = Date.now();
    this.streamStartTime = Date.now();
    this.pausedPositionMs = requestedSeekMs;
    const stream = this.makeMixStream();
    this.stream = stream;
    let firstPcmAt = 0;
    let lastPcmAt = 0;
    proc.stdout?.on('data', (d) => {
      const now = Date.now();
      if (!firstPcmAt) firstPcmAt = now;
      lastPcmAt = now;
      this.lastStreamChunkAt = now;
      this.chunksSinceLog++;
      this.bytesSinceLog += d.length;
    });
    // Surface ffmpeg's own errors (connection refused, 403, bad URL, …) — they
    // were previously swallowed and every stream looked like a generic "cut short".
    proc.stderr?.on('data', (d) => {
      const line = d.toString().trim();
      if (!line) return;
      console.warn(`[voice] ffmpeg: ${line.slice(0, 800)}`);
      // Detect critical errors and trigger retry/refresh if applicable.
      const l = line.toLowerCase();
      if (
        (l.includes('403') ||
          l.includes('429') ||
          l.includes('connection refused') ||
          l.includes('connection reset') ||
          l.includes('http error')) &&
        token === this.streamToken
      ) {
        console.warn('[voice] critical ffmpeg error detected — will attempt stream refresh on exit');
        proc.emit('ffmpeg-critical-error');
      }
    });
    proc.stdout?.pipe(stream);
    if (fetchSelf && !seekViaProxy) this.fetchIntoStdin(url, proc, token, refusal);
    const resource = this.makeResource(stream);
    this.resource = resource;
    if (opts.volume !== undefined) this.volumePercent = opts.volume;
    this.applyVolumeToResource();
    this.player.play(resource);
    this.paused = false;
    proc.on('exit', (code, signal) => {
      closeRangeProxy();
      if (token !== this.streamToken) {
        console.warn(`[voice] stale ffmpeg exit ignored (code ${code}${signal ? ` ${signal}` : ''})`);
        return;
      }
      if (code !== 0) {
        console.warn(`[voice] ffmpeg exited with code ${code}${signal ? ` (${signal})` : ''} — stream cut short`);
        const ranForMs = Date.now() - startedAt;
        // Resume from the audio that actually reached the player, not wall-clock
        // time: a failed resume that produced no PCM must not advance the seek
        // past the point where the track was still playing.
        const playedMs = firstPcmAt > 0 && lastPcmAt >= firstPcmAt ? lastPcmAt - firstPcmAt : 0;
        const retryBudget = opts.retries ?? 0;
        const sustainedPlayback = playedMs >= STREAM_RETRY_RESET_AUDIO_MS;
        const attemptsLeft = sustainedPlayback ? retryBudget : retryBudget - 1;
        const refusedAtStart = refusal.detail !== '';
        if (opts.refreshUrl && attemptsLeft >= 0) {
          // A signed YouTube URL can fail after minutes of otherwise healthy
          // playback. Refresh it and resume near the last known position rather
          // than treating a mid-track failure as a natural end and skipping.
          //
          // A byte-0 refusal is the other case: the URL was just minted and the
          // CDN still said no, so re-resolving four times (what this used to do)
          // only hammers yt-dlp and ends in a silent skip. Try exactly ONE fresh
          // URL in case the signed URL was already stale, then report it.
          const resumeMs = refusedAtStart ? 0 : requestedSeekMs + Math.max(0, playedMs - 250);
          const nextRetries = refusedAtStart ? 0 : attemptsLeft;
          console.warn(
            refusedAtStart
              ? `[voice] stream refused at byte 0 (${refusal.detail}) — refreshing the URL once before giving up`
              : `[voice] stream failed after ${ranForMs}ms (${playedMs}ms audio) — refreshing URL and resuming at ${Math.round(resumeMs)}ms (${attemptsLeft} retries left)`,
          );
          this.ffmpeg = null;
          const rt = setTimeout(() => {
            // The 1.5s delay is long enough for a skip or /stop to land. Without
            // this check the stale continuation re-entered playFfmpegUrl, whose
            // first act is stopStream() — tearing down the track the user just
            // started and replacing it with the abandoned one.
            if (token !== this.streamToken) return;
            opts.refreshUrl!()
              .then((newUrl) => {
                // Re-resolving takes seconds; a newer play() supersedes this one.
                if (token !== this.streamToken) return;
                this.playFfmpegUrl(newUrl, { ...opts, seekMs: resumeMs, retries: nextRetries });
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                console.warn(`[voice] could not refresh stream URL: ${msg}`);
                if (token !== this.streamToken) return;
                this.ffmpeg = null;
                if (refusedAtStart) this.reportStreamRefusal(refusal.detail);
                else this.reportStreamRefusal(`could not refresh the stream: ${msg}`);
                if (opts.onEnd) opts.onEnd();
              });
          }, 1500);
          rt.unref?.();
          return;
        }
        if (refusedAtStart) this.reportStreamRefusal(refusal.detail);
        // Retries are exhausted (or there was no refresh URL). A stream that
        // died after audio started is just as silent to a Discord user as a
        // byte-0 refusal, so report it through the same throttled notice.
        else {
          this.reportStreamRefusal(
            `stream stopped after ${Math.round(ranForMs / 1000)}s (ffmpeg exit ${code}${signal ? `, ${signal}` : ''})`,
          );
        }
      }
      this.ffmpeg = null;
      closeRangeProxy();
      if (opts.onEnd) opts.onEnd();
    });
    proc.on('error', (err) => {
      console.warn(`[voice] ffmpeg failed to start: ${err.message}`);
      closeRangeProxy();
      if (token !== this.streamToken) return;
      if (this.ffmpeg !== proc) return; // already replaced
      this.ffmpeg = null;
      if (opts.onEnd) opts.onEnd();
    });
    // If stderr detected a critical error, attempt refresh immediately on exit
    // rather than waiting for the exit handler to decide.
    proc.on('ffmpeg-critical-error', () => {
      if (token !== this.streamToken) return;
      if (this.ffmpeg !== proc) return;
      if (opts.refreshUrl && (opts.retries ?? 0) > 0) {
        proc.kill('SIGTERM'); // will trigger exit handler with retry logic
      }
    });
  }

  /**
   * Download `url` in Node and pipe it into ffmpeg's stdin. googlevideo
   * currently rejects requests whose `Range` header is missing, open-ended
   * (`bytes=0-`), or larger than ~256 KiB, so the file is fetched as a
   * series of bounded 256 KiB chunks. `Readable.from` + `pipe` apply
   * backpressure so only a couple of chunks buffer ahead of ffmpeg's
   * (realtime-paced) consumption. The download aborts as soon as ffmpeg
   * exits; download failures close stdin, which makes ffmpeg exit and
   * triggers the caller's refreshUrl retry path.
   */
  /** Tell playback a stream was refused at byte 0. Listener errors must never
   *  break the ffmpeg exit path. */
  private reportStreamRefusal(detail: string): void {
    if (!this.onStreamRefused) return;
    try {
      this.onStreamRefused(detail);
    } catch {
      /* ignore */
    }
  }

  private fetchIntoStdin(url: string, proc: ChildProcess, token: number, refusal?: { detail: string }): void {
    const CHUNK_BYTES = 256 * 1024;
    const abort = new AbortController();
    proc.on('exit', () => abort.abort());
    // EPIPE is expected when ffmpeg is killed mid-download (skip/stop).
    proc.stdin?.on('error', () => {});
    // `this` is not bound inside the generator below.
    const self = this;

    async function* chunks(): AsyncGenerator<Buffer> {
      let offset = 0;
      for (;;) {
        const range = `bytes=${offset}-${offset + CHUNK_BYTES - 1}`;
        // Retry a transient stall of the SAME range before failing the stream. A
        // single stalled 256 KiB request (a proxy hiccup) used to abort the whole
        // track and trigger a URL refresh — which can itself hit YouTube's
        // anti-bot wall, audible as the song cutting out mid-way. Re-requesting
        // the same bytes is far cheaper and usually succeeds.
        let chunk: Buffer | null = null;
        let total = NaN;
        let done = false;
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (abort.signal.aborted) throw lastErr ?? new Error('aborted');
          try {
            const res = await self.mediaFetch(url, {
              headers: { 'User-Agent': STREAM_USER_AGENT, Range: range },
              signal: abort.signal,
            });
            if (res.status === 416) {
              done = true; // requested past EOF — track fully fetched
              break;
            }
            if (res.status === 401 || res.status === 403) {
              if (offset === 0) {
                // A refusal on the very first byte is an authorization answer,
                // not a hiccup: asking the same URL again cannot change it, and
                // the caller needs to know so it can report the real reason.
                if (refusal) refusal.detail = `HTTP ${res.status}`;
                throw new Error(`HTTP ${res.status} at byte 0`);
              }
            }
            if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
            chunk = Buffer.from(await res.arrayBuffer());
            const contentRange = res.headers.get('content-range'); // "bytes start-end/total"
            total = contentRange ? Number(contentRange.split('/')[1]) : NaN;
            break;
          } catch (err) {
            lastErr = err;
            if (abort.signal.aborted) throw err;
            // A byte-0 refusal is terminal for this URL — stop retrying it.
            if (refusal?.detail) throw err;
            if (attempt < 2) {
              console.warn(
                `[voice] chunk ${range} failed (${err instanceof Error ? err.message : err}) — retrying ${attempt + 1}/2`,
              );
              await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            }
          }
        }
        if (done) return;
        if (!chunk) throw lastErr ?? new Error('chunk fetch failed');
        if (chunk.length === 0) return;
        offset += chunk.length;
        yield chunk;
        if (Number.isFinite(total) ? offset >= total : chunk.length < CHUNK_BYTES) return;
      }
    }

    const source = Readable.from(chunks(), { highWaterMark: 2 });
    source.on('error', (err) => {
      if (token !== this.streamToken) return;
      console.warn(`[voice] stream download failed: ${err instanceof Error ? err.message : err}`);
      source.destroy();
      // EOF can make ffmpeg exit with code 0, which looks like a natural track
      // end and skips the song. Kill it as a failed stream so playFfmpegUrl's
      // refresh/resume path gets a chance to recover instead.
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    });
    source.pipe(proc.stdin!);
  }

  /**
   * Decode the first `ms` of a stream/file to 48 kHz stereo PCM — used to
   * pre-render the incoming track's head for a crossfade. Node-fetches http
   * sources (avoids the googlevideo TLS-fingerprint 403 the normal path dodges);
   * returns null for HLS playlists or on any failure so callers fall back.
   */
  async decodeHeadPcm(url: string, ms: number, tempo = 1): Promise<Buffer | null> {
    const seconds = Math.max(0.5, ms / 1000);
    const maxBytes = Math.ceil(seconds * 48000) * 4;
    const isHttp = /^https?:\/\//i.test(url);
    const isHls = isHttp && /\.m3u8(\?|$)/i.test(url);
    const args = ['-hide_banner', '-loglevel', 'error'];
    // HLS playlists (SoundCloud streams) must be opened by ffmpeg's HLS demuxer
    // directly, not piped raw playlist text into ffmpeg's stdin.
    if (isHttp && !isHls) args.push('-i', 'pipe:0', '-t', String(seconds));
    else args.push('-t', String(seconds), '-i', url);
    args.push('-vn', '-ac', '2', '-ar', '48000');
    // Time-stretch so the incoming head matches the outgoing tempo (-t caps the
    // stretched output, so native input consumed = seconds * tempo).
    if (Math.abs(tempo - 1) > 0.01) args.push('-af', `atempo=${tempo.toFixed(3)}`);
    args.push('-f', 's16le', 'pipe:1');
    return await new Promise<Buffer | null>(async (resolve) => {
      let settled = false;
      const out: Buffer[] = [];
      let size = 0;
      let proc: ChildProcess;
      try {
        proc = await spawnFfmpeg(args, { windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
      const finish = (buf: Buffer | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        resolve(buf);
      };
      const timer = setTimeout(() => finish(null), Math.min(10_000, 3000 + seconds * 1000));
      timer.unref?.();
      proc.stdout?.on('data', (d: Buffer) => {
        if (size >= maxBytes) return;
        out.push(d);
        size += d.length;
        if (size >= maxBytes) finish(Buffer.concat(out).subarray(0, maxBytes));
      });
      proc.stderr?.on('data', () => {});
      proc.on('error', () => finish(null));
      proc.on('exit', () => finish(out.length ? Buffer.concat(out).subarray(0, maxBytes) : null));
      if (isHttp && !isHls) {
        void this.fetchHeadIntoStdin(url, proc, Math.max(maxBytes * 6, 1_500_000));
      } else {
        try {
          proc.stdin?.end();
        } catch {
          /* ignore */
        }
      }
    });
  }

  /** Cached undici ProxyAgents, keyed by proxy URL. */
  private proxyAgents = new Map<string, unknown>();
  /** Cached egress IP per route+family (key `${proxy}|${family}`, '' = direct),
   *  so a googlevideo URL can be matched to the route that actually minted it.
   *  Probes carry a short TTL: rotating exits (WARP) change egress IP, and a
   *  probe older than the URL's minting matched nothing (every head fetch 403'd
   *  until the caller gave up). */
  private routeIps = new Map<string, { at: number; promise: Promise<string> }>();
  private static readonly ROUTE_IP_TTL_MS = 5 * 60_000;

  /** fetch() through one specific proxy, reusing a cached ProxyAgent per route. */
  private async fetchViaProxy(url: string, proxy: string, init: RequestInit): Promise<Response> {
    let agent = this.proxyAgents.get(proxy);
    if (!agent) {
      const { ProxyAgent } = await import('undici');
      agent = new ProxyAgent(proxy);
      this.proxyAgents.set(proxy, agent);
    }
    const { fetch: uFetch } = await import('undici');
    return (await uFetch(url, { ...init, dispatcher: agent } as never)) as unknown as Response;
  }

  /** A route's egress IP ('' = direct) for one address family, probed once and
   *  cached per route+family. Both families are checked because the minting hop
   *  records ITS egress in the URL: a WARP proxy egresses over IPv6 even when
   *  yt-dlp resolved with --force-ipv4, so a WARP-minted URL carries an IPv6
   *  `ip=` that a v4-only probe would never match. */
  private routeIp(proxy: string, family: 4 | 6): Promise<string> {
    const key = `${proxy}|${family}`;
    const cached = this.routeIps.get(key);
    if (cached && Date.now() - cached.at < VoiceManager.ROUTE_IP_TTL_MS) return cached.promise;
    const pending = (async () => {
      try {
        const probeUrl = family === 6 ? 'https://api64.ipify.org' : 'https://api.ipify.org';
        const res = proxy
          ? await this.fetchViaProxy(probeUrl, proxy, {
              signal: AbortSignal.timeout(6000),
            })
          : await fetch(probeUrl, { signal: AbortSignal.timeout(6000) });
        return res.ok ? (await res.text()).trim() : '';
      } catch {
        return '';
      }
    })();
    this.routeIps.set(key, { at: Date.now(), promise: pending });
    return pending;
  }

  /**
   * fetch() for media hosts, routed through the hop that can actually serve the
   * URL, and always bounded by a stall timeout.
   *
   * googlevideo binds a stream to the IP that minted it and records that IP in
   * the URL. Fetching from any other exit returns 403 with zero bytes — so the
   * route is chosen by matching the URL's `ip=` against each configured route's
   * egress (both address families), NOT by assuming a particular hop minted it.
   * The trial order mirrors the resolver's: direct, then the configured hops.
   */
  private async mediaFetch(url: string, init: RequestInit): Promise<Response> {
    const outer = init.signal as AbortSignal | null | undefined;
    const requestInit = (): RequestInit & { dispatcher?: unknown } => {
      // Fresh ceiling per attempt: a stalled socket aborts instead of hanging,
      // and the caller's own signal (ffmpeg exited, track skipped) still wins.
      const stall = AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS);
      const signal = outer ? AbortSignal.any([outer, stall]) : stall;
      return { ...init, signal };
    };

    if (!/googlevideo\.com\//.test(url)) return safeFetch(url, requestInit());

    // Address families differ: the `ip=` param can be URL-encoded IPv6.
    const mintedIp = decodeURIComponent(/[?&]ip=([^&]+)/.exec(url)?.[1] ?? '');
    const family: 4 | 6 = mintedIp.includes(':') ? 6 : 4;
    const hops = youtubeProxyHops();
    let matched: string | null = null;
    if (mintedIp) {
      for (const candidate of [...hops, '']) {
        const ip = await this.routeIp(candidate, family);
        if (ip && ip === mintedIp) {
          matched = candidate;
          break;
        }
      }
      if (matched === null) {
        // No cached probe matched: a rotating exit can mint URLs with an IP
        // newer than the cached probe. Drop the cache and re-probe once before
        // giving up on an exact match.
        this.routeIps.clear();
        for (const candidate of [...hops, '']) {
          const ip = await this.routeIp(candidate, family);
          if (ip && ip === mintedIp) {
            matched = candidate;
            break;
          }
        }
      }
    }

    // Bounded pass over every route: matched route first, then all hops, then
    // direct. googlevideo answers a wrong-exit fetch with a redirect that
    // Node's fetch can turn into a generic "fetch failed", and a rotating
    // residential exit does not always answer the egress probe with the same
    // IP it minted the URL with. Stopping after the first failed route left
    // every fallback-minted YouTube track unplayable; trying the others finds
    // the exit that actually owns the signed URL.
    const candidates: string[] = [];
    const addCandidate = (candidate: string): void => {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    };
    if (matched !== null) addCandidate(matched);
    for (const hop of hops) addCandidate(hop);
    addCandidate('');

    let lastRes: Response | null = null;
    let lastErr: unknown = null;
    for (const route of candidates) {
      if (outer?.aborted) break;
      try {
        const opts = requestInit();
        const res = route ? await this.fetchViaProxy(url, route, opts) : await fetch(url, opts);
        // 200/206 is audio; 416 means the requested range is past EOF.
        if (res.ok || res.status === 416) {
          if (matched !== null && route !== matched) {
            console.warn(
              `[voice] media fetch: matched route failed — served ${route || 'direct'} instead of ${matched || 'direct'}`,
            );
          }
          return res;
        }
        lastRes = res;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastRes) return lastRes;
    const detail = lastErr instanceof Error ? lastErr.message : lastErr;
    throw new Error(`proxied media fetch failed (${detail ?? 'all routes failed'})`);
  }

  private async fetchHeadIntoStdin(url: string, proc: ChildProcess, maxSourceBytes: number): Promise<void> {
    const abort = new AbortController();
    proc.on('exit', () => abort.abort());
    proc.stdin?.on('error', () => {});
    const CHUNK = 256 * 1024;
    try {
      let offset = 0;
      while (offset < maxSourceBytes) {
        const res = await this.mediaFetch(url, {
          headers: { 'User-Agent': STREAM_USER_AGENT, Range: `bytes=${offset}-${offset + CHUNK - 1}` },
          signal: abort.signal,
        });
        if (res.status === 416) break;
        if (res.status !== 206 && res.status !== 200) {
          console.warn(`[voice] crossfade head fetch: HTTP ${res.status} for ${url.slice(0, 60)}… — blend skipped`);
          break;
        }
        const chunk = Buffer.from(await res.arrayBuffer());
        if (!chunk.length) break;
        offset += chunk.length;
        const stdin = proc.stdin;
        if (!stdin || stdin.destroyed) break;
        if (!stdin.write(chunk)) await new Promise<void>((r) => stdin.once('drain', () => r()));
        if (chunk.length < CHUNK) break;
      }
    } catch {
      /* aborted or network error — ffmpeg flushes whatever it got */
    }
    try {
      proc.stdin?.end();
    } catch {
      /* ignore */
    }
  }

  /** Set the loudness of the active server-side stream (0–100). */
  setVolume(volumePercent: number): void {
    const v = Math.max(0, Math.min(100, volumePercent));
    this.volumePercent = v;
    this.applyVolumeToResource();
  }

  /**
   * Sequential fade-out of the active resource's volume to zero over `ms`.
   * Used when a true overlap crossfade can't run (the incoming track has no
   * decodable blend URL — Spotify→Spotify via librespot plays one track at a
   * time, so there's no second stream to mix in). The next track fades in when
   * play() starts its own resource. Cancelled by any later setVolume/apply.
   *
   * `onDone` fires when the ramp reaches zero. The Spotify handoff uses it to
   * start the next track the moment the tail is inaudible instead of waiting
   * for the end timer.
   */
  fadeOutResource(ms: number, onDone?: () => void): void {
    if (this.fadeInTimer) {
      clearTimeout(this.fadeInTimer);
      this.fadeInTimer = null;
    }
    if (this.fadeOutTimer) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    const resource = this.resource;
    const vol = resource?.volume;
    if (!resource || !vol) {
      onDone?.();
      return;
    }
    const startVol = this.effectiveVolumePercent() / 100;
    if (startVol <= 0) {
      onDone?.();
      return;
    }
    const steps = Math.max(8, Math.min(60, Math.round(ms / 50)));
    const interval = ms / steps;
    let i = 0;
    const tick = (): void => {
      i++;
      // Equal-power fade-out (cosine) so the loudness curve matches the true
      // overlap blend's outgoing side, not a linear ramp.
      const t = Math.min(1, i / steps);
      const gain = Math.cos((t * Math.PI) / 2) * startVol;
      // Stop if the resource was replaced (skip/stop created a new one).
      if (this.resource !== resource) return;
      vol.setVolume(Math.max(0, gain));
      if (i >= steps) {
        this.fadeOutTimer = null;
        this.fadedOut = true;
        onDone?.();
        return;
      }
      this.fadeOutTimer = setTimeout(tick, interval);
      this.fadeOutTimer.unref?.();
    };
    this.fadeOutTimer = setTimeout(tick, interval);
    this.fadeOutTimer.unref?.();
  }

  /** Cancel a sequential tail fade / fade-in and restore the normal level. */
  cancelTailFade(): void {
    if (this.fadeOutTimer) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    if (this.fadeInTimer) {
      clearTimeout(this.fadeInTimer);
      this.fadeInTimer = null;
    }
    this.applyVolumeToResource();
  }

  /** True after a sequential fade-out ran to zero and nothing restored the level. */
  wasFadedOut(): boolean {
    return this.fadedOut;
  }

  /**
   * Ramp the active resource's volume up from silence over `ms`. The counterpart
   * of fadeOutResource for the handoff: after a sequential crossfade the shared
   * resource sits at zero, and the next track should ease in instead of starting
   * muted or snapping to full level. Cancelled by any later setVolume/apply.
   */
  fadeInResource(ms: number): void {
    if (this.fadeOutTimer) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    if (this.fadeInTimer) {
      clearTimeout(this.fadeInTimer);
      this.fadeInTimer = null;
    }
    const resource = this.resource;
    const vol = resource?.volume;
    if (!resource || !vol) return;
    const target = this.effectiveVolumePercent() / 100;
    this.fadedOut = false;
    if (target <= 0) {
      vol.setVolume(0);
      return;
    }
    const steps = Math.max(6, Math.min(40, Math.round(ms / 25)));
    const interval = ms / steps;
    let i = 0;
    vol.setVolume(0);
    const tick = (): void => {
      i++;
      if (this.resource !== resource) return;
      // Equal-power rise, matching the cosine fall of the fade-out.
      vol.setVolume(Math.sin((Math.min(1, i / steps) * Math.PI) / 2) * target);
      if (i >= steps) {
        this.fadeInTimer = null;
        return;
      }
      this.fadeInTimer = setTimeout(tick, interval);
      this.fadeInTimer.unref?.();
    };
    this.fadeInTimer = setTimeout(tick, interval);
    this.fadeInTimer.unref?.();
  }

  private applyVolumeToResource(): void {
    // Any explicit volume change cancels a fade in progress — the new volume
    // (or duck state) is the intended level, not a transient ramp point.
    if (this.fadeOutTimer) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    if (this.fadeInTimer) {
      clearTimeout(this.fadeInTimer);
      this.fadeInTimer = null;
    }
    this.fadedOut = false;
    this.resource?.volume?.setVolume(this.effectiveVolumePercent() / 100);
  }

  private isDucking(): boolean {
    // Manual duck (duckFor) is always honored; automatic voice-activity ducking
    // applies when a speaker passed the configured predicate.
    if (Date.now() < this.duckForceUntil) return true;
    return this.duckSpeakers.size > 0;
  }

  /**
   * Ramp the sample-level music duck instead of stepping it.
   *
   * A hard 12 dB step at the start of a voice line is audible as a hole in the
   * track; 140 ms in and 450 ms out is fast enough to stay out of the voice's
   * way and slow enough to read as a mix.
   */
  private rampDuckGain(target: number, ms: number): void {
    if (this.duckRampTimer) {
      clearInterval(this.duckRampTimer);
      this.duckRampTimer = null;
    }
    const from = this.duckGain;
    if (Math.abs(from - target) < 0.005) {
      this.duckGain = target;
      return;
    }
    const steps = Math.max(1, Math.round(ms / 20));
    let i = 0;
    const timer = setInterval(() => {
      i++;
      const t = Math.min(1, i / steps);
      this.duckGain = from + (target - from) * t;
      if (t >= 1) {
        clearInterval(timer);
        if (this.duckRampTimer === timer) this.duckRampTimer = null;
      }
    }, 20);
    timer.unref?.();
    this.duckRampTimer = timer;
  }

  /** Cancel a manual duck immediately. */
  cancelDuck(): void {
    this.duckForceUntil = 0;
    this.rampDuckGain(1, 250);
    this.applyVolumeToResource();
  }

  /** Force-duck the music for a fixed window (e.g. over a TTS announcement). */
  duckFor(ms: number): void {
    if (ms <= 0) return;
    this.duckForceUntil = Math.max(this.duckForceUntil, Date.now() + ms);
    this.rampDuckGain(this.duckFactor, 140);
    this.applyVolumeToResource();
    const t = setTimeout(() => {
      if (Date.now() >= this.duckForceUntil) {
        this.duckForceUntil = 0;
        if (!this.isDucking()) this.rampDuckGain(1, 450);
        this.applyVolumeToResource();
      }
    }, ms + 60);
    t.unref?.();
  }

  private effectiveVolumePercent(): number {
    // While an SFX/TTS overlay is mixing into the stream, mixSfx() ducks the
    // music samples directly so the voice overlay stays at full volume.
    if (this.sfxBuffer && this.sfxBuffer.length > 0) return this.volumePercent;
    return this.isDucking() ? this.volumePercent * this.duckFactor : this.volumePercent;
  }

  /** Track a speaker; duck while anyone talks, release after a short hold. */
  private noteSpeaker(userId: string, talking: boolean): void {
    if (talking) this.duckSpeakers.add(userId);
    else this.duckSpeakers.delete(userId);
    if (this.duckTimer) {
      clearTimeout(this.duckTimer);
      this.duckTimer = null;
    }
    if (this.duckSpeakers.size > 0) {
      this.rampDuckGain(this.duckFactor, 180);
      this.applyVolumeToResource();
    } else {
      // Release shortly after the last speaker stops so short gaps don't pump.
      this.duckTimer = setTimeout(() => {
        this.duckTimer = null;
        this.duckSpeakers.clear();
        if (!this.isDucking()) this.rampDuckGain(1, 450);
        this.applyVolumeToResource();
      }, this.duckHoldMs);
      this.duckTimer.unref?.();
    }
  }

  /**
   * Configure automatic voice-activity ducking. `fn` decides whether a given
   * speaker should duck the music ('auto' = always, 'hosts' = DJ/owner only);
   * null disables it. Manual duckFor() is independent and always works.
   */
  setDuckAuto(fn: ((userId: string) => boolean) | null): void {
    this.duckAuto = fn;
    if (!fn) {
      this.duckSpeakers.clear();
      if (this.duckTimer) {
        clearTimeout(this.duckTimer);
        this.duckTimer = null;
      }
      this.applyVolumeToResource();
    }
  }

  /** Enable or disable live voice-channel speech capture (`v@w listen on`). */
  setVoiceListenHandler(fn: ((userId: string, pcmMono48k: Buffer) => void) | null): void {
    this.voiceListenHandler = fn;
    // Warm the decoders as soon as the ears are switched on: doing the dynamic
    // import inside the speaking handler cost the first syllables of the first
    // utterance, which is exactly where "Hey Weasel, ..." lives.
    if (fn) void this.loadOpusDecoder();
    else this.activeVoiceCaptures.clear();
  }

  /** Resolve `opusscript` once and cache it (null when unavailable). */
  private loadOpusScript(): Promise<OpusScriptCtor | null> {
    if (!this.opusScriptLoad) {
      this.opusScriptLoad = import('opusscript')
        .then((mod) => {
          const ctor = (mod as { default?: OpusScriptCtor }).default ?? null;
          if (!ctor) console.warn('[weasel] ears: opusscript has no decoder export');
          return ctor;
        })
        .catch((err) => {
          console.warn('[weasel] ears: opusscript unavailable —', err instanceof Error ? err.message : err);
          return null;
        });
    }
    return this.opusScriptLoad;
  }

  /**
   * Resolve the best Opus decoder factory available. The native libopus binding
   * (`@discordjs/opus`) is preferred — it handles the full range of client
   * packets (multi-frame, FEC, DTX) that the 2016 `opusscript` decoder can
   * reject — with opusscript as the fallback.
   */
  private loadOpusDecoder(): Promise<(() => OpusScriptLike) | null> {
    if (!this.opusDecoderFactory) {
      this.opusDecoderFactory = (async () => {
        try {
          const mod = (await import('@discordjs/opus')) as unknown as {
            OpusEncoder?: new (rate: number, channels: number) => { decode(buf: Buffer, frameSize?: number): Buffer };
            default?: {
              OpusEncoder?: new (rate: number, channels: number) => { decode(buf: Buffer, frameSize?: number): Buffer };
            };
          };
          // tsx / CJS interop can expose the class under `default` instead.
          const NativeCtor = mod.OpusEncoder ?? mod.default?.OpusEncoder;
          if (NativeCtor) {
            return () => {
              const decoder = new NativeCtor(48_000, 2);
              return {
                decode(packet: Buffer): Buffer {
                  const stereo = decoder.decode(packet, 960);
                  const mono = Buffer.allocUnsafe(stereo.length / 2);
                  const samples = Math.floor(stereo.length / 4);
                  for (let i = 0; i < samples; i++) {
                    const l = stereo.readInt16LE(i * 4);
                    const r = stereo.readInt16LE(i * 4 + 2);
                    mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((l + r) / 2))), i * 2);
                  }
                  return mono.subarray(0, samples * 2);
                },
              };
            };
          }
        } catch {
          /* fall through to opusscript */
        }
        const OpusScriptCtor = await this.loadOpusScript();
        if (!OpusScriptCtor) return null;
        console.log('[weasel] ears: using opusscript decoder (no native @discordjs/opus)');
        return () => new OpusScriptCtor(48_000, 1, 2049);
      })();
    }
    return this.opusDecoderFactory;
  }

  private captureUserUtterance(connection: VoiceConnection, userId: string): void {
    if (!this.voiceListenHandler || this.activeVoiceCaptures.has(userId)) return;
    this.activeVoiceCaptures.add(userId);
    void (async () => {
      const makeDecoder = await this.loadOpusDecoder();
      if (!makeDecoder) {
        console.warn('[weasel] ears: no Opus decoder available (native or opusscript)');
        this.activeVoiceCaptures.delete(userId);
        return;
      }
      let opusStream: Readable;
      let decoder: OpusScriptLike;
      try {
        decoder = makeDecoder();
        opusStream = connection.receiver.subscribe(userId, {
          end: { behavior: EndBehaviorType.AfterSilence, duration: 900 },
        }) as unknown as Readable;
      } catch (err) {
        console.warn(`[weasel] ears: could not subscribe to ${userId} —`, err instanceof Error ? err.message : err);
        this.activeVoiceCaptures.delete(userId);
        return;
      }
      const chunks: Buffer[] = [];
      const raw: Buffer[] = [];
      let totalBytes = 0;
      let decodeErrors = 0;
      let packets = 0;
      let firstError: string | null = null;
      let firstPacket: Buffer | null = null;
      let finished = false;
      let guard: NodeJS.Timeout | null = null;
      const maxBytes = 48_000 * 2 * 8; // cap at 8s of 48kHz mono Int16 PCM
      const finish = (why: string): void => {
        if (finished) return;
        finished = true;
        if (guard) clearTimeout(guard);
        this.activeVoiceCaptures.delete(userId);
        try {
          opusStream.destroy();
        } catch {
          /* already closed */
        }
        const seconds = totalBytes / (48_000 * 2);
        if (decodeErrors > 0) {
          const head = firstPacket ? firstPacket.subarray(0, 8).toString('hex') : 'n/a';
          console.warn(
            `[weasel] ears: ${decodeErrors}/${packets} packet(s) from ${userId} failed to decode — ` +
              `first error: ${firstError ?? 'unknown'} · len=${firstPacket?.length ?? 0} head=${head}`,
          );
          dumpUndecodablePackets(raw);
        }
        if (totalBytes < 48_000) {
          console.log(`[weasel] ears: ${seconds.toFixed(1)}s from ${userId} dropped (${why}, under 0.5s)`);
          return;
        }
        const clip = normalizeCapturePcm(Buffer.concat(chunks, totalBytes));
        console.log(
          `[weasel] ears: captured ${seconds.toFixed(1)}s from ${userId} (${why}) peak=${clip.peak}` +
            (clip.gain > 1 ? ` x${clip.gain.toFixed(1)}` : ''),
        );
        const cb = this.voiceListenHandler;
        if (cb) cb(userId, clip.pcm);
      };
      // A capture that never sees its 'end' event (silent mic, a dropped
      // subscription) would otherwise pin this user in activeVoiceCaptures and
      // silently swallow every later utterance they make.
      guard = setTimeout(() => finish('timeout'), 20_000);
      guard.unref?.();
      opusStream.on('data', (packet: Buffer) => {
        packets++;
        if (totalBytes >= maxBytes) return;
        try {
          const pcm = decoder.decode(packet);
          if (pcm && pcm.length > 0) {
            chunks.push(pcm);
            totalBytes += pcm.length;
          }
        } catch (err) {
          decodeErrors++;
          if (raw.length < 30) raw.push(Buffer.from(packet));
          if (!firstError) firstError = err instanceof Error ? err.message : String(err);
          if (!firstPacket) firstPacket = Buffer.from(packet);
        }
      });
      opusStream.once('end', () => finish('silence'));
      opusStream.once('error', (err: Error) => {
        console.warn(`[weasel] ears: stream error for ${userId} —`, err.message);
        finish('error');
      });
    })();
  }

  /** Playback position (ms) of the ffmpeg-backed stream, or 0 for raw feeds. */
  getPositionMs(): number {
    if (!this.ffmpeg) return 0;
    const elapsed = this.streamStartTime > 0 ? Date.now() - this.streamStartTime : 0;
    return Math.max(0, this.pausedPositionMs + elapsed);
  }

  stopStream(): void {
    this.streamToken++;
    if (this.rangeProxy) {
      this.rangeProxy.close();
      this.rangeProxy = null;
    }
    if (this.ffmpeg) {
      // Detach ffmpeg's stdout before killing it. Otherwise its pipe can keep
      // writing into the stream we're about to end, which surfaces as a
      // "write after end" AudioPlayer error (seen when DJ buttons fired during
      // a track transition / stop).
      try {
        this.ffmpeg.stdout?.destroy();
      } catch {
        /* ignore */
      }
      try {
        this.ffmpeg.kill();
      } catch {
        /* ignore */
      }
      this.ffmpeg = null;
    }
    if (this.stream) {
      try {
        this.stream.end();
      } catch {
        /* already ended */
      }
      this.stream = null;
    }
    this.resource = null;
    this.standaloneSfxResource = null;
    this.daveHolding = false;
    // Drop any pending SFX overlay (TTS/crossfade head) with the old stream so it
    // can't bleed into the next track as a doubled/loud burst.
    this.sfxBuffer = null;
    this.sfxFadeOutFrames = 0;
    this.sfxFadeOutDone = 0;
    this.sfxFadeHeld = false;
    this.clearKeepAlive();
    this.feedBackpressured = false;
    if (this.player && this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop();
    }
    this.armIdleLeave();
  }

  /** A real PCM chunk arrived: the gap watchdog restarts from scratch. */
  private notePcmActivity(): void {
    this.clearKeepAlive();
    if (!this.expectingPcm || this.paused) return;
    this.keepAliveTimer = setTimeout(() => this.keepAliveTick(), VoiceManager.KEEPALIVE_ARM_MS);
    this.keepAliveTimer.unref?.();
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer);
    this.keepAliveTimer = null;
    this.keepAliveSince = 0;
    this.keepAlivePrimed = false;
  }

  /**
   * One cushion tick: PCM is still expected but absent, so push 20 ms of
   * silence into the mix stream to keep the player off its missed-frames
   * stop. `mixSfx` mixes any pending overlay (the crossfade head) over it, so
   * the blend plays out instead of dying with the stream. Skips the write
   * while the player is paused/auto-paused/idle — it is not counting missed
   * frames then, and the silence would only pile up in the buffer.
   */
  private keepAliveTick(): void {
    this.keepAliveTimer = null;
    if (!this.expectingPcm || this.paused || !this.hasLiveStream()) {
      this.keepAliveSince = 0;
      this.keepAlivePrimed = false;
      return;
    }
    // Backpressure pauses the resampler's stdout while the mix stream is full
    // of queued PCM. That is not a dry feed: writing silence here queued up to
    // 3 s of it behind the music, heard as the song pausing every few seconds.
    // Poll through the pause instead and start the gap clock once it drains.
    if (this.feedBackpressured) {
      this.keepAliveSince = 0;
      this.scheduleKeepAliveTick();
      return;
    }
    // Never switch the cushion off permanently mid-gap: an Idle AudioPlayer drops
    // the stream and forces a multi-second silent rebuild on the next handoff.
    // Keep pacing silence while PCM is expected; the watchdog separately tracks
    // real PCM (lastChunkAt / lastRealPcmAt) to detect and recover dead sources.
    const state = this.player?.state.status;
    if (state === AudioPlayerStatus.Playing || state === AudioPlayerStatus.Buffering) {
      // Only start once the player has actually run out: @discordjs/voice
      // reads one Opus frame per tick and counts consecutive empty reads. While
      // frames are still queued (normal 100 ms resampler chunk cadence, or a
      // backpressured stream) missedFrames is 0 and silence would be an
      // inserted gap, not a cushion. `missedFrames` is internal state at
      // runtime (not in the public typings); a missing field (fakes/tests)
      // counts as starving so the cushion still works.
      const missed = (this.player?.state as unknown as { missedFrames?: number } | undefined)?.missedFrames;
      const starving = state === AudioPlayerStatus.Buffering || (missed ?? 1) > 0;
      const stream = this.stream;
      if ((starving || this.keepAlivePrimed) && stream && !stream.writableEnded && stream.writable) {
        // On the first dry tick write a short burst, not a single 20 ms frame:
        // the player stops after 5 empty ticks, and event-loop stalls during
        // track handoffs (YouTube resolves, device calls) routinely delayed the
        // 20 ms timer long enough to miss them — the player then went Idle and
        // the rebuilt stream skipped. Once primed, keep one frame per tick
        // flowing regardless of missedFrames until real PCM returns.
        const frames = this.keepAlivePrimed ? 1 : VoiceManager.KEEPALIVE_BURST_FRAMES;
        this.keepAlivePrimed = true;
        const ok = stream.write(Buffer.alloc(20 * 192 * frames));
        if (!ok) this.feedBackpressured = true;
      }
    }
    this.scheduleKeepAliveTick();
  }

  private scheduleKeepAliveTick(): void {
    this.keepAliveTimer = setTimeout(() => this.keepAliveTick(), VoiceManager.KEEPALIVE_TICK_MS);
    this.keepAliveTimer.unref?.();
  }

  /** Write a raw PCM chunk (48 kHz stereo Int16) into the active stream. Returns false when full. */
  feedPcm(data: Buffer): boolean {
    if (!this.stream || this.paused) {
      // Diagnostic: a deck writing into a torn-down stream is exactly the
      // "playing on the panel, silent in voice" symptom. Warn once per 30s.
      if (!this.stream && this.expectingPcm) {
        const now = Date.now();
        // Ask playback to rebuild the stream right away. Waiting for the 5s
        // supervisor tick plus its confirm window left the room silent for
        // 15-20s after every lost stream (2026-12-16: 7 minutes on one track).
        if (now - this.lastOrphanedAt > 5_000) {
          this.lastOrphanedAt = now;
          this.onFeedOrphaned?.();
        }
        if (now - this.lastNoStreamWarnAt > 30_000) {
          this.lastNoStreamWarnAt = now;
          console.warn(
            '[voice] PCM feed arrived with no active stream — the stream was torn down while audio was expected',
          );
        }
      }
      return true;
    }
    if (!this.stream.writableEnded && this.stream.writable) {
      const ok = this.stream.write(data);
      // The deck mixer feeds through here, and `queueSfxPcm` decides between
      // "mix this over the music" and "stop the music and play it solo" by
      // asking how long ago the last chunk arrived. Without this stamp a live
      // set looked idle, so every sample and voice drop interrupted the decks
      // instead of layering on top of them.
      this.lastChunkAt = Date.now();
      this.lastRealPcmAt = this.lastChunkAt;
      this.everGotPcm = true;
      // Real audio is flowing again: the starvation cushion is not needed
      // until the next gap (see keepAliveTick).
      this.notePcmActivity();
      this.chunksSinceLog++;
      this.bytesSinceLog += data.length;
      return ok;
    }
    return true;
  }

  pause(): void {
    if (this.ffmpeg && this.streamStartTime > 0) {
      this.pausedPositionMs += Date.now() - this.streamStartTime;
      this.streamStartTime = 0;
    }
    this.paused = true;
    this.clearKeepAlive();
    this.player?.pause();
    this.armIdleLeave();
  }

  resume(): void {
    if (this.ffmpeg) this.streamStartTime = Date.now();
    this.paused = false;
    this.clearIdleTimer();
    this.player?.unpause();
    if (this.expectingPcm && !this.keepAliveTimer && this.hasLiveStream()) {
      this.keepAliveTimer = setTimeout(() => this.keepAliveTick(), VoiceManager.KEEPALIVE_ARM_MS);
      this.keepAliveTimer.unref?.();
    }
  }
}
