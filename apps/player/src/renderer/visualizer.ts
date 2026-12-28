import butterchurn, { type Visualizer } from 'butterchurn';
import butterchurnPresets from 'butterchurn-presets';
import butterchurnPresetsExtra from 'butterchurn-presets/lib/butterchurnPresetsExtra.min.js';
import butterchurnPresetsExtra2 from 'butterchurn-presets/lib/butterchurnPresetsExtra2.min.js';
import type { CommandMessage, PlaybackState } from '@vaporzr/shared';
import { emptyState } from '@vaporzr/shared';
import { WsClient } from './wsClient';
import { moodColor, SynthOverlay, type SynthLevels } from './synthwave';
import { drawQr } from './qr';

const port = Number(new URLSearchParams(window.location.search).get('port') ?? '4876');
const OVERLAY = new URLSearchParams(window.location.search).get('overlay') === '1';
const SCREENSAVER = new URLSearchParams(window.location.search).get('screensaver') === '1';
/** Chromeless capture mode for OBS: no cursor, no controls, fixed window. */
const BROADCAST = new URLSearchParams(window.location.search).get('broadcast') === '1';
/** Explicit socket URL (wss://host/ws) for a bot on another machine. */
const WS_URL = new URLSearchParams(window.location.search).get('ws') ?? undefined;
/** Where to fetch the Endless Wave wallpaper + poster. Follows the socket host so
 *  a remote bot still serves its own assets; falls back to the local bot port. */
const ASSET_BASE = (() => {
  if (WS_URL) {
    try {
      const u = new URL(WS_URL);
      return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
    } catch {
      /* malformed URL — fall through to the local bot */
    }
  }
  return `http://127.0.0.1:${port}`;
})();

const canvas = document.getElementById('viz') as HTMLCanvasElement;
const ewCanvas = document.getElementById('ew') as HTMLCanvasElement;
const ewVideo = document.getElementById('ew-video') as HTMLVideoElement;
const btnSynth = document.getElementById('btn-synth') as HTMLButtonElement;
const status = document.getElementById('status') as HTMLDivElement;
const streamCanvas = document.createElement('canvas');
const streamCtx = streamCanvas.getContext('2d')!;
streamCanvas.width = 960;
streamCanvas.height = 540;

const pip = document.getElementById('pip') as HTMLDivElement;
const pipTitle = document.getElementById('pip-title') as HTMLSpanElement;
const pipClose = document.getElementById('pip-close') as HTMLButtonElement;
const pipVideo = document.getElementById('pip-video') as HTMLVideoElement;
const pipVideoB = document.getElementById('pip-video-b') as HTMLVideoElement;
const pipArt = document.getElementById('pip-art') as HTMLImageElement;
const pipMv = document.getElementById('pip-video-mv') as HTMLVideoElement;
const pipBadge = document.getElementById('pip-badge') as HTMLSpanElement;

// Compact corner "now playing" chip (title + artist + progress).
const nowPlaying = document.getElementById('now-playing') as HTMLDivElement;
const npDot = document.getElementById('np-dot') as HTMLSpanElement;
const npTitle = document.getElementById('np-title') as HTMLSpanElement;
const npMeta = document.getElementById('np-meta') as HTMLSpanElement;
const npFill = document.getElementById('np-fill') as HTMLSpanElement;

const controls = document.getElementById('controls') as HTMLDivElement;
const controlsToggle = document.getElementById('controls-toggle') as HTMLButtonElement;
const ctrlTitle = document.getElementById('ctrl-title') as HTMLSpanElement;
const ctrlMeta = document.getElementById('ctrl-meta') as HTMLSpanElement;
const ctrlNext = document.getElementById('ctrl-next') as HTMLDivElement;
const ctrlSeek = document.getElementById('ctrl-seek') as HTMLInputElement;
const ctrlTime = document.getElementById('ctrl-time') as HTMLSpanElement;
const btnPlay = document.getElementById('btn-play') as HTMLButtonElement;
const btnPrev = document.getElementById('btn-prev') as HTMLButtonElement;
const btnNext = document.getElementById('btn-next') as HTMLButtonElement;
const btnShuffle = document.getElementById('btn-shuffle') as HTMLButtonElement;
const btnWave = document.getElementById('btn-wave') as HTMLButtonElement;
const btnPreset = document.getElementById('btn-preset') as HTMLButtonElement;
const btnPresetBack = document.getElementById('btn-preset-back') as HTMLButtonElement;
const btnPresetShuffle = document.getElementById('btn-preset-shuffle') as HTMLButtonElement;
const presetToast = document.getElementById('preset-toast') as HTMLDivElement;
const btnSfx = {
  airhorn: document.getElementById('btn-sfx-airhorn') as HTMLButtonElement,
  drop: document.getElementById('btn-sfx-drop') as HTMLButtonElement,
  riser: document.getElementById('btn-sfx-riser') as HTMLButtonElement,
  reverse: document.getElementById('btn-sfx-reverse') as HTMLButtonElement,
  boom: document.getElementById('btn-sfx-boom') as HTMLButtonElement,
  zap: document.getElementById('btn-sfx-zap') as HTMLButtonElement,
  applause: document.getElementById('btn-sfx-applause') as HTMLButtonElement,
  countdown: document.getElementById('btn-sfx-countdown') as HTMLButtonElement,
};
const btnDjToggle = document.getElementById('btn-dj-toggle') as HTMLButtonElement;
const ctrlVol = document.getElementById('ctrl-vol') as HTMLInputElement;
const addInput = document.getElementById('add-input') as HTMLInputElement;
const btnAdd = document.getElementById('btn-add') as HTMLButtonElement;
const btnAddPlay = document.getElementById('btn-add-play') as HTMLButtonElement;
// Visual controls (Phase 2 parity with the web visualizer).
const btnPace = document.getElementById('btn-pace') as HTMLButtonElement;
const btnCalm = document.getElementById('btn-calm') as HTMLButtonElement;
const btnLock = document.getElementById('btn-lock') as HTMLButtonElement;
const btnPresets = document.getElementById('btn-presets') as HTMLButtonElement;
const btnBars = document.getElementById('btn-bars') as HTMLButtonElement;
const btnJamQr = document.getElementById('btn-jamqr') as HTMLButtonElement;
const sensSlider = document.getElementById('sens') as HTMLInputElement;
const sensVal = document.getElementById('sens-val') as HTMLSpanElement | null;
const swatchBar = document.getElementById('swatches') as HTMLSpanElement;
const guildBar = document.getElementById('guild-bar') as HTMLDivElement;
const presetPicker = document.getElementById('preset-picker') as HTMLDivElement;
const presetSearch = document.getElementById('preset-search') as HTMLInputElement;
const presetList = document.getElementById('preset-list') as HTMLDivElement;
// Bar layer (a scene that needs neither butterchurn nor an audio device).
const barsCanvas = document.getElementById('bars') as HTMLCanvasElement;
const barCtx = barsCanvas.getContext('2d');
/** Bar layer on: the visuals stay alive with no audio coming in at all. */
let barMode = false;
/** Bar-layer palette, kept in step with the theme by applyTheme(). */
let barAccent = '#6a5cff';
let barAccent2 = '#22d3ee';
let barGlow = 'rgba(106, 92, 255, 0.45)';
const winPass = document.getElementById('win-pass') as HTMLButtonElement;
const winHide = document.getElementById('win-hide') as HTMLButtonElement;

let visualizer: Visualizer | null = null;
let audioContext: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let streamEnabled = false;
let forwardEnabled = false;
let forwardSource: 'loopback' | 'pip' = 'loopback';
let waveMode: 'off' | 'basic' | 'smart' = 'off';
let frameTimer: number | null = null;
let stateTimer: number | null = null;
let presets: Record<string, unknown> = {};
let presetNames: string[] = [];
let currentPresetIndex = 0;
let presetCycle: number | null = null;
/** Seconds each visual stays up before auto-advancing (panel-controlled). */
let presetCycleSec = 45;

// YouTube playback state (two video elements enable crossfade between tracks)
let ytUri: string | null = null;
let ytTitle = '';
let ytImage = '';
let ytVolume = 100;
let pipVisible = false;
let activeVideo: HTMLVideoElement = pipVideo;
let videoGainA: GainNode | null = null;
let videoGainB: GainNode | null = null;
/** Preloaded (buffered) next video, ready to crossfade to instantly. */
let preloaded: { video: HTMLVideoElement; uri: string } | null = null;

// ---- Bridge PCM streaming (Option C: bridge feeds primary guild audio to butterchurn) ----
let loopbackGain: GainNode | null = null;
let sensitivityGain: GainNode | null = null;
let currentSensitivity = 1.0;
/** A sensitivity the user picked HERE. Once set it wins over the server's
 *  broadcasts, mirroring the web visualizer's `vzSens` override — otherwise a
 *  guest's slider change is snapped straight back by the next broadcast. */
let sensOverride: number | null = null;
/** Latest mood palette from the bot (V@mood), or null for the static theme. */
let moodPalette: { hue: number; sat: number; light: number } | null = null;
let bridgePcmActive = false;
let pcmSilenceTimer: number | null = null;
let pcmNextTime = 0;
let remoteBars: number[] | null = null;
let remoteBarsAt = 0;
const PCM_MAX_LEAD_SEC = 0.6;
const PCM_SILENCE_MS = 2000;

const client = new WsClient({
  port,
  url: WS_URL,
  role: 'visualizer',
  name: 'vaporzr-visualizer',
  onMessage: (msg) => {
    if (msg.type === 'visuals:enabled') {
      streamEnabled = msg.enabled;
      if (streamEnabled) startFrameStream();
      else stopFrameStream();
    } else if (msg.type === 'audio:forward') {
      forwardEnabled = msg.enabled;
      if (!forwardEnabled && audioContext && audioContext.state === 'running') {
        // keep the analyser alive for visuals; no-op
      }
      log(forwardEnabled ? 'Forwarding audio to Discord voice' : 'Audio forwarding disabled');
    } else if (msg.type === 'theme') {
      applyTheme(msg.theme);
    } else if (msg.type === 'burst:start') {
      void captureBurst(msg.durationMs ?? 3000);
    } else if (msg.type === 'cmd') {
      handleCmd(msg as CommandMessage);
    } else if (msg.type === 'state:update') {
      handleState(msg.state);
    } else if (msg.type === 'queue:update') {
      latestQueue = msg.queue;
      updateNextLine();
    } else if (msg.type === 'deck:state') {
      renderDeckStrip(msg.state);
    } else if (msg.type === 'endlesswave') {
      setWaveMode(msg.mode ?? (msg.active ? 'smart' : 'off'));
    } else if (msg.type === 'snapshot') {
      if (msg.state) handleState(msg.state);
      setDjEnabled(!!msg.djEnabled);
      if (msg.queue) {
        latestQueue = msg.queue;
        updateNextLine();
      }
      // Apply the server's current theme + reactivity up front. Without this the
      // player sat on its own defaults until someone happened to change them,
      // which is part of why it looked different from the web visualizer.
      if (msg.theme) applyTheme(msg.theme);
      if (typeof msg.sensitivity === 'number' && sensOverride == null) applySensitivity(msg.sensitivity);
      // A snapshot only ever AUTO-ENABLES the scene (EW is on) — same rule as
      // the web visualizer: only a live 'endlesswave' broadcast may turn it off.
      if (msg.endlesswaveMode) setWaveMode(msg.endlesswaveMode);
      else if (msg.endlesswave === true) handleEndlessWave(true);
      if (typeof msg.presetCycle === 'number') setPresetCycle(msg.presetCycle, false);
      if (typeof (msg as { deckUrl?: string }).deckUrl === 'string') {
        deckUrl = (msg as { deckUrl?: string }).deckUrl ?? '';
      }
      // A late joiner picks up whatever the bridge is showing right now.
      if (msg.preset) showNamedPreset(msg.preset.name, 0.6);
      if (msg.guilds) setGuilds(msg.guilds, msg.primaryGuildId);
      // The bridge tells us when we connected without the share key. A guest has
      // every `cmd` dropped, so say it out loud instead of failing silently —
      // that silence is exactly what made the player look like it had no controls.
      if (msg.guest) {
        log('Guest mode — the bot is keyed, so controls are ignored. Restart with VAPORZR_KEY=… (or --key=…)');
        setGuestMode();
      }
    } else if (msg.type === 'dj:update') {
      setDjEnabled(msg.enabled);
    } else if (msg.type === 'audio:pcm') {
      queueBridgePcm(msg.data);
    } else if (msg.type === 'visuals:bars') {
      remoteBars = msg.bars;
      remoteBarsAt = Date.now();
    } else if (msg.type === 'visuals:sensitivity') {
      if (sensOverride == null) applySensitivity(msg.multiplier);
    } else if (msg.type === 'visuals:mood') {
      // Mood-reactive palette (V@mood). The web visualizer has always honoured
      // this; the player never handled it, so its colours stayed static.
      applyMood(msg.on === false ? null : { hue: msg.hue, sat: msg.sat, light: msg.light });
    } else if (msg.type === 'preset:nav') {
      if (msg.action === 'prev') previousPreset(1.2);
      else if (msg.action === 'shuffle') shufflePreset(1.5);
      else nextPreset(1.5);
    } else if (msg.type === 'preset:show') {
      // The bridge named the preset: everyone loads this exact one.
      showNamedPreset(msg.name, 2.5);
    } else if (msg.type === 'preset:cycle') {
      setPresetCycle(msg.seconds, false);
    } else if (msg.type === 'jam:presence') {
      if (msg.joinPath) jamJoinPath = msg.joinPath;
      jamJoinUrl = msg.joinUrl || '';
      renderJamQr();
    } else if (msg.type === 'panel:notice') {
      // Feedback for the add row: the bridge copies its panel toasts to the
      // socket that asked, so a failed search is visible right here. The
      // connect-time guest notice is handled by the snapshot instead.
      const extra = msg as { notice?: string };
      if (extra.notice !== 'guest') showPresetName(msg.text);
    }
  },
});

