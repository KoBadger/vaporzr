import {
  type AudioFeatures,
  type ResolvedTrack,
  type RecommendationParams,
  extractSpotifyId,
  getAudioFeatures,
  getRecommendations,
  searchTracks,
} from '@vaporzr/core/spotify';
import { resolveYoutubeVideo, searchAndResolveYoutube } from '@vaporzr/core/youtube';
import { cosineEnabled, cosineSimilarCandidates } from '@vaporzr/core/cosine';
import { deezerArtistProfile, deezerRelatedTracks, peekArtistProfile } from '@vaporzr/core/deezer';
import type { TrackInfo } from '@vaporzr/shared';

export type { AudioFeatures } from '@vaporzr/core/spotify';

/* ---------- Types ---------- */

export interface EndlessWaveState {
  active: boolean;
  /** Lightweight "keep the music going" autoplay (related track, no vibe analysis). */
  basic: boolean;
  /** URI set of every track queued during this EW session — prevents exact repeats. */
  playedUris: Set<string>;
  /** Normalized names of tracks played (for remix/cover detection). */
  playedNames: Set<string>;
  /** Artists of recent tracks (most recent last) for cooldown tracking. */
  recentArtists: string[];
  /** Audio features of the last N tracks (most recent last). */
  recentFeatures: AudioFeatures[];
  /** Running average of recent features — drives the evolution targets. */
  avg: AudioFeatures;
  /** The opening tracks' blended features — the session's "home" vibe. Targets
   *  are pulled back toward this so a long wave drifts AROUND its origin
   *  instead of wandering into unrelated genres. Null until features arrive. */
  anchor: AudioFeatures | null;
  /** Current genre drift direction (updated every N tracks). */
  genreDrift: number;
  /** How many tracks have been auto-queued in this session. */
  generated: number;
  /** Cumulative no-candidate dead-ends (each set the 15s retry backoff). */
  deadEnds: number;
  /** Consecutive tracks queued since the last dead-end. */
  runStreak: number;
  /** Longest uninterrupted queued run this session. */
  longestRun: number;
  /** Distinct artists auto-queued this session. */
  artistSet: Set<string>;
  /** Artists a listener skipped early — avoided until the penalty expires. */
  penalisedArtists: Map<string, number>;
  /** Refill statistics for the health readout. */
  refillAttempts: number;
  refillQueued: number;
  /** cosine.club ids of tracks auto-queued this session — audio-based dedup so
   *  the same recording under a different upload can't be queued twice. */
  queuedCosineIds: Set<string>;
}

export interface EndlessWaveSnapshot {
  active: boolean;
  mode: AutoplayMode;
  generated: number;
  playedCount: number;
  deadEnds: number;
  runStreak: number;
  longestRun: number;
  artistCount: number;
}

export interface EWConfig {
  historyWindow: number;
  /** How many opening tracks define the anchor vibe. */
  anchorTracks: number;
  /** How strongly targets are pulled back toward the anchor (0..1). */
  anchorPull: number;
  artistCooldown: number;
  /** How hard a pick is pushed toward a harmonically compatible key (Camelot). */
  harmonicWeight: number;
  /** How hard a pick is pulled toward the genres already in play. */
  genreWeight: number;
  evolveInterval: number;
  driftStep: number;
  maxDrift: number;
  dedupMax: number;
}

export const DEFAULT_CONFIG: EWConfig = {
  historyWindow: 5,
  anchorTracks: 3,
  anchorPull: 0.4,
  artistCooldown: 5,
  harmonicWeight: 22,
  genreWeight: 14,
  evolveInterval: 3,
  driftStep: 0.02,
  maxDrift: 0.08,
  dedupMax: 800,
};

/** Candidate name -> last rejection (reason + timestamp), to throttle dead-end
 *  refill storms from logging the same rejections hundreds of times. */
const lastRejects = new Map<string, { reason: string; at: number }>();

/** Feature blending weights — most recent track has strongest influence. */
function weights(n: number): number[] {
  const base = [0.1, 0.15, 0.2, 0.25, 0.3];
  return base.slice(-n);
}

const DEFAULT_AVG: AudioFeatures = {
  danceability: 0.5,
  energy: 0.5,
  valence: 0.5,
  tempo: 120,
  acousticness: 0.3,
  instrumentalness: 0.1,
  liveness: 0.1,
  speechiness: 0.05,
  key: 0,
  mode: 1,
  time_signature: 4,
  duration_ms: 200_000,
};

/* ---------- State management ---------- */

export function createState(overrides?: Partial<EWConfig>): EndlessWaveState {
  return {
    active: false,
    basic: false,
    playedUris: new Set(),
    playedNames: new Set(),
    recentArtists: [],
    recentFeatures: [],
    avg: { ...DEFAULT_AVG },
    anchor: null,
    genreDrift: 0,
    generated: 0,
    deadEnds: 0,
    runStreak: 0,
    longestRun: 0,
    artistSet: new Set(),
    queuedCosineIds: new Set(),
    penalisedArtists: new Map(),
    refillAttempts: 0,
    refillQueued: 0,
  };
}

export function activate(state: EndlessWaveState): void {
  state.active = true;
  state.basic = false;
  resetSession(state);
}

/** Lightweight autoplay: keep music going without the vibe-analysis engine. */
export function activateBasic(state: EndlessWaveState): void {
  state.active = false;
  state.basic = true;
  resetSession(state);
}

function resetSession(state: EndlessWaveState): void {
  state.playedUris.clear();
  state.playedNames.clear();
  state.recentArtists = [];
  state.recentFeatures = [];
  state.avg = { ...DEFAULT_AVG };
  state.anchor = null;
  state.genreDrift = 0;
  state.generated = 0;
  state.deadEnds = 0;
  state.runStreak = 0;
  state.longestRun = 0;
  state.artistSet.clear();
  state.queuedCosineIds.clear();
  state.penalisedArtists.clear();
  state.refillAttempts = 0;
  state.refillQueued = 0;
}

/**
 * How many recently-picked cosine recordings to remember. This set is only a
 * recent-history guard — tracks currently in the queue are already excluded via
 * `excludeUris` — so leaving it unbounded bought nothing and slowly drained the
 * cosine pool: over a long session every recording the wave had EVER picked
 * stayed excluded, until candidates were rejected wholesale as "same recording
 * already queued (cosine)" and it backed off with "no suitable candidate right
 * now". Bounded, the wave can revisit a recording it played a while ago instead
 * of starving.
 */
export const COSINE_HISTORY_MAX = 300;

/** Record a picked recording, evicting the oldest once the window is full. */
function rememberCosine(state: EndlessWaveState, id: string): void {
  state.queuedCosineIds.add(id);
  while (state.queuedCosineIds.size > COSINE_HISTORY_MAX) {
    const oldest = state.queuedCosineIds.values().next().value;
    if (oldest === undefined) break;
    state.queuedCosineIds.delete(oldest);
  }
}

export function deactivate(state: EndlessWaveState): void {
  state.active = false;
  state.basic = false;
}

/** The single autoplay knob. `off` stops at the end; `basic` keeps music going
 *  with a light related-track picker; `smart` is the full evolving Endless Wave. */
export type AutoplayMode = 'off' | 'basic' | 'smart';

export function modeOf(state: EndlessWaveState): AutoplayMode {
  return state.active ? 'smart' : state.basic ? 'basic' : 'off';
}

export function setMode(state: EndlessWaveState, mode: AutoplayMode): void {
  if (mode === 'smart') activate(state);
  else if (mode === 'basic') activateBasic(state);
  else deactivate(state);
}

/** True while autoplay should keep the queue topped up (basic or smart). */
export function isAutoActive(state: EndlessWaveState): boolean {
  return state.active || state.basic;
}

export function snapshot(state: EndlessWaveState): EndlessWaveSnapshot {
  return {
    active: state.active,
    mode: modeOf(state),
    generated: state.generated,
    playedCount: state.playedUris.size,
    deadEnds: state.deadEnds,
    runStreak: state.runStreak,
    longestRun: state.longestRun,
    artistCount: state.artistSet.size,
  };
}

