import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { SpotifyBackend } from './librespot.js';
import { PcmFrameAligner, alignAndSkip } from './pcmFrames.js';

/**
 * Manages go-librespot as the bot's server-side Spotify Connect device.
 *
 * Unlike librespot-org (which pipes PCM over a TCP bridge), go-librespot writes
 * decoded PCM straight to a named pipe (FIFO) via its `pipe` audio backend, and
 * we read that FIFO — feeding the same raw 44.1 kHz stereo s16 PCM the voice
 * pipeline expects. The pipe backend is deliberate: go-librespot's PulseAudio
 * backend deadlocks in `PlaybackStream.Start` on the 2nd stream (track switch),
 * whereas the pipe output opens the FIFO once and only toggles Pause/Resume.
 *
 * Its login is the remote device-code flow (spotify.com/pair?code=…), so it can
 * pair from a datacenter with no local-network discovery.
 */
export class GoLibrespotManager implements SpotifyBackend {
  private proc: ChildProcess | null = null;
  /** Read fd for the go-librespot PCM FIFO (replaces the old parec capture). */
  private captureFd: number | null = null;
  /** An fs.open of the FIFO is in flight; a second call must not open again. */
  private captureOpening = false;
  /** Named pipe go-librespot writes decoded PCM to (audio_backend: pipe). */
  private readonly fifoPath = path.join(config.goLibrespotConfigDir, 'audio.fifo');
  private pcmHandler: ((data: Buffer) => boolean) | null = null;
  private stopped = true;
  private startedAt = 0;
  /** Watchdog that restarts go-librespot when its Spotify "dealer" link dies. */
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastHealthyAt = 0;
  /** Last time the device API answered with a real device_id (registration). */
  private lastApiOkAt = 0;
  /**
   * Last fatal line go-librespot wrote before dying. The crash-loop guard used
   * to say only "check credentials/network"; the actual cause (e.g. Spotify
   * revoking the stored device credential: BadCredentials) was buried in
   * stderr.log on the server and invisible to every monitor.
   */
  private lastError: string | null = null;
  /**
   * A device-auth pairing code waiting for the owner to approve at
   * spotify.com/pair. An unpaired device has NO device_id in /status, which
   * looks identical to a wedged dealer link to the watchdog — so without this,
   * the watchdog restarts go-librespot every 5s and the code rotates before the
   * owner can approve it, making pairing impossible.
   */
  private pairingCode: string | null = null;
  private pairingSeenAt = 0;
  private restarting = false;
  /** Cumulative restarts, plus a window of recent ones for the crash-loop guard. */
  private restarts = 0;
  private restartTimes: number[] = [];
  private backoffUntil = 0;
  /** Last time PCM actually flowed out of the sink (i.e. audio is audible). */
  private lastPcmAt = 0;
  /** Total PCM bytes captured (44.1 kHz stereo s16 => 176400 B/s) for position tracking. */
  private pcmBytes = 0;
  private static readonly PCM_BYTES_PER_SEC = 44_100 * 2 * 2;
  /** Bytes of leading PCM to discard while catching the decoder up to the bridge. */
  private fastForwardBytes = 0;
  /**
   * Track-switch resync state, armed by resyncPcmStream() at every native
   * track start. Two parts:
   *  - a bounded backlog discard: the FIFO can hold at most one pipe buffer
   *    (~64 KB) of the previous stream, so discard is capped there AND to a
   *    short time window — an unbounded count would eat the incoming
   *    track's intro whenever the device switch is fast (cache hit),
   *    heard as the song "skipping forward" at its start;
   *  - a stream-start watch: the first chunk arriving after a read gap is
   *    the new decoder stream's first bytes, so the aligner's carried
   *    partial frame from the old stream is dropped there — the one moment
   *    a reset cannot desync. Resetting earlier (at arm time, while the old
   *    track is still flowing) would shift the old tail and still glue the
   *    old partial onto the new stream at the actual switch.
   */
  private resyncDiscardBytes = 0;
  private resyncDiscardUntil = 0;
  private awaitingStreamStart = false;
  private resyncArmedAt = 0;
  /** Max FIFO backlog a track switch can leave behind (one default pipe buffer). */
  private static readonly RESYNC_BACKLOG_CAP_BYTES = 64 * 1024;
  /** Discard only within this window after arming; the backlog drains in ms at boosted rate. */
  private static readonly RESYNC_DISCARD_WINDOW_MS = 500;
  /** A read gap this long while armed means the decoder stalled to load the new track. */
  private static readonly STREAM_START_GAP_MS = 80;
  /** Give up watching for a stream-start gap this long after arming (seamless switch). */
  private static readonly RESYNC_AWAIT_EXPIRY_MS = 15_000;
  /**
   * Frame alignment for the ONE continuous FIFO stream. It lives here, next to
   * the reader, rather than in each PlaybackController: controllers come and go
   * (a guild switch swaps the PCM handler), and an aligner that starts fresh at
   * an arbitrary point of the stream has an arbitrary byte phase - a partial
   * frame lost at the swap byte-shifts everything after it into white noise.
   */
  private readonly pcmAligner = new PcmFrameAligner();
  /** Read speedup while fast-forwarding (content itself still advances 1x). */
  private static readonly FAST_FORWARD_RATE = 6;