function log(msg: string): void {
  console.log('[vaporzr-visualizer]', msg);
  status.textContent = msg;
}

// ---- DJ soundboard ----

let djEnabled = false;

function setDjEnabled(enabled: boolean): void {
  djEnabled = enabled;
  btnDjToggle.classList.toggle('active', enabled);
  btnDjToggle.textContent = enabled ? '🎛' : '🎚';
  btnDjToggle.title = enabled ? 'DJ soundboard ON — click to disable' : 'DJ soundboard OFF — click to enable';
  for (const btn of Object.values(btnSfx)) {
    btn.classList.toggle('disabled', !enabled);
  }
}

// ---- Sensitivity ----

// The player keeps a smoother analyser than the web visualizer on purpose: it
// drives a full-window scene on a desktop GPU, where a lower smoothing constant
// reads as jitter rather than energy.
//
// Reactivity is a plain pre-gain (0.5x-1.5x). It used to run through a hard
// limiter (-12 dB, 6:1) that squashed almost the whole slider range: 0.5x and
// 1.5x landed within ~1 dB of each other on the analyser, so dragging the
// slider looked like it did nothing. The limiter is now a gentle soft-knee
// stage that only catches the last few dB, so the slider is audible again
// without pinning every band at 255.
function sensitivityGainFor(multiplier: number): number {
  return multiplier * 0.9;
}

function smoothingFor(multiplier: number): number {
  // More reactivity => less smoothing, within a range that still reads as
  // energy rather than jitter on a full-window scene.
  return Math.min(0.9, Math.max(0.55, 0.88 - (multiplier - 0.5) * 0.2));
}

function applySensitivity(multiplier: number): void {
  const m = Math.max(0.5, Math.min(1.5, Number.isFinite(multiplier) ? multiplier : 1));
  currentSensitivity = m;
  if (sensitivityGain) {
    const target = sensitivityGainFor(m);
    if (audioContext) sensitivityGain.gain.setTargetAtTime(target, audioContext.currentTime, 0.03);
    else sensitivityGain.gain.value = target;
  }
  const smoothing = smoothingFor(m);
  if (analyser) analyser.smoothingTimeConstant = smoothing;
  try {
    localStorage.setItem('vaporzr.sensitivity', String(m));
  } catch {}
  // Keep the slider honest when the value arrives from the bot (snapshot) or
  // another panel, not just from this window's own drag.
  if (sensSlider) sensSlider.value = String(m);
  if (sensVal) sensVal.textContent = `${m.toFixed(2)}×`;
  log(`Reactivity set to ${m.toFixed(2)}x (smoothing ${smoothing.toFixed(2)})`);
}

/** Lock the current visual: the carousel stops advancing (this viewer only). */
let presetLocked = false;

/** Last time the bridge successfully named a preset. While it is fresh the
 *  bridge owns the pace, so the local carousel stays quiet; when the bridge goes
 *  quiet the local carousel takes over again. The old code flipped a permanent
 *  `bridgeDriven` flag instead, so one bridge-named preset disabled local
 *  auto-advance forever — if the bridge then stalled, or named a preset this
 *  build did not have, the visuals sat on one scene indefinitely. */
let lastBridgePresetAt = 0;

/** Resolve a preset name, tolerating case/whitespace drift between builds. */
function findPresetIndex(name: string): number {
  const i = presetNames.indexOf(name);
  if (i >= 0) return i;
  const want = name.trim().toLowerCase();
  if (!want) return -1;
  return presetNames.findIndex((n) => n.trim().toLowerCase() === want);
}

/** Load the exact preset the bridge named, so every surface shows the same
 *  visual. A viewer who locked one keeps it — a deliberate local choice. */
function showNamedPreset(name: string, blend: number): boolean {
  if (presetLocked) return false;
  const i = findPresetIndex(name);
  if (i < 0) {
    // The bridge named a visual this build does not have (its library can be
    // newer than the bundled packs). It still wants a change, so turn the page
    // locally — ONCE. This used to schedule an extra advance while the local
    // fallback timer was also running, which made every bridge beat advance
    // twice and the pace feel nothing like the setting.
    lastBridgePresetAt = Date.now();
    startPresetCycle();
    if (presetNames.length) nextPreset(blend);
    return false;
  }
  lastBridgePresetAt = Date.now();
  // Restart the fallback clock on every bridge beat, so the local timer only
  // fires after a full silent beat (see startPresetCycle).
  startPresetCycle();
  loadPresetAt(i, blend);
  return true;
}

/** (Re)start the preset carousel at the configured pace. 0 = manual.
 *
 *  The bridge normally advances every surface together; this local timer is a
 *  fallback that stays quiet while bridge `preset:show` messages keep arriving.
 *  It fires only after the bridge has been silent for a full interval plus a
 *  grace margin, which keeps a dead/desynced bridge from freezing the show
 *  without double-advancing while the bridge is healthy. */
function startPresetCycle(): void {
  if (presetCycle) window.clearInterval(presetCycle);
  presetCycle = null;
  if (presetCycleSec <= 0) return;
  const intervalMs = Math.max(4000, presetCycleSec * 1000);
  presetCycle = window.setInterval(() => {
    // A locked visual stays put — the same rule the web visualizer uses.
    if (presetLocked) return;
    if (lastBridgePresetAt && Date.now() - lastBridgePresetAt < intervalMs * 1.6) return;
    nextPreset(2.5);
  }, intervalMs);
}

/** Panel-driven dwell time — the same global setting the web visualizer uses.
 *  The panel is the source of truth: a local pace chosen with the button is
 *  remembered as a starting value, but a live panel change always applies.
 *  (The old "local override wins" rule made the panel's 15s/30s/45s look
 *  ignored on a player that had ever picked a pace itself.) */
function setPresetCycle(secs: number, persist = true): void {
  presetCycleSec = Math.max(0, Math.min(600, Math.round(secs || 0)));
  if (persist) {
    try {
      localStorage.setItem('vaporzr.presetCycle', String(presetCycleSec));
    } catch {}
  }
  startPresetCycle();
  updateVisualButtons();
  log(`Preset pace: ${presetCycleSec > 0 ? `${presetCycleSec}s per visual` : 'manual'}`);
}

// ---- Endless Wave synthwave scene (VISUALDON DeLorean) ----

let synthOverlay: SynthOverlay | null = null;
let synthActive = false;
let synthBars: number[] = new Array(24).fill(0);
let synthBass = 0;
let synthMid = 0;
let synthTreble = 0;
let synthPrevBass = 0;
let synthKickBoost = 0;
let synthKickAt = 0;
let synthBpm = 124;
let synthEnergy = 0;
let freqData: Uint8Array<ArrayBuffer> | null = null;
const prefersReducedMotion =
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Per-frame bass/mid/treble + kick/BPM estimate from the shared analyser. */
function sampleLevels(): SynthLevels {
  // Kick pulses decay every frame so the glow breathes with the beat instead of
  // latching at max (matches drawSynth in the web visualizer).
  synthKickBoost = Math.max(0, synthKickBoost * 0.9);
  if (analyser) {
    if (!freqData || freqData.length !== analyser.frequencyBinCount) {
      freqData = new Uint8Array(analyser.frequencyBinCount);
    }
    analyser.getByteFrequencyData(freqData);
    const n = freqData.length;
    const data = freqData;
    const avg = (from: number, to: number): number => {
      const lo = Math.max(0, from);
      const hi = Math.min(n, to);
      if (hi <= lo) return 0;
      let s = 0;
      for (let i = lo; i < hi; i++) s += data[i];
      return s / (hi - lo) / 255;
    };
    // fftSize 2048 @ 48kHz -> ~23.4Hz/bin: bass 60-370Hz, mid 370Hz-3.1kHz,
    // treble 3.1-12kHz. Same smoothing + kick logic as the web visualizer.
    synthBass += (avg(2, 16) - synthBass) * 0.4;
    synthMid += (avg(16, 132) - synthMid) * 0.35;
    synthTreble += (avg(132, 512) - synthTreble) * 0.5;
    synthEnergy = (synthBass + synthMid + synthTreble) / 3;
    // 24 log-spaced spectrum bars for the overlay (mirrors the web feed shape).
    for (let i = 0; i < 24; i++) {
      const lo = Math.min(n - 1, Math.floor(2 * Math.pow(1.32, i)));
      const hi = Math.min(n, Math.max(lo + 1, Math.floor(2 * Math.pow(1.32, i + 1))));
      synthBars[i] += (avg(lo, hi) - synthBars[i]) * 0.35;
    }
    // Fallback to the bridge's 8 fps spectrum bars when local/PCM audio is silent.
    if (synthEnergy < 0.01 && remoteBars && remoteBars.length > 0 && Date.now() - remoteBarsAt < 1500) {
      const m = Math.min(24, remoteBars.length);
      for (let i = 0; i < m; i++) {
        synthBars[i] += ((remoteBars[i] ?? 0) - synthBars[i]) * 0.45;
      }
      const bAvg = (a: number, b: number): number => {
        let s = 0;
        const end = Math.min(m, b);
        if (end <= a) return 0;
        for (let i = a; i < end; i++) s += synthBars[i];
        return s / (end - a);
      };
      synthBass = bAvg(0, 5);
      synthMid = bAvg(5, 15);
      synthTreble = bAvg(15, 24);
      synthEnergy = (synthBass + synthMid + synthTreble) / 3;
    }
    if (synthBass > 0.16 && synthBass - synthPrevBass >= 0.045) {
      const now = Date.now();
      if (now - synthKickAt > 250) {
        if (synthKickAt && now - synthKickAt > 400) {
          const iv = 60000 / (now - synthKickAt);
          synthBpm = Math.max(70, Math.min(180, synthBpm * 0.7 + iv * 0.3));
        }
        synthKickAt = now;
        synthKickBoost = Math.min(1, synthKickBoost + 1);
      }
    }
    synthPrevBass = synthBass;
  }
  return {
    bass: synthBass,
    mid: synthMid,
    treble: synthTreble,
    kickBoost: synthKickBoost,
    bpm: synthBpm,
    energy: synthEnergy,
    mood: moodPalette,
  };
}

function setSynthActive(on: boolean): void {
  synthActive = on;
  ewCanvas.style.display = on ? 'block' : 'none';
  ewVideo.style.display = on ? 'block' : 'none';
  btnSynth.classList.toggle('active', on);
  if (on && !prefersReducedMotion) {
    void ewVideo.play().catch(() => {
      /* autoplay blocked until the next user gesture */
    });
  } else {
    ewVideo.pause();
  }
}

function handleEndlessWave(active: boolean): void {
  if (active) {
    btnSynth.classList.add('ew-revealed');
    if (!synthActive) setSynthActive(true);
  } else if (synthActive) {
    setSynthActive(false);
  }
}

/** Update the autoplay cycler button + the Endless Wave scene. */
/**
 * "On air" strip for the live decks. The player is often the only screen the DJ
 * can see while mixing, so it mirrors which deck is live, the tempo match and
 * any loop/lock instead of showing the idle queue.
 */
let deckStrip: HTMLElement | null = null;
let deckStripHiddenAt = 0;
/** Absolute deck page URL reported by the bot (falls back to the bridge origin). */
let deckUrl = '';
function renderDeckStrip(state: {
  active?: boolean;
  crossfader?: number;
  sync?: { master: string; follower: string; driftMs: number } | null;
  a?: { source?: { title?: string } | null; bpm?: number | null; playing?: boolean; loop?: unknown };
  b?: { source?: { title?: string } | null; bpm?: number | null; playing?: boolean; loop?: unknown };
}): void {
  const live = Boolean(state.active) && Boolean((state.a && state.a.source) || (state.b && state.b.source));
  if (!live) {
    if (deckStrip) {
      deckStrip.style.opacity = '0';
      deckStripHiddenAt = Date.now();
    }
    return;
  }
  if (!deckStrip) {
    deckStrip = document.createElement('div');
    deckStrip.id = 'deck-strip';
    deckStrip.style.cssText =
      'position:fixed;left:14px;bottom:14px;z-index:20;display:flex;gap:10px;align-items:center;' +
      'padding:7px 11px;border-radius:11px;font:600 12px/1.2 system-ui,sans-serif;color:#e8ecf8;' +
      'background:rgba(10,12,24,.82);border:1px solid rgba(255,255,255,.12);' +
      'backdrop-filter:blur(8px);transition:opacity .3s;pointer-events:none';
    const text = document.createElement('span');
    text.id = 'deck-strip-text';
    const link = document.createElement('a');
    link.id = 'deck-strip-link';
    link.textContent = 'Decks →';
    link.target = '_blank';
    link.rel = 'noopener';
    link.style.cssText = 'color:#00f0ff;text-decoration:none;pointer-events:auto;white-space:nowrap';
    link.style.display = 'none';
    deckStrip.appendChild(text);
    deckStrip.appendChild(link);
    document.body.appendChild(deckStrip);
  }
  // Only offer the link when the bot gave us an absolute URL (the Electron shell
  // hands http(s) links to the system browser; a file:// href goes nowhere).
  const link = deckStrip.querySelector<HTMLAnchorElement>('#deck-strip-link');
  if (link) {
    if (/^https?:\/\//i.test(deckUrl)) {
      link.href = deckUrl;
      link.style.display = '';
    } else {
      link.style.display = 'none';
    }
  }
  const xf = Math.round((state.crossfader ?? 0.5) * 100);
  const deck = (id: 'A' | 'B', slot: NonNullable<typeof state.a>): string => {
    if (!slot?.source) return `${id} —`;
    const bpm = slot.bpm ? `${Math.round(slot.bpm)}` : '…';
    return `${id} ${slot.playing ? '▶' : '⏸'} ${slot.source.title ?? ''} · ${bpm}`;
  };
  const lock = state.sync ? ` · 🔒 ${state.sync.driftMs > 0 ? '+' : ''}${state.sync.driftMs}ms` : '';
  const text = deckStrip.querySelector<HTMLElement>('#deck-strip-text');
  if (text) {
    text.textContent = `${deck('A', state.a ?? {})}   |   ${deck('B', state.b ?? {})}   |   fader ${xf}%${lock}`;
  }
  deckStrip.style.opacity = '1';
  deckStripHiddenAt = Date.now();
}