/** Human-readable summary of what is steering the picks right now (for status). */
export function describeCalibration(state: EndlessWaveState): string {
  const parts: string[] = [];
  const a = state.anchor;
  if (a) {
    const keyNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    parts.push(
      `anchor ${a.energy.toFixed(2)} energy · ${Math.round(a.tempo)} BPM · ` +
        `${keyNames[((Math.round(a.key) % 12) + 12) % 12] ?? '?'} ${a.mode === 1 ? 'major' : 'minor'}`,
    );
  } else {
    parts.push('anchor: waiting for audio features');
  }
  parts.push(`artist cooldown ${DEFAULT_CONFIG.artistCooldown}`);
  const cached = state.recentArtists.filter((x) => peekArtistProfile(x)).length;
  parts.push(
    cached > 0 ? `${cached} genre/related profile${cached === 1 ? '' : 's'} warmed` : 'genre signal warming up',
  );
  return parts.join(' · ');
}

/** Record a successful auto-queue — advances the run streak and tracks artists. */
export function noteWaveQueued(state: EndlessWaveState, artists: string[]): void {
  state.runStreak++;
  if (state.runStreak > state.longestRun) state.longestRun = state.runStreak;
  for (const a of artists) {
    const norm = String(a ?? '')
      .toLowerCase()
      .trim();
    if (norm) state.artistSet.add(norm);
  }
}

/** Record a no-candidate dead-end — the wave hit its retry backoff. */
export function noteWaveDeadEnd(state: EndlessWaveState): void {
  state.deadEnds++;
  state.runStreak = 0;
}

/* ---------- Persistence ---------- */

/** JSON-safe shape of an EndlessWaveState (Sets are converted to arrays). */
export interface EndlessWavePersist {
  active: boolean;
  basic: boolean;
  playedUris: string[];
  playedNames: string[];
  recentArtists: string[];
  recentFeatures: AudioFeatures[];
  avg: AudioFeatures;
  anchor?: AudioFeatures | null;
  genreDrift: number;
  generated: number;
  deadEnds: number;
  runStreak: number;
  longestRun: number;
  artistSet: string[];
  queuedCosineIds: string[];
  /** artist -> epoch ms when the penalty expires. */
  penalisedArtists?: Record<string, number>;
  /** Refill outcomes for the health readout (`V@autoplay`). */
  refillAttempts?: number;
  refillQueued?: number;
}

/** Flatten a live state for on-disk persistence. */
export function serializeState(state: EndlessWaveState): EndlessWavePersist {
  return {
    active: state.active,
    basic: state.basic,
    playedUris: [...state.playedUris],
    playedNames: [...state.playedNames],
    recentArtists: state.recentArtists,
    recentFeatures: state.recentFeatures,
    avg: state.avg,
    anchor: state.anchor,
    genreDrift: state.genreDrift,
    generated: state.generated,
    deadEnds: state.deadEnds,
    runStreak: state.runStreak,
    longestRun: state.longestRun,
    artistSet: [...state.artistSet],
    queuedCosineIds: [...state.queuedCosineIds],
    penalisedArtists: Object.fromEntries(state.penalisedArtists),
    refillAttempts: state.refillAttempts,
    refillQueued: state.refillQueued,
  };
}

/** Rebuild a live state from persisted data (Sets back from arrays). */
export function restoreState(data: Partial<EndlessWavePersist>): EndlessWaveState {
  const s = createState();
  if (typeof data.active === 'boolean') s.active = data.active;
  if (typeof data.basic === 'boolean') s.basic = data.basic;
  // Single-mode invariant: smart (active) wins if both somehow persisted.
  if (s.active) s.basic = false;
  for (const u of data.playedUris ?? []) s.playedUris.add(u);
  for (const n of data.playedNames ?? []) s.playedNames.add(n);
  s.recentArtists = Array.isArray(data.recentArtists) ? [...data.recentArtists] : [];
  s.recentFeatures = Array.isArray(data.recentFeatures) ? [...data.recentFeatures] : [];
  if (data.avg && typeof data.avg.energy === 'number') s.avg = { ...s.avg, ...data.avg };
  if (data.anchor && typeof data.anchor.energy === 'number') s.anchor = { ...s.anchor, ...data.anchor };
  if (typeof data.genreDrift === 'number') s.genreDrift = data.genreDrift;
  if (typeof data.generated === 'number') s.generated = data.generated;
  if (typeof data.deadEnds === 'number') s.deadEnds = data.deadEnds;
  if (typeof data.runStreak === 'number') s.runStreak = data.runStreak;
  if (typeof data.longestRun === 'number') s.longestRun = data.longestRun;
  for (const a of data.artistSet ?? []) s.artistSet.add(String(a).toLowerCase().trim());
  for (const id of (data.queuedCosineIds ?? []).slice(-COSINE_HISTORY_MAX)) s.queuedCosineIds.add(String(id));
  const now = Date.now();
  for (const [artist, until] of Object.entries(data.penalisedArtists ?? {})) {
    if (typeof until === 'number' && until > now) s.penalisedArtists.set(String(artist), until);
  }
  if (typeof data.refillAttempts === 'number') s.refillAttempts = data.refillAttempts;
  if (typeof data.refillQueued === 'number') s.refillQueued = data.refillQueued;
  return s;
}

/* ---------- Feature analysis ---------- */

/** Record a track's audio features and recompute the rolling average. */
export function recordFeatures(state: EndlessWaveState, features: AudioFeatures, artist?: string): void {
  state.recentFeatures.push(features);
  if (state.recentFeatures.length > DEFAULT_CONFIG.historyWindow) {
    state.recentFeatures.shift();
  }
  state.avg = computeAverage(state.recentFeatures);

  // Lock in the session's "home" vibe from the opening tracks, then freeze it.
  // A pure rolling average can walk anywhere given enough songs — this is what
  // stops the wave wandering off into unrelated genres after a few picks.
  if (!state.anchor || state.recentFeatures.length <= DEFAULT_CONFIG.anchorTracks) {
    state.anchor = computeAverage(state.recentFeatures);
  }

  if (artist) {
    const norm = artist.toLowerCase().trim();
    state.recentArtists.push(norm);
    if (state.recentArtists.length > DEFAULT_CONFIG.artistCooldown + 2) {
      state.recentArtists.shift();
    }
  }

  if (state.generated > 0 && state.generated % DEFAULT_CONFIG.evolveInterval === 0) {
    evolveDirection(state);
  }
}

export function computeAverage(features: AudioFeatures[]): AudioFeatures {
  if (features.length === 0) return { ...DEFAULT_AVG };
  const w = weights(features.length);
  const wSum = w.reduce((a, b) => a + b, 0);
  const nw = w.map((x) => x / wSum);
  const avg: AudioFeatures = { ...DEFAULT_AVG };
  const numKeys: (keyof AudioFeatures)[] = [
    'danceability',
    'energy',
    'valence',
    'acousticness',
    'instrumentalness',
    'liveness',
    'speechiness',
  ];
  for (const k of numKeys) {
    let sum = 0;
    for (let i = 0; i < features.length; i++) sum += features[i][k] * nw[i];
    (avg as any)[k] = Math.round(sum * 1000) / 1000;
  }
  let tSum = 0;
  for (let i = 0; i < features.length; i++) tSum += features[i].tempo * nw[i];
  avg.tempo = Math.round(tSum * 10) / 10;
  let dSum = 0;
  for (let i = 0; i < features.length; i++) dSum += features[i].duration_ms * nw[i];
  avg.duration_ms = Math.round(dSum);
  const last = features[features.length - 1];
  avg.key = last.key;
  avg.mode = last.mode;
  avg.time_signature = last.time_signature;
  return avg;
}

/* ---------- Evolution ---------- */

/** Weighted mix of two feature sets (`w` = how much of `b` to take). Only the
 *  continuous dimensions are blended; key/mode/duration stay from `a`. */
export function mixFeatures(a: AudioFeatures, b: AudioFeatures, w: number): AudioFeatures {
  const out: AudioFeatures = { ...a };
  const keys: (keyof AudioFeatures)[] = [
    'danceability',
    'energy',
    'valence',
    'acousticness',
    'instrumentalness',
    'liveness',
    'speechiness',
  ];
  for (const k of keys) out[k] = (a[k] as number) * (1 - w) + (b[k] as number) * w;
  out.tempo = a.tempo * (1 - w) + b.tempo * w;
  return out;
}

