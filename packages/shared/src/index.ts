export type PermissionLevel = 'user' | 'mod' | 'admin';

export type MediaSource = 'spotify' | 'youtube' | 'local' | 'direct' | 'suno' | 'soundcloud' | 'apple';

/** A named visual mood that re-skins the bot, player overlay, and panel. */
export interface VaporzrTheme {
  id: string;
  name: string;
  /** Primary accent hex. */
  accent: string;
  /** Secondary accent hex. */
  accent2: string;
  /** Glow color (css color) used to tint the visualizer. */
  glow: string;
  /** Discord embed color. */
  embedColor: number;
}

export interface TrackInfo {
  uri: string;
  name: string;
  artists: string[];
  album: string;
  durationMs: number;
  image?: string;
  source?: MediaSource;
  streamUrl?: string;
  /** Absolute path for locally-uploaded files (source: 'local'). */
  filePath?: string;
  addedBy: string;
  addedById?: string;
  addedAt: number;
  /** Queued as part of a multi-track batch (a playlist), not requested alone.
   *  While such a track is still current or upcoming, single requests jump
   *  ahead of it so a listener does not wait out the whole playlist. */
  fromPlaylist?: boolean;
  /** Inserted right after the current track by a V@mix pick (so several picks
   *  stack in order ahead of any long playlist). */
  mixPick?: boolean;
}

export interface ActiveMixState {
  /** Playlist or link label the mix came from. */
  sourceName: string;
  /** Currently queued mix option label, e.g. '🔥 Peak'. */
  label: string;
  /** Currently queued mix option value ('c:0' or 'm:full'). */
  value: string;
  startedAt: number;
  /** Quick-jump chips shown on Now Playing (label includes emoji). */
  options: Array<{ value: string; label: string }>;
}

export type CrossfadePhase = 'idle' | 'armed' | 'blending' | 'bridging' | 'handed-over' | 'fallback';

export interface CrossfadeTelemetry {
  enabled: boolean;
  xfadeMs: number;
  phase: CrossfadePhase;
  last: {
    at: number;
    outgoing: string | null;
    incoming: string | null;
    blendMs: number;
    bridgeMs: number;
    fallback: string | null;
    spotifyLoadMs: number | null;
    alignmentMs: number | null;
    gapMs: number | null;
    completed: boolean;
  } | null;
  counters: {
    blends: number;
    bridges: number;
    fallbackFades: number;
    bridgeGaps: number;
    loadSamples: number;
    loadAvgMs: number | null;
    loadMaxMs: number | null;
  };
}

export interface PlaybackState {
  /** Present while a V@mix session's tracks are current or upcoming. */
  activeMix?: ActiveMixState | null;
  deviceId?: string;
  deviceName?: string;
  playing: boolean;
  track?: TrackInfo;
  positionMs: number;
  durationMs: number;
  volume: number;
  shuffle: boolean;
  repeat: boolean;
  /** Official video id for this track, when the bot found one (video card/panel). */
  videoId?: string | null;
  /** True when that video is a label/artist upload, not a fan re-upload. */
  videoOfficial?: boolean;
  /**
   * Short-lived grant for `/api/video/<videoId>`: the media route cannot use a
   * cookie (the Activity iframe has none), so the token rides here instead.
   * Absent when no secret is configured, in which case the route falls back to
   * its current-track allowlist.
   */
  videoToken?: string;
  /** Session tempo factor (1 = normal; 1.25 = Nightcore; 0.85 = slowed). */
  speed?: number;
  /** Bass-boost gain in dB (0 = off). */
  bassBoost?: number;
  /** Session EQ preset id — 'flat' | 'bass' | 'vocal' | 'night' | 'warm' | 'lofi'. */
  eq?: string;
  /** True when loudness normalization (loudnorm → -14 LUFS, Spotify-level) is on. */
  loudnorm?: boolean;
  source?: MediaSource;
  updatedAt: number;
  /** Live crossfade transition status/telemetry (filled by the bridge). */
  crossfade?: CrossfadeTelemetry | null;
}

