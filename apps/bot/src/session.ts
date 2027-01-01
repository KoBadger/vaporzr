import fs from 'node:fs';
import path from 'node:path';
import { QueueManager } from '@vaporzr/core/queue';
import { PlaybackController, type SendFn } from '@vaporzr/core/playback';
import { VoiceManager } from './voice.js';
import type { SpotifyBackend } from '@vaporzr/core/librespot';
import { config } from '@vaporzr/core/config';
import { getCrossfadeMs } from './crossfadeStore.js';
import { getSponsorEnabled } from './sponsorStore.js';
import type { PlaybackState, TrackInfo } from '@vaporzr/shared';
import * as EW from '@vaporzr/core/endlesswave';
import { writeJsonAtomicSync } from './jsonFile.js';

/** Details for a queue restored while it was mid-playback (see onRestoredPlaying). */
export interface RestoredPlayingInfo {
  /** Voice channel the bot was streaming into when it went down, when known. */
  voiceChannelId?: string;
  /** mtime of the queue file — how long ago the interruption happened (0 = unknown). */
  fileMtimeMs: number;
}

/**
 * One guild's isolated playback: its own queue, voice connection, and playback
 * controller. Every server the bot serves gets a Session, so any number of
 * guilds can queue and stream independently at the same time.
 */
export class Session {
  readonly queue: QueueManager;
  readonly voice: VoiceManager;
  readonly playback: PlaybackController;
  endlessWave = EW.createState();
  /** Last track credited to the analytics store, to dedupe pause/resume ticks. */
  lastAnalyticsUri: string | null = null;

  constructor(
    readonly guildId: string,
    private librespot: SpotifyBackend | null,
  ) {
    this.queue = new QueueManager();
    this.voice = new VoiceManager(() => {});
    // Crossfade + tail fade are a per-guild runtime setting (0 = off).
    const xfadeMs = getCrossfadeMs(guildId);
    this.voice.setFadeOut(xfadeMs / 1000);
    this.playback = new PlaybackController(this.queue, () => {}, this.voice, this.librespot);
    this.playback.setCrossfade(xfadeMs);
    this.playback.setSponsorBlock(getSponsorEnabled(guildId));
  }

  /** Feed the spectrum analyzer (only the primary session should). */
  setAnalyzer(enabled: boolean): void {
    this.playback.setAnalyzerTap(enabled);
  }

  /** Route visualizer state messages to a sink (bridge broadcast, or a no-op). */
  setVisualizerSink(fn: SendFn): void {
    this.playback.setSendVisualizer(fn);
  }

  /** Tap the raw PCM stream that feeds the voice channel (48 kHz stereo Int16). */
  setPcmSink(fn: ((data: Buffer) => void) | null): void {
    this.voice.setPcmTap(fn);
  }

  /**
   * Remove a queue track and, when it was the one playing, hand playback off to
   * the new current track (or stop when there is nothing left to advance to) so
   * audio never keeps playing a track the user just deleted.
   */
  removeFromQueue(index: number): TrackInfo | undefined {
    const before = this.queue.getSnapshot();
    const wasCurrent = index === before.currentIndex;
    const wasPlaying = this.queue.getState().playing;
    const hadNext = index < before.tracks.length - 1;
    const removed = this.queue.remove(index);
    if (!removed || !wasCurrent || !wasPlaying) return removed;

    if (hadNext) {
      // A later track is now current — start it.
      void this.playback.play().catch((err) => {
        console.warn(
          '[vaporzr] playback after removing the current track failed:',
          err instanceof Error ? err.message : err,
        );
      });
    } else {
      // The tail (or the whole queue) was removed: stop instead of replaying
      // the previous track, and drop out of the playing state.
      this.playback.stopAll();
      if (this.queue.getSnapshot().tracks.length > 0) {
        this.queue.setState({ playing: false });
      }
    }
    return removed;
  }
}

/**
 * Lazily creates per-guild Sessions and tracks which one the desktop/browser
 * panels + visualizer mirror (the "primary" guild — first one the bot joined).
 */
export class SessionManager {
  private sessions = new Map<string, Session>();
  private primaryGuildId: string | null = null;
  private librespot: SpotifyBackend | null = null;
  private createdHooks: Array<(s: Session) => void> = [];
  private primaryHooks: Array<(s: Session | null) => void> = [];
  private restoredPlayingHooks: Array<(s: Session, info: RestoredPlayingInfo) => void> = [];
  private saveTimers = new Map<string, NodeJS.Timeout>();