export function evolveDirection(state: EndlessWaveState): void {
  const nudge = (Math.random() - 0.5) * DEFAULT_CONFIG.driftStep * 2;
  state.genreDrift = Math.max(-DEFAULT_CONFIG.maxDrift, Math.min(DEFAULT_CONFIG.maxDrift, state.genreDrift + nudge));
}

export function buildTargets(state: EndlessWaveState): Partial<RecommendationParams> {
  // Blend the rolling average with the session anchor so the wave keeps circling
  // its opening vibe instead of drifting off into unrelated territory. Drift is
  // applied on top, so it still evolves — just around home.
  const a = state.anchor ? mixFeatures(state.avg, state.anchor, DEFAULT_CONFIG.anchorPull) : state.avg;
  const d = state.genreDrift;
  return {
    targetEnergy: clamp(a.energy + d * 0.6),
    targetTempo: a.tempo + d * 15,
    targetValence: clamp(a.valence + d * 0.4),
    targetDanceability: clamp(a.danceability + d * 0.3),
    targetAcousticness: clamp(a.acousticness - d * 0.2),
    targetInstrumentalness: clamp(a.instrumentalness + d * 0.1),
    targetKey: a.key,
    targetMode: a.mode,
    minTempo: Math.max(60, a.tempo - 12 + d * 10),
    maxTempo: Math.min(200, a.tempo + 12 + d * 10),
  };
}

/* ---------- Dedup / filtering ---------- */

/** Normalize a track name for remix/cover detection. */
export function normalizeTrackName(name: string): string {
  const n = String(name ?? '')
    .toLowerCase()
    .replace(/['']/g, '')
    // Strip parenthesized/bracketed version markers: (Remix), (Edit), (Movie Version), etc.
    .replace(
      /\s*[\(\[][^\)\]]*\b(remix|edit|vip|bootleg|flip|dub|radio edit|extended|club mix|sped up|slowed|reverb|movie version|film version|motion picture version|end credits|end title|closing credits|from the motion picture|from the film|soundtrack version|ost|single version|album version|bonus track|deluxe|remastered|remaster|anniversary edition|clean|explicit|radio version|video version)\b[^\)\]]*[\)\]]/gi,
      '',
    )
    // Strip standalone dash version markers: - Remix, — Movie Version, etc.
    .replace(
      /\s*[-–—]\s*(remix|edit|vip|bootleg|flip|dub|mix|radio edit|extended|club mix|sped up|slowed|reverb|movie version|film version|motion picture version|end credits|soundtrack version|soundtrack|ost|single version|album version|bonus|deluxe|remastered|clean|explicit|radio version|video version)\s*$/gi,
      '',
    )
    // Strip cover/live/acoustic markers in parens/brackets: (Acoustic), [Live], (Cover), etc.
    .replace(
      /\s*[\(\[][^\)\]]*\b(cover|acoustic|live|unplugged|demo|alternate version|alternate mix|original mix|instrumental|a cappella)\b[^\)\]]*[\)\]]/gi,
      '',
    )
    // Strip YouTube upload noise so the same song under an "Official Audio" /
    // "(Lyrics)" / "(Music Video)" title still matches its clean Spotify name.
    .replace(
      /\s*[\(\[][^\)\]]*\b(official audio|official video|official music video|official lyric video|lyric video|lyrics|music video|visualizer|visualizer video|official visualizer)\b[^\)\]]*[\)\]]/gi,
      '',
    )
    // Dash-form YouTube noise: "Song - Official Audio", "Song - Lyrics".
    .replace(
      /\s*[-–—]\s*(official audio|official video|official music video|official lyric video|lyric video|lyrics|music video|visualizer|visualizer video|official visualizer)\s*$/gi,
      '',
    )
    // Strip feat/ft inside parens: (feat. Someone), (ft. Someone)
    .replace(/\s*[\(\[][^)\]]*\b(feat\.?|ft\.?|featuring)\b[^)\]]*[\)\]]/gi, '')
    // Strip bare feat/ft outside parens: feat. Someone, ft. Someone
    .replace(/\s*\b(feat\.?|ft\.?|featuring)\s+.*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return n;
}

/** Check if a track is a remix/cover/variant of something already played.
 *  `artists` enables title-core matching: YouTube titles ("Nightcall - Kavinsky
 *  (Eewas Cesium Remix)") and Spotify titles ("Nightcall") normalize to
 *  different strings, but both reduce to "nightcall" once known artist names
 *  are stripped — so the same song published under different title
 *  conventions is still recognized as a repeat. */