export interface QueueSnapshot {
  tracks: TrackInfo[];
  currentIndex: number;
}

/* ------------------------------------------------------------------ decks -- */

export type DeckId = 'a' | 'b' | 'c' | 'd';

/** Every deck, in display order. Banks are a/b and c/d. */
export const DECK_IDS: readonly DeckId[] = ['a', 'b', 'c', 'd'];

export function isDeckId(v: unknown): v is DeckId {
  return typeof v === 'string' && (DECK_IDS as readonly string[]).includes(v);
}

/** The deck a sync pair rides with: a↔b, c↔d. */
export function deckPartner(id: DeckId): DeckId {
  return id === 'a' ? 'b' : id === 'b' ? 'a' : id === 'c' ? 'd' : 'c';
}

/** Per-deck 3-band EQ in dB. -40 is a kill; 0 is flat. */
export interface DeckEq {
  low: number;
  mid: number;
  high: number;
}

export interface DeckSource {
  /** Local, seekable file (downloaded before load so cue/seek are instant). */
  file: string;
  title: string;
  artist?: string;
  durationMs: number;
  bpm?: number | null;
}

/** An active loop region. `beats` is set when it was created from a beat count. */
export interface DeckLoop {
  inMs: number;
  outMs: number;
  beats: number | null;
}

/** Per-deck DJ filter. A single knob sweeps low-pass → off → high-pass. */
export interface DeckFilter {
  type: 'off' | 'lpf' | 'hpf';
  /** Corner frequency in Hz. */
  cutoff: number;
}

/** Per-lane stem control for a deck playing a separated track. */
export interface DeckStemState {
  /** Lane labels in mixer order, e.g. ['vocals', 'drums', 'bass', 'other']. */
  lanes: string[];
  /** Per-lane gain, 0..1, parallel to `lanes`. */
  gains: number[];
}

export interface DeckSlotState {
  source: DeckSource | null;
  playing: boolean;
  ended: boolean;
  positionMs: number;
  durationMs: number;
  /** Per-deck trim, 0..1. */
  gain: number;
  eq: DeckEq;
  /** Playback-rate factor (1 = normal). */
  tempo: number;
  /** Pitch shift in semitones (-6..+6, 0 = original key). Pitch only: the
   *  tempo and the stem alignment are untouched, so a singer can take the
   *  song down a key without the mix changing speed. */
  transpose?: number;
  /** Effective BPM (follows tempo changes). */
  bpm: number | null;
  /** Musical key of the loaded track as a Camelot code (e.g. `8A`), or null. */
  key?: string | null;
  /** Eight hot-cue pads, in ms (null = empty). */
  cues: Array<number | null>;
  /** Loop region, or null when no loop is stored. */
  loop: DeckLoop | null;
  /** True while the playhead is actually cycling the loop. */
  looping: boolean;
  /** Loop in-point held after the first LOOP tap; null until closed. */
  loopInMs: number | null;
  /** True while PROG is lit: a Program 1–6 key stores the active loop. */
  progArmed: boolean;
  /** Custom loops stored on Program 1–6, or null for an empty slot. */
  programs: Array<DeckLoop | null>;
  /** Index (0–5) of the stored program currently playing, or null. */
  activeProgram: number | null;
  /** Fine tempo correction applied for sync-lock (1 = none). */
  drift: number;
  /** DJ filter state (single-knob LPF ↔ off ↔ HPF). */
  filter: DeckFilter;
  /** Platter behaviour: vinyl = scratch on drag, cdj = bend only. */
  jogMode: 'vinyl' | 'cdj';
  /** Snap seeks, cue jumps and loop points to the beat grid. */
  quantize: boolean;
  /** Beat-grid offset in ms (positive = grid starts later). Detection is
   *  approximate; this is the manual correction DJs nudge in. */
  beatOffsetMs: number;
  /** Cue samples available to the pad bank (controller-provided). */
  samples?: string[];
  /** Post-fader RMS of this deck in dBFS (-60..0), for the channel meter.
   *  Optional: hand-built state (tests, replays) leaves it out. */
  levelDb?: number;
  /** Stem lanes, when this deck is playing a separated copy of the track. */
  stems?: DeckStemState | null;
}