function setWaveMode(mode: 'off' | 'basic' | 'smart'): void {
  waveMode = mode;
  if (btnWave) {
    btnWave.textContent = mode === 'smart' ? '🌊' : mode === 'basic' ? '🎵' : '🚫';
    btnWave.classList.toggle('active', mode !== 'off');
    btnWave.title = `Autoplay: ${mode} — click to cycle`;
  }
  handleEndlessWave(mode !== 'off');
}

// ---- Controls overlay ----

let latestState: PlaybackState = emptyState();
/** Local receipt time of `latestState`, for extrapolating position. The bot's
 *  `updatedAt` is stamped on ITS clock, so subtracting it from OUR clock breaks
 *  for a remote bot (freezes when the bot is ahead, races when behind). */
let latestStateAt = 0;

/** The queue cursor the bridge broadcasts — just enough for the up-next line. */
interface QueueLite {
  tracks: Array<{ name?: string; artists?: string[] }>;
  currentIndex: number;
}
let latestQueue: QueueLite | null = null;

/**
 * "Up next" under the now-playing controls — same rule as the web visualizer
 * and the bot's queue: the first waiting row is currentIndex + 1 (row 0 when
 * nothing has started yet). Hidden while the queue is empty or finished.
 */
function updateNextLine(): void {
  const q = latestQueue;
  let next: { name?: string; artists?: string[] } | undefined;
  if (q && q.tracks.length > 0) {
    let i = (typeof q.currentIndex === 'number' ? q.currentIndex : -1) + 1;
    if (i < 0) i = 0;
    next = q.tracks[i];
  }
  if (next?.name) {
    ctrlNext.textContent = next.name + (next.artists && next.artists.length > 0 ? ` — ${next.artists.join(', ')}` : '');
    ctrlNext.classList.remove('hidden');
  } else {
    ctrlNext.textContent = '';
    ctrlNext.classList.add('hidden');
  }
}
let controlsVisible = true;
let controlsTimer: number | null = null;
/** Last non-zero volume, so M can mute and restore. */
let lastVolume = 50;

/** Nudge reactivity by one step (the [ and ] shortcuts). */
function stepSensitivity(delta: number): void {
  const cur = sensOverride ?? currentSensitivity;
  const next = Math.max(0.5, Math.min(1.5, Math.round((cur + delta) * 100) / 100));
  sensOverride = next;
  applySensitivity(next);
  sendCmd('sensitivity', { sensitivity: next });
}

function sendCmd(command: CommandMessage['command'], extra: Partial<CommandMessage> = {}): void {
  client.send({ type: 'cmd', command, ...extra });
}

/**
 * Trailing-edge throttle for slider commands. The bridge rate-limits commands
 * per socket, and one full drag used to spend the whole burst allowance — the
 * next play/pause was then dropped for seconds ("the controls stopped working").
 * Local feedback stays instant; only the network send is coalesced.
 */
function throttled(fn: (value: number) => void, ms = 120): { send: (v: number) => void; flush: () => void } {
  let last = 0;
  let pending: number | null = null;
  let timer: number | null = null;
  return {
    send(v: number): void {
      pending = v;
      const now = Date.now();
      if (now - last < ms) {
        if (timer == null) {
          timer = window.setTimeout(
            () => {
              timer = null;
              if (pending != null) fn(pending);
              pending = null;
              last = Date.now();
            },
            ms - (now - last),
          );
        }
        return;
      }
      last = now;
      pending = null;
      fn(v);
    },
    flush(): void {
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (pending != null) {
        fn(pending);
        pending = null;
        last = Date.now();
      }
    },
  };
}