  /** Mirrors LibrespotManager so the two are interchangeable. */
  get enabled(): boolean {
    // The pipe audio backend needs a POSIX FIFO (mkfifo); on Windows there is
    // no FIFO primitive, so this backend cannot produce audio there.
    return process.platform !== 'win32' && Boolean(config.goLibrespotPath);
  }

  getPcmBytes(): number {
    return this.pcmBytes;
  }

  getPositionMs(): number {
    return Math.round((this.pcmBytes / GoLibrespotManager.PCM_BYTES_PER_SEC) * 1000);
  }

  resetPosition(): void {
    this.pcmBytes = 0;
  }

  setPositionMs(ms: number): void {
    this.pcmBytes = Math.round((Math.max(0, ms) / 1000) * GoLibrespotManager.PCM_BYTES_PER_SEC);
  }

  /** No-op (the PCM FIFO has no socket); present for LibrespotManager parity. */
  resumeSocket(): void {}
  pauseSocket(): void {}

  setPcmHandler(fn: ((data: Buffer) => boolean) | null): void {
    this.pcmHandler = fn;
  }

  isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null;
  }

  getDeviceInfo(): {
    name: string;
    deviceId: string;
    running: boolean;
    enabled: boolean;
    uptimeMs: number;
    bitrate: number;
    stderrLog: string;
    /** True when the device API recently answered with a real device_id. */
    registered?: boolean;
    restarts?: number;
    lastRestartAt?: number;
    /** Last fatal/error line go-librespot logged, cleared once it answers again. */
    lastError?: string | null;
    /** Pending Spotify device-auth code, if the device is awaiting pairing. */
    pairingCode?: string | null;
  } {
    return {
      name: config.librespotDeviceName,
      deviceId: 'go-librespot',
      running: this.isRunning(),
      enabled: true,
      uptimeMs: this.isRunning() && this.startedAt > 0 ? Date.now() - this.startedAt : 0,
      bitrate: config.librespotBitrate,
      stderrLog: path.join(config.goLibrespotConfigDir, 'stderr.log'),
      registered: this.isRunning() && Date.now() - this.lastApiOkAt < 20_000,
      restarts: this.restarts,
      lastRestartAt: this.restartTimes.length > 0 ? this.restartTimes[this.restartTimes.length - 1] : 0,
      lastError: this.lastError,
      pairingCode: this.pairingCode,
    };
  }

  /** Local control API base URL. */
  private api(pathname: string): string {
    return `http://127.0.0.1:${config.goLibrespotApiPort}${pathname}`;
  }

  async start(): Promise<void> {
    if (this.isRunning()) return;
    this.stopped = false;
    // A (re)started go-librespot begins a new PCM stream at frame 0; the
    // previous stream's carried partial frame must not be glued onto it.
    this.pcmAligner.reset();
    this.resyncDiscardBytes = 0;
    this.resyncDiscardUntil = 0;
    this.awaitingStreamStart = false;
    fs.mkdirSync(config.goLibrespotConfigDir, { recursive: true });
    const cfgPath = path.join(config.goLibrespotConfigDir, 'config.yml');
    // Always (re)write the managed config so the audio backend can't drift.
    // Credentials live in state.json, which is untouched.
    fs.writeFileSync(
      cfgPath,
      [
        'log_level: info',
        `device_name: "${config.librespotDeviceName}"`,
        'device_type: speaker',
        // 160 kbps buffers faster than 320 and is plenty for Discord voice.
        'bitrate: 160',
        // go-librespot plays its OWN autoplay picks after a track otherwise,
        // which the bot never queued (the "different song for 2s" glitch).
        'disable_autoplay: true',
        'crossfade_duration: 0',
        // Decoded PCM out to a FIFO. The PulseAudio backend hangs in
        // PlaybackStream.Start on the 2nd stream (track switch); the pipe
        // backend opens the FIFO once and only toggles Pause/Resume.
        'audio_backend: pipe',
        `audio_output_pipe: "${this.fifoPath}"`,
        'audio_output_pipe_format: s16le',
        'audio_output_pipe_wait_for_reader: true',
        // On-disk audio cache: repeat/known tracks start from local disk instead
        // of re-downloading from Spotify every time.
        'cache:',
        '  enabled: true',
        `  dir: "${path.join(config.goLibrespotConfigDir, 'cache')}"`,
        '  size_limit: "1GB"',
        'server:',
        '  enabled: true',
        '  address: 127.0.0.1',
        `  port: ${config.goLibrespotApiPort}`,
        'credentials:',
        '  type: device_auth',
        '',
      ].join('\n'),
    );
    // Create the FIFO and open our read end BEFORE spawning go-librespot, so its
    // blocking (wait_for_reader) writer open always finds a reader and never
    // wedges startup.
    this.ensureFifo();
    this.startCapture();
    const log = fs.openSync(path.join(config.goLibrespotConfigDir, 'stderr.log'), 'a');
    this.proc = spawn(config.goLibrespotPath, ['--config_dir', config.goLibrespotConfigDir], {
      stdio: ['ignore', log, log],
    });
    this.startedAt = Date.now();
    this.startCapture();
    this.startWatchdog();
    console.log('[golibrespot] started — pair via spotify.com/pair (device-code); see stderr.log');
  }

  /**
   * go-librespot's connection to Spotify's "dealer" (the WebSocket that keeps the
   * Connect device registered) can silently die — it logs "did not receive last
   * pong from dealer" forever and never reconnects. The device then disappears
   * and every play fails with "No Spotify device available". We can't fix
   * go-librespot's reconnect, but we can bounce it: if its local API stops
   * responding for a stretch, kill and respawn it so the device re-registers.
   */
  private startWatchdog(): void {
    if (this.watchdog) return;
    this.lastHealthyAt = Date.now();
    const t = setInterval(() => void this.healthCheck(), 3_000);
    t.unref?.();
    this.watchdog = t;
  }

  private async healthCheck(): Promise<void> {
    if (this.stopped || this.restarting) return;
    if (!this.isRunning()) {
      console.warn('[golibrespot] process is not running — restarting');
      await this.restart();
      return;
    }
    if (await this.pingApi()) {
      this.lastHealthyAt = Date.now();
      this.lastApiOkAt = Date.now();
      // Recovered: a stale error would make /health lie about the current state.
      this.lastError = null;
      // A device_id means auth completed — any pairing code is now void.
      this.pairingCode = null;
      return;
    }
    // Music is still flowing out of the sink — never bounce the process mid-song,
    // that's exactly what cut tracks off. Defer recovery until playback stops;
    // the device re-registers then and the next play works.
    if (Date.now() - this.lastPcmAt < 3_000) {
      this.lastHealthyAt = Date.now();
      return;
    }
    // A device-auth code is waiting for the owner to approve at spotify.com/pair.
    // An unpaired device has no device_id, so pingApi() above is false by design
    // — restarting here would discard the code and rotate it forever. Hold the
    // daemon (and its code) steady for a generous approval window instead.
    this.capturePairing();
    if (this.pairingCode && Date.now() - this.pairingSeenAt < 15 * 60_000) {
      this.lastHealthyAt = Date.now();
      return;
    }
    // API unresponsive AND silent — the dealer link is likely wedged. Wait out a
    // short grace period (transient blips) before bouncing the process.
    if (Date.now() - this.lastHealthyAt > 5_000) {
      console.warn('[golibrespot] device API unresponsive and idle (dealer link lost?) — restarting to re-register');
      await this.restart();
    }
  }

  /** Pull the device-auth code out of stderr.log so the owner can be told. */
  private capturePairing(): void {
    try {
      const file = path.join(config.goLibrespotConfigDir, 'stderr.log');
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - 8192);
      const buf = Buffer.alloc(size - start);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, start);
      } finally {
        fs.closeSync(fd);
      }
      const m = /pair\?code=([A-Z0-9]{6})\b/.exec(buf.toString('utf8'));
      if (!m) return;
      const code = m[1];
      if (code !== this.pairingCode) {
        this.pairingCode = code;
        this.pairingSeenAt = Date.now();
      }
    } catch {
      /* no log yet — nothing to pair */
    }
  }

  private async pingApi(): Promise<boolean> {
    // The AbortController alone is not enough: when go-librespot's API is
    // wedged, `fetch` can hang WITHOUT honouring the abort, which deadlocks
    // healthCheck before it ever reaches the restart logic. Race a hard timeout
    // so this always settles.
    const hardTimeout = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 3_000);
      t.unref?.();
    });
    const probe = (async (): Promise<boolean> => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2_500);
        t.unref?.();
        const r = await fetch(this.api('/status'), { signal: ctrl.signal });
        clearTimeout(t);
        if (!r.ok) return false;
        // A wedged dealer leaves the API answering 200 with an empty body, so
        // `r.ok` alone reads as healthy. Require an actual device_id.
        const j = (await r.json().catch(() => null)) as { device_id?: string } | null;
        return Boolean(j && j.device_id);
      } catch {
        return false;
      }
    })();
    return Promise.race([probe, hardTimeout]);
  }

  /**
   * Read the tail of go-librespot's stderr log and keep the last fatal/error
   * line, in the spirit of /health's other "say why, not just what" fields.
   * Best-effort: the log may be missing, mid-write, or rotated.
   */
  private captureFatal(): void {
    try {
      const file = path.join(config.goLibrespotConfigDir, 'stderr.log');
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - 8192);
      const buf = Buffer.alloc(size - start);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, start);
      } finally {
        fs.closeSync(fd);
      }
      const line = buf
        .toString('utf8')
        .split('\n')
        .filter((l) => /level=(fatal|error)\b/.test(l))
        .pop();
      if (!line) return;
      // go-librespot logs key=value with a quoted error; keep the reason only.
      const quoted = /(?:error|msg)="([^"]*)"/.exec(line);
      this.lastError = (quoted ? quoted[1] : line).slice(0, 300);
    } catch {
      /* no log yet — nothing to report */
    }
  }

  private async restart(): Promise<void> {
    if (this.restarting) return;
    const now = Date.now();
    if (now < this.backoffUntil) return;
    // Crash-loop guard: repeated restarts in quick succession mean the binary,
    // the credentials or the network is broken — another bounce will not help,
    // and restarting every 3s forever just burns CPU and buries the logs.
    this.restartTimes = this.restartTimes.filter((t) => now - t < 10 * 60_000);
    if (this.restartTimes.length >= 5) {
      this.backoffUntil = now + 60_000;
      this.captureFatal();
      console.warn(
        `[golibrespot] ${this.restartTimes.length} restarts in 10m — backing off 60s ` +
          `(check credentials/network${this.lastError ? `: ${this.lastError}` : ''})`,
      );
      return;
    }
    this.restarting = true;
    this.restarts++;
    this.restartTimes.push(now);
    try {
      this.stop();
      this.stopped = false;
      await this.start();
    } finally {
      this.restarting = false;
    }
  }

  /**
   * Public: guarantee the Spotify Connect device is registered before a caller
   * re-issues playback. A dropped dealer link leaves the API answering but the
   * device gone, which is exactly when a re-issue would otherwise fall back to
   * YouTube. Restart to re-register, then give it a moment to authenticate.
   */
  async ensureDevice(): Promise<void> {
    if (this.isRunning() && (await this.pingApi())) return;
    console.warn('[golibrespot] device not registered — restarting to recover before re-issuing');
    await this.restart();
    await new Promise((r) => {
      const t = setTimeout(r, 2_500);
      t.unref?.();
    });
  }

  /** Create the PCM FIFO if it is missing (or replace a stale non-FIFO file). */
  private ensureFifo(): void {
    if (process.platform === 'win32') return; // no mkfifo on Windows
    try {
      fs.mkdirSync(path.dirname(this.fifoPath), { recursive: true });
      let isFifo = false;
      try {
        isFifo = fs.statSync(this.fifoPath).isFIFO();
      } catch {
        /* missing */
      }
      if (!isFifo) {
        try {
          fs.rmSync(this.fifoPath, { force: true });
        } catch {
          /* ignore */
        }
        spawnSync('mkfifo', [this.fifoPath]);
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Read decoded PCM from go-librespot's FIFO. Opening the read end unblocks
   * go-librespot's (wait_for_reader) writer; we keep it open across tracks so a
   * stream switch never sees a closed pipe.
   *
   * We read with `fs.read` rather than `fs.createReadStream`: a FIFO reports
   * size 0, and the stream helper treats a 0-size file as already empty (opens
   * then immediately ends), so it would never drain the pipe — go-librespot
   * would fill the buffer, block on write and pause the track.
   */
  private startCapture(): void {
    // `captureFd` is only set in the fs.open callback, so two calls in the same
    // tick (start() opens before AND after spawning go-librespot) both passed
    // the old check and left a second, never-read reader fd on the FIFO for the
    // life of the process. Track the in-flight open too.
    if (this.captureFd !== null || this.captureOpening) return;
    this.captureOpening = true;
    this.ensureFifo();
    const bufSize = 1 << 16;
    const retry = (): void => {
      if (this.stopped) return;
      const t = setTimeout(() => this.startCapture(), 2000);
      t.unref?.();
    };
    fs.open(this.fifoPath, 'r', (err, fd) => {
      this.captureOpening = false;
      if (err) {
        retry();
        return;
      }
      if (this.stopped) {
        try {
          fs.close(fd, () => {});
        } catch {
          /* ignore */
        }
        return;
      }
      this.captureFd = fd;
      // A (re)opened FIFO is a new writer session: its first bytes are a new
      // stream at frame 0, so any carried partial from the dead session must
      // not be glued onto it.
      this.pcmAligner.reset();
      this.resyncDiscardBytes = 0;
      this.resyncDiscardUntil = 0;
      this.awaitingStreamStart = false;
      // go-librespot's pipe output is UNPACED: it decodes and writes as fast as
      // it can (observed ~30x realtime). Reading that fast would race the bot's
      // realtime position model (bytes / 176400/s) to the end of the track
      // instantly. So read at most 1x realtime; the FIFO buffer then fills and
      // go-librespot blocks on write, pacing itself to our read rate.
      const rt = GoLibrespotManager.PCM_BYTES_PER_SEC;
      const maxBurst = Math.round(rt * 0.5); // allow a 500 ms catch-up burst
      let budget = 0;
      let last = Date.now();
      const refill = (): void => {
        const now = Date.now();
        const boosting = this.fastForwardBytes > 0 || this.resyncDiscardBytes > 0;
        const rate = boosting ? rt * GoLibrespotManager.FAST_FORWARD_RATE : rt;
        budget += ((now - last) / 1000) * rate;
        last = now;
        // Let the boosted reader pull at least a full buffer per turn; once
        // caught up the normal 500 ms cap resumes.
        const cap = boosting ? Math.max(maxBurst, bufSize) : maxBurst;
        if (budget > cap) budget = cap;
      };
      const readLoop = (): void => {
        if (this.captureFd !== fd) return;
        refill();
        const want = Math.min(bufSize, Math.floor(budget));
        if (want < 4096) {
          const t = setTimeout(readLoop, 20);
          t.unref?.();
          return;
        }
        const buf = Buffer.allocUnsafe(want);
        fs.read(fd, buf, 0, want, null, (rerr, bytesRead) => {
          if (this.captureFd !== fd) return;
          if (rerr || bytesRead === 0) {
            // Error or writer closed (go-librespot exited) — reopen shortly.
            try {
              fs.close(fd, () => {});
            } catch {
              /* ignore */
            }
            if (this.captureFd === fd) this.captureFd = null;
            retry();
            return;
          }
          budget -= bytesRead;
          const now = Date.now();
          let chunk = buf.subarray(0, bytesRead);
          if (this.awaitingStreamStart) {
            const gapMs = this.lastPcmAt > 0 ? now - this.lastPcmAt : 0;
            if (gapMs >= GoLibrespotManager.STREAM_START_GAP_MS) {
              // The decoder stalled to load the new track: this chunk is the
              // new stream's first bytes (frame-aligned at the writer). Drop
              // the old stream's carried partial frame instead of gluing it
              // onto the new stream — that glue byte-shifted whole tracks
              // into garble after manual skips.
              const carried = this.pcmAligner.carryBytes();
              this.pcmAligner.reset();
              this.awaitingStreamStart = false;
              this.resyncDiscardBytes = 0;
              if (carried > 0) {
                console.log(
                  `[golibrespot] stream-start resync after ${gapMs}ms gap — dropped ${carried}B carried partial frame`,
                );
              }
            } else if (now - this.resyncArmedAt > GoLibrespotManager.RESYNC_AWAIT_EXPIRY_MS) {
              // No load gap ever came (seamless/cache-instant switch): stop
              // watching rather than resetting at some later unrelated pause.
              this.awaitingStreamStart = false;
            }
          }
          this.lastPcmAt = now;
          // Backlog discard, in whole frames only, and only inside its short
          // window: past the deadline any remainder is cancelled so a fast
          // device switch can never eat the new track's intro.
          if (this.resyncDiscardBytes > 0) {
            if (now > this.resyncDiscardUntil) {
              this.resyncDiscardBytes = 0;
            } else {
              const drop = Math.floor(Math.min(this.resyncDiscardBytes, chunk.length) / 4) * 4;
              if (drop > 0) {
                this.resyncDiscardBytes -= drop;
                chunk = chunk.subarray(drop);
              }
            }
          }
          this.pcmBytes += chunk.length;
          // Align and skip in whole frames only. Pipe reads return arbitrary
          // byte counts, so a skip of min(budget, chunk) could discard an odd
          // number of bytes and byte-shift the rest of the stream into noise.
          const { data: out, skipped } = alignAndSkip(this.pcmAligner, chunk, this.fastForwardBytes);
          if (skipped > 0) this.fastForwardBytes -= skipped;
          if (out.length > 0) {
            try {
              this.pcmHandler?.(out);
            } catch {
              /* ignore */
            }
          }
          readLoop();
        });
      };
      readLoop();
    });
  }

  private closeCapture(): void {
    const fd = this.captureFd;
    this.captureFd = null;
    if (fd !== null) {
      try {
        fs.close(fd, () => {});
      } catch {
        /* ignore */
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.fastForwardBytes = 0;
    this.resyncDiscardBytes = 0;
    this.resyncDiscardUntil = 0;
    this.awaitingStreamStart = false;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.closeCapture();
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = null;
  }

  /** Set volume through go-librespot's local API (0-100). */
  async setVolume(v: number): Promise<void> {
    try {
      await fetch(this.api('/player/volume'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ volume: Math.max(0, Math.min(100, Math.round(v))) }),
      });
    } catch {
      /* ignore */
    }
  }

  /** Current playback state from the local API, or null. */
  async getState(): Promise<unknown> {
    try {
      const r = await fetch(this.api('/status'));
      return await r.json();
    } catch {
      return null;
    }
  }

  /**
   * Track URIs Spotify refused to stream ("media is restricted", region-locked,
   * unavailable on this account). `/player/play` returns 200 as soon as the load
   * job is queued, then go-librespot retries the track dozens of times and parks
   * itself at `paused: true, track: null` — the only place that names the cause is
   * stderr. Read just the last 32 KB so this is a sub-millisecond lookup.
   */
  getUnplayableUris(): Set<string> {
    const out = new Set<string>();
    try {
      const file = path.join(config.goLibrespotConfigDir, 'stderr.log');
      const size = fs.statSync(file).size;
      if (size <= 0) return out;
      const start = Math.max(0, size - 32_768);
      const buf = Buffer.alloc(size - start);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, start);
      } finally {
        fs.closeSync(fd);
      }
      const text = buf.toString('utf8');
      const re = /(?:skipping unplayable media: |failed creating stream for )(spotify:track:[A-Za-z0-9]+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) out.add(m[1]);
    } catch {
      /* stderr.log not written yet */
    }
    return out;
  }

  /**
   * Start playback of a Spotify URI via the local API.
   *
   * `positionMs` is passed to go-librespot's `/player/play`, which loads the
   * track paused, seeks to the offset and only then unpauses. That is atomic:
   * a separate `/player/seek` arriving while the track is still loading is
   * ignored by go-librespot ("no primary stream"), which made every crossfaded
   * track start from 0:00.
   */
  async playUri(uri: string, opts?: { positionMs?: number }): Promise<boolean> {
    this.fastForwardBytes = 0;
    const body: { uri: string; position?: number } = { uri };
    const position = Math.round(opts?.positionMs ?? 0);
    if (position > 0) body.position = position;
    return this.post('/player/play', body);
  }

  /**
   * Drop the next `ms` of decoded PCM from the FIFO while reading ahead faster
   * than realtime. Used at a crossfade handoff: the bridge has been playing the
   * incoming track's head while go-librespot loaded, so Spotify's output is
   * behind the bridge by the load latency. Fast-forwarding its first PCM makes
   * the two streams match when the bridge fades out. Passing 0 cancels a skip
   * that is still in progress.
   */
  fastForwardPcm(ms: number): void {
    if (ms <= 0) {
      this.fastForwardBytes = 0;
      return;
    }
    const bytes = Math.round((ms / 1000) * GoLibrespotManager.PCM_BYTES_PER_SEC);
    this.fastForwardBytes += Math.floor(bytes / 4) * 4;
  }

  /**
   * Arm a resync at a native track start: zero the position counter, cancel
   * any pending fast-forward, discard the FIFO backlog of the previous
   * stream (bounded — see resyncDiscardBytes), and watch for the new
   * stream's first chunk after the load gap to drop the aligner's carried
   * partial frame. Deliberately NO aligner reset here: the old track is
   * still flowing at arm time, and resetting mid-stream byte-shifts it
   * while doing nothing about the carry that exists at the actual switch.
   */
  resyncPcmStream(): void {
    this.pcmBytes = 0;
    this.fastForwardBytes = 0;
    this.resyncDiscardBytes = Math.floor(GoLibrespotManager.RESYNC_BACKLOG_CAP_BYTES / 4) * 4;
    this.resyncDiscardUntil = Date.now() + GoLibrespotManager.RESYNC_DISCARD_WINDOW_MS;
    this.awaitingStreamStart = true;
    this.resyncArmedAt = Date.now();
  }

  async pausePlayback(): Promise<void> {
    await this.post('/player/pause', {});
  }

  async resumePlayback(): Promise<void> {
    await this.post('/player/resume', {});
  }

  async seekMs(ms: number): Promise<void> {
    await this.post('/player/seek', { position: Math.max(0, Math.round(ms)) });
  }

  private async post(pathname: string, body: unknown): Promise<boolean> {
    try {
      const r = await fetch(this.api(pathname), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return r.ok;
    } catch {
      return false;
    }
  }

  /** Rename the device: rewrites config.yml and restarts go-librespot. */
  setDeviceName(name: string): void {
    const clean =
      name
        .replace(/[\r\n"]/g, '')
        .slice(0, 32)
        .trim() || 'Vaporzr';
    try {
      const cfgPath = path.join(config.goLibrespotConfigDir, 'config.yml');
      let cfg = fs.readFileSync(cfgPath, 'utf8');
      cfg = /^device_name:/m.test(cfg)
        ? cfg.replace(/^device_name:.*/m, `device_name: "${clean}"`)
        : `device_name: "${clean}"\n${cfg}`;
      fs.writeFileSync(cfgPath, cfg);
    } catch {
      /* ignore */
    }
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = null;
    this.closeCapture();
    void this.start();
  }
}