/** Set-recording status surfaced to both control surfaces. */
export interface DeckRecordState {
  active: boolean;
  elapsedMs: number;
  /** Last finished recording, when it could be uploaded somewhere. */
  lastUrl: string | null;
  lastName: string | null;
}

/** Continuous beat-lock between the two decks, owned by the controller. */
export interface DeckSyncState {
  master: DeckId;
  follower: DeckId;
  /** Current phase error of the follower, in ms (positive = ahead). */
  driftMs: number;
}

export interface DeckMixerState {
  active: boolean;
  crossfader: number;
  masterGain: number;
  a: DeckSlotState;
  b: DeckSlotState;
  /** Decks C and D: the second bank (crossfader-free line channels). */
  c: DeckSlotState;
  d: DeckSlotState;
  /** Filled in by the controller; the mixer itself is sync-agnostic. */
  sync?: DeckSyncState | null;
  record?: DeckRecordState;
  /** Master bus RMS after trim and limiter, in dBFS (-60..0). */
  masterLevelDb?: number;
  /**
   * True when the bot has no voice connection: the mixer still runs, but the
   * only place it can be heard is a browser monitor (the deck page's tab).
   */
  rehearsal?: boolean;
}

/** Deck actions a control surface may drive. */
export type DeckAction =
  | 'play'
  | 'pause'
  | 'cue'
  | 'seek'
  | 'nudge'
  | 'sync'
  | 'stop'
  | 'crossfader'
  | 'gain'
  | 'eq'
  | 'kill'
  | 'tempo'
  /** Pitch shift in semitones for karaoke key changes. */
  | 'transpose'
  /** Panic button: every colouring stage back to neutral, playback untouched. */
  | 'reset'
  | 'cue-set'
  | 'cue-jump'
  | 'cue-clear'
  | 'loop-set'
  | 'loop-clear'
  | 'loop-toggle'
  | 'loop-beats'
  /** Manual LOOP button: first tap sets the in-point, second closes and loops. */
  | 'loop-tap'
  /** PROG button: arm/disarm storing the active loop on a Program key. */
  | 'prog-toggle'
  /** Program key 1–6: stores when PROG is lit, else recalls the saved loop. */
  | 'program'
  | 'lock'
  | 'rec-start'
  | 'rec-stop'
  | 'filter'
  | 'sample'
  | 'sampleAssign'
  | 'sampleSwap'
  | 'jogMode'
  | 'quantize'
  | 'beatgrid'
  /** Announce a phrase over the mix, from the deck page's shout-out box. */
  | 'shout'
  /** Set one stem lane level; 0 mutes it (the karaoke switch). */
  | 'stemGain'
  /** Karaoke night: add/skip/clear the sing queue (see `op`). */
  | 'karaoke';

/** One timed line on the karaoke screen. */
export interface KaraokeLine {
  timeMs: number;
  text: string;
  /**
   * Per-word timings, when the track has been aligned. Line-level LRC has none,
   * so the screen falls back to wiping the line across its own duration.
   */
  words?: Array<{ text: string; timeMs: number; endMs?: number }>;
}

/** Status of one singer's turn. */
export type KaraokeEntryStatus = 'queued' | 'preparing' | 'ready' | 'failed';

/** One person waiting to sing. */
export interface KaraokeEntry {
  id: string;
  /** Display name (already sanitised for drawing as text). */
  singer: string;
  /** Stable per-person id, so one singer cannot stack the queue. */
  singerId: string;
  title: string;
  artist?: string;
  /** Resolved stream uri, once the entry has been looked up. */
  uri?: string;
  status: KaraokeEntryStatus;
  /** Human-readable progress/why-not for `preparing` and `failed`. */
  detail?: string;
  durationMs?: number;
  /** Deck this singer is on, while their turn is live. */
  deck?: DeckId | null;
  /** How many times this turn has tried and failed to load. */
  attempts?: number;
  /** Stem readiness for this song: separated lanes make it a real karaoke turn. */
  stems?: 'unknown' | 'preparing' | 'ready' | 'none';
  addedAt: number;
}