function fmtTime(ms: number): string {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function setControlsVisible(visible: boolean): void {
  controlsVisible = visible;
  controls.classList.toggle('visible', visible);
  controlsToggle.classList.toggle('on', visible);
}

function updateControls(): void {
  const st = latestState;
  const track = st.track;
  ctrlTitle.textContent = track?.name || 'Nothing playing';
  ctrlMeta.textContent = track ? track.artists?.join(', ') || 'Unknown artist' : '';
  btnPlay.textContent = st.playing ? '⏸' : '▶';
  btnShuffle.classList.toggle('active', st.shuffle);

  const durMs = st.durationMs || 0;
  const max = Math.max(1, Math.round(durMs / 1000));
  if (!ctrlSeek.matches(':active')) {
    let pos = st.positionMs || 0;
    if (st.playing) pos += Math.max(0, Date.now() - (latestStateAt || Date.now()));
    ctrlSeek.value = String(Math.min(max, Math.round(pos / 1000)));
  }
  ctrlTime.textContent = `${fmtTime(Number(ctrlSeek.value) * 1000)} / ${fmtTime(durMs)}`;
  ctrlSeek.max = String(max);
  const vol = st.volume ?? 50;
  if (vol > 0) lastVolume = vol;
  if (document.activeElement !== ctrlVol) ctrlVol.value = String(vol);
  btnShuffle.classList.toggle('disabled', !track);
  btnPlay.classList.toggle('disabled', !track);
  btnPrev.classList.toggle('disabled', !track);
  btnNext.classList.toggle('disabled', !track);
  paintNowPlaying(st);
  // Drift-correct the muted music video from the same 500ms tick as the seek
  // bar, so it stays with the audio even when no state broadcast arrives.
  syncMusicVideo(st);
}

// ---- Compact corner now-playing chip ----
//
// The PIP card is great when you want artwork, but it is a big top-right panel
// and it hides its own artist line. This chip is the always-there answer: a
// small glass pill in the top-left with the title, artist, source dot and a
// hairline progress bar. Long titles marquee instead of truncating to nothing,
// and clicking the chip shows/hides the PIP artwork.

let npEnabled = true;
let npKey = '';

function setNowPlayingEnabled(on: boolean): void {
  npEnabled = on;
  document.body.classList.toggle('np-off', !on);
  try {
    localStorage.setItem('vaporzr.nowPlaying', on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  log(on ? 'Now-playing chip shown' : 'Now-playing chip hidden (N to restore)');
}

function paintNowPlaying(st: PlaybackState): void {
  const t = st.track;
  if (!t) {
    nowPlaying.classList.add('hidden');
    npKey = '';
    return;
  }
  nowPlaying.classList.remove('hidden');
  const key = `${t.uri}|${t.name}|${(t.artists || []).join(',')}|${t.source}|${t.album ?? ''}`;
  if (key !== npKey) {
    npKey = key;
    npTitle.textContent = t.name || 'Unknown track';
    const artist = (t.artists || []).join(', ');
    npMeta.textContent = [artist || 'Unknown artist', t.album].filter(Boolean).join(' · ');
    npDot.classList.toggle('yt', t.source === 'youtube');
  }
  // Measure while the chip is actually laid out. It is display:none when idle,
  // in overlay mode, or toggled off — a measurement then would read zero width,
  // so skip and let the next tick catch up once it is visible.
  if (nowPlaying.getClientRects().length > 0) {
    // The clipping box is the .np-line wrapper, not the inline title itself.
    const box = npTitle.parentElement;
    const overflow = npTitle.scrollWidth - (box?.clientWidth ?? 0);
    const on = overflow > 2;
    if (on) {
      // Scale the speed to the overflow so a long title does not crawl forever.
      nowPlaying.style.setProperty('--np-shift', `-${overflow}px`);
      nowPlaying.style.setProperty('--np-dur', `${Math.max(6, overflow / 26).toFixed(1)}s`);
    }
    nowPlaying.classList.toggle('marquee', on);
  }
  const dur = st.durationMs || t.durationMs || 0;
  let pos = st.positionMs || 0;
  if (st.playing) pos += Math.max(0, Date.now() - (latestStateAt || Date.now()));
  npFill.style.width = dur > 0 ? `${Math.min(100, (pos / dur) * 100).toFixed(1)}%` : '0%';
}

// ---- Visual controls (theme, reactivity, pace, calm, lock, browser) ----
//
// Parity with the web visualizer's dock: the Electron player used to only be a
// playback controller and could not touch its own visuals. Everything here
// mirrors apps/bot/public/viz.html — the server-backed bits (theme, reactivity,
// guild) send commands, the per-viewer bits (pace, calm, lock, browse) stay local.

/** The bot's themes, mirroring apps/bot/src/themes.ts. Swatches only send the
 *  id; the server resolves it and broadcasts the real palette back. */
const THEMES: Array<{ id: string; name: string; accent: string; accent2: string }> = [
  { id: 'vaporzr', name: 'Vaporzr', accent: '#6a5cff', accent2: '#22d3ee' },
  { id: 'sunset', name: 'Sunset Drive', accent: '#ff8a3d', accent2: '#ff3cac' },
  { id: 'neon', name: 'Neon Blast', accent: '#ff073a', accent2: '#1ed6ff' },
  { id: 'midnight', name: 'Midnight Club', accent: '#8a7dff', accent2: '#60a5fa' },
  { id: 'synthwave', name: 'Synthwave', accent: '#f472b6', accent2: '#fb923c' },
  { id: 'plasma', name: 'Plasma', accent: '#22d3ee', accent2: '#a78bfa' },
  { id: 'ultraviolet', name: 'Ultraviolet', accent: '#a855f7', accent2: '#6366f1' },
  { id: 'marshmallow', name: 'Marshmallow', accent: '#f472b6', accent2: '#e879f9' },
  { id: 'emerald', name: 'Emerald City', accent: '#34d399', accent2: '#22d3ee' },
  { id: 'contrast', name: 'High Contrast', accent: '#ffe600', accent2: '#00f0ff' },
];
let activeThemeId = 'vaporzr';

function buildSwatches(): void {
  swatchBar.innerHTML = '';
  for (const t of THEMES) {
    const b = document.createElement('button');
    b.title = t.name;
    b.style.background = `linear-gradient(135deg, ${t.accent}, ${t.accent2})`;
    b.classList.toggle('active', t.id === activeThemeId);
    b.onclick = () => sendCmd('theme', { themeId: t.id });
    swatchBar.appendChild(b);
  }
}

/** Record the active theme (from a click, a broadcast, or the connect snapshot). */
function setActiveTheme(id: string): void {
  activeThemeId = id;
  const kids = Array.from(swatchBar.children);
  if (!kids.length) return; // swatches not built yet — buildSwatches() reads the id
  for (const [i, b] of kids.entries()) b.classList.toggle('active', THEMES[i]?.id === id);
}

/** Preset pace: 15 → 30 → 45 → 60 → 90 → 2 min → manual → back (this viewer). */
const PACE_STEPS = [15, 30, 45, 60, 90, 120, 0];
function cyclePace(): void {
  const i = PACE_STEPS.indexOf(presetCycleSec);
  setPresetCycle(PACE_STEPS[(i < 0 ? 2 : i + 1) % PACE_STEPS.length], true);
}

/** Calm mode: gentler brightness and a stricter flash guard, per viewer. */
let calm = false;
function applyCalm(): void {
  document.body.classList.toggle('calm', calm);
  try {
    localStorage.setItem('vaporzr.calm', calm ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  updateVisualButtons();
  log(calm ? 'Calm mode on — gentler brightness, stricter flash guard' : 'Calm mode off');
}

function updateVisualButtons(): void {
  btnPace.textContent = presetCycleSec > 0 ? `⏱${presetCycleSec}` : '⏱∞';
  btnPace.title =
    presetCycleSec > 0
      ? `Preset pace: ${presetCycleSec}s per visual (click to change)`
      : 'Preset pace: manual — no auto-advance (click to change)';
  btnCalm.classList.toggle('on', calm);
  btnCalm.title = calm ? 'Calm mode on — click to disable' : 'Calm mode — gentler brightness, stricter flash guard';
  btnLock.textContent = presetLocked ? '🔒' : '🔓';
  btnLock.classList.toggle('on', presetLocked);
  btnLock.title = presetLocked ? 'Visual locked — click to unlock' : 'Lock the current visual';
  btnBars.classList.toggle('on', barMode);
  btnBars.title = barMode
    ? 'Bar visuals on — click for MilkDrop'
    : 'Bar visuals — move with the music even with no audio device';
  btnJamQr.classList.toggle('on', jamQrOn);
  btnJamQr.title = jamQrOn
    ? 'Jam QR on — viewers can scan to join (click to hide from the stream)'
    : 'Jam QR hidden — click to show the scan-to-join code';
}

/** Browse the loaded library; picking one locks it in (same as the web viz). */
function renderPresetList(query: string): void {
  const q = query.trim().toLowerCase();
  presetList.innerHTML = '';
  const out: string[] = [];
  for (const n of presetNames) {
    if (q && !n.toLowerCase().includes(q)) continue;
    out.push(n);
    if (out.length >= 400) break;
  }
  for (const n of out) {
    const b = document.createElement('button');
    b.textContent = n;
    b.classList.toggle('cur', presetNames[currentPresetIndex] === n);
    b.onclick = () => {
      const i = presetNames.indexOf(n);
      if (i >= 0) {
        loadPresetAt(i, 0.8);
        presetLocked = true;
        updateVisualButtons();
      }
      togglePresetPicker(false);
    };
    presetList.appendChild(b);
  }
  if (!out.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = presetNames.length ? 'No matches.' : 'Loading the library…';
    presetList.appendChild(d);
  }
}

function togglePresetPicker(force?: boolean): void {
  const show = force ?? !presetPicker.classList.contains('show');
  presetPicker.classList.toggle('show', show);
  if (show) {
    presetSearch.value = '';
    renderPresetList('');
    window.setTimeout(() => presetSearch.focus(), 30);
  }
}

/** Stream-safe server codenames. The player is the surface that ends up on
 *  stream/OBS, so it never renders a real Discord server name: each guild id
 *  maps deterministically to a creative "Neon Lounge"-style label. The local
 *  panel still shows the real names; only the broadcast surface is anonymised. */
const CODENAME_ADJ = [
  'Neon',
  'Midnight',
  'Velvet',
  'Chrome',
  'Electric',
  'Lunar',
  'Crimson',
  'Turbo',
  'Cosmic',
  'Glass',
  'Retro',
  'Cobalt',
  'Sunset',
  'Static',
  'Astral',
  'Magnetic',
];
const CODENAME_NOUN = [
  'Lounge',
  'Arcade',
  'Drive',
  'Station',
  'Club',
  'Atrium',
  'Garage',
  'Signal',
  'Orbit',
  'Garden',
  'Theatre',
  'Terminal',
  'Palace',
  'Rooftop',
  'Cabin',
  'Circuit',
];

function guildCodename(id: string): string {
  // FNV-1a: stable across reloads and machines, so a server keeps its label.
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const u = h >>> 0;
  const adj = CODENAME_ADJ[u % CODENAME_ADJ.length];
  const noun = CODENAME_NOUN[(u >>> 8) % CODENAME_NOUN.length];
  return `${adj} ${noun}`;
}

/** Guild switcher: shown only when the bot actually serves more than one server
 *  (a guest is told just "Server", so this stays hidden for anonymous viewers).
 *  Labels are anonymised codenames — real server names never reach the stream. */
function setGuilds(list: Array<{ id: string; name: string }>, primaryId?: string): void {
  guildBar.innerHTML = '';
  if (list.length < 2) {
    guildBar.classList.remove('visible');
    return;
  }
  guildBar.classList.add('visible');
  const used = new Map<string, number>();
  for (const g of list) {
    let label = guildCodename(g.id);
    // Two servers can hash to the same pair — disambiguate without leaking names.
    const seen = used.get(label) ?? 0;
    used.set(label, seen + 1);
    if (seen > 0) label = `${label} ${seen + 1}`;
    const b = document.createElement('button');
    b.textContent = label;
    b.title = 'Switch server — names are anonymised on stream';
    b.classList.toggle('active', g.id === primaryId);
    b.onclick = () => sendCmd('switchGuild', { guildId: g.id });
    guildBar.appendChild(b);
  }
}

// ---- Jam QR (scan to join) ----
let jamJoinPath = '';
/** Absolute join URL when the bot has a public base configured; the tunnel's
 *  127.0.0.1 is meaningless on the phone that scans the code. */
let jamJoinUrl = '';
let jamQrOn = true;
let jamQrCanvas: HTMLCanvasElement | null = null;

/** Draw the join QR. The bot sends an origin-RELATIVE path (it is loopback-bound
 *  and cannot know the address a viewer reached it on), so the origin comes from
 *  the same base the wallpaper video is fetched from. */
function renderJamQr(): void {
  if (!jamQrCanvas) {
    // The wrapper carries the position and holds the URL under the code: a
    // desktop viewer cannot scan the screen in front of them. Bottom-LEFT and
    // translucent — bottom-right sat on the control bar's 🎛 toggle. Clicking
    // the code hides the pair.
    const wrap = document.createElement('div');
    wrap.id = 'jam-qr-wrap';
    wrap.style.cssText =
      'position:fixed;left:16px;bottom:12px;z-index:12;display:flex;flex-direction:column;' +
      'align-items:center;gap:5px;cursor:pointer;opacity:.32;transition:opacity .3s';
    const cv = document.createElement('canvas');
    cv.id = 'jam-qr';
    cv.style.cssText = 'padding:6px;border-radius:10px;background:#fff;box-shadow:0 6px 30px rgba(0,0,0,.55)';
    cv.title = 'Jam join code — click to hide';
    cv.addEventListener('click', () => setJamQr(false));
    wrap.appendChild(cv);
    const a = document.createElement('a');
    a.id = 'jam-qr-link';
    a.style.cssText =
      'font-size:10px;color:#c7d2fe;text-decoration:none;letter-spacing:.3px;' +
      'background:rgba(10,15,30,.6);border:1px solid rgba(140,160,255,.3);border-radius:6px;' +
      'padding:2px 7px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    a.addEventListener('mouseenter', () => {
      a.style.color = '#fff';
      a.style.textDecoration = 'underline';
    });
    a.addEventListener('mouseleave', () => {
      a.style.color = '#c7d2fe';
      a.style.textDecoration = 'none';
    });
    // Handled in the main process: the overlay must never navigate itself, and a
    // plain link would spawn a stray Electron window.
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const url = a.dataset.url ?? '';
      if (url) vaporzrWindow.vaporzr?.openExternal?.(url);
    });
    wrap.appendChild(a);
    wrap.addEventListener('mouseenter', () => {
      wrap.style.opacity = '1';
    });
    wrap.addEventListener('mouseleave', () => {
      wrap.style.opacity = '.32';
    });
    document.body.appendChild(wrap);
    jamQrCanvas = cv;
  }
  const url = jamJoinUrl || ASSET_BASE + jamJoinPath;
  const wrap = document.getElementById('jam-qr-wrap');
  const link = document.getElementById('jam-qr-link') as HTMLAnchorElement | null;
  if (link) {
    link.dataset.url = url;
    link.href = url;
    link.textContent = url.replace(/^https?:\/\//, '');
  }
  const show = jamQrOn && !!jamJoinPath;
  if (wrap) wrap.style.display = show ? 'flex' : 'none';
  if (jamQrCanvas) jamQrCanvas.style.display = show ? 'block' : 'none';
  if (show && jamQrCanvas) drawQr(jamQrCanvas, url, 104);
}

function setJamQr(on: boolean): void {
  jamQrOn = on;
  renderJamQr();
  updateVisualButtons();
  try {
    localStorage.setItem('vaporzr.jamqr', on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Connected without the share key: the bridge drops every command, so the add
 *  row says it is view-only instead of silently doing nothing. */
function setGuestMode(): void {
  for (const el of [addInput, btnAdd, btnAddPlay]) el.disabled = true;
  addInput.placeholder = 'View-only — restart with VAPORZR_KEY to add songs';
  btnAdd.title = 'View-only: no share key, commands are ignored';
  btnAddPlay.title = btnAdd.title;
}

function wireControls(): void {
  btnPlay.addEventListener('click', () => sendCmd('toggle'));
  btnPrev.addEventListener('click', () => sendCmd('previous'));
  btnNext.addEventListener('click', () => sendCmd('next'));
  btnShuffle.addEventListener('click', () => sendCmd('shuffle', { shuffle: !latestState.shuffle }));
  btnWave.addEventListener('click', () => {
    const next = waveMode === 'off' ? 'basic' : waveMode === 'basic' ? 'smart' : 'off';
    sendCmd('endlesswave', { mode: next });
  });
  /* Preset navigation goes through the bridge: it owns the choice, so pressing
     next here moves every other surface to the same visual too. */
  btnPreset.addEventListener('click', (e) => {
    if (e.shiftKey) {
      clearBlacklist();
      return;
    }
    sendCmd('preset', { presetAction: 'next' });
  });
  btnPresetBack.addEventListener('click', () => sendCmd('preset', { presetAction: 'prev' }));
  btnPresetShuffle.addEventListener('click', () => sendCmd('preset', { presetAction: 'shuffle' }));
  btnSynth.addEventListener('click', () => setSynthActive(!synthActive));
  btnDjToggle.addEventListener('click', () => {
    // Flip from what is on screen and show it immediately; the server confirms
    // (or corrects) it with dj:update. Sending `!djEnabled` on every click meant
    // a double tap resent the same value, so "off" never reached the bot.
    const next = !djEnabled;
    setDjEnabled(next);
    sendCmd('dj', { djEnabled: next });
  });
  for (const [id, btn] of Object.entries(btnSfx)) {
    btn.addEventListener('click', () => sendCmd('sfx', { sfxId: id }));
  }

  ctrlSeek.addEventListener('input', () => {
    ctrlTime.textContent = `${fmtTime(Number(ctrlSeek.value) * 1000)} / ${fmtTime(latestState.durationMs || 0)}`;
  });
  ctrlSeek.addEventListener('change', () => {
    sendCmd('seek', { positionMs: Number(ctrlSeek.value) * 1000 });
  });

  const sendVolume = throttled((v) => sendCmd('volume', { volume: v }));
  ctrlVol.addEventListener('input', () => {
    if (latestState.track) sendVolume.send(Number(ctrlVol.value));
  });
  ctrlVol.addEventListener('change', () => sendVolume.flush());

  // ---- Add a song — the same resolver as the panel search and the jam page ----
  const doAdd = (playNow: boolean): void => {
    const q = addInput.value.trim();
    if (!q) {
      log('Type a song name or a link to add.');
      addInput.focus();
      return;
    }
    sendCmd('playSearch', { query: q, now: playNow });
    log(playNow ? `Adding & playing “${q}”…` : `Adding “${q}”…`);
    addInput.value = '';
  };
  btnAdd.addEventListener('click', () => doAdd(false));
  btnAddPlay.addEventListener('click', () => doAdd(true));
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doAdd(e.shiftKey);
    } else if (e.key === 'Escape') {
      addInput.blur();
    }
  });

  controlsToggle.addEventListener('click', () => setControlsVisible(!controlsVisible));

  // ---- Visual controls ----
  btnPace.addEventListener('click', cyclePace);
  btnCalm.addEventListener('click', () => {
    calm = !calm;
    applyCalm();
  });
  btnLock.addEventListener('click', () => {
    presetLocked = !presetLocked;
    updateVisualButtons();
  });
  btnBars.addEventListener('click', () => setBarMode(!barMode));
  btnJamQr.addEventListener('click', () => setJamQr(!jamQrOn));
  btnPresets.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePresetPicker();
  });
  // The slider must act locally: a guest player's `cmd sensitivity` is dropped
  // by the bridge (only `preset` is let through), so relying on the echo meant
  // the analyser gain/smoothing never changed and the toggle did nothing. The
  // send is throttled so a drag cannot flood the bridge's command budget.
  const sendSensitivity = throttled((v) => sendCmd('sensitivity', { sensitivity: v }));
  sensSlider.addEventListener('input', () => {
    const v = Number(sensSlider.value);
    sensOverride = v;
    applySensitivity(v);
    sendSensitivity.send(v);
  });
  sensSlider.addEventListener('change', () => sendSensitivity.flush());
  presetSearch.addEventListener('input', () => renderPresetList(presetSearch.value));
  // Click-away closes the browser (but not a click on its own toggle).
  document.addEventListener('click', (e) => {
    if (!presetPicker.classList.contains('show')) return;
    const t = e.target as HTMLElement | null;
    if (t && (presetPicker.contains(t) || t.id === 'btn-presets')) return;
    togglePresetPicker(false);
  });
  try {
    calm = localStorage.getItem('vaporzr.calm') === '1';
  } catch {
    /* storage unavailable */
  }
  document.body.classList.toggle('calm', calm);
  try {
    if (localStorage.getItem('vaporzr.bars') === '1') setBarMode(true);
  } catch {
    /* storage unavailable */
  }
  try {
    if (localStorage.getItem('vaporzr.jamqr') === '0') setJamQr(false);
  } catch {
    /* storage unavailable */
  }
  try {
    if (localStorage.getItem('vaporzr.nowPlaying') === '0') setNowPlayingEnabled(false);
  } catch {
    /* storage unavailable */
  }
  buildSwatches();
  updateVisualButtons();

  window.addEventListener('keydown', (e) => {
    // Never hijack OS/browser chords (Ctrl+S, Cmd+R, ...). Alt is still allowed
    // because Alt+←/→ are the advertised track shortcuts.
    if (e.ctrlKey || e.metaKey) return;
    // Typing belongs to the field, not the transport. Sliders/buttons are not
    // text entry: a focused seek bar used to swallow every hotkey until the user
    // clicked elsewhere, which read as "the shortcuts stopped working".
    const el = e.target as HTMLElement | null;
    const tag = el?.tagName;
    const typing =
      tag === 'TEXTAREA' ||
      el?.isContentEditable === true ||
      (tag === 'INPUT' &&
        !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes((el as HTMLInputElement).type));
    if (typing) {
      if (e.key === 'Escape') el?.blur();
      return;
    }
    // Hotkeys used to be gated on the controls panel being visible, so hiding it
    // with C silently disabled Space/P/R/B/E/arrows until it came back. The
    // transport works whether or not the panel is on screen.
    switch (e.key) {
      case ' ':
        e.preventDefault();
        sendCmd('toggle');
        break;
      case 's':
      case 'S':
        sendCmd('shuffle', { shuffle: !latestState.shuffle });
        break;
      case 'p':
      case 'P':
        sendCmd('preset', { presetAction: 'next' });
        break;
      case 'r':
      case 'R':
        sendCmd('preset', { presetAction: 'shuffle' });
        break;
      case 'b':
      case 'B':
        sendCmd('preset', { presetAction: 'prev' });
        break;
      case 'e':
      case 'E':
        setSynthActive(!synthActive);
        break;
      case 'l':
      case 'L':
        presetLocked = !presetLocked;
        updateVisualButtons();
        log(presetLocked ? 'Visual locked — auto-advance paused' : 'Visual unlocked — auto-advance resumed');
        break;
      case 't':
      case 'T': {
        const i = THEMES.findIndex((t) => t.id === activeThemeId);
        const next = THEMES[(i + 1) % THEMES.length];
        sendCmd('theme', { themeId: next.id });
        log(`Theme: ${next.name}`);
        break;
      }
      case 'm':
      case 'M': {
        const cur = latestState.volume ?? 50;
        if (cur > 0) {
          lastVolume = cur;
          sendCmd('volume', { volume: 0 });
          log('Muted');
        } else {
          sendCmd('volume', { volume: lastVolume || 50 });
          log(`Volume ${lastVolume || 50}%`);
        }
        break;
      }
      case 'n':
      case 'N':
        setNowPlayingEnabled(!npEnabled);
        break;
      case '[':
        stepSensitivity(-0.05);
        break;
      case ']':
        stepSensitivity(0.05);
        break;
      case 'f':
      case 'F':
      case 'F11':
        e.preventDefault();
        vaporzrWindow.vaporzr?.toggleFullscreen?.();
        break;
      case '?':
        log(
          'Space play · S shuffle · P/R/B visuals · L lock · T theme · M mute · [ ] reactivity · F fullscreen · N now-playing',
        );
        break;
      case '/':
        // Same reflex as the control panel: slash jumps to the add box.
        e.preventDefault();
        addInput.focus();
        break;
      case 'ArrowUp':
        e.preventDefault();
        sendCmd('volume', { volume: Math.min(100, (latestState.volume ?? 50) + 10) });
        break;
      case 'ArrowDown':
        e.preventDefault();
        sendCmd('volume', { volume: Math.max(0, (latestState.volume ?? 50) - 10) });
        break;
      case 'ArrowRight':
        e.preventDefault();
        // Alt+arrows are the prev/next track shortcuts the tooltips advertise;
        // bare arrows scrub, which is what people reach for while watching.
        if (e.altKey) sendCmd('next');
        else sendCmd('seek', { positionMs: (latestState.positionMs || 0) + 10000 });
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (e.altKey) sendCmd('previous');
        else sendCmd('seek', { positionMs: Math.max(0, (latestState.positionMs || 0) - 10000) });
        break;
      case 'c':
      case 'C':
      case 'Escape':
        setControlsVisible(!controlsVisible);
        break;
      case 'h':
      case 'H':
        toggleChromeAutoHide();
        break;
    }
  });

  controlsTimer = window.setInterval(updateControls, 500);
}