export function isRemixOrCover(state: EndlessWaveState, name: string, artists?: string[]): boolean {
  const norm = normalizeTrackName(name);
  if (!norm) return false;
  return nameVariants(norm, artists, state.recentArtists).some((v) => state.playedNames.has(v));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Reduce an already-normalized title by removing known artist names
 *  (candidate artists + recent history), e.g. "nightcall - kavinsky" → "nightcall". */
function titleCore(norm: string, artists: string[] | undefined, recentArtists: string[]): string {
  let core = norm;
  const names = new Set<string>();
  for (const a of artists ?? []) names.add(normalizeTrackName(a));
  for (const a of recentArtists) names.add(normalizeTrackName(a));
  for (const na of names) {
    if (na.length >= 3) core = core.replace(new RegExp(`\\b${escapeRe(na)}\\b`, 'g'), ' ');
  }
  return core
    .replace(/[-–—:,\s]+$/g, '')
    .replace(/^[-–—:,\s]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Every string a title could reasonably match against for repeat detection:
 *  the normalized title, the artist-stripped core, and the halves of an
 *  "A - B" title (covers "Song - Artist" YouTube titles vs bare Spotify ones). */
function nameVariants(norm: string, artists?: string[], recentArtists?: string[]): string[] {
  const out = new Set<string>([norm]);
  const core = titleCore(norm, artists, recentArtists ?? []);
  if (core) out.add(core);
  for (const part of norm.split(/\s+[-–—]\s+/)) {
    const p = part.trim();
    if (p.length >= 3) out.add(p);
  }
  // Version-agnostic base: drop parenthesised/bracketed qualifiers plus year /
  // decade stamps, so "Blue Monday '88", "Blue Monday (2016 Remaster)" and
  // "Blue Monday (2020 Digital Master)" all reduce to "blue monday" and the
  // same song can't be queued twice under different editions.
  const base = norm
    .replace(/\s*[\(\[](?:[^\)\]]*)[\)\]]/g, ' ')
    .replace(/\s*['’]\d{2}\b/g, ' ')
    .replace(/\s*\b(?:19|20)\d{2}\b/g, ' ')
    // A trailing bare 2-digit year ("Blue Monday 88") — the apostrophe is
    // usually already stripped by normalizeTrackName.
    .replace(/\s+\d{2}\s*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (base.length >= 3) out.add(base);
  return [...out];
}

/** Check if a track URI has already been played in this EW session. */
export function isDuplicate(state: EndlessWaveState, uri: string): boolean {
  return state.playedUris.has(uri);
}

/** Check if an artist is on cooldown (appeared too recently). */
export function isArtistOnCooldown(state: EndlessWaveState, artist: string): boolean {
  const normalArtist = artist.toLowerCase().trim();
  if (isArtistPenalised(state, normalArtist)) return true;
  const recent = state.recentArtists.slice(-DEFAULT_CONFIG.artistCooldown);
  return recent.some((a) => a.toLowerCase().trim() === normalArtist);
}

/** True while a listener-skip penalty is live for this artist. */
export function isArtistPenalised(state: EndlessWaveState, artist: string): boolean {
  const until = state.penalisedArtists.get(artist.toLowerCase().trim());
  if (!until) return false;
  if (until > Date.now()) return true;
  state.penalisedArtists.delete(artist.toLowerCase().trim());
  return false;
}

/**
 * Skip feedback: an auto-queued track skipped within its first few seconds is a
 * stronger signal than any feature vector. Penalise its artists for a while so
 * the wave stops serving that lane, without blacklisting it forever.
 */
export function penaliseArtist(state: EndlessWaveState, artist: string, minutes = 45): void {
  const name = artist.toLowerCase().trim();
  if (name.length < 3) return;
  state.penalisedArtists.set(name, Date.now() + minutes * 60_000);
  // Bound the map so a long session can't grow it without limit.
  if (state.penalisedArtists.size > 200) {
    const oldest = [...state.penalisedArtists.entries()].sort((a, b) => a[1] - b[1])[0];
    if (oldest) state.penalisedArtists.delete(oldest[0]);
  }
}

/** Record a refill attempt and whether it produced a track (health readout). */
export function noteRefill(state: EndlessWaveState, queued: boolean): void {
  state.refillAttempts++;
  if (queued) state.refillQueued++;
}

/** The most recent artist NOT currently on cooldown — used as a "similar but
 *  different" search seed so a fallback never repeats the artist that just
 *  played, while still surfacing a related (earlier-session) artist's catalog. */
export function similarArtistSeed(state: EndlessWaveState): string {
  for (let i = state.recentArtists.length - 1; i >= 0; i--) {
    const a = state.recentArtists[i];
    if (a && !isArtistOnCooldown(state, a)) return a;
  }
  return '';
}

/** True when a candidate's TITLE mentions an on-cooldown artist — catches
 *  compilation/setlist uploads ("Best of Coldplay [Setlist]") whose artist
 *  field is empty, so they can't dodge the artist cooldown via a missing tag. */
export function titleMentionsCooldownArtist(state: EndlessWaveState, name: string): boolean {
  const norm = normalizeTrackName(name);
  if (!norm) return false;
  const cooldown = state.recentArtists.slice(-DEFAULT_CONFIG.artistCooldown);
  return cooldown.some((a) => a.length >= 3 && norm.includes(a));
}

/**
 * Hard viability guard for picks from sources that never went through
 * pickNextTrack's filter chain — notably the AI curator in discord.ts, whose
 * picks used to be checked only for exact duplicates. An off-vibe AI pick
 * (a just-played artist, a remix of a played song, a 40-minute set) read to
 * listeners as "one very off song". Same rules as the smart picker, minus the
 * queue-name checks (the caller still applies filterNew).
 */
export function aiPickViable(
  state: EndlessWaveState,
  track: { uri: string; name: string; artists?: string[]; durationMs?: number },
): boolean {
  if (!track?.name?.trim()) return false;
  if (
    isLongFormMix({
      uri: track.uri,
      name: track.name,
      artists: track.artists ?? [],
      album: '',
      durationMs: track.durationMs ?? 0,
      source: 'spotify',
    })
  )
    return false;
  if (isDuplicate(state, track.uri)) return false;
  if (isRemixOrCover(state, track.name, track.artists)) return false;
  const mainArtist = track.artists?.[0] ?? '';
  if (mainArtist && isArtistOnCooldown(state, mainArtist)) return false;
  if (titleMentionsCooldownArtist(state, track.name)) return false;
  return true;
}

/** EW should queue songs — not radio sets/mixes/full albums, and not the
 *  talk-y uploads YouTube surfaces when it can't find the track (album reviews,
 *  reactions, interviews, top-N lists). */
export function isLongFormMix(track: ResolvedTrack): boolean {
  const title = String(track.name ?? '').toLowerCase();
  if ((track.durationMs ?? 0) > 10 * 60 * 1000) return true;
  if (
    /\b(essential mix|dj set|continuous mix|full album|compilation|boiler room|radio show|radio mix|meg amix|mixtape|live set|session)\b/i.test(
      title,
    )
  )
    return true;
  if (/\b\d+\s*(hour|hr|min)\b/i.test(title)) return true;
  return /\b(album review|review|reaction|reacts|interview|podcast|explained|analysis|commentary|documentary|making of|behind the scenes|tier list|ranked|countdown|top \d+|episode \d+)\b/i.test(
    title,
  );
}

/** Mark a track as played. Trims old entries when the set gets huge. */
export function markPlayed(state: EndlessWaveState, uri: string, name: string, artists: string[]): void {
  warmArtistProfiles(artists);
  state.playedUris.add(uri);
  const norm = normalizeTrackName(name);
  // Store every matchable variant of the title (normalized, artist-stripped
  // core, "A - B" halves) so the same song under a different title convention
  // is still recognized as a repeat in either direction.
  for (const v of nameVariants(norm, artists, [])) state.playedNames.add(v);
  for (const a of artists) {
    const norm = a.toLowerCase().trim();
    state.recentArtists.push(norm);
  }
  if (state.recentArtists.length > DEFAULT_CONFIG.artistCooldown + 5) {
    state.recentArtists = state.recentArtists.slice(-DEFAULT_CONFIG.artistCooldown - 2);
  }
  if (state.playedUris.size > DEFAULT_CONFIG.dedupMax) {
    const toRemove = Math.floor(DEFAULT_CONFIG.dedupMax * 0.2);
    let count = 0;
    for (const u of state.playedUris) {
      if (count >= toRemove) break;
      state.playedUris.delete(u);
      count++;
    }
  }
  // Keep the normalized-name set bounded too (insertion order = oldest first).
  if (state.playedNames.size > DEFAULT_CONFIG.dedupMax) {
    const toRemove = Math.floor(DEFAULT_CONFIG.dedupMax * 0.2);
    let count = 0;
    for (const n of state.playedNames) {
      if (count >= toRemove) break;
      state.playedNames.delete(n);
      count++;
    }
  }
}

/* ---------- Scoring ---------- */

/** Normalized 0..1 distance between a track's audio features and the reco
 *  target. Each dimension is scaled to a comparable range (tempo/60, duration
 *  /240s) so no single feature dominates; missing sides are ignored. */
function featureDistance(f: Partial<AudioFeatures>, t: Partial<RecommendationParams>): number {
  let d = 0;
  let n = 0;
  const add = (v: number | undefined, tv: number | undefined, scale: number): void => {
    if (v === undefined || tv === undefined) return;
    d += Math.abs(v - tv) / scale;
    n++;
  };
  add(f.energy, t.targetEnergy, 1);
  add(f.valence, t.targetValence, 1);
  add(f.danceability, t.targetDanceability, 1);
  add(f.acousticness, t.targetAcousticness, 1);
  add(f.instrumentalness, t.targetInstrumentalness, 1);
  add(f.tempo, t.targetTempo, 60);
  return n ? d / n : 0;
}

/* ---------- Harmonic mixing (Camelot) ---------- */

/** Camelot-wheel position for a pitch class + mode. Returns the wheel number
 *  (1..12) and the ring (1 = major/B, 0 = minor/A). C major = 8B, C minor = 5A. */
function camelot(key: number, mode: number): { n: number; ring: number } {
  const k = ((Math.round(key) % 12) + 12) % 12;
  const ring = mode === 1 ? 1 : 0;
  const start = ring === 1 ? 8 : 5;
  return { n: ((start + 7 * k - 1) % 12) + 1, ring };
}

/** Harmonic distance 0..1 between two keys. Same key = 0; the relative
 *  major/minor or a neighbouring wheel number on the same ring = very close
 *  (what a DJ would blend); the tritone = worst. */
export function harmonicDistance(keyA: number, modeA: number, keyB: number, modeB: number): number {
  const a = camelot(keyA, modeA);
  const b = camelot(keyB, modeB);
  const raw = Math.abs(a.n - b.n);
  const dn = Math.min(raw, 12 - raw);
  const sameRing = a.ring === b.ring;
  if (dn === 0) return sameRing ? 0 : 0.2; // relative major/minor
  if (sameRing) return dn === 1 ? 0.25 : dn === 2 ? 0.45 : Math.min(1, 0.5 + dn * 0.08);
  return dn === 1 ? 0.6 : Math.min(1, 0.65 + dn * 0.06);
}

/* ---------- Session neighbourhood (genre / related artists) ---------- */

/** What the session has been sounding like: the genres in play and the artists
 *  Deezer considers related to the artists we've played. */
export interface SessionNeighbourhood {
  genres: Set<string>;
  related: Set<string>;
  artists: Set<string>;
}

/** Build the session neighbourhood from ALREADY-CACHED Deezer profiles — a pure
 *  cache read, so scoring never waits on the network. Profiles are warmed in the
 *  background (see warmArtistProfiles) as tracks start and after each pick. */
export function buildNeighbourhood(state: EndlessWaveState): SessionNeighbourhood {
  const genres = new Set<string>();
  const related = new Set<string>();
  const artists = new Set<string>();
  for (const a of state.recentArtists.slice(-DEFAULT_CONFIG.artistCooldown)) {
    if (!a) continue;
    artists.add(a);
    const p = peekArtistProfile(a);
    if (!p) continue;
    for (const g of p.genres) genres.add(g);
    for (const r of p.related) related.add(r);
  }
  return { genres, related, artists };
}

/** Warm Deezer artist profiles in the background (never awaited): called when a
 *  track starts and for each pick's runners-up, so the next scoring pass has
 *  genre/relatedness data to work with instead of starting cold. */
export function warmArtistProfiles(artists: Iterable<string>): void {
  for (const raw of artists) {
    const name = String(raw ?? '').trim();
    if (name.length < 2) continue;
    void deezerArtistProfile(name).catch(() => {});
  }
}

/** Lower = better fit. Feature-target distance + source + artist novelty + duration sanity. *  `features` is optional — when absent (e.g. a YouTube pick) it just scores on the
 *  heuristics below, so callers keep working without an API round-trip. */
/** One component of a candidate's score, so a verdict can be explained. */
export interface ScoreTerm {
  id: 'features' | 'key' | 'source' | 'duration' | 'artist' | 'genre' | 'cosine' | 'jitter';
  /** Short human phrase (positive = good for the fit). */
  label: string;
  /** Points added to the RAW score, where lower is better. */
  points: number;
}

export interface ScoreBreakdown {
  total: number;
  terms: ScoreTerm[];
}

export function scoreCandidate(
  track: ResolvedTrack,
  targets: Partial<RecommendationParams>,
  recentArtists: string[],
  features?: Partial<AudioFeatures>,
  env?: SessionNeighbourhood,
): number {
  return scoreBreakdown(track, targets, recentArtists, features, env).total;
}

/**
 * The candidate score, itemised. Same math as before — but each component is
 * reported so the mini-games can tell a player *why* a track was rated the way
 * it was, and they can switch the random tiebreaker off so a judged number is
 * reproducible (two equal picks must not flip on re-run).
 *
 * Remember: LOWER total = better fit for the room.
 */
export function scoreBreakdown(
  track: ResolvedTrack,
  targets: Partial<RecommendationParams>,
  recentArtists: string[],
  features?: Partial<AudioFeatures>,
  env?: SessionNeighbourhood,
  opts: { jitter?: boolean; rng?: () => number } = {},
): ScoreBreakdown {
  const terms: ScoreTerm[] = [];

  // Beat-feature coherence: pull the pick toward the evolving energy/tempo/valence
  // target. This is what keeps an Endless Wave flowing along a vibe instead of
  // lurching between wildly different songs.
  if (features) {
    terms.push({
      id: 'features',
      label: 'matches the room\u2019s energy and feel',
      points: featureDistance(features, targets) * 70,
    });
  }

  // Harmonic mixing: prefer keys that blend with the current track (Camelot).
  // Only when BOTH keys are actually known — defaulting an unknown key to C major
  // would score a real harmonic relationship that does not exist.
  if (
    features &&
    features.key !== undefined &&
    features.mode !== undefined &&
    targets.targetKey !== undefined &&
    targets.targetMode !== undefined
  ) {
    terms.push({
      id: 'key',
      label: 'blends with the key that\u2019s playing',
      points:
        harmonicDistance(features.key, features.mode, targets.targetKey, targets.targetMode) *
        DEFAULT_CONFIG.harmonicWeight,
    });
  }

  if (track.uri.startsWith('spotify:')) {
    terms.push({ id: 'source', label: 'known Spotify source', points: -10 });
  }

  // cosine.club audio similarity — how much this pick actually *sounds* like
  // what's playing. The strongest signal we have for electronic seeds.
  if (typeof track.cosineScore === 'number') {
    terms.push({
      id: 'cosine',
      label: 'sounds like what\u2019s playing',
      points: -(track.cosineScore * 40),
    });
  }

  // Skip the length heuristic when we have no duration (e.g. a cosine candidate
  // before its stream is resolved) rather than penalising it as "unusual".
  if (track.durationMs > 0) {
    if (track.durationMs >= 120_000 && track.durationMs <= 420_000) {
      terms.push({ id: 'duration', label: 'normal track length', points: -5 });
    } else {
      terms.push({ id: 'duration', label: 'unusual track length', points: 10 });
    }
  }

  const trackArtist = (track.artists[0] ?? '').toLowerCase().trim();
  const recentNorm = recentArtists.slice(-DEFAULT_CONFIG.artistCooldown).map((a) => a.toLowerCase().trim());
  if (trackArtist && recentNorm.includes(trackArtist)) {
    terms.push({ id: 'artist', label: 'that artist just played', points: 20 });
  } else if (trackArtist) {
    terms.push({ id: 'artist', label: 'an artist the room hasn\u2019t heard today', points: -3 });
  }

  // Genre + relatedness, from the background-warmed Deezer profiles (cache only).
  // Two independent signals, exactly as the picker has always scored them: the
  // artist's relation to the room, and the genre-profile overlap.
  if (env && trackArtist) {
    if (env.related.has(trackArtist)) {
      terms.push({ id: 'genre', label: 'a related artist to what\u2019s playing', points: -14 });
    } else if (env.artists.has(trackArtist)) {
      terms.push({ id: 'genre', label: 'already in the rotation', points: -6 });
    }
    const prof = peekArtistProfile(trackArtist);
    if (prof && prof.genres.length > 0 && env.genres.size > 0) {
      const overlap = prof.genres.reduce((n, g) => n + (env.genres.has(g) ? 1 : 0), 0);
      if (overlap > 0) {
        terms.push({
          id: 'genre',
          label: 'the right kind of genre',
          points: -Math.min(DEFAULT_CONFIG.genreWeight, overlap * 5),
        });
      } else {
        terms.push({ id: 'genre', label: 'a genre the room hasn\u2019t been playing', points: 6 });
      }
    }
  }

  // Small random tiebreaker — on for picking (variety), off for judging (fairness).
  if (opts.jitter !== false) {
    terms.push({ id: 'jitter', label: 'tiebreaker', points: (opts.rng ?? Math.random)() * 2 });
  }

  return { total: terms.reduce((n, t) => n + t.points, 0), terms };
}

/* ---------- Recommendation engine ---------- */

/** Context window around the current queue position: up to `before` recently
 *  played tracks (recommendation seeds) + `after` upcoming tracks (dedup).
 *  Played tracks are never removed from the queue array, so a naive
 *  slice(0, n) would grab the session's oldest tracks instead. */
export function pickContext(tracks: TrackInfo[], currentIndex: number, before = 3, after = 3): TrackInfo[] {
  if (tracks.length === 0) return [];
  const start = Math.max(0, currentIndex - before);
  const end = Math.min(tracks.length, currentIndex + after);
  return tracks.slice(start, end);
}

/** Extract Spotify IDs from recent tracks for seeding. Uses up to 3 tracks. */
export function extractSeeds(recentTracks: TrackInfo[]): string[] {
  const seeds: string[] = [];
  // Walk backwards through the queue to get the most recent.
  for (let i = recentTracks.length - 1; i >= Math.max(0, recentTracks.length - 3); i--) {
    const id = extractSpotifyId(recentTracks[i].uri);
    if (id) seeds.push(id);
  }
  return seeds;
}

/** Seed artists for the dead-end rotation strategy: the context tracks' artists
 *  (most recent first) followed by every artist this session, de-duplicated
 *  case-insensitively and skipping junk short names. */
export function rotationSeeds(recentTracks: TrackInfo[], recentArtists: string[] = []): string[] {
  const out: string[] = [];
  const push = (raw: string): void => {
    const name = raw.trim();
    if (name.length < 3) return;
    if (out.some((s) => s.toLowerCase() === name.toLowerCase())) return;
    out.push(name);
  };
  for (const t of [...recentTracks].reverse()) for (const a of t.artists) push(a);
  for (const a of [...recentArtists].reverse()) push(a);
  return out;
}

/** Pick the next track. Returns null if nothing suitable was found.
 *  `excludeUris` lets callers reject candidates that already failed to resolve.
 *  `upcoming` is the full list of tracks still waiting in the queue — used to
 *  reject candidates that duplicate (or are a version of) anything already
 *  queued, so a lookahead buffer never stacks two takes of the same song. */
export async function pickNextTrack(
  state: EndlessWaveState,
  recentTracks: TrackInfo[],
  excludeUris?: ReadonlySet<string>,
  upcoming?: TrackInfo[],
): Promise<ResolvedTrack | null> {
  if (!state.active) return null;

  // Record a picked cosine id so its recording can't be queued again this
  // session (audio-based dedup — see queuedCosineIds).
  const take = (t: ResolvedTrack): ResolvedTrack => {
    if (t.cosineId) rememberCosine(state, t.cosineId);
    return t;
  };

  // Smart leans on the Spotify Web API (recommendations / similar-artists),
  // which needs a LINKED account (OAuth refresh token). Without one those calls
  // can't produce candidates, so smart silently queues nothing and the music
  // stops. Degrade to the search-based basic picker so it always keeps playing.
  try {
    const { tokenStore } = await import('@vaporzr/core/tokenStore');
    if (!tokenStore.load()?.refresh_token) {
      return pickBasicTrack(state, recentTracks, excludeUris, upcoming);
    }
  } catch {
    /* token store unreadable — carry on with smart */
  }

  const targets = buildTargets(state);
  const seedIds = extractSeeds(recentTracks);
  // Genre + related-artist context for scoring (pure cache read).
  const env = buildNeighbourhood(state);

  // Filter: no URI dupes, no remix/cover variants of played OR queued tracks,
  // no on-cooldown artists, and never re-pick something already waiting.
  // Importantly, artists from already-queued upcoming tracks count as being on
  // cooldown too: otherwise a refill burst can queue "Coldplay - Magic" and
  // then "Best of Coldplay" (or two Paramore songs) before the first one ever
  // starts playing and updates state.recentArtists.
  const upTracks = upcoming ?? recentTracks;
  const upcomingUris = new Set(upTracks.map((t) => t.uri));
  const upcomingNames = new Set<string>();
  const upcomingArtists = new Set<string>();
  for (const t of upTracks) {
    for (const v of nameVariants(normalizeTrackName(t.name), t.artists, [])) upcomingNames.add(v);
    for (const a of t.artists) {
      const norm = a.toLowerCase().trim();
      if (norm.length >= 3) upcomingArtists.add(norm);
    }
  }
  const buildCooldown = (window: number): Set<string> =>
    new Set(state.recentArtists.slice(-window).map((a) => a.toLowerCase().trim()));
  let cooldownArtists = buildCooldown(DEFAULT_CONFIG.artistCooldown);
  for (const a of upcomingArtists) cooldownArtists.add(a);
  const artistIsOnCooldown = (artist: string): boolean => cooldownArtists.has(artist.toLowerCase().trim());
  const titleMentionsAnyCooldownArtist = (name: string): boolean => {
    const norm = normalizeTrackName(name);
    if (!norm) return false;
    return [...cooldownArtists].some((a) => a.length >= 3 && norm.includes(a));
  };

  const viable = (candidates: ResolvedTrack[]): ResolvedTrack[] =>
    candidates.filter((c) => {
      if (isLongFormMix(c)) {
        logReject(c.name, 'long-form mix/set');
        return false;
      }
      if (isDuplicate(state, c.uri)) {
        logReject(c.name, 'already played this session');
        return false;
      }
      if (upcomingUris.has(c.uri)) {
        logReject(c.name, 'already queued');
        return false;
      }
      // Audio-based dedup: cosine maps a recording to one id across uploads, so
      // the same song under a different video is caught even when the uri differs.
      if (c.cosineId && state.queuedCosineIds.has(c.cosineId)) {
        logReject(c.name, 'same recording already queued (cosine)');
        return false;
      }
      if (excludeUris?.has(c.uri)) {
        logReject(c.name, 'previously failed to resolve');
        return false;
      }
      if (isRemixOrCover(state, c.name, c.artists)) {
        logReject(c.name, 'remix/cover of played track');
        return false;
      }
      if (nameVariants(normalizeTrackName(c.name), c.artists, state.recentArtists).some((v) => upcomingNames.has(v))) {
        logReject(c.name, 'variant already queued');
        return false;
      }
      const mainArtist = c.artists[0] ?? '';
      if (mainArtist && artistIsOnCooldown(mainArtist)) {
        logReject(c.name, `artist "${mainArtist}" on cooldown`);
        return false;
      }
      // Compilation/setlist uploads with an empty artist field still mention the
      // artist in the title — treat them as a cooldown repeat.
      if (titleMentionsAnyCooldownArtist(c.name)) {
        logReject(c.name, 'title mentions cooldown artist');
        return false;
      }
      return true;
    });

  let candidates: ResolvedTrack[] = [];
  let survivors: ResolvedTrack[] = [];
  // Every candidate fetched this pass, for the relaxed-cooldown retry below.
  const allCandidates: ResolvedTrack[] = [];
  let stage = 0;
  const logReject = (name: string, reason: string) => {
    if (process.env.NODE_ENV === 'test') return;
    // Same candidate + same reason repeatedly (a dead-end refill storm) is just
    // noise — log it once per minute instead of every 700ms pass.
    const now = Date.now();
    const memo = lastRejects.get(name);
    if (memo && memo.reason === reason && now - memo.at < 60_000) return;
    lastRejects.set(name, { reason, at: now });
    if (lastRejects.size > 200) {
      const oldest = [...lastRejects.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) lastRejects.delete(oldest[0]);
    }
    console.log(`[endlesswave] rejected candidate "${name}": ${reason}`);
  };

  // Strategy 1: Spotify recommendations (best quality, needs seed tracks).
  if (seedIds.length > 0) {
    stage = 1;
    try {
      candidates = await getRecommendations({
        seedTracks: seedIds,
        limit: 30,
        ...targets,
      });
    } catch {
      // Recommendations can fail on rate limits or missing seeds — fall through.
    }
    allCandidates.push(...candidates);
    survivors = viable(candidates);
  }

  // Strategy 1b: cosine.club audio similarity. True "sounds like what's playing"
  // picks (each with a confidence score) from a ~2M-track electronic/underground
  // catalog, merged alongside the Spotify candidates so scoring picks the best of
  // both. No-op without an API key, or when the seed isn't in cosine's catalog.
  //
  // Seeded from the last THREE context tracks, not just the newest one: a single
  // seed has a small neighbourhood, and once every id in it has been queued the
  // picker dead-ends while two other seeds are still unexplored.
  if (cosineEnabled() && recentTracks.length > 0) {
    const seenCosine = new Set<string>();
    const seeds = [...recentTracks].reverse().slice(0, 3);
    for (const seed of seeds) {
      try {
        const cos = await cosineSimilarCandidates({ name: seed.name, artists: seed.artists, uri: seed.uri }, 30);
        const fresh = cos.filter(
          (c) => c.cosineId && !seenCosine.has(c.cosineId) && !state.queuedCosineIds.has(c.cosineId),
        );
        for (const c of fresh) if (c.cosineId) seenCosine.add(c.cosineId);
        allCandidates.push(...fresh);
        const cosViable = viable(fresh);
        if (cosViable.length > 0) survivors = survivors.concat(cosViable);
      } catch {
        // best-effort — cosine must never break a pick
      }
    }
  }

  // Strategy 2: Spotify search fallback. Seed the query with the most recent
  // artist that is NOT on cooldown, so we surface a related artist's wider
  // catalog instead of repeating the artist that just played (or, failing that,
  // a same-title query whose remix/cover variants dedup then filters).
  if (survivors.length === 0 && recentTracks.length > 0) {
    stage = 2;
    candidates = [];
    try {
      const last = recentTracks[recentTracks.length - 1];
      const query = (similarArtistSeed(state) || last.artists[0] || last.name).trim();
      if (query) candidates = await searchTracks(query, 20);
    } catch {
      // ignore
    }
    allCandidates.push(...candidates);
    survivors = viable(candidates);
  }

  // Strategy 3: YouTube search fallback (if nothing usable from Spotify).
  // Try the seed artist's catalog only — explicitly never query by the current
  // song title, since that always re-finds a remix-variant of the same song,
  // exactly what causes the same-audio repeat loop. Cooldown applies.
  if (survivors.length === 0 && recentTracks.length > 0) {
    stage = 3;
    const last = recentTracks[recentTracks.length - 1];
    const attempts: Array<{ q: string; opts: Parameters<typeof searchAndResolveYoutube>[1] }> = [];
    const byArtist = (last.artists[0] ?? '').trim();
    if (byArtist) attempts.push({ q: byArtist, opts: {} });
    for (const at of attempts) {
      try {
        const video = await searchAndResolveYoutube(at.q, at.opts);
        if (video) {
          candidates = [
            {
              uri: video.uri || `yt:${video.name}`,
              name: video.name,
              artists: video.artists,
              album: video.album,
              durationMs: video.durationMs,
              image: video.image,
              source: 'youtube',
              streamUrl: video.streamUrl,
            },
          ];
          allCandidates.push(...candidates);
          // Reject the same song outright (including its remix/cover variants).
          const v = candidates[0];
          if (!isRemixOrCover(state, v.name, v.artists)) {
            survivors = viable(candidates);
            if (survivors.length > 0) break;
          } else {
            logReject(v.name, 'remix/cover of played track');
          }
        }
      } catch {
        // ignore and try the next query
      }
    }
  }

  // Strategy 4 (relaxed fallback): as a last resort farm a Spotify search on
  // the seed artist (with cooldown gate) — a different song is better than a
  // wave-die. Never reuse prior candidates: same-song remix variant loops are
  // strictly worse than staying armed.
  if (survivors.length === 0 && recentTracks.length > 0) {
    stage = 4;
    const relax = (c: ResolvedTrack): boolean => {
      if (isLongFormMix(c)) {
        logReject(c.name, 'long-form mix/set');
        return false;
      }
      if (isDuplicate(state, c.uri)) {
        logReject(c.name, 'already played this session');
        return false;
      }
      if (upcomingUris.has(c.uri)) {
        logReject(c.name, 'already queued');
        return false;
      }
      if (excludeUris?.has(c.uri)) {
        logReject(c.name, 'previously failed to resolve');
        return false;
      }
      if (isRemixOrCover(state, c.name, c.artists)) {
        logReject(c.name, 'remix/cover of played track');
        return false;
      }
      const variants = nameVariants(normalizeTrackName(c.name), c.artists, state.recentArtists);
      if (variants.some((v) => upcomingNames.has(v))) {
        logReject(c.name, 'same song already queued');
        return false;
      }
      if (titleMentionsAnyCooldownArtist(c.name)) {
        logReject(c.name, 'title mentions cooldown artist');
        return false;
      }
      return true;
    };
    const last = recentTracks[recentTracks.length - 1];
    // If every known artist is currently cooled, do not immediately fall back
    // to the current artist. Wait for a genuinely different recommendation;
    // same-artist tracks can re-enter naturally after the cooldown window.
    const q = (
      similarArtistSeed(state) || (state.recentArtists.length === 0 ? last.artists[0] || last.name : '')
    ).trim();
    let pool: ResolvedTrack[] = [];
    if (q) {
      try {
        pool = await searchTracks(q, 20);
      } catch {
        // fall through — nothing usable from Spotify
      }
    }
    allCandidates.push(...pool);
    survivors = pool.filter(relax);
  }

  // Strategy 5 (outside-program fallback): when Spotify's own search/recs
  // dead-end — typical for DJ/producer seeds whose catalogs are mostly long
  // sets that the long-form filter rejects — ask Deezer (keyless, quota-free)
  // for individual tracks by related artists. Keeps the wave flowing without
  // touching any Spotify app quota.
  if (survivors.length === 0 && recentTracks.length > 0) {
    stage = 5;
    const last = recentTracks[recentTracks.length - 1];
    const artist = (similarArtistSeed(state) || last.artists[0] || '').trim();
    if (artist) {
      try {
        const dz = await deezerRelatedTracks(artist);
        allCandidates.push(...dz);
        survivors = viable(dz);
      } catch {
        // fall through — Deezer is best-effort only
      }
    }
  }

  // Strategy 6 (seed rotation): every strategy above seeds from the LAST context
  // track and the "similar artist" it just chose. When that one neighbourhood is
  // exhausted — every cosine id already queued, every artist cooled, every
  // recommendation a dupe — they all come back empty and the wave dead-ends.
  // Rotate the seed through the other context tracks (and then the artists seen
  // this session) and ask Deezer for THEIR related artists' tracks, which is a
  // genuinely different pool rather than the same candidates with looser
  // filters. Deezer is keyless, so this costs no Spotify quota.
  if (survivors.length === 0) {
    stage = 6;
    const seedArtists = rotationSeeds(recentTracks, state.recentArtists);

    const rotatedViable = (c: ResolvedTrack): boolean => {
      if (isLongFormMix(c)) return false;
      if (isDuplicate(state, c.uri)) return false;
      if (upcomingUris.has(c.uri)) return false;
      if (c.cosineId && state.queuedCosineIds.has(c.cosineId)) return false;
      if (excludeUris?.has(c.uri)) return false;
      if (isRemixOrCover(state, c.name, c.artists)) return false;
      const variants = nameVariants(normalizeTrackName(c.name), c.artists, state.recentArtists);
      return !variants.some((v) => upcomingNames.has(v));
    };

    for (const artist of seedArtists.slice(0, 4)) {
      try {
        const pool = await deezerRelatedTracks(artist);
        allCandidates.push(...pool);
        const found = pool.filter(rotatedViable);
        if (found.length > 0) {
          console.log(`[endlesswave] seed rotation → "${artist}" opened ${found.length} fresh candidate(s)`);
          survivors = found;
          break;
        }
      } catch {
        // try the next seed
      }
    }
  }

  if (survivors.length === 0 && stage > 0) {
    console.warn(`[endlesswave] all ${stage} strategies exhausted with no viable candidate`);
  }

  // Score and pick the best surviving candidate. When the candidates are
  // Spotify tracks we batch-fetch their audio features (one API call) so the
  // pick is pulled toward the evolving energy/tempo/valence target — this is
  // what gives the wave a coherent musical arc instead of a random shuffle.
  if (survivors.length > 0) {
    let features: Map<string, AudioFeatures> | null = null;
    const ids = survivors.map((c) => extractSpotifyId(c.uri)).filter((id): id is string => id !== null);
    if (ids.length > 0) {
      try {
        features = (await getAudioFeatures(ids.slice(0, 50))) ?? null;
      } catch {
        features = null;
      }
    }
    const score = (c: ResolvedTrack): number =>
      scoreCandidate(
        c,
        targets,
        state.recentArtists,
        features?.get(extractSpotifyId(c.uri) ?? '') ?? c.estimatedFeatures,
        env,
      );
    survivors.sort((a, b) => score(a) - score(b));
    // Warm the runners-up's profiles in the background so the NEXT pick has
    // genre/relatedness data instead of scoring blind.
    warmArtistProfiles(survivors.slice(0, 6).map((c) => c.artists[0] ?? ''));
    return take(survivors[0]);
  }

  // Smart strategies dead-ended. Rather than going silent, relax the artist
  // cooldown (last 2 artists only) and re-filter the candidates we already
  // fetched — a rare repeat beats a dead-air gap. Repeats still can't be exact
  // duplicates (those are filtered regardless of cooldown).
  if (survivors.length === 0 && allCandidates.length > 0 && state.recentArtists.length > 2) {
    cooldownArtists = buildCooldown(2);
    for (const a of upcomingArtists) cooldownArtists.add(a);
    survivors = viable(allCandidates);
    if (survivors.length > 0) {
      console.log('[endlesswave] relaxed artist cooldown to avoid a gap');
      return take(survivors[0]);
    }
  }

  // Still nothing? Drop the artist cooldown entirely — a *different* song by an
  // artist we just played beats letting the wave die. Exact repeats and
  // same-song variants are still filtered by `viable`.
  if (survivors.length === 0 && allCandidates.length > 0) {
    cooldownArtists = new Set<string>();
    for (const a of upcomingArtists) cooldownArtists.add(a);
    survivors = viable(allCandidates);
    if (survivors.length > 0) {
      console.log('[endlesswave] dropped artist cooldown to keep the wave going');
      return take(survivors[0]);
    }
  }

  return null;
}

/* ---------- Basic autoplay picker ---------- */

/**
 * Lightweight "keep the music going" pick: one related track by the seed
 * artist, with the same repeat/cooldown guards as the wave but no audio-feature
 * analysis, recommendations call, or evolving-target scoring. Cheap and fast —
 * used by `V@autoplay basic`. Returns null when nothing suitable is found.
 */
export async function pickBasicTrack(
  state: EndlessWaveState,
  recentTracks: TrackInfo[],
  excludeUris?: ReadonlySet<string>,
  upcoming?: TrackInfo[],
): Promise<ResolvedTrack | null> {
  if (recentTracks.length === 0) return null;
  const last = recentTracks[recentTracks.length - 1];
  const seed = (similarArtistSeed(state) || last.artists[0] || last.name || '').trim();
  if (!seed) return null;

  const upTracks = upcoming ?? recentTracks;
  const upcomingUris = new Set(upTracks.map((t) => t.uri));
  // Name variants of everything already waiting, so the same song under a
  // different upload/URI (a Spotify name vs a YouTube "Song - Artist" title)
  // can't be queued a second time. The smart picker does this; basic needs it
  // too, or its fallback path stacks duplicate takes in the queue.
  const upcomingNames = new Set<string>();
  for (const t of upTracks) {
    for (const v of nameVariants(normalizeTrackName(t.name), t.artists, [])) upcomingNames.add(v);
  }
  const cooldown = new Set(
    state.recentArtists.slice(-DEFAULT_CONFIG.artistCooldown).map((a) => a.toLowerCase().trim()),
  );
  for (const t of upTracks) {
    for (const a of t.artists) {
      const norm = a.toLowerCase().trim();
      if (norm.length >= 3) cooldown.add(norm);
    }
  }
  const ok = (c: ResolvedTrack): boolean => {
    if (isLongFormMix(c)) return false;
    if (isDuplicate(state, c.uri)) return false;
    if (upcomingUris.has(c.uri)) return false;
    if (c.cosineId && state.queuedCosineIds.has(c.cosineId)) return false;
    if (nameVariants(normalizeTrackName(c.name), c.artists, []).some((v) => upcomingNames.has(v))) return false;
    if (excludeUris?.has(c.uri)) return false;
    if (isRemixOrCover(state, c.name, c.artists)) return false;
    const main = (c.artists[0] ?? '').toLowerCase().trim();
    if (main && cooldown.has(main)) return false;
    if (main && isArtistPenalised(state, main)) return false;
    // Compilation/setlist uploads with an empty artist still name the artist in
    // the title — reject them too (matches the smart picker's filter).
    const norm = normalizeTrackName(c.name);
    if ([...cooldown].some((a) => a.length >= 3 && norm.includes(a))) return false;
    if (!c.name || c.name.trim().length < 2) return false;
    return true;
  };

  let survivors: ResolvedTrack[] = [];
  // cosine.club audio similarity first when available — a much better "sounds
  // like this" pick than a text search of the seed artist.
  if (cosineEnabled()) {
    try {
      survivors = (await cosineSimilarCandidates({ name: last.name, artists: last.artists, uri: last.uri }, 20)).filter(
        ok,
      );
    } catch {
      survivors = [];
    }
  }
  if (survivors.length === 0) {
    try {
      survivors = (await searchTracks(seed, 20)).filter(ok);
    } catch {
      survivors = [];
    }
  }
  if (survivors.length === 0) {
    try {
      survivors = (await deezerRelatedTracks(seed)).filter(ok);
    } catch {
      /* best-effort */
    }
  }
  // Seed rotation: the seed above is the newest track (or the similar-artist it
  // just chose). If that neighbourhood is spent, walk back through the context
  // and try each earlier artist's related-artist pool instead of giving up.
  if (survivors.length === 0) {
    for (const artist of rotationSeeds(recentTracks).slice(0, 4)) {
      try {
        const pool = (await deezerRelatedTracks(artist)).filter(ok);
        if (pool.length > 0) {
          console.log(`[autoplay] seed rotation → "${artist}" opened ${pool.length} candidate(s)`);
          survivors = pool;
          break;
        }
      } catch {
        /* next seed */
      }
    }
  }
  if (survivors.length === 0) {
    try {
      const video = await searchAndResolveYoutube(seed);
      if (video) {
        const c: ResolvedTrack = {
          uri: video.uri || `yt:${video.name}`,
          name: video.name,
          artists: video.artists,
          album: video.album,
          durationMs: video.durationMs,
          image: video.image,
          source: 'youtube',
          streamUrl: video.streamUrl,
        };
        if (ok(c)) survivors = [c];
      }
    } catch {
      /* best-effort */
    }
  }
  if (survivors.length === 0) return null;
  // No vibe scoring — just a mild random pick among the shortest few candidates.
  survivors.sort((a, b) => (a.durationMs || 0) - (b.durationMs || 0));
  const pool = survivors.slice(0, Math.min(3, survivors.length));
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  if (chosen.cosineId) rememberCosine(state, chosen.cosineId);
  return chosen;
}

/* ---------- Resolve helper ---------- */

/** After picking a recommendation, resolve it to a queueable track with a stream URL. */
export async function resolveCandidate(track: ResolvedTrack): Promise<TrackInfo | null> {
  const isBadResult = (name: string, artists: string[]): boolean => {
    if (!name || name.trim().length < 2) return true;
    const mainArtist = artists[0] ?? '';
    // Reject results where the "artist" is a URL (common yt-dlp parsing glitch).
    if (/^https?:\/\//i.test(mainArtist.trim())) return true;
    return false;
  };

  try {
    if (track.uri.startsWith('spotify:')) {
      // Retry once with the artist-first form: a failed resolve is usually the
      // search scoring nothing well (or a transient block), and the reversed
      // query surfaces a different candidate set without touching the queue.
      const query = `${track.name} ${track.artists.join(' ')}`.trim();
      const attempts = [query, `${track.artists.join(' ')} ${track.name}`.trim()].filter(
        (q, i, all) => q.length > 0 && all.indexOf(q) === i,
      );
      for (const q of attempts) {
        const video = await searchAndResolveYoutube(q, {
          name: track.name,
          artists: track.artists,
          durationMs: track.durationMs,
        });
        if (video && !isBadResult(video.name, video.artists)) {
          return {
            uri: track.uri,
            name: track.name,
            artists: track.artists,
            album: track.album,
            durationMs: track.durationMs,
            image: track.image,
            source: 'spotify',
            streamUrl: video.streamUrl,
            addedBy: 'endless-wave',
            addedAt: Date.now(),
          };
        }
      }
    }
    if (track.streamUrl && !isBadResult(track.name, track.artists)) {
      return {
        uri: track.uri,
        name: track.name,
        artists: track.artists,
        album: track.album,
        durationMs: track.durationMs,
        image: track.image,
        source: track.source,
        streamUrl: track.streamUrl,
        addedBy: 'endless-wave',
        addedAt: Date.now(),
      };
    }
    // A cosine.club pick points at an exact YouTube video — resolve that upload
    // directly instead of text-searching, which could land on a different take.
    if (!track.streamUrl && track.uri.startsWith('youtube:video:')) {
      const video = await resolveYoutubeVideo(track.uri);
      if (video && !isBadResult(video.name, video.artists)) {
        return {
          uri: track.uri,
          name: track.name || video.name,
          artists: track.artists.length > 0 ? track.artists : video.artists,
          album: track.album,
          durationMs: track.durationMs || video.durationMs,
          image: track.image ?? video.image,
          source: 'youtube',
          streamUrl: video.streamUrl,
          addedBy: 'endless-wave',
          addedAt: Date.now(),
        };
      }
    }
    // Metadata-only pick (e.g. Deezer fallback): resolve a YouTube stream by
    // name+artist so it can actually play.
    if (!track.streamUrl && !isBadResult(track.name, track.artists)) {
      const query = `${track.name} ${track.artists.join(' ')}`.trim();
      const video = await searchAndResolveYoutube(query, {
        name: track.name,
        artists: track.artists,
        durationMs: track.durationMs,
      });
      if (video && !isBadResult(video.name, video.artists)) {
        return {
          uri: video.uri,
          name: track.name,
          artists: track.artists,
          album: track.album,
          durationMs: track.durationMs,
          image: video.image ?? track.image,
          source: 'youtube',
          streamUrl: video.streamUrl,
          addedBy: 'endless-wave',
          addedAt: Date.now(),
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/** Fetch audio features for a track, with best-effort fallback. */
export async function fetchFeatures(track: TrackInfo): Promise<AudioFeatures | null> {
  const id = extractSpotifyId(track.uri);
  if (!id) return null;
  try {
    const map = await getAudioFeatures([id]);
    return map.get(id) ?? null;
  } catch {
    return null;
  }
}

function clamp(v: number): number {
  return Math.max(0, Math.min(1, v));
}
