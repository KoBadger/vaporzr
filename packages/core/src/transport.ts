/**
 * The transport boundary between the playback engine and however audio is
 * actually delivered. `PlaybackController` depends only on this interface, so
 * the same engine can drive Discord voice (`VoiceManager`) or the Telegram Mini
 * App PCM fan-out (a future `WebTransport`) with no engine changes.
 *
 * Every method here is one the engine already calls on `VoiceManager`; this is
 * the extracted contract, not new behaviour. (Phase 1 of the Telegram plan moves
 * this file to `packages/core/src/transport.ts`.)
 */
export interface AudioTransport {
  // ---- lifecycle / state ----
  /** A listener destination is attached (Discord: in a voice channel; Telegram: a Mini App subscribed). */
  isJoined(): boolean;
  /** True only when the link can carry audio right now (Discord: Ready). A
   *  Disconnected/Connecting link still passes isJoined() — see VoiceManager.
   *  Optional: transports without a link can omit it; the engine then treats
   *  start failures as track problems, as before. */
  isConnectionReady?(): boolean;
  /** The feed has stalled and a restart/recovery is warranted. */
  isStalled(): boolean;
  /** Audio is arriving via the raw PCM feed (Spotify/librespot path). */
  isRawFeedActive(): boolean;
  /**
   * A mix stream is attached and writable — audio written to it can still reach
   * listeners. Unlike isRawFeedActive this does not care who feeds it (raw PCM
   * or ffmpeg), so the engine can tell "the pipe is gone" apart from "the pipe is
   * there but nothing is going into it".
   * Optional: transports without a local stream (web fan-out) can omit it.
   */
  hasLiveStream?(): boolean;
  /**
   * Milliseconds since the last PCM chunk actually entered the mix stream, or
   * null when there is no stream to measure (or the transport is paused).
   * A queue that says "playing" while this keeps growing is the silent-in-voice
   * failure the feed supervisor repairs.
   */
  msSinceLastChunk?(): number | null;
  /** True while the transport is paused by the user. */
  isPaused?(): boolean;
  /**
   * True while the underlying audio player can still play (it has a resource
   * that is not Idle). A live mix stream with an Idle player accepts PCM and
   * makes no sound - the feed looks healthy while the room is silent.
   */
  isPlayerLive?(): boolean;
  /** Called when PCM arrives while the mix stream is gone, so playback can rebuild it. */
  setOnFeedOrphaned?(cb: (() => void) | null): void;
  /** Drop a queued SFX/TTS overlay (the DJ soundboard was switched off). */
  clearSfxOverlay?(): void;
  /** Called when a new voice link reaches Ready, before playback resumes on it. */
  setOnVoiceLinkJoined?(cb: (() => void) | null): void;
  /** Failsafe: tear down link/player/stream and rejoin the last channel. */
  hardResetAndRejoin?(): Promise<boolean>;
  /** Current playback position in ms, derived from the feed. */
  getPositionMs(): number;
  /** Resolve once the voice link can actually carry audio: Ready, and — when E2EE
   *  (DAVE) is on — with the DAVE session established. This prevents pushing audio
   *  into a link whose listeners cannot decode it yet (the "only audible after
   *  leaving and rejoining" symptom). Optional: transports without a voice link
   *  can omit it and resolve true immediately. */
  waitForAudioReady?(timeoutMs?: number): Promise<boolean>;
  /** Cancel a pending idle-leave (a command or track start counts as activity). */
  cancelIdleLeave(): void;

  // ---- server-side stream playback (ffmpeg -> transport) ----
  playFfmpegUrl(
    url: string,
    opts?: {
      seekMs?: number;
      volume?: number;
      onEnd?: () => void;
      retries?: number;
      refreshUrl?: () => Promise<string>;
      /** Track length, used to schedule the tail fade-out. */
      durationMs?: number;
    },
  ): void;
  stopStream(): void;

  // ---- raw PCM feed (Spotify/librespot path) ----
  startStream(): void;
  feedPcm(data: Buffer): boolean;
  setStreamDrain(cb: (() => void) | null): void;
  /**
   * The resampler's stdout was paused because the mix stream's writable buffer
   * is full. PCM is queued in Node, not dry — the starvation cushion must not
   * inject silence into a full stream (it would play back as gaps in the music).
   */
  setFeedBackpressured?(paused: boolean): void;
  /** Optional: cancels an in-progress tail fade and restores normal volume. */
  cancelTailFade?(): void;
  setExpectingPcm(expected: boolean): void;
  /** Decks mark themselves as owning the PCM sink so queue-side stall recovery
   *  backs off. Optional: transports without decks can omit both. */
  setDeckEngaged?(engaged: boolean): void;
  isDeckEngaged?(): boolean;
  /**
   * Re-arm the stall watchdog as if the feed were brand new, so a retry after a
   * stall gets the short detection window instead of another full outage wait.
   * Optional: transports without a watchdog (web PCM fan-out) can omit it.
   */
  expectFirstChunkSoon?(): void;

  // ---- effects / mixing ----
  setAudioFx(fx: string): void;
  setVolume(volumePercent: number): void;
  setStreamOffset(ms: number): void;
  /**
   * Queue an SFX/crossfade overlay. `fadeOutMusic` fades the music underneath
   * from full gain to silence across the overlay (equal-power crossfade).
   */
  queueSfxPcm(data: Buffer, opts?: { fadeOutMusic?: boolean }): void;
  /** Unmixed overlay milliseconds still queued in the transport's SFX buffer. */
  getSfxOverlayRemainingMs?(): number;
  /**
   * Sequential fade-out of the active resource's volume to zero over `ms`.
   * Used when a true overlap crossfade can't run (no decodable blend URL for
   * the incoming track — Spotify→Spotify via librespot). The next track fades
   * in when play() starts its own resource. `onDone` fires once the ramp
   * reaches zero so the handoff can start immediately.
   */
  fadeOutResource(ms: number, onDone?: () => void): void;
  /** True after a fade-out ran to zero and nothing restored the level. */
  wasFadedOut?(): boolean;
  /** Ramp the active resource up from silence (ease in after a sequential fade). */
  fadeInResource?(ms: number): void;
  suppressCurrentTailFade(minRemainingMs: number): void;
  decodeHeadPcm(url: string, ms: number, tempo?: number): Promise<Buffer | null>;

  // ---- callbacks / taps ----
  setOnVoiceReconnect(cb: (() => void) | null): void;
  /** Called when a server-side stream is refused before its first byte (the CDN
   *  answered 401/403) — an authorization failure, not a transient hiccup. */
  setOnStreamRefused(cb: ((detail: string) => void) | null): void;
  setStallRecovery(cb: (() => void) | null): void;
  setSpectrumTap(cb: ((data: Buffer) => void) | null): void;
  /** Feed the local audio-feature collector (independent of the analyzer tap). */
  setFeatureTap(cb: ((data: Buffer) => void) | null): void;
  /** Set the callback fired when the PCM monitor detects sustained broadband
   *  noise in the outgoing stream. */
  setOnAudioBad?(cb: ((detail: string, trackName?: string) => void) | null): void;

  // ---- pause / resume ----
  pause(): void;
  resume(): void;
}