/** Karaoke night state, broadcast to every screen. */
export interface KaraokeState {
  open: boolean;
  /** Key change for the whole night, in semitones (0 = original key). */
  transpose: number;
  /**
   * Shared lyric-sync nudge in ms, set once by the host and applied by every
   * screen, so all of them show the same line at the same moment. Absent in
   * snapshots saved before shared sync existed.
   */
  lyricOffsetMs?: number;
  /**
   * Whether the next turn starts by itself when the current one ends. Off =
   * the host presses Start next between singers (intros, breaks). Absent in
   * snapshots saved before the toggle existed (treated as on).
   */
  autoNext?: boolean;
  /** True when the vocal lane is muted for the current turn. */
  instrumental: boolean;
  current: KaraokeEntry | null;
  entries: KaraokeEntry[];
  deck: DeckId | null;
}

/** Timed lyrics for one deck's loaded track. */
export interface KaraokeLyricsPayload {
  deck: DeckId;
  title: string;
  artist: string;
  /** Timed lines; empty when only plain text (or nothing) was found. */
  lines: KaraokeLine[];
  /** Full plain text when no synced lyrics exist. */
  plain?: string;
  /** Why `lines` is empty, for the screen to say so instead of showing blank. */
  reason?: string;
}

export interface GuildPermissions {
  roles: Record<PermissionLevel, string[]>;
  commandLevels: Record<string, PermissionLevel>;
}

export interface PermissionSnapshot {
  adminRoles: string[];
  modRoles: string[];
  userRoles: string[];
  commandLevels: Record<string, PermissionLevel>;
}

export const emptyState = (): PlaybackState => ({
  playing: false,
  positionMs: 0,
  durationMs: 0,
  volume: 50,
  shuffle: false,
  repeat: false,
  // Loudness match is the house standard: Spotify and YouTube arrive at very
  // different levels, and a queue that jumps 8 dB between tracks sounds broken.
  loudnorm: true,
  updatedAt: 0,
});

export type ClientRole = 'panel' | 'visualizer';

export type CommandName =
  | 'play'
  | 'pause'
  | 'resume'
  | 'toggle'
  | 'next'
  | 'previous'
  | 'seek'
  | 'volume'
  | 'shuffle'
  | 'repeat'
  | 'remove'
  | 'clear'
  | 'resetAll'
  | 'failsafe'
  | 'playAt'
  | 'queuePlay'
  | 'remember'
  | 'prime'
  | 'preload'
  | 'stop'
  | 'sfx'
  | 'dj'
  | 'endlesswave'
  | 'openVisuals'
  | 'switchGuild'
  | 'sensitivity'
  | 'preset'
  | 'theme'
  | 'move'
  | 'playSearch'
  | 'bulkSearch'
  | 'saveVibe'
  | 'loadVibe'
  | 'bass'
  | 'speed'
  | 'ambient'
  | 'voteskip'
  | 'dedupe'
  | 'skipto'
  | 'crossfade'
  | 'mixJump'
  | 'shoutout'
  | 'share-jam';