// ---- Chrome auto-hide (window strip, PIP title bar, controls, status) ----

const vaporzrWindow = window as unknown as {
  vaporzr?: {
    minimizeWindow?: () => void;
    closeWindow?: () => void;
    toggleFullscreen?: () => void;
    videoStatus?: (id: string, token?: string) => Promise<{ status?: string } | null>;
    setOverlayPassthrough?: (pass: boolean) => void;
    onOverlayPassthrough?: (cb: (pass: boolean) => void) => void;
    hideOverlay?: () => void;
    openExternal?: (url: string) => void;
  };
};
const winMin = document.getElementById('win-min') as HTMLButtonElement;
const winClose = document.getElementById('win-close') as HTMLButtonElement;

let chromeAutoHide = true;
let chromeVisible = true;
let chromeTimer: number | null = null;
const CHROME_TIMEOUT = 3000;

function setChromeVisible(visible: boolean): void {
  chromeVisible = visible;
  document.body.classList.toggle('chrome-hidden', !visible);
}

/** Show the chrome and (re)start the idle timeout. Called on mouse motion. */
function pokeChrome(): void {
  if (!chromeAutoHide) return;
  if (!chromeVisible) setChromeVisible(true);
  if (chromeTimer) window.clearTimeout(chromeTimer);
  chromeTimer = window.setTimeout(() => {
    chromeTimer = null;
    setChromeVisible(false);
  }, CHROME_TIMEOUT);
}