  /** Called once the bot's librespot instance exists (sessions are created after). */
  attachLibrespot(librespot: SpotifyBackend | null): void {
    this.librespot = librespot;
  }

  private queueFileFor(guildId: string): string {
    return path.join(config.dataDir, 'queues', `${guildId}.json`);
  }

  private persist(guildId: string): void {
    const s = this.sessions.get(guildId);
    if (!s) return;
    const data = s.queue.serialize();
    const ew = EW.serializeState(s.endlessWave);
    const file = this.queueFileFor(guildId);
    if (data.tracks.length === 0 && !ew.active) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      writeJsonAtomicSync(file, {
        ...data,
        endlessWave: ew,
        voiceChannelId: s.voice.getChannelId() ?? undefined,
      });
    } catch (err) {
      console.warn(`[vaporzr] could not persist queue for ${guildId}:`, err instanceof Error ? err.message : err);
    }
  }

  private schedulePersist(guildId: string): void {
    // Coalesce bursts with a 3s debounce, but never starve the write: while a
    // track plays, state ticks arrive every second, and resetting the timer on
    // each one meant playing queues were never persisted at all (a restart lost
    // them). The write snapshots the latest state when the timer fires.
    if (this.saveTimers.has(guildId)) return;
    const t = setTimeout(() => {
      this.saveTimers.delete(guildId);
      this.persist(guildId);
    }, 3000);
    t.unref?.();
    this.saveTimers.set(guildId, t);
  }

  /**
   * Persist every guild immediately. Called on shutdown so a redeploy/restart
   * can't drop the last few seconds of queue changes still sitting on the 3s
   * debounce (process.exit() discards the unref'd timers).
   */
  flushAll(): void {
    const guildIds = new Set<string>([...this.saveTimers.keys(), ...this.sessions.keys()]);
    for (const guildId of guildIds) {
      const timer = this.saveTimers.get(guildId);
      if (timer) clearTimeout(timer);
      this.persist(guildId);
    }
    this.saveTimers.clear();
  }

  private restore(guildId: string, s: Session): void {
    const file = this.queueFileFor(guildId);
    if (!fs.existsSync(file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        tracks: TrackInfo[];
        currentIndex: number;
        state: PlaybackState;
        playedThrough?: boolean;
        endlessWave?: unknown;
        voiceChannelId?: string;
      };
      s.queue.restore(data);
      // Repeat is a listening mode, not a saved setting: a redeploy must not
      // resurrect a track-loop left on (e.g. by a stray Ctrl+R) days earlier.
      s.queue.setState({ repeat: false });
      // Re-adopt persisted audio settings so a redeploy keeps the session's
      // speed/bass/EQ/loudnorm instead of silently resetting the sound.
      s.playback.adoptAudioState(data.state ?? {});
      const restored = s.queue.getSnapshot().tracks.length;
      const wasPlaying = Boolean((data.state as { playing?: boolean } | undefined)?.playing);
      // A queue persisted while PAUSED is almost always stale (e.g. a redeploy
      // hours later). Restoring it silently made the next `V@p` look like it
      // "auto-added" a pile of extra tracks. Only resume queues that were
      // actually mid-playback; otherwise start the session clean.
      if (!wasPlaying && !config.keepPausedQueue) {
        s.queue.clear();
        console.log(
          `[vaporzr] ignoring stale paused queue for guild ${guildId} (${restored} track(s)) — starting fresh`,
        );
        return;
      }
      // Age is checked for every restored queue, not just paused ones: a
      // mid-playback queue left from days ago is just as stale, and its resume
      // attempt is already gated to 15 minutes downstream.
      let fileMtimeMs = 0;
      try {
        fileMtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        /* ignore — unknown age just means the age gate can't run */
      }
      if (config.staleQueueMaxAgeDays > 0 && fileMtimeMs > 0) {
        const ageDays = (Date.now() - fileMtimeMs) / 86_400_000;
        if (ageDays > config.staleQueueMaxAgeDays) {
          s.queue.clear();
          console.log(
            `[vaporzr] ignoring stale queue for guild ${guildId} (${restored} track(s), ` +
              `last touched ${ageDays.toFixed(1)}d ago)`,
          );
          return;
        }
      }
      const resumePaused = !wasPlaying && config.autoResumePausedQueue;
      console.log(
        `[vaporzr] restored ${restored} queued track(s) for guild ${guildId} (` +
          `${wasPlaying ? 'was playing' : resumePaused ? 'paused, resume requested' : 'paused, kept'})`,
      );
      // Warm the current + next stream URLs in the background so the first
      // play after a restart starts instantly instead of resolving cold.
      const cur = s.queue.getCurrentTrack();
      if (cur) s.playback.prefetchStream(cur);
      const snap = s.queue.getSnapshot();
      const next = snap.tracks[snap.currentIndex + 1];
      if (next) s.playback.prefetchStream(next);
      if (data.endlessWave) {
        s.endlessWave = EW.restoreState(data.endlessWave as Parameters<typeof EW.restoreState>[0]);
        if (s.endlessWave.active) {
          console.log(`[vaporzr] restored Endless Wave for guild ${guildId} (${s.endlessWave.generated} generated)`);
        }
      }
      // A queue that was mid-playback gets a chance to resume seamlessly (the
      // bot rejoins the channel it was streaming into and picks the current
      // track back up). With AUTO_RESUME_PAUSED_QUEUE, kept paused queues take
      // the same path. Fire-and-forget: the consumer decides whether the
      // interruption is recent enough and the channel is still worth joining.
      if (wasPlaying || resumePaused) {
        for (const cb of this.restoredPlayingHooks) cb(s, { voiceChannelId: data.voiceChannelId, fileMtimeMs });
      }
    } catch (err) {
      console.warn(`[vaporzr] could not restore queue for ${guildId}:`, err instanceof Error ? err.message : err);
    }
  }

  onSessionCreated(cb: (s: Session) => void): void {
    this.createdHooks.push(cb);
  }

  onPrimaryChanged(cb: (s: Session | null) => void): void {
    this.primaryHooks.push(cb);
  }

  /**
   * Fires when a queue is restored with a resume request: either it was
   * mid-playback, or it was a kept paused queue and AUTO_RESUME_PAUSED_QUEUE is
   * on (restart resume).
   */
  onRestoredPlaying(cb: (s: Session, info: RestoredPlayingInfo) => void): void {
    this.restoredPlayingHooks.push(cb);
  }

  /** The guild id the desktop/browser panels act on. */
  get guildId(): string | null {
    return this.primaryGuildId;
  }

  /** Get (creating if needed) the isolated session for a guild. */
  get(guildId: string): Session {
    let s = this.sessions.get(guildId);
    if (!s) {
      s = new Session(guildId, this.librespot);
      this.sessions.set(guildId, s);
      this.restore(guildId, s);
      s.queue.subscribe({
        onQueueChanged: () => this.schedulePersist(guildId),
        onStateChanged: () => this.schedulePersist(guildId),
      });
      for (const cb of this.createdHooks) cb(s);
      if (guildId === this.primaryGuildId) {
        for (const cb of this.primaryHooks) cb(s);
      }
    }
    return s;
  }

  /** The session the desktop/browser panel + visualizer currently mirror. */
  get primary(): Session | null {
    if (!this.primaryGuildId) return null;
    return this.sessions.get(this.primaryGuildId) ?? null;
  }

  /** Select which guild's playback the panel/visualizer mirrors. */
  setPrimary(guildId: string | null): void {
    this.primaryGuildId = guildId;
    for (const cb of this.primaryHooks) cb(this.primary);
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  /**
   * Forget a guild entirely — called when the bot is removed from a server.
   *
   * Without this, every guild the bot ever joined kept a VoiceManager and a
   * PlaybackController (with their timers and caches) for the life of the
   * process, so memory only ever grew.
   */
  drop(guildId: string): void {
    const session = this.sessions.get(guildId);
    if (!session) return;
    const timer = this.saveTimers.get(guildId);
    if (timer) {
      clearTimeout(timer);
      this.saveTimers.delete(guildId);
    }
    try {
      session.playback.stopAll();
    } catch {
      /* already stopped */
    }
    try {
      session.voice.leave();
    } catch {
      /* already disconnected */
    }
    this.sessions.delete(guildId);
    if (this.primaryGuildId === guildId) {
      this.primaryGuildId = null;
      for (const cb of this.primaryHooks) cb(null);
    }
    console.log(`[vaporzr] dropped session for guild ${guildId}`);
  }
}