export interface CommandMessage {
  type: 'cmd';
  command: CommandName;
  uris?: string[];
  positionMs?: number;
  volume?: number;
  shuffle?: boolean;
  repeat?: boolean;
  index?: number;
  /** Exact track to act on, for commands addressed by identity ('remove').
   *  Queue indexes shift between the snapshot that drew a button and the tap
   *  that sends the command, so a caller holding a URI should send that. */
  uri?: string;
  requester?: string;
  source?: MediaSource;
  streamUrl?: string;
  title?: string;
  image?: string;
  /** Sound effect id for command: 'sfx'. */
  sfxId?: string;
  /** DJ soundboard enabled state for command: 'dj'. */
  djEnabled?: boolean;
  /** Endless Wave enabled state for command: 'endlesswave'. */
  active?: boolean;
  /** Autoplay mode (off | basic | smart) for command: 'endlesswave'. */
  mode?: 'off' | 'basic' | 'smart';
  /** Bass boost in dB for command: 'bass' (0 = off). */
  db?: number;
  /** Playback speed factor for command: 'speed'. */
  factor?: number;
  /** Crossfade length in ms for command: 'crossfade' (0 = off). */
  ms?: number;
  /** Mix option value ('c:0' or 'm:full') for command: 'mixJump'. */
  mixValue?: string;
  /** Ambient intermission on/off for command: 'ambient'. */
  ambient?: boolean;
  /** Vote-to-skip on/off for command: 'voteskip'. */
  voteSkip?: boolean;
  /** Guild to switch to for command: 'switchGuild'. */
  guildId?: string;
  /** Beat-reactivity multiplier (0.5–1.5) for command: 'sensitivity'. */
  sensitivity?: number;
  /** Visual preset navigation for command: 'preset'. */
  presetAction?: 'next' | 'prev' | 'shuffle';
  /** Seconds each visual preset stays on screen for command: 'preset'. */
  presetCycle?: number;
  /** Theme id for command: 'theme'. */
  themeId?: string;
  /** Destination position for command: 'move' (with index = source). */
  to?: number;
  /** Search text for command: 'playSearch'. */
  query?: string;
  /** For 'playSearch': insert right after the current track instead of appending. */
  insert?: boolean;
  /** Search queries for command: 'bulkSearch' (each resolved, max 25). */
  queries?: string[];
  /** Vibe (saved playlist) name for commands: 'saveVibe' / 'loadVibe'. */
  name?: string;
  /** For 'playSearch': false = add to queue only, true = start playing now. */
  now?: boolean;
}

export type InboundMessage =
  | { type: 'hello'; role: ClientRole; name?: string; guildId?: string }
  | { type: 'player:ready'; deviceId?: string; deviceName?: string }
  | { type: 'player:state'; state: PlaybackState }
  | { type: 'player:error'; message: string }
  | { type: 'visuals:frame'; data: string; guildId?: string }
  | { type: 'visuals:toggle'; enabled: boolean }
  | { type: 'audio:chunk'; data: string }
  | { type: 'audio:pcm'; guildId: string; data: string }
  | { type: 'visuals:sensitivity'; multiplier: number }
  /** A visualizer reporting which preset it just moved to. */
  | { type: 'visuals:preset'; name: string; index?: number; total?: number; guildId?: string }
  | { type: 'state:request' }
  | { type: 'panel:subscribe'; channels: Array<'state' | 'queue' | 'visuals' | 'pcm' | 'deckpcm'>; guildId?: string }
  /**
   * Self-reported roster for the jam. The Discord Activity can list who is
   * connected to its instance, which is the only source of REAL names — every
   * other client only knows itself. Treated exactly like `hello`'s name:
   * untrusted, drawn as text, never markup.
   */
  | { type: 'jam:roster'; names: string[] }
  /** Base64-encoded WebM clip captured by a visualizer window (/burst). */
  | { type: 'burst:data'; data: string }
  /** Load a track onto a live deck (resolved + downloaded server-side). */
  | { type: 'deck:load'; deck: DeckId; query: string; guildId?: string }
  /** Drive the deck mixer: transport, crossfader, EQ, sync, cues, loops, record. */
  | {
      type: 'deck:control';
      action: DeckAction;
      deck?: DeckId;
      /** Crossfader 0..1 (A..B), or trim for action 'gain'. */
      value?: number;
      band?: keyof DeckEq;
      /** EQ gain in dB. */
      db?: number;
      positionMs?: number;
      /** Tempo factor for action 'tempo'. */
      tempo?: number;
      /** Pitch shift in semitones for action 'transpose' (-6..6). */
      semitones?: number;
      /** Hot-cue pad 1..8 for the cue actions, or Program 1..6 for 'program'. */
      slot?: number;
      /** Loop length in beats for 'loop-beats'. */
      beats?: number;
      /** Platter mode for 'jogMode'. */
      mode?: 'vinyl' | 'cdj';
      /** Toggle value for 'quantize'. */
      on?: boolean;
      /** Library file (relative to data/samples) for 'sampleAssign'. */
      file?: string;
      /** Pad pair for 'sampleSwap'. */
      from?: number;
      to?: number;
      /** Enable flag for 'lock' / 'loop-toggle'. */
      enabled?: boolean;
      /** Phrase to announce for 'shout'. */
      text?: string;
      /** Stem lane name for 'stemGain' (e.g. 'vocals', 'drums', 'music'). */
      lane?: string;
      /** Sub-action for 'karaoke'. */
      op?:
        | 'add'
        | 'skip'
        | 'clear'
        | 'open'
        | 'close'
        | 'remove'
        | 'list'
        /** Start the front of the queue now (the host's manual handoff). */
        | 'start'
        /** End the current turn for good (unlike 'skip', which keeps their place). */
        | 'finish'
        /** Jump one queued entry to the front and start it (`entryId`). */
        | 'playnow'
        /** Auto-next on/off for the night (`on`). */
        | 'autonext'
        /** Key change for the night, in `semitones`. */
        | 'transpose'
        /** Shared lyric-sync nudge for the night, in `offsetMs`. */
        | 'offset'
        /** Move the stage deck to `deck`. */
        | 'deck';
      /** Entry id for karaoke 'remove' / 'playnow'. */
      entryId?: string;
      /** Singer display name for karaoke 'add'. */
      singer?: string;
      /** Stable per-person id for karaoke 'add' (a browser id, or a Discord user id). */
      singerId?: string;
      /** Song title or link for karaoke 'add'. */
      title?: string;
      /** Shared lyric-sync nudge for karaoke 'offset', in ms (-5000..5000). */
      offsetMs?: number;
      guildId?: string;
    }
  /** Ask for the current deck state (sent on connect). */
  | { type: 'deck:request'; guildId?: string }
  /** Karaoke screen: lyrics for whatever this deck is playing. */
  | { type: 'karaoke:request'; deck?: DeckId; guildId?: string }
  /** Karaoke screen/panel: the sing queue. */
  | { type: 'karaoke:queue'; guildId?: string }
  /** A jam guest asks to skip the current track (see CrowdVote). */
  | { type: 'skipvote' }
  | CommandMessage;