function toggleChromeAutoHide(): void {
  chromeAutoHide = !chromeAutoHide;
  try {
    localStorage.setItem('vaporzr.chromeAutoHide', chromeAutoHide ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  if (chromeAutoHide) pokeChrome();
  else setChromeVisible(true);
  log(`Chrome auto-hide ${chromeAutoHide ? 'on' : 'off'} (${chromeAutoHide ? 'H to lock visible' : 'H to auto-hide'})`);
}

// ---- PIP / mini player ----

function showPip(): void {
  pip.classList.remove('hidden');
  pipVisible = true;
}

function hidePip(): void {
  pip.classList.add('hidden');
  pipVisible = false;
}

function setPipVideo(v: HTMLVideoElement): void {
  pipArt.classList.remove('visible');
  pipVideo.classList.remove('visible');
  pipVideoB.classList.remove('visible');
  pipMv.classList.remove('visible');
  v.classList.add('visible');
  pipBadge.textContent = '▶️ YOUTUBE';
}

function setPipArt(title: string, image: string, badge = '🎵 SPOTIFY'): void {
  pipVideo.classList.remove('visible');
  pipVideoB.classList.remove('visible');
  pipMv.classList.remove('visible');
  pipTitle.textContent = title;
  if (image) {
    pipArt.src = image;
    pipArt.classList.add('visible');
  } else {
    pipArt.removeAttribute('src');
    pipArt.classList.remove('visible');
  }
  pipBadge.textContent = badge;
}

function setPipTitle(title: string): void {
  pipTitle.textContent = title;
}

/** Badge label for a track's source, so Suno/SoundCloud/etc. stop claiming to
 *  be Spotify. */
function sourceBadge(source?: string): string {
  switch (source) {
    case 'youtube':
      return '▶️ YOUTUBE';
    case 'spotify':
      return '🎵 SPOTIFY';
    case 'suno':
      return '🎵 SUNO';
    case 'soundcloud':
      return '🎵 SOUNDCLOUD';
    case 'apple':
      return '🎵 APPLE MUSIC';
    case 'local':
    case 'direct':
      return '🎵 LOCAL';
    default:
      return '🎵 PLAYING';
  }
}

// ---- Top-right music video (the Activity's video panel, on the desktop) ----
//
// The bot downloads the current track's official video and serves it from
// /api/video. Poll for readiness, then play it MUTED (the audio comes from the
// bot) and keep it within 2.5s of the track. Anything that cannot play — no
// lookup, download failed, CORS, a local YouTube PIP already owning the panel —
// quietly leaves the album art in place.

interface MusicVideoState {
  id: string | null;
  src: string;
  startedAt: number;
  offset: number;
  timer: number | null;
  tries: number;
}
let mv: MusicVideoState = { id: null, src: '', startedAt: 0, offset: 0, timer: null, tries: 0 };

function hideMusicVideo(): void {
  if (mv.timer) window.clearTimeout(mv.timer);
  mv = { id: null, src: '', startedAt: 0, offset: 0, timer: null, tries: 0 };
  pipMv.classList.remove('visible');
  if (pipMv.hasAttribute('src')) {
    pipMv.pause();
    pipMv.removeAttribute('src');
    pipMv.load();
  }
}

/** Readiness of /api/video/<id>. The main process performs the request because
 *  the renderer's file:// origin is not on the bot's CORS allowlist; a browser
 *  preview without the preload bridge falls back to a same-origin fetch. */
async function videoStatus(id: string, token?: string): Promise<{ status?: string }> {
  const viaMain = vaporzrWindow.vaporzr?.videoStatus;
  if (viaMain) {
    try {
      return (await viaMain(id, token)) ?? { status: 'preparing' };
    } catch {
      return { status: 'preparing' };
    }
  }
  try {
    const grant = token ? `&t=${encodeURIComponent(token)}` : '';
    const r = await fetch(`${ASSET_BASE}/api/video/${encodeURIComponent(id)}?check=1${grant}`);
    return (await r.json()) as { status?: string };
  } catch {
    return { status: 'preparing' };
  }
}

function syncMusicVideo(state: PlaybackState): void {
  const trackVideo = (state.track as { videoId?: string } | undefined)?.videoId;
  const id = (state as { videoId?: string }).videoId ?? trackVideo;
  const token = (state as { videoToken?: string }).videoToken;
  const t = state.track;
  if (!id || !state.playing || !t) {
    hideMusicVideo();
    return;
  }
  const target = Math.max(0, (state.positionMs || 0) / 1000);
  if (mv.id !== id) {
    if (mv.timer) window.clearTimeout(mv.timer);
    mv = { id, src: '', startedAt: 0, offset: 0, timer: null, tries: 0 };
    pipMv.classList.remove('visible');
    pipMv.pause();
    pipMv.removeAttribute('src');
    pipMv.load();
    pipMv.poster = `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`;
    const poll = (): void => {
      if (mv.id !== id) return;
      void videoStatus(id, token).then((d) => {
        if (mv.id !== id) return;
        if (d.status === 'ready') {
          mv.src = `${ASSET_BASE}/api/video/${encodeURIComponent(id)}?t=${encodeURIComponent(token ?? '')}`;
          mv.startedAt = Date.now();
          mv.offset = target;
          pipMv.src = mv.src;
          try {
            pipMv.currentTime = target;
          } catch {
            /* seek before metadata — harmless */
          }
          pipArt.classList.remove('visible');
          pipVideo.classList.remove('visible');
          pipVideoB.classList.remove('visible');
          pipMv.classList.add('visible');
          pipBadge.textContent = '🎬 VIDEO';
          void pipMv.play().catch(() => {});
          return;
        }
        if (d.status === 'failed' || d.status === 'forbidden') {
          hideMusicVideo();
          return;
        }
        if (++mv.tries > 120) return;
        mv.timer = window.setTimeout(poll, 2000);
      });
    };
    poll();
    return;
  }
  if (!mv.src) return;
  if (!state.playing) {
    pipMv.pause();
    return;
  }
  const clock = mv.startedAt ? (Date.now() - mv.startedAt) / 1000 + mv.offset : 0;
  if (Math.abs(clock - target) > 2.5) {
    try {
      pipMv.currentTime = target;
    } catch {
      /* not seekable yet */
    }
    mv.startedAt = Date.now();
    mv.offset = target;
  }
  if (pipMv.paused) void pipMv.play().catch(() => {});
}

function handleState(state: PlaybackState): void {
  latestState = state;
  latestStateAt = Date.now();
  updateControls();
  if (OVERLAY) updateOverlayIdle(state.playing);
  const idle = !state.playing;
  document.body.classList.toggle('idle', idle);
  const v = document.getElementById('idle-video') as HTMLVideoElement;
  if (idle) void v.play().catch(() => {});
  else if (!v.paused) v.pause();
  if (ytUri) {
    // An active local YouTube PIP owns the panel; a proxied video must not
    // fight the element that is actually producing audio.
    hideMusicVideo();
    return;
  }
  const t = state.track;
  if (!t) {
    hideMusicVideo();
    if (state.playing) showPip();
    else hidePip();
    return;
  }
  // Album art is the fallback for every source (this is what left a Suno track
  // showing the previous Spotify cover). A ready music video replaces it.
  const vid = (state as { videoId?: string }).videoId ?? (state.track as { videoId?: string } | undefined)?.videoId;
  if (!(vid && mv.id === vid && pipMv.classList.contains('visible'))) {
    setPipArt(t.name ?? 'Now playing', t.image ?? '', sourceBadge(t.source));
  }
  showPip();
  syncMusicVideo(state);
}

function otherVideo(v: HTMLVideoElement): HTMLVideoElement {
  return v === pipVideo ? pipVideoB : pipVideo;
}

function gainFor(v: HTMLVideoElement): GainNode | null {
  return v === pipVideo ? videoGainA : videoGainB;
}

function stopYoutube(): void {
  forwardSource = 'loopback';
  for (const v of [pipVideo, pipVideoB]) {
    v.pause();
    v.removeAttribute('src');
    v.load();
    v.classList.remove('visible');
  }
  preloaded = null;
  ytUri = null;
  ytTitle = '';
  ytImage = '';
  activeVideo = pipVideo;
  hidePip();
}

function currentVideo(): HTMLVideoElement {
  return ytUri ? activeVideo : pipVideo;
}

function reportYoutubeState(): void {
  if (!ytUri) return;
  const v = currentVideo();
  const durMs = v.duration && isFinite(v.duration) ? v.duration * 1000 : 0;
  client.send({
    type: 'player:state',
    state: {
      source: 'youtube',
      playing: !v.paused && !v.ended,
      track: {
        uri: ytUri,
        name: ytTitle,
        artists: ['YouTube'],
        album: 'YouTube',
        durationMs: durMs,
        image: ytImage || undefined,
        source: 'youtube',
        addedBy: '',
        addedAt: 0,
      },
      positionMs: v.currentTime * 1000,
      durationMs: durMs,
      volume: ytVolume,
      shuffle: false,
      repeat: false,
      updatedAt: Date.now(),
    },
  });
}

/** Crossfade from the current video into `next` (already loaded with a src). */
function crossfadeTo(next: HTMLVideoElement): void {
  const from = activeVideo === next ? otherVideo(next) : activeVideo;
  const fromGain = gainFor(from);
  const toGain = gainFor(next);
  activeVideo = next;

  const ctx = audioContext;
  if (ctx && fromGain && toGain) {
    const now = ctx.currentTime;
    fromGain.gain.setValueAtTime(fromGain.gain.value, now);
    toGain.gain.setValueAtTime(toGain.gain.value, now);
    toGain.gain.linearRampToValueAtTime(1, now + 1.2);
    fromGain.gain.linearRampToValueAtTime(0, now + 1.2);
    window.setTimeout(() => {
      from.pause();
      from.removeAttribute('src');
      from.load();
      from.classList.remove('visible');
    }, 1300);
  } else {
    from.pause();
    from.removeAttribute('src');
    from.load();
    from.classList.remove('visible');
  }

  next.classList.add('visible');
  void next.play().catch(() => {
    /* autoplay should be allowed; retry on next state tick */
  });
}

function playYoutube(msg: CommandMessage): void {
  forwardSource = 'pip';
  const uri = msg.uris?.[0] ?? 'youtube:video:unknown';
  const title = msg.title ?? 'YouTube';
  const image = msg.image ?? '';

  // If a buffered preload matches, switch to it instantly.
  if (preloaded && preloaded.uri === uri) {
    const v = preloaded.video;
    preloaded = null;
    ytUri = uri;
    ytTitle = title;
    ytImage = image;
    setPipTitle(title);
    showPip();
    crossfadeTo(v);
    reportYoutubeState();
    return;
  }

  // Fresh track: load into the inactive element and crossfade to it.
  const v = otherVideo(activeVideo);
  v.src = msg.streamUrl!;
  ytUri = uri;
  ytTitle = title;
  ytImage = image;
  setPipTitle(title);
  setPipVideo(v);
  showPip();
  crossfadeTo(v);
  reportYoutubeState();
}

function handleCmd(msg: CommandMessage): void {
  switch (msg.command) {
    case 'play':
      if (msg.source === 'youtube' && msg.streamUrl) playYoutube(msg);
      break;
    case 'preload':
      if (msg.source === 'youtube' && msg.streamUrl) {
        const uri = msg.uris?.[0] ?? 'youtube:video:unknown';
        // Don't clobber a preload for a different upcoming track while it plays.
        const v = otherVideo(activeVideo);
        v.src = msg.streamUrl;
        v.load();
        preloaded = { video: v, uri };
      }
      break;
    case 'pause':
      if (ytUri) currentVideo().pause();
      reportYoutubeState();
      break;
    case 'resume':
      if (ytUri)
        void currentVideo()
          .play()
          .catch(() => {});
      reportYoutubeState();
      break;
    case 'seek':
      if (ytUri && msg.positionMs != null) currentVideo().currentTime = msg.positionMs / 1000;
      reportYoutubeState();
      break;
    case 'volume':
      if (ytUri && msg.volume != null) {
        ytVolume = msg.volume;
        pipVideo.volume = msg.volume / 100;
        pipVideoB.volume = msg.volume / 100;
      }
      break;
    case 'stop':
      stopYoutube();
      break;
    default:
      break;
  }
}

// ---- Visualizer (unchanged) ----

async function getLoopbackStream(): Promise<MediaStream | null> {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    // We only need the audio. Stop the video tracks (must request video for loopback audio).
    for (const track of stream.getVideoTracks()) {
      track.stop();
      stream.removeTrack(track);
    }
    if (stream.getAudioTracks().length === 0) {
      log('Loopback stream had no audio tracks');
      return null;
    }
    return stream;
  } catch (e) {
    log(`Could not capture system audio: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

async function initAudio(): Promise<boolean> {
  audioContext = new AudioContext({ sampleRate: 48000 });
  if (audioContext.state === 'suspended') void audioContext.resume();
  analyser = audioContext.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.82;

  sensitivityGain = audioContext.createGain();
  sensitivityGain.gain.value = sensitivityGainFor(currentSensitivity);
  // Gentle soft limiter. The old -12 dB / 6:1 setting flattened the whole
  // reactivity slider into one level; this only catches the last few dB so a
  // boost lifts the detail instead of pinning every band at 255.
  const limiter = audioContext.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 6;
  limiter.ratio.value = 3;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  sensitivityGain.connect(limiter);
  limiter.connect(analyser);
  // Keep analyser in the active pull graph even when loopback is silent/muted.
  const silentPull = audioContext.createGain();
  silentPull.gain.value = 0;
  analyser.connect(silentPull);
  silentPull.connect(audioContext.destination);

  const stream = await getLoopbackStream();
  if (!stream) {
    // No loopback audio — feed the analyser silence so the visualizer still
    // runs and frames keep streaming to panels (flatline visuals) instead of
    // showing nothing at all.
    log('Loopback audio unavailable — visualizing silence');
    loopbackGain = audioContext.createGain();
    loopbackGain.gain.value = 0;
    const osc = audioContext.createOscillator();
    const mute = audioContext.createGain();
    mute.gain.value = 0;
    osc.connect(mute);
    mute.connect(loopbackGain);
    loopbackGain.connect(sensitivityGain);
    osc.start();
    return true;
  }

  const source = audioContext.createMediaStreamSource(stream);
  loopbackGain = audioContext.createGain();
  loopbackGain.gain.value = 1;
  source.connect(loopbackGain);
  loopbackGain.connect(sensitivityGain);

  // Tap the raw stream: convert Float32 (48kHz stereo) -> Int16 PCM and send
  // it to the bot for the Discord voice channel when forwarding is enabled.
  const processor = audioContext.createScriptProcessor(2048, 2, 2);
  const sink = audioContext.createGain();
  sink.gain.value = 0; // keep the processor alive without audible re-emission
  source.connect(processor);
  processor.connect(sink);
  sink.connect(audioContext.destination);
  processor.onaudioprocess = (e) => {
    if (forwardEnabled && forwardSource === 'loopback') sendPcm(e.inputBuffer);
  };

  // Direct tap on the YouTube PIP videos. Loopback capture can exclude the
  // capturing page's own audio, so route the video elements through the graph
  // and forward directly instead when a YouTube video is active. Two elements
  // with per-element gains allow crossfading between tracks (gapless).
  try {
    const videoProcessor = audioContext.createScriptProcessor(2048, 2, 2);
    const videoSink = audioContext.createGain();
    videoSink.gain.value = 0;
    for (const [vid, gain] of [
      [pipVideo, 'videoGainA'],
      [pipVideoB, 'videoGainB'],
    ] as Array<[HTMLVideoElement, 'videoGainA' | 'videoGainB']>) {
      const videoSource = audioContext.createMediaElementSource(vid);
      const g = audioContext.createGain();
      g.gain.value = vid === pipVideo ? 1 : 0; // A is active initially
      if (gain === 'videoGainA') videoGainA = g;
      else videoGainB = g;
      // Route everything (local speakers, analyser, AND the forwarded VC audio)
      // through the per-element gain so crossfades apply to Discord too.
      videoSource.connect(g);
      g.connect(audioContext.destination);
      g.connect(sensitivityGain!);
      g.connect(videoProcessor);
    }
    videoProcessor.connect(videoSink);
    videoSink.connect(audioContext.destination);
    videoProcessor.onaudioprocess = (e) => {
      if (forwardEnabled && forwardSource === 'pip') sendPcm(e.inputBuffer);
    };
  } catch {
    // If an element was already routed elsewhere, fall back to loopback only.
  }
  return true;
}

function sendPcm(input: AudioBuffer): void {
  const l = input.getChannelData(0);
  const r = input.getChannelData(1);
  const n = l.length;
  const pcm = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    let s = l[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    pcm[i * 2] = s < 0 ? s * 0x8000 : s * 0x7fff;
    let s2 = r[i];
    if (s2 > 1) s2 = 1;
    else if (s2 < -1) s2 = -1;
    pcm[i * 2 + 1] = s2 < 0 ? s2 * 0x8000 : s2 * 0x7fff;
  }
  client.send({ type: 'audio:chunk', data: b64(pcm.buffer) });
}

// ---- Bridge PCM decode + streaming (Option C) ----

function decodeBridgePcm(b64Data: string): AudioBuffer | null {
  if (!audioContext) return null;
  const bin = atob(b64Data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const numSamples = bytes.length / 4; // 2 channels * 2 bytes
  const buf = audioContext.createBuffer(2, numSamples, 48000);
  const left = buf.getChannelData(0);
  const right = buf.getChannelData(1);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < numSamples; i++) {
    left[i] = dv.getInt16(i * 4, true) / 32768;
    right[i] = dv.getInt16(i * 4 + 2, true) / 32768;
  }
  return buf;
}

function queueBridgePcm(b64Data: string): void {
  const buf = decodeBridgePcm(b64Data);
  if (!buf || !audioContext || !analyser || !sensitivityGain) return;
  if (audioContext.state === 'suspended') void audioContext.resume();

  bridgePcmActive = true;
  if (document.body.classList.contains('idle')) {
    document.body.classList.remove('idle');
    const v = document.getElementById('idle-video') as HTMLVideoElement | null;
    if (v && !v.paused) v.pause();
  }

  // Mute loopback so only bridge PCM drives the visualizer.
  if (loopbackGain) loopbackGain.gain.value = 0;

  // Reset silence fallback timer.
  if (pcmSilenceTimer) clearTimeout(pcmSilenceTimer);
  pcmSilenceTimer = window.setTimeout(() => {
    bridgePcmActive = false;
    pcmNextTime = 0;
    if (loopbackGain) loopbackGain.gain.value = 1;
    log('Bridge PCM idle — visualizer follows loopback');
  }, PCM_SILENCE_MS);

  // Schedule gaplessly on the Web Audio clock so there are no silent gaps
  // between chunks and a suspended context can never wedge a queue flag.
  const now = audioContext.currentTime;
  if (pcmNextTime < now) pcmNextTime = now;
  if (pcmNextTime - now > PCM_MAX_LEAD_SEC) return;
  const src = audioContext.createBufferSource();
  src.buffer = buf;
  src.connect(sensitivityGain);
  src.start(pcmNextTime);
  pcmNextTime += buf.duration;
  src.onended = () => {
    src.disconnect();
  };
}

// ---- Preset manager: curation, dead-visual watchdog, history ----

/** Presets that rendered black or never reacted — skipped on every future cycle. */
let presetBlacklist: Set<string> = new Set();
try {
  const raw = localStorage.getItem('vaporzr.presetBlacklist');
  if (raw) presetBlacklist = new Set(JSON.parse(raw) as string[]);
} catch {
  /* storage unavailable */
}

function persistBlacklist(): void {
  try {
    localStorage.setItem('vaporzr.presetBlacklist', JSON.stringify([...presetBlacklist]));
  } catch {
    /* storage unavailable */
  }
}

function blacklistPreset(name: string): void {
  if (!name || presetBlacklist.has(name)) return;
  // A runaway watchdog must not eat the show. Cap the list at a quarter of the
  // pool (minimum 8): once that many visuals have been condemned, stop
  // condemning — the library is the problem, not every preset in it.
  const total = Object.keys(presets).length;
  const cap = Math.max(8, Math.floor(total * 0.25));
  if (total > 0 && presetBlacklist.size >= cap) {
    log(`Visual blacklist full (${presetBlacklist.size}/${total}) — keeping ${name}`);
    return;
  }
  presetBlacklist.add(name);
  persistBlacklist();
  log(`Skipped dead visual: ${name}`);
}

function clearBlacklist(): void {
  const n = presetBlacklist.size;
  presetBlacklist.clear();
  persistBlacklist();
  log(`Cleared ${n} skipped visual${n === 1 ? '' : 's'}`);
}

/** A persisted blacklist from an old run can leave only a handful of visuals
 *  playable — the show then loops the same 3-4 scenes forever. Clear it when the
 *  library is large but almost everything in it is marked dead. */
function healBlacklistIfTiny(): void {
  const all = Object.keys(presets);
  if (all.length < 50) return;
  let playable = 0;
  for (const n of all) if (!presetBlacklist.has(n)) playable++;
  if (playable >= 12) return;
  log(`Only ${playable} of ${all.length} visuals playable — clearing the persisted skip list`);
  presetBlacklist.clear();
  persistBlacklist();
}

/** Recently shown presets, so shuffle doesn't immediately repeat itself. */
let presetRecent: string[] = [];
const PRESET_RECENT_MAX = 14;
/** Visit stack (last entry = current) powering the back button. */
let presetHistory: number[] = [];

let presetToastTimer: number | null = null;
function showPresetName(name: string): void {
  if (!presetToast) return;
  presetToast.textContent = name;
  presetToast.classList.add('visible');
  if (presetToastTimer) window.clearTimeout(presetToastTimer);
  presetToastTimer = window.setTimeout(() => presetToast.classList.remove('visible'), 3200);
}

function presetAvailable(name: string): boolean {
  return !presetBlacklist.has(name);
}

// ---- Curated preset library (projectM "cream of the crop") ----
//
// The web visualizer streams this library from the bot; the player only ever
// had the ~100 stock butterchurn-presets, so the two showed visibly different
// visuals. Fetch the same set (chunks script-loaded during idle time) and keep
// the bundled pack as the offline fallback.

let curatedNames: Set<string> | null = null;
let blankNames: Set<string> | null = null;

/** Curation gate, same rules as the web visualizer: presets the offline scan
 *  proved blank are dropped outright, and once curated.json is known anything
 *  not listed is ignored. */
function presetCurated(name: string): boolean {
  if (blankNames?.has(name)) return false;
  if (curatedNames && !curatedNames.has(name)) return false;
  return true;
}

/** Re-derive the playable list (curation + the watchdog's blacklist), keeping
 *  the on-screen visual selected by NAME because indices shift as chunks land. */
function refreshPresetNames(): void {
  const cur = presetNames[currentPresetIndex];
  const available = Object.keys(presets);
  const playable = (): string[] => available.filter((n) => presetCurated(n) && presetAvailable(n)).sort();
  let next = playable();
  // Self-heal a runaway blacklist: if it has left only a handful of visuals out
  // of a library this size, clear it rather than loop through the same 3-4
  // scenes forever. (A persisted blacklist from an old run did exactly that.)
  if (next.length < 12 && available.length > 50 && presetBlacklist.size > 0) {
    log(`Only ${next.length} visuals playable with ${presetBlacklist.size} skipped — clearing the skip list`);
    presetBlacklist.clear();
    persistBlacklist();
    next = playable();
  }
  presetNames = next;
  const i = cur ? presetNames.indexOf(cur) : -1;
  currentPresetIndex = i >= 0 ? i : presetNames.length ? 0 : -1;
  // The visit stack is index-based, so it cannot survive a re-sort.
  presetHistory = currentPresetIndex >= 0 ? [currentPresetIndex] : [];
}

function idleCallback(fn: () => void): void {
  const ric = (
    window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (ric) ric(fn, { timeout: 4000 });
  else window.setTimeout(fn, 1800);
}

/** Load one chunk and merge its presets. Resolves false if the chunk failed. */
function loadPresetChunk(i: number, url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    s.onload = () => {
      const pack = (window as unknown as Record<string, unknown>)[`butterchurnPresetsChunk${i}`] as
        { getPresets?: () => Record<string, unknown> } | undefined;
      if (pack && typeof pack.getPresets === 'function') {
        try {
          const next = pack.getPresets();
          // The curated chunks ARE the library — the web visualizer ships no
          // third-party packs beside them, so drop the bundled set on the first
          // chunk rather than diluting the pool with it.
          if (i === 0) presets = {};
          Object.assign(presets, next);
        } catch {
          /* malformed chunk — keep whatever we already have */
        }
      }
      refreshPresetNames();
      // First real library in with nothing on screen yet: start one.
      if (i === 0 && currentPresetIndex < 0 && presetNames.length && visualizer) {
        loadPresetAt(0, 1.5);
      }
      resolve(true);
    };
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}

/** Stream the bot's curated projectM library in, chunk by chunk, while idle.
 *  Rotation only ever picks from presets that have already landed, so there is
 *  never a spinner, a black frame or a hard cut. */
async function loadCuratedPresets(): Promise<void> {
  const base = `${ASSET_BASE}/vendor/presets`;
  // Curation first — it decides what the chunks are allowed to contribute.
  try {
    const [c, b] = await Promise.all([
      fetch(`${base}/curated.json`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${base}/blank.json`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const cNames = (c as { names?: string[] } | null)?.names;
    const bNames = (b as { names?: string[] } | null)?.names;
    if (cNames?.length) curatedNames = new Set(cNames);
    if (bNames?.length) blankNames = new Set(bNames);
    if (curatedNames) refreshPresetNames();
  } catch {
    /* no curation files — accept everything the chunks provide */
  }

  let idx: { chunks?: string[] } | null = null;
  try {
    idx = (await fetch(`${base}/index.json`).then((r) => (r.ok ? r.json() : null))) as { chunks?: string[] } | null;
  } catch {
    /* offline — the bundled pack stays */
  }
  const chunks = idx?.chunks;
  if (!chunks?.length) {
    log(`${presetNames.length} bundled visuals (curated library unavailable)`);
    return;
  }

  for (let i = 0; i < chunks.length; i++) {
    const ok = await new Promise<boolean>((resolve) => {
      idleCallback(() => void loadPresetChunk(i, `${base}/${chunks[i]}`).then(resolve));
    });
    // A missing chunk (index.json can list more than the image actually ships)
    // is skipped rather than fatal — keep whatever loaded.
    if (!ok) log(`Visual chunk ${i} unavailable — continuing`);
  }
  log(`${presetNames.length.toLocaleString()} curated visuals available`);
}

function loadPresetAt(index: number, blend: number, pushHistory = true): void {
  if (!visualizer || presetNames.length === 0) return;
  if (index < 0 || index >= presetNames.length) return;
  currentPresetIndex = index;
  const name = presetNames[index];
  console.log('[vaporzr-visualizer] preset →', name);
  try {
    visualizer.loadPreset(presets[name], blend);
  } catch (e) {
    log(`Visual failed to load: ${e instanceof Error ? e.message : String(e)}`);
    blacklistPreset(name);
    if (presetBlacklist.size < presetNames.length) {
      window.setTimeout(() => nextPreset(0.6), 60);
    }
    return;
  }
  if (pushHistory) {
    presetHistory.push(index);
    if (presetHistory.length > 200) presetHistory.shift();
  }
  presetRecent.push(name);
  if (presetRecent.length > PRESET_RECENT_MAX) presetRecent.shift();
  showPresetName(name);
  armPresetWatch(name);
  // Let the panel show which visual is on screen.
  client.send({ type: 'visuals:preset', name, index, total: presetNames.length });
}

/** Next visual, skipping anything the watchdog has condemned. */
function nextPreset(blend = 1.5): void {
  const n = presetNames.length;
  if (!n) return;
  for (let k = 1; k <= n; k++) {
    const i = (currentPresetIndex + k) % n;
    if (presetAvailable(presetNames[i])) {
      loadPresetAt(i, blend);
      return;
    }
  }
  // Everything condemned — fall back so the show never stalls.
  loadPresetAt((currentPresetIndex + 1) % n, blend);
}

/** Step back through the visit history. */
function previousPreset(blend = 1.2): void {
  if (presetHistory.length < 2) {
    log('No earlier visual');
    return;
  }
  presetHistory.pop(); // drop the one on screen
  const prev = presetHistory.pop();
  if (prev == null) return;
  loadPresetAt(prev, blend);
}

/** Random visual, avoiding recent picks and condemned presets. */
function shufflePreset(blend = 1.5): void {
  if (!presetNames.length) return;
  let pool = presetNames.filter((n) => presetAvailable(n) && !presetRecent.includes(n));
  if (!pool.length) pool = presetNames.filter(presetAvailable);
  if (!pool.length) pool = presetNames.slice();
  const name = pool[Math.floor(Math.random() * pool.length)];
  loadPresetAt(presetNames.indexOf(name), blend);
}

// ---- Dead-visual watchdog ----
// Butterchurn ships ~100 stock presets and a fair few of them render black or
// never react to the audio. Instead of guessing which, we watch the rendered
// canvas: a visual that stays black — or stays frozen while music is clearly
// playing — is condemned and skipped from then on (persisted in localStorage).

const sampleCanvas = document.createElement('canvas');
sampleCanvas.width = 32;
sampleCanvas.height = 18;
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

interface PresetWatch {
  name: string;
  startedAt: number;
  lastSampleAt: number;
  samples: number[];
  sdSamples: number[];
  staticStrikes: number;
}
let presetWatch: PresetWatch | null = null;

function armPresetWatch(name: string): void {
  presetWatch = { name, startedAt: performance.now(), lastSampleAt: 0, samples: [], sdSamples: [], staticStrikes: 0 };
}

/** Mean luminance (0..1) and contrast (std-dev, 0..1) of the visual, or null. */
function sampleStats(): { mean: number; sd: number } | null {
  if (!sampleCtx || !visualizer) return null;
  try {
    sampleCtx.drawImage(canvas, 0, 0, sampleCanvas.width, sampleCanvas.height);
    const d = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
    const n = d.length / 4;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 765;
      sum += l;
      sumSq += l * l;
    }
    const mean = sum / n;
    return { mean, sd: Math.sqrt(Math.max(0, sumSq / n - mean * mean)) };
  } catch {
    return null;
  }
}

const WATCH_GRACE_MS = 3500;
const WATCH_SAMPLE_MS = 220;
const WATCH_BLACK = 0.014;
const WATCH_STATIC_DELTA = 0.0035;
const WATCH_STATIC_STRIKES = 2;
/** Contrast below this (std-dev of luminance) reads as a flat/blank frame. */
const WATCH_BLANK_SD = 0.012;

/** Called right after visualizer.render() while a butterchurn preset is on screen. */
function watchTick(levels: SynthLevels): void {
  const w = presetWatch;
  if (!w) return;
  const now = performance.now();
  if (now - w.lastSampleAt < WATCH_SAMPLE_MS) return;
  w.lastSampleAt = now;
  const st = sampleStats();
  if (!st) return;
  w.samples.push(st.mean);
  w.sdSamples.push(st.sd);
  if (w.samples.length > 18) w.samples.shift();
  if (w.sdSamples.length > 18) w.sdSamples.shift();
  if (now - w.startedAt < WATCH_GRACE_MS) return;
  if (w.samples.length < 8) return;

  let lo = Infinity;
  let hi = -Infinity;
  for (const s of w.samples) {
    if (s < lo) lo = s;
    if (s > hi) hi = s;
  }

  if (hi < (calm ? 0.02 : WATCH_BLACK)) {
    blacklistPreset(w.name);
    presetWatch = null;
    nextPreset(0.6);
    return;
  }

  // Flat frame while the track is clearly playing => a blank visual (white,
  // black or grey). Contrast, not brightness, is what separates a dead blank
  // from a legitimately bright scene, so a bright/blank preset is caught here
  // rather than sailing past the black check.
  let sdHi = -Infinity;
  for (const s of w.sdSamples) if (s > sdHi) sdHi = s;
  if (levels.energy > 0.07 && sdHi < (calm ? 0.02 : WATCH_BLANK_SD)) {
    blacklistPreset(w.name);
    presetWatch = null;
    nextPreset(0.6);
    return;
  }

  // Visible but frozen while the track is clearly playing => not reacting.
  if (levels.energy > 0.07 && hi - lo < WATCH_STATIC_DELTA) {
    w.staticStrikes += 1;
    w.samples.length = 0;
    if (w.staticStrikes >= WATCH_STATIC_STRIKES) {
      blacklistPreset(w.name);
      presetWatch = null;
      nextPreset(0.6);
    }
  }
}

function resize(): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 1280;
  const h = canvas.clientHeight || 720;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  // The EW canvas may be hidden (clientWidth 0) — mirror the main canvas size.
  ewCanvas.width = w * dpr;
  ewCanvas.height = h * dpr;
  barsCanvas.width = w * dpr;
  barsCanvas.height = h * dpr;
  visualizer?.setRendererSize(w, h, dpr);
}

/** The bar layer: 24 mirrored bars with a dim floor reflection and a peak cap,
 *  drawn from the level data above so it needs no butterchurn and no audio
 *  device. Mirrors drawBars in apps/bot/public/viz.html, including the idle
 *  travelling wave that keeps a silent scene visibly alive. */
function drawBars(now: number): void {
  const c = barCtx;
  const W = barsCanvas.width;
  const H = barsCanvas.height;
  if (!c || W === 0 || H === 0) return;
  c.clearRect(0, 0, W, H);

  const n = Math.min(24, synthBars.length);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const baseY = H * 0.7;
  const maxH = H * 0.52;
  const slot = W / Math.max(1, n);
  const barW = Math.min(slot * 0.58, 30 * dpr);
  const live = Math.max(0, Math.min(1, synthEnergy));
  const active = synthEnergy > 0.04;
  const mood = prefersReducedMotion ? null : moodPalette;

  // 1. Background wash that breathes with the music.
  const bg = c.createLinearGradient(0, 0, 0, H);
  if (mood) {
    bg.addColorStop(0, moodColor(mood, 0, 0.1 + 0.12 * live, live));
    bg.addColorStop(0.55, 'rgba(0,0,0,0)');
    bg.addColorStop(1, moodColor(mood, 45, 0.03, live));
  } else {
    bg.addColorStop(0, barAccent + (live > 0.5 ? '1f' : '14'));
    bg.addColorStop(0.55, 'rgba(0,0,0,0)');
    bg.addColorStop(1, barAccent2 + '0a');
  }
  c.fillStyle = bg;
  c.fillRect(0, 0, W, H);

  // 2. Bars around the baseline, each with a reflection and a cap.
  for (let i = 0; i < n; i++) {
    // Nothing playing: a slow travelling wave instead of a near-black flatline.
    const v = active
      ? Math.max(0, Math.min(1, synthBars[i]))
      : 0.1 + 0.07 * Math.sin(now / 620 + i * 0.55) + 0.03 * Math.sin(now / 1430 - i * 0.31);
    const h = Math.max(2 * dpr, v * maxH);
    const x = i * slot + (slot - barW) / 2;
    const g = c.createLinearGradient(0, baseY, 0, baseY - h);
    if (mood) {
      g.addColorStop(0, moodColor(mood, 0, 0.9, live));
      g.addColorStop(0.6, moodColor(mood, 20, 0.96, live));
      g.addColorStop(1, moodColor(mood, 45, 1, live));
    } else {
      g.addColorStop(0, barAccent + 'dd');
      g.addColorStop(0.6, barAccent + 'f0');
      g.addColorStop(1, barAccent2 + 'f2');
    }
    c.fillStyle = g;
    c.shadowColor = mood ? moodColor(mood, 0, 0.65, live) : barGlow;
    c.shadowBlur = (12 + 18 * v) * dpr * (active ? 1 : 0.25);
    c.fillRect(x, baseY - h, barW, h);
    c.shadowBlur = 0;
    // Mirror below the baseline — dimmer and shorter, like a wet floor.
    c.globalAlpha = 0.26;
    c.fillRect(x, baseY + 1.5 * dpr, barW, Math.max(0, Math.min(h * 0.55, H - baseY - 3 * dpr)));
    c.globalAlpha = 1;
    // Peak cap.
    c.fillStyle = mood ? moodColor(mood, 45, 0.95, live) : 'rgba(246,250,255,0.92)';
    c.fillRect(x, baseY - h - 2 * dpr, barW, 2.5 * dpr);
  }

  // 3. Baseline glow.
  c.fillStyle = mood ? moodColor(mood, 0, 0.3, live) : barAccent + '40';
  c.fillRect(0, baseY - dpr, W, 1.5 * dpr);
}