export type OutboundMessage =
  | {
      type: 'snapshot';
      state: PlaybackState;
      queue: QueueSnapshot;
      permissions?: PermissionSnapshot;
      voice?: { joined: boolean; channelId?: string };
      theme?: VaporzrTheme;
      djEnabled?: boolean;
      primaryGuildId?: string;
      guilds?: Array<{ id: string; name: string }>;
      sensitivity?: number;
      presetCycle?: number;
      /** Persisted crossfade length for this guild, in ms (0 = off). */
      crossfadeMs?: number;
      /** Absolute URL of the live-deck page (relative `/deck` when no public base is set). */
      deckUrl?: string;
      preset?: { name: string; index: number };
      /** Access level of this socket; only `control` can drive the decks. */
      scope?: 'control' | 'view' | 'dj' | 'guest';
      guest?: boolean;
      endlesswave?: boolean;
      endlesswaveMode?: 'off' | 'basic' | 'smart';
      ambient?: boolean;
      voteSkip?: boolean;
      skipForward?: boolean;
      /** Recent bot updates, for the panel's "what's new" card. */
      whatsNew?: { version: string; items: Array<{ title: string; body: string }> };
    }
  | { type: 'state:update'; state: PlaybackState; guildId?: string }
  /** Who is in the jam: distinct human names across connected clients, plus the
   *  names already credited on the queue. Generic client names (web-viz-xxxx,
   *  vaporzr-visualizer) are plumbing, not people, and are not listed.
   *  `joinPath` is origin-relative on purpose — the bot is loopback-bound and has
   *  no idea which address a viewer reached it on, so each client prefixes its
   *  own origin to build the join link. */
  | {
      type: 'jam:presence';
      names: string[];
      count: number;
      contributors: string[];
      joinPath?: string;
      joinUrl?: string;
    }
  | { type: 'queue:update'; queue: QueueSnapshot; guildId?: string }
  /** Live tally of a crowd skip vote, for the jam page's progress. */
  | { type: 'jam:skipvote'; votes: number; needed: number; guildId?: string }
  | { type: 'perm:update'; permissions: PermissionSnapshot }
  | { type: 'dj:update'; enabled: boolean }
  | { type: 'visuals:frame'; data: string; guildId?: string }
  | { type: 'visuals:bars'; bars: number[]; guildId?: string }
  | { type: 'visuals:enabled'; enabled: boolean }
  | { type: 'visuals:sensitivity'; multiplier: number }
  /** Panel-driven preset navigation, relayed to every visualizer. */
  | { type: 'preset:nav'; action: 'next' | 'prev' | 'shuffle'; guildId?: string }
  /** Authoritative preset selection. The bridge owns the list and the cursor and
   *  names the exact preset, so every surface shows the same visual instead of
   *  each advancing its own pool on its own timer. */
  | { type: 'preset:show'; name: string; index: number; guildId?: string }
  /** Panel-driven preset dwell time (seconds), relayed to every visualizer. */
  | { type: 'preset:cycle'; seconds: number; guildId?: string }
  /** Current preset a visualizer is showing (for the panel's now-showing label). */
  | { type: 'visuals:preset'; name: string; index?: number; total?: number; guildId?: string }
  | { type: 'audio:forward'; enabled: boolean }
  /**
   * Raw playback PCM (48 kHz stereo Int16, base64). `ts` is the sender's
   * epoch-ms clock at broadcast, used by the browser listener to buffer and
   * report end-to-end latency; optional because older senders omit it.
   */
  | { type: 'audio:pcm'; guildId: string; data: string; ts?: number }
  | { type: 'guilds:list'; guilds: Array<{ id: string; name: string }> }
  | { type: 'voice:update'; joined: boolean; channelId?: string }
  | { type: 'theme'; theme: VaporzrTheme }
  /** Toast-style feedback for panel users (search results, errors, etc.). */
  | { type: 'panel:notice'; level: 'info' | 'success' | 'error'; text: string }
  /** Asks a visualizer window to capture a short clip and return burst:data. */
  | { type: 'burst:start'; durationMs?: number }
  | { type: 'endlesswave'; active: boolean; generated: number; mode?: 'off' | 'basic' | 'smart' }
  /** Synced (or plain) lyrics for a track — panels highlight by state.positionMs. */
  | {
      type: 'lyrics';
      /** Guild the track is playing in; panels may ignore foreign lyrics. */
      guildId?: string;
      title: string;
      artist: string;
      /** LRC-style lines with absolute ms offsets. Empty when only plain lyrics exist. */
      lines: Array<{ timeMs: number; text: string }>;
      /** Full plain text (used when no synced LRC was found). */
      plain?: string;
    }
  /** Live "mood" derived from the current track's audio features (for reactive visuals). */
  | {
      type: 'visuals:mood';
      /** false = mood turned off; fall back to the static theme. */
      on?: boolean;
      color?: number;
      /** Hue (0-360) / sat / light (0-100) for the reactive palette. */
      hue?: number;
      sat?: number;
      light?: number;
      energy?: number;
      valence?: number;
    }
  | { type: 'ready'; ok: boolean }
  | { type: 'error'; message: string }
  /** Full live-deck state (both playheads, crossfader, EQ). */
  | { type: 'deck:state'; state: DeckMixerState; guildId?: string }
  /** Waveform peaks for a freshly loaded deck (0..1, left-to-right). */
  | { type: 'deck:waveform'; deck: DeckId; peaks: number[]; durationMs: number; guildId?: string }
  /**
   * Timed lyrics for the karaoke screen, matched to a deck's loaded track.
   * `offsetMs` is the screen's own nudge, echoed so a second screen can adopt it.
   */
  | ({ type: 'karaoke:lyrics'; guildId?: string } & KaraokeLyricsPayload)
  | { type: 'karaoke:queue'; state: KaraokeState; guildId?: string }
  | CommandMessage;