/** Switch the scene between butterchurn and the bar layer. */
function setBarMode(on: boolean): void {
  barMode = on;
  barsCanvas.style.display = on ? 'block' : 'none';
  canvas.style.display = on ? 'none' : 'block';
  updateVisualButtons();
  try {
    localStorage.setItem('vaporzr.bars', on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  log(on ? 'Bar visuals on' : 'Bar visuals off');
}

function renderLoop(): void {
  // Hidden/minimized: skip the frame instead of burning GPU/CPU on a scene
  // nobody can see. The loop keeps ticking, so it resumes instantly when the
  // window is shown again.
  if (document.hidden) {
    requestAnimationFrame(renderLoop);
    return;
  }
  const lv = sampleLevels();
  const now = Date.now();
  if (synthActive && synthOverlay) {
    const t = latestState.track;
    synthOverlay.render(
      now,
      lv,
      synthBars,
      t ? { name: t.name || '', artists: (t.artists || []).join(', '), addedBy: t.addedBy } : null,
      prefersReducedMotion,
      ewVideo,
    );
  } else if (barMode) {
    // The bar layer renders straight from the level data, so a missing audio
    // device no longer leaves a flat scene on screen.
    drawBars(now);
  } else if (visualizer) {
    visualizer.render();
    watchTick(lv);
  }
  requestAnimationFrame(renderLoop);
}

/** Canvas currently on screen — frame forwarding follows the visible scene. */
function activeCanvas(): HTMLCanvasElement {
  if (synthActive) return ewCanvas;
  return barMode ? barsCanvas : canvas;
}

function sendFrame(): void {
  if (!streamEnabled || !analyser) return;
  if (synthActive && !synthOverlay) return;
  if (!synthActive && !visualizer) return;
  const src = activeCanvas();
  if (!src.width || !src.height) return;
  try {
    // Synth mode composites the wallpaper video under the overlay canvas.
    if (synthActive && ewVideo.readyState >= 2) {
      streamCtx.drawImage(ewVideo, 0, 0, streamCanvas.width, streamCanvas.height);
    }
    streamCtx.drawImage(src, 0, 0, streamCanvas.width, streamCanvas.height);
    client.send({ type: 'visuals:frame', data: streamCanvas.toDataURL('image/jpeg', 0.6) });
  } catch {
    /* tainted canvas (video CORS) — skip this frame rather than spamming errors */
  }
}

function b64(buf: ArrayBuffer): string {
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function startFrameStream(): void {
  if (frameTimer) return;
  frameTimer = window.setInterval(sendFrame, 150);
}

function stopFrameStream(): void {
  if (frameTimer) {
    window.clearInterval(frameTimer);
    frameTimer = null;
  }
}

// ---- Theme, overlay, burst ----

function applyTheme(t: { accent: string; accent2: string; glow: string }): void {
  const root = document.documentElement.style;
  root.setProperty('--vz-accent', t.accent);
  root.setProperty('--vz-accent2', t.accent2);
  root.setProperty('--vz-glow', t.glow);
  // The bar layer paints on a canvas, so it needs the colours as values too.
  barAccent = t.accent;
  barAccent2 = t.accent2;
  barGlow = t.glow;
  // Keep the swatch row in step when the theme changes server-side (or arrives
  // in the connect snapshot) rather than from this window's own click.
  const id = (t as { id?: string }).id;
  if (id) setActiveTheme(id);
}

/** Mood-reactive palette: the current track's tone, broadcast by the bot while
 *  `V@mood` is on. Drives the ambient glow the same way the web visualizer does;
 *  `null` (V@mood off) falls back to the static theme. */
function applyMood(m: { hue?: number; sat?: number; light?: number } | null): void {
  const root = document.documentElement.style;
  if (!m || typeof m.hue !== 'number') {
    moodPalette = null;
    root.removeProperty('--vz-mood');
    root.removeProperty('--vz-mood-glow');
    document.body.classList.remove('mood');
    return;
  }
  const sat = Math.round(m.sat ?? 62);
  const light = Math.round(m.light ?? 52);
  const hue = Math.round(m.hue);
  // Fed to the Endless Wave overlay so its bars/glow take the same tone.
  moodPalette = { hue, sat, light };
  root.setProperty('--vz-mood', `hsl(${hue} ${sat}% ${light}%)`);
  root.setProperty('--vz-mood-glow', `hsla(${hue}, ${sat}%, ${light}%, 0.45)`);
  document.body.classList.add('mood');
}

/** Capture a short WebM clip of the visuals and send it back to the bot (/burst). */
async function captureBurst(durationMs: number): Promise<void> {
  // Synth mode composites the wallpaper video under the overlay via a pump
  // canvas so the clip shows the full scene, not just the overlay layer.
  let pump: number | null = null;
  let captureSrc: HTMLCanvasElement = activeCanvas();
  if (synthActive && ewVideo.readyState >= 2 && ewCanvas.width > 0 && ewCanvas.height > 0) {
    try {
      const comp = document.createElement('canvas');
      comp.width = ewCanvas.width;
      comp.height = ewCanvas.height;
      const cctx = comp.getContext('2d');
      if (cctx) {
        captureSrc = comp;
        pump = window.setInterval(() => {
          try {
            cctx.drawImage(ewVideo, 0, 0, comp.width, comp.height);
            cctx.drawImage(ewCanvas, 0, 0, comp.width, comp.height);
          } catch {
            /* tainted video frame — keep the last good composite */
          }
        }, 33);
      }
    } catch {
      captureSrc = activeCanvas();
    }
  }
  const stopPump = (): void => {
    if (pump !== null) {
      window.clearInterval(pump);
      pump = null;
    }
  };
  const stream = captureSrc.captureStream(30);
  const mime =
    ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ??
    'video/webm';
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.onstop = async () => {
    stopPump();
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: mime });
    const buf = await blob.arrayBuffer();
    log(`Burst captured (${Math.round(buf.byteLength / 1024)} KB)`);
    client.send({ type: 'burst:data', data: b64(buf) });
  };
  rec.start(250);
  window.setTimeout(
    () => {
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    },
    Math.min(4000, Math.max(1000, durationMs)),
  );
}

let lastPlayingAt = 0;
let idleCheck: number | null = null;
const OVERLAY_IDLE_MS = 5000;
const SCREENSAVER_QUIT_MS = 15000;

/** Fade the overlay out when nothing has played, close screensaver after a long idle. */
function updateOverlayIdle(playing: boolean): void {
  if (playing) lastPlayingAt = Date.now();
  if (idleCheck) return;
  idleCheck = window.setInterval(() => {
    const idleMs = Date.now() - lastPlayingAt;
    document.body.classList.toggle('overlay-idle', idleMs > OVERLAY_IDLE_MS);
    if (SCREENSAVER && idleMs > SCREENSAVER_QUIT_MS) {
      if (idleCheck) window.clearInterval(idleCheck);
      idleCheck = null;
      vaporzrWindow.vaporzr?.closeWindow?.();
    }
  }, 1000);
}

/** Merge the bot's "baron" pack into the pool. Fetched rather than bundled so
 *  the player and the Activity share one pool; its presets are keyed by bare id,
 *  so they are labelled "Baron #<id>" — the same string the bridge names. */
function loadBaronPack(): Promise<void> {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = ASSET_BASE + '/vendor/butterchurnPresetsBaron.min.js';
    s.async = true;
    s.onload = () => {
      try {
        const P = (window as unknown as Record<string, unknown>).butterchurnPresetsBaron as
          { getPresets?: () => Record<string, unknown> } | undefined;
        const got = P && typeof P.getPresets === 'function' ? P.getPresets() : {};
        const cur = presetNames[currentPresetIndex];
        for (const k of Object.keys(got)) presets[`Baron #${k}`] = got[k];
        healBlacklistIfTiny();
        presetNames = Object.keys(presets).sort();
        const i = cur ? presetNames.indexOf(cur) : -1;
        currentPresetIndex = i >= 0 ? i : presetNames.length ? 0 : -1;
        log(`${presetNames.length.toLocaleString()} visuals available`);
      } catch {
        /* pack unavailable — the bundled set still works */
      }
      resolve();
    };
    s.onerror = () => resolve();
    document.head.appendChild(s);
  });
}

function init(): void {
  // The same three packs the Activity streams, so a preset the bridge names
  // resolves here too — with only the base pack the player silently ignored
  // every Extra preset and drifted off the other surfaces.
  presets = {
    ...butterchurnPresets.getPresets(),
    ...butterchurnPresetsExtra.getPresets(),
    ...butterchurnPresetsExtra2.getPresets(),
  };
  healBlacklistIfTiny();
  presetNames = Object.keys(presets).sort();
  log(`Loaded ${presetNames.length} presets`);
  // The bot also serves the "baron" pack (762 Cream-of-the-Crop presets). Fetch
  // it so both surfaces hold the same pool — the bridge names presets by name,
  // and a name this player lacked would strand it on the old visual.
  void loadBaronPack();
  // NOTE: the bot's curated projectM library is deliberately NOT auto-loaded.
  // It was tried and made the player's visuals worse — the bundled pack is what
  // the player looked good with. loadCuratedPresets() is still available (and
  // reachable from the preset browser's "curated" path) if that ever changes.

  wireControls();
  setControlsVisible(true);
  updateControls();
  try {
    synthOverlay = new SynthOverlay(ewCanvas);
  } catch (e) {
    log(`synthwave overlay unavailable: ${e instanceof Error ? e.message : String(e)}`);
    synthOverlay = null;
  }
  // Wallpaper video streams from the bot (same helper port as the WS link)
  // with CORS so frame forwarding stays untainted.
  try {
    ewVideo.crossOrigin = 'anonymous';
    ewVideo.src = `${ASSET_BASE}/ew-bg.mp4`;
    ewVideo.poster = `${ASSET_BASE}/ew-bg.jpg`;
  } catch {
    /* video layer stays on its static fallback */
  }

  pipClose.addEventListener('click', () => {
    // Close hides the mini player; the audio keeps playing.
    hidePip();
  });
  // The corner chip is also the PIP's toggle — one small target that does not
  // need its own control row.
  nowPlaying.addEventListener('click', () => {
    if (pipVisible) hidePip();
    else showPip();
  });

  winMin.addEventListener('click', () => vaporzrWindow.vaporzr?.minimizeWindow?.());
  winClose.addEventListener('click', () => vaporzrWindow.vaporzr?.closeWindow?.());
  winHide.addEventListener('click', () => vaporzrWindow.vaporzr?.hideOverlay?.());

  if (OVERLAY) {
    document.body.classList.add('overlay');
    if (SCREENSAVER) document.body.classList.add('screensaver');
    chromeAutoHide = false;
    setChromeVisible(true);
    // Ctrl+Shift+V toggles passthrough; the renderer just reflects the state.
    vaporzrWindow.vaporzr?.onOverlayPassthrough?.((pass) => {
      document.body.classList.toggle('interactive', !pass);
    });
    winPass.addEventListener('click', () => vaporzrWindow.vaporzr?.setOverlayPassthrough?.(true));
  }

  // Broadcast mode (OBS capture): start with the controls and pointer hidden so
  // a capture is clean, but keep the normal auto-hide behaviour — moving the
  // mouse reveals the bar (and the pointer) so the window is never a dead end.
  // Esc closes it.
  if (BROADCAST) {
    document.body.classList.add('broadcast');
    setChromeVisible(false);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') window.close();
    });
  }

  try {
    chromeAutoHide = localStorage.getItem('vaporzr.chromeAutoHide') !== '0';
  } catch {
    /* storage unavailable */
  }
  if (chromeAutoHide) pokeChrome();
  else setChromeVisible(true);
  window.addEventListener('mousemove', pokeChrome, { passive: true });
  window.addEventListener('wheel', pokeChrome, { passive: true });

  pipVideo.addEventListener('ended', () => {
    reportYoutubeState();
  });
  pipVideoB.addEventListener('ended', () => {
    reportYoutubeState();
  });

  stateTimer = window.setInterval(reportYoutubeState, 2000);

  void initAudio().then((ok) => {
    if (!ok || !audioContext || !analyser) {
      log('Audio unavailable — showing idle visualizer');
      return;
    }
    try {
      const saved = localStorage.getItem('vaporzr.sensitivity');
      if (saved) {
        const v = Number(saved);
        if (Number.isFinite(v) && v >= 0.5 && v <= 1.5) {
          sensOverride = v;
          applySensitivity(v);
        }
      }
    } catch {}
    try {
      const pc = localStorage.getItem('vaporzr.presetCycle');
      if (pc != null) {
        presetCycleSec = Math.max(0, Math.min(600, Number(pc) || 0));
      }
    } catch {}
    try {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = canvas.clientWidth || 1280;
      const h = canvas.clientHeight || 720;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      visualizer = butterchurn.createVisualizer(audioContext, canvas, {
        width: w,
        height: h,
        pixelRatio: dpr,
      });
      loadPresetAt(0, 0);
      visualizer.connectAudio(analyser);
      log('Visualizer running');
      presetCycle = null;
      startPresetCycle();
    } catch (e) {
      log(`butterchurn init failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  resize();
  renderLoop();
  window.addEventListener('resize', resize);
}

window.addEventListener('DOMContentLoaded', init);
