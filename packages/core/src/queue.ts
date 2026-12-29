import { emptyState, type PlaybackState, type TrackInfo } from '@vaporzr/shared';

export interface QueueListener {
  onQueueChanged(): void;
  onStateChanged(state: PlaybackState): void;
}

/** Normalised "title|artist" key for duplicate detection. Strips the upload
 *  boilerplate that differs between sources ("Official Audio", "(Lyrics)", …)
 *  so the same song from a different upload collides on the same key. */
export function trackKey(t: { name?: string; artists?: string[] }): string {
  const norm = (x: string): string =>
    x
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const name = norm(t.name ?? '')
    // Multi-word phrases run FIRST: "official music video" has to disappear as a
    // unit or the word-wise strip below would leave the "music" behind, and the
    // same song from a music-video upload ("Song (Official Music Video)") would
    // never collide with the clean title ("Song").
    .replace(/\b(?:music|lyric|visuali[sz]er)\s+videos?\b/g, ' ')
    .replace(/\b(official|audio|lyric|lyrics|video|visuali[sz]er|hd|hq|remaster|remastered|mv)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return '';
  const artist = norm((t.artists ?? [])[0] ?? '')
    .replace(/\btopic\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `${name}|${artist}`;
}

function stampTrack(
  track: Omit<TrackInfo, 'addedBy' | 'addedAt'>,
  requestedBy: string,
  playlist = false,
  mixPick = false,
): TrackInfo {
  const item: TrackInfo = { ...track, addedBy: requestedBy, addedAt: Date.now() };
  if (playlist) item.fromPlaylist = true;
  if (mixPick) item.mixPick = true;
  return item;
}

export class QueueManager {
  private tracks: TrackInfo[] = [];
  private currentIndex = -1;
  private state: PlaybackState = emptyState();
  /** Cumulative number of tracks queued over this queue's lifetime. */
  totalEnqueued = 0;
  /**
   * True once playback has run the queue to its end. This is what distinguishes
   * a queue that genuinely FINISHED from one that merely built up while idle —
   * the two look identical by position alone (cursor on the last track, not
   * playing), and conflating them made an idle add insert at the FRONT.
   * Set by markPlayedThrough() from playback when an advance runs off the end;
   * cleared whenever a new track is added or the cursor moves back.
   */
  private playedThrough = false;

  constructor(private listeners: QueueListener[] = []) {}

  subscribe(listener: QueueListener): void {
    this.listeners.push(listener);
  }

  unsubscribe(listener: QueueListener): void {
    this.listeners = this.listeners.filter((l) => l !== listener);
  }

  getSnapshot() {
    return {
      tracks: this.tracks.map((t, i) => ({ ...t, current: i === this.currentIndex, index: i })),
      currentIndex: this.currentIndex,
      state: { ...this.state },
    };
  }

  getState(): PlaybackState {
    return { ...this.state };
  }

  /** Snapshot the queue for persistence. */
  serialize(): { tracks: TrackInfo[]; currentIndex: number; state: PlaybackState; playedThrough: boolean } {
    return {
      tracks: this.tracks.map((t) => ({ ...t })),
      currentIndex: this.currentIndex,
      state: { ...this.state },
      playedThrough: this.playedThrough,
    };
  }

  /** Restore a persisted queue. Never auto-resumes — playback starts paused. */
  restore(data: { tracks: TrackInfo[]; currentIndex: number; state: PlaybackState; playedThrough?: boolean }): void {
    if (!Array.isArray(data.tracks) || data.tracks.length === 0) return;
    this.tracks = data.tracks.map((t) => ({ ...t }));
    // A missing cursor defaults to the first track (a restored queue should have
    // a current track); an explicit -1 is kept so a finished queue stays finished.
    this.currentIndex =
      data.currentIndex == null ? 0 : Math.min(Math.max(data.currentIndex, -1), this.tracks.length - 1);
    // Carry the finished marker across a restart so a queue that ran out before
    // the bot stopped does not silently look "not started" afterwards.
    this.playedThrough = data.playedThrough === true;
    const current = this.getCurrentTrack();
    this.state = {
      ...this.state,
      ...(data.state ?? {}),
      track: current,
      playing: false,
      positionMs: data.state?.positionMs ?? 0,
      durationMs: current?.durationMs ?? 0,
    };
    this.emitQueue();
    this.emitState();
  }

  getCurrentTrack(): TrackInfo | undefined {
    if (this.currentIndex < 0 || this.currentIndex >= this.tracks.length) return undefined;
    return this.tracks[this.currentIndex];
  }

  /** Called by playback when an advance runs off the end of the queue — the one
   *  unambiguous signal that the queue genuinely finished. */
  markPlayedThrough(): void {
    if (this.tracks.length === 0) return;
    // Only record the finish. The cursor deliberately stays on the last track:
    // the panel highlights via state.track, `play()` replays from the cursor,
    // and the many `upcoming = slice(currentIndex + 1)` consumers must keep
    // seeing an empty upcoming list. Placement of the NEXT add is decided by
    // resetCursorIfFinished() at enqueue time, not by where the cursor sits now.
    this.playedThrough = true;
  }

  /** True when playback has run the queue to its end and nothing has been added
   *  since. Distinct from "idle on the last track", which is not a finish. */
  isPlayedThrough(): boolean {
    return this.playedThrough;
  }

  /** Repeat is a deliberate listening mode, not something a new add should
   *  inherit: a user adding songs means they want to move on, and a stuck repeat
   *  replayed the same track for an hour. Background refills keep it. */
  private disarmRepeat(): void {
    if (this.state.repeat) this.setState({ repeat: false });
  }

  /** Clear the finished marker — called when a new track is queued or the cursor
   *  is moved back to something playable. */
  private clearPlayedThrough(): void {
    this.playedThrough = false;
  }

  /** If the queue genuinely finished (playback ran off the end, nothing playing),
   *  park the cursor so newly added tracks play instead of replaying the last
   *  one. Position alone is NOT sufficient: an idle queue that merely built up to
   *  the last track looks identical, and treating it as finished inserted the
   *  next add at the FRONT. */
  private resetCursorIfFinished(): void {
    if (this.playedThrough && !this.state.playing) {
      this.currentIndex = -1;
    }
  }

  /** Point the cursor at a newly added track so playback starts there. Only
   *  meaningful on a cold start or after a genuine finish (both leave the cursor
   *  at -1); it must not run on ordinary idle adds, which would walk the cursor
   *  forward onto the newest tail track. */
  private advanceToAdded(addedIndex: number, countAfter: number): void {
    if (!this.state.playing && this.currentIndex >= 0 && this.currentIndex < countAfter) {
      this.currentIndex = addedIndex;
    }
  }

  enqueue(
    track: Omit<TrackInfo, 'addedBy' | 'addedAt'>,
    requestedBy: string,
    opts?: { keepCursor?: boolean; background?: boolean; next?: boolean },
  ): { added: boolean; currentIndex: number } {
    const item = { ...track, addedBy: requestedBy, addedAt: Date.now() };
    const wasEmpty = this.tracks.length === 0;
    // Capture the finished state BEFORE resetCursorIfFinished parks the cursor:
    // a finished queue behaves like a cold start for cursor placement.
    const wasFinished = this.playedThrough;
    // Where a new track lands depends on WHO added it.
    //
    // A user asked for this track, so with shuffle off it goes to the tail
    // (yielding to what is already queued) and with shuffle ON it is inserted
    // among the upcoming tracks — Spotify-style, so a shuffled queue stays
    // shuffled rather than queuing everything in request order.
    //
    // A BACKGROUND filler (Endless Wave top-up) always appends to the tail. It
    // must never be scattered in among tracks a listener chose, and never ahead
    // of them: the wave tops up repeatedly while shuffle is on, so scattering
    // each refill is what made a shuffled queue look jumbled.
    const isBackground = opts?.background === true || requestedBy === 'endless-wave';
    // Only user adds park a finished cursor up front. A background refill on a
    // finished queue folds the cursor onto its first NEW track below; doing the
    // reset here used to leave it on old track 0 instead.
    if (!isBackground) this.resetCursorIfFinished();
    // Adding a track makes the queue playable again.
    this.clearPlayedThrough();
    let newIndex: number;
    if (!isBackground) this.disarmRepeat();
    if (this.state.shuffle && this.tracks.length > 0 && !isBackground) {
      // Shuffle is on, but a track the user explicitly asked for must not be
      // scattered at a random point in the shuffled run: the order you add songs
      // in is the order you want to hear them, and random placement is what made
      // a shuffled queue look jumbled. Land it where insertUserBatch() puts a
      // bulk — after the current track and any already-queued user tracks, but
      // ahead of the first Endless Wave filler — so successive adds stack up in
      // request order. `next` still forces the slot directly after the current
      // track.
      const afterCurrent = this.currentIndex === -1 ? this.tracks.length : this.currentIndex + 1;
      if (opts?.next) {
        newIndex = afterCurrent;
      } else {
        let at = afterCurrent;
        for (let i = afterCurrent; i < this.tracks.length; i++) {
          if ((this.tracks[i].addedBy ?? '') === 'endless-wave') {
            at = i;
            break;
          }
          at = i + 1;
        }
        newIndex = at;
      }
      this.tracks.splice(newIndex, 0, item);
    } else {
      newIndex = this.tracks.length;
      this.tracks.push(item);
    }
    if (this.currentIndex === -1) this.currentIndex = 0;
    // Background refills (Endless Wave top-up) must NOT touch the cursor while
    // the queue is live/idle: moving it off the current track made skips resume
    // the wrong song and an idle refill look finished. A genuinely finished
    // queue is the exception — its first newly added track becomes current so
    // autoplay can resurrect the queue instead of replaying the old tail.
    // A user add moves the cursor only on a cold start or after a genuine finish
    // — NOT on every idle add, which walked it forward to the newest tail track.
    if (isBackground) {
      if (wasFinished && !this.state.playing) this.currentIndex = newIndex;
    } else if (opts?.next === true) {
      this.advanceToAdded(newIndex, this.tracks.length);
    } else if (!opts?.keepCursor && (wasEmpty || wasFinished)) {
      this.advanceToAdded(newIndex, this.tracks.length);
    }
    this.totalEnqueued++;
    this.emitQueue();
    return { added: true, currentIndex: this.currentIndex };
  }

  enqueueMany(tracks: Omit<TrackInfo, 'addedBy' | 'addedAt'>[], requestedBy: string): number {
    if (tracks.length === 0) return -1;
    const wasEmpty = this.tracks.length === 0;
    const wasFinished = this.playedThrough;
    const isBackground = requestedBy === 'endless-wave';
    if (!isBackground) this.resetCursorIfFinished();
    // Adding tracks makes the queue playable again.
    this.clearPlayedThrough();
    const addedIndex = this.tracks.length;
    // A multi-track batch came from a playlist / saved vibe; tag it so later
    // single user requests can jump ahead of it instead of tailing it.
    const isPlaylist = tracks.length > 1;
    if (!isBackground) this.disarmRepeat();
    if (this.state.shuffle && this.tracks.length > 0 && !isBackground) {
      // Same placement as a single user add (and insertUserBatch): after the
      // current track and any already-queued user tracks, but ahead of the first
      // Endless Wave filler. The batch keeps its internal order, and successive
      // adds stack up in request order instead of landing at a random point.
      const afterCurrent = this.currentIndex === -1 ? this.tracks.length : this.currentIndex + 1;
      let at = afterCurrent;
      for (let i = afterCurrent; i < this.tracks.length; i++) {
        if ((this.tracks[i].addedBy ?? '') === 'endless-wave') {
          at = i;
          break;
        }
        at = i + 1;
      }
      const items = tracks.map((t) => stampTrack(t, requestedBy, isPlaylist));
      this.tracks.splice(at, 0, ...items);
      if (this.currentIndex === -1) this.currentIndex = 0;
      // The shuffle branch must honour the same cold-start/finished-queue rule
      // as the append branch below. Otherwise a playlist loaded after the queue
      // finished leaves the cursor on old track 0 instead of the fresh batch.
      if (wasEmpty || wasFinished) {
        this.advanceToAdded(at, this.tracks.length);
      }
      this.totalEnqueued += items.length;
      this.emitQueue();
    } else {
      for (const t of tracks) this.tracks.push(stampTrack(t, requestedBy, isPlaylist));
      if (this.currentIndex === -1) this.currentIndex = 0;
      // Only establish the cursor on a cold start or after a genuine finish —
      // an ordinary idle add must not walk it forward (see advanceToAdded).
      if (wasEmpty || wasFinished) {
        this.advanceToAdded(addedIndex, this.tracks.length);
      }
      this.totalEnqueued += tracks.length;
      this.emitQueue();
    }
    return addedIndex;
  }

  /** Insert tracks right after the currently-playing track (or at the front if nothing is playing). */
  insertAfterCurrent(
    tracks: Omit<TrackInfo, 'addedBy' | 'addedAt'>[],
    requestedBy: string,
    opts?: { stackRequesterBatch?: boolean },
  ): void {
    // A finished queue behaves like a cold start: park the cursor so the new
    // tracks play instead of the old tail.
    this.resetCursorIfFinished();
    this.clearPlayedThrough();
    this.disarmRepeat();
    let insertAt = this.currentIndex === -1 ? 0 : this.currentIndex + 1;
    // Stacking several picks from the same user (e.g. two V@mix modes) should
    // play them in the order picked, not LIFO and not behind a long playlist.
    // Only earlier MIX picks count; a normal playlist from the same user is
    // still jumped ahead of.
    const stack = opts?.stackRequesterBatch === true;
    if (stack) {
      while (
        insertAt < this.tracks.length &&
        this.tracks[insertAt].mixPick === true &&
        this.tracks[insertAt].addedBy === requestedBy
      ) {
        insertAt++;
      }
    }
    // Only a multi-track batch is a playlist; a single request inserted next
    // to an already-queued playlist stays a normal single track.
    const isPlaylist = tracks.length > 1;
    const items = tracks.map((t) => stampTrack(t, requestedBy, isPlaylist, stack));
    this.tracks.splice(insertAt, 0, ...items);
    if (this.currentIndex === -1) this.currentIndex = 0;
    // If nothing is playing, jump to the inserted tracks so the user hears what
    // they just added, not an old stale/restored track.
    if (!this.state.playing && this.currentIndex >= 0) this.currentIndex = insertAt;
    this.totalEnqueued += items.length;
    this.emitQueue();
  }

  /** Insert a user batch as a priority block: after the current track (and any
   *  already-queued user tracks) but ahead of the first Endless Wave filler
   *  track, so an explicit list is never queued behind or interleaved with
   *  auto-play picks. With no wave tracks ahead it behaves like play-next.
   *
   *  Background callers (mood flow, autoplay) must leave the cursor on the real
   *  current track when idle/paused. Only a genuinely finished queue folds the
   *  cursor onto the first inserted track so the refill can revive playback. */
  insertUserBatch(
    tracks: Omit<TrackInfo, 'addedBy' | 'addedAt'>[],
    requestedBy: string,
    opts?: { keepCursor?: boolean; background?: boolean },
  ): void {
    if (tracks.length === 0) return;
    const isBackground = opts?.background === true;
    const wasFinished = this.playedThrough;
    if (!isBackground) {
      this.resetCursorIfFinished();
      this.disarmRepeat();
    }
    this.clearPlayedThrough();
    const afterCurrent = this.currentIndex === -1 ? this.tracks.length : this.currentIndex + 1;
    let at = afterCurrent;
    for (let i = afterCurrent; i < this.tracks.length; i++) {
      if ((this.tracks[i].addedBy ?? '') === 'endless-wave') {
        at = i;
        break;
      }
      at = i + 1;
    }
    const items = tracks.map((t) => ({ ...t, addedBy: requestedBy, addedAt: Date.now() }));
    this.tracks.splice(at, 0, ...items);
    if (this.currentIndex === -1) this.currentIndex = 0;
    if (!this.state.playing && this.currentIndex >= 0 && (!isBackground || wasFinished)) this.currentIndex = at;
    this.totalEnqueued += items.length;
    this.emitQueue();
  }

  /** True while any track from a playlist batch is still current or upcoming.
   *  Single user requests use this to jump ahead (like insert) instead of
   *  landing behind the rest of a long playlist. */
  hasQueuedPlaylist(): boolean {
    const start = Math.max(0, this.currentIndex);
    return this.tracks.slice(start).some((t) => t.fromPlaylist === true);
  }

  /** Replace the upcoming slice with the same tracks in a new order (matched by
   *  uri; anything unlisted keeps its old position). Returns how many moved. */
  reorderUpcoming(orderedUris: string[]): number {
    // currentIndex -1 means nothing is loaded: the whole queue is upcoming, so
    // reorder from the top (smart shuffle must work before playback starts).
    const from = this.currentIndex < 0 ? 0 : this.currentIndex + 1;
    if (from >= this.tracks.length) return 0;
    const upcoming = this.tracks.slice(from);
    const next: TrackInfo[] = [];
    const used = new Set<TrackInfo>();
    for (const uri of orderedUris) {
      const t = upcoming.find((x) => x.uri === uri && !used.has(x));
      if (t) {
        next.push(t);
        used.add(t);
      }
    }
    for (const t of upcoming) if (!used.has(t)) next.push(t);
    if (next.length !== upcoming.length) return 0;
    let moved = 0;
    for (let i = 0; i < next.length; i++) if (next[i] !== upcoming[i]) moved++;
    if (moved > 0) {
      this.tracks.splice(from, upcoming.length, ...next);
      this.emitQueue();
    }
    return moved;
  }

  /**
   * Move already-upcoming tracks matching `pred` to the front of the upcoming
   * list, keeping their relative order and the relative order of everything
   * else. Used by panel mix-jump chips ("Jump to 🔥 Peak") to bring a vibe
   * group's already-queued songs up next without duplicating them. Returns the
   * number of upcoming tracks that matched.
   */
  promoteUpcomingMatching(pred: (t: TrackInfo) => boolean): number {
    if (this.tracks.length === 0) return 0;
    // Note: callers that just called insertAfterCurrent may have had currentIndex
    // bumped from -1 to the inserted block's start; start is always after the
    // live cursor so the currently-playing track is never moved.
    const start = this.currentIndex < 0 ? 0 : this.currentIndex + 1;
    const upcoming = this.tracks.slice(start);
    const hit: TrackInfo[] = [];
    const rest: TrackInfo[] = [];
    for (const t of upcoming) (pred(t) ? hit : rest).push(t);
    if (hit.length > 0) {
      this.tracks.splice(start, upcoming.length, ...hit, ...rest);
      this.emitQueue();
    }
    return hit.length;
  }

  /**
   * Shuffle the upcoming tracks (everything after the current one).
   *
   * Endless Wave filler is deliberately NOT shuffled: it stays behind the user's
   * tracks, and only the listener's own upcoming tracks are reordered. Shuffling
   * everything mixed auto-play picks in among the songs someone chose, which is
   * the same rule the placement code works to maintain everywhere else.
   */
  shuffleUpcoming(): void {
    if (this.currentIndex < 0) return;
    const start = this.currentIndex + 1;
    const upcoming = this.tracks.slice(start);
    const isFiller = (t: TrackInfo): boolean => (t.addedBy ?? '') === 'endless-wave';
    const user = upcoming.filter((t) => !isFiller(t));
    const filler = upcoming.filter(isFiller);
    for (let i = user.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [user[i], user[j]] = [user[j], user[i]];
    }
    this.tracks.splice(start, upcoming.length, ...user, ...filler);
    this.emitQueue();
  }

  /** Remove duplicate *upcoming* tracks, keeping the first occurrence. Matches
   *  on exact uri OR the same normalised "title|artist" — so the same song from a
   *  different upload is caught too. Played tracks and the current track are left
   *  alone. Returns the count removed. */
  dedupe(): number {
    const seen = new Set<string>();
    const keep: TrackInfo[] = [];
    let removed = 0;
    this.tracks.forEach((t, i) => {
      const keys = [t.uri ? `u:${t.uri}` : '', trackKey(t) ? `k:${trackKey(t)}` : ''].filter(Boolean);
      if (i <= this.currentIndex) {
        keep.push(t);
        for (const k of keys) seen.add(k);
        return;
      }
      if (keys.some((k) => seen.has(k))) {
        removed++;
        return;
      }
      for (const k of keys) seen.add(k);
      keep.push(t);
    });
    if (removed > 0) {
      this.tracks = keep;
      this.emitQueue();
    }
    return removed;
  }

  /**
   * How close two lengths must be for the same title|artist to count as the same
   * recording. Editions of one song differ by seconds (an upload vs Spotify's
   * master); genuinely different songs that happen to share a title and lead
   * artist differ by much more. Without this, `filterNew` silently dropped the
   * second of two different songs with the same name.
   */
  private static sameSongLength(a: number, b: number): boolean {
    // Unknown length keeps the old behaviour (treat as the same recording) — the
    // safe direction is to avoid stacking obvious duplicates.
    if (!a || !b) return true;
    return Math.abs(a - b) <= 10_000;
  }

  /** The subset of `list` whose uri and title|artist are NOT already waiting in
   *  the current + upcoming queue. Collapses duplicates inside `list` too, so a
   *  paste of the same song twice only queues it once. Already-played tracks are
   *  ignored, so re-queueing a song you liked still works.
   *
   *  A title|artist match only counts when the LENGTHS agree too: two different
   *  songs can share a title and lead artist (a self-titled "Intro", a reprise),
   *  and collapsing those dropped a track the user explicitly asked for. */
  filterNew<T extends { uri?: string; name: string; artists?: string[]; durationMs?: number }>(list: T[]): T[] {
    const seenUris = new Set<string>();
    const seenKeys = new Map<string, number[]>();
    const remember = (t: { uri?: string; name: string; artists?: string[]; durationMs?: number }): void => {
      if (t.uri) seenUris.add(`u:${t.uri}`);
      const k = trackKey(t);
      if (k) seenKeys.set(k, [...(seenKeys.get(k) ?? []), t.durationMs ?? 0]);
    };
    for (let i = Math.max(0, this.currentIndex); i < this.tracks.length; i++) remember(this.tracks[i]);

    const out: T[] = [];
    for (const t of list) {
      if (t.uri && seenUris.has(`u:${t.uri}`)) continue;
      const k = trackKey(t);
      const lengths = k ? seenKeys.get(k) : undefined;
      if (lengths?.some((d) => QueueManager.sameSongLength(d, t.durationMs ?? 0))) continue;
      remember(t);
      out.push(t);
    }
    return out;
  }

  /** Skip-forward: drop every upcoming track before `index` so the chosen one
   *  plays next. Returns how many were removed. */
  removeUpTo(index: number): number {
    if (index <= this.currentIndex + 1 || index >= this.tracks.length) return 0;
    const from = this.currentIndex + 1;
    const removed = index - from;
    this.tracks.splice(from, removed);
    this.emitQueue();
    return removed;
  }

  /**
   * Replace an upcoming track in place, keeping its queue position. Powers the
   * "swap this pick" flow when a search resolved the wrong song. Returns the
   * track that was replaced, or undefined when `index` isn't an upcoming slot.
   */
  replaceAt(index: number, track: Omit<TrackInfo, 'addedBy' | 'addedAt'>, requestedBy: string): TrackInfo | undefined {
    if (index < 0 || index >= this.tracks.length || index <= this.currentIndex) return undefined;
    const [prev] = this.tracks.splice(index, 1, { ...track, addedBy: requestedBy, addedAt: Date.now() });
    this.emitQueue();
    return prev;
  }

  remove(index: number): TrackInfo | undefined {
    if (index < 0 || index >= this.tracks.length) return undefined;
    const [removed] = this.tracks.splice(index, 1);
    const removedCurrent = index === this.currentIndex;
    if (index < this.currentIndex) this.currentIndex -= 1;
    else if (removedCurrent && this.currentIndex >= this.tracks.length) {
      // the currently-playing track was removed; keep index pointing at the next track
      this.currentIndex = this.tracks.length - 1;
    }
    this.emitQueue();
    if (removedCurrent) {
      // The cursor moved (or the queue emptied): re-sync the now-playing state
      // so it never points at a track that is no longer in the queue.
      const current = this.getCurrentTrack();
      this.state = {
        ...this.state,
        track: current,
        positionMs: 0,
        durationMs: current?.durationMs ?? 0,
        playing: current ? this.state.playing : false,
        updatedAt: Date.now(),
      };
      this.emitState();
    }
    return removed;
  }

  /** Move a track from one position to another (panel reordering). */
  move(from: number, to: number): boolean {
    if (from < 0 || from >= this.tracks.length || to < 0 || to >= this.tracks.length || from === to) return false;
    const [item] = this.tracks.splice(from, 1);
    this.tracks.splice(to, 0, item);
    // Keep the playing cursor glued to its track.
    if (from === this.currentIndex) this.currentIndex = to;
    else if (from < this.currentIndex && to >= this.currentIndex) this.currentIndex -= 1;
    else if (from > this.currentIndex && to <= this.currentIndex) this.currentIndex += 1;
    this.emitQueue();
    return true;
  }

  /** Replace the not-yet-played tail with already-stamped tracks, keeping the
   *  playing cursor and history intact (used when extending a combined mix). */
  replaceUpcomingWith(tracks: TrackInfo[]): number {
    if (tracks.length === 0) return 0;
    this.resetCursorIfFinished();
    this.clearPlayedThrough();
    const start = this.currentIndex >= 0 ? this.currentIndex + 1 : 0;
    const keep = this.tracks.slice(0, start);
    this.tracks = [...keep, ...tracks.map((t) => ({ ...t }))];
    if (this.currentIndex === -1) this.currentIndex = 0;
    this.totalEnqueued += tracks.length;
    this.emitQueue();
    return tracks.length;
  }

  /**
   * Clear everything EXCEPT the track that is playing. "Clear queue" must not
   * stop the music - that is what /leave and the stop action are for.
   * Returns how many upcoming tracks were dropped.
   */
  clearUpcoming(): number {
    const before = this.tracks.length;
    const keep = this.tracks[this.currentIndex] ?? this.tracks.find((t) => t.uri === this.state.track?.uri);
    if (!keep) {
      this.clear();
      return before;
    }
    const upcoming = Math.max(0, before - this.currentIndex - 1);
    this.tracks = [keep];
    this.currentIndex = 0;
    this.clearPlayedThrough();
    this.state = { ...this.state, activeMix: null };
    this.emitQueue();
    this.emitState();
    return upcoming;
  }

  clear(): void {
    this.tracks = [];
    this.currentIndex = -1;
    this.clearPlayedThrough();
    this.state = {
      ...this.state,
      activeMix: null,
      track: undefined,
      playing: false,
      positionMs: 0,
      durationMs: 0,
      updatedAt: Date.now(),
    };
    this.emitQueue();
    this.emitState();
  }

  next(): boolean {
    if (this.tracks.length === 0) return false;
    if (this.currentIndex < this.tracks.length - 1) {
      this.currentIndex += 1;
      this.emitQueue();
      if (this.state.activeMix && !this.tracks.slice(this.currentIndex).some((t) => t.mixPick)) {
        this.setState({ activeMix: null });
      }
      return true;
    }
    return false;
  }

  previous(): boolean {
    if (this.currentIndex > 0) {
      this.currentIndex -= 1;
      // Stepping back to a playable track un-finishes the queue.
      this.clearPlayedThrough();
      this.emitQueue();
      return true;
    }
    return false;
  }

  /**
   * Point the cursor at the track with this uri. Used to restore the invariant
   * that, while audio is playing, the cursor must point at the PLAYING track:
   * the playback layer resolves "the current track" through this cursor, so a
   * cursor that has drifted ahead (e.g. a "move cursor then play" that never
   * actually started) silently disables every advance path. Returns true when
   * it actually moved.
   */
  focusUri(uri: string): boolean {
    const idx = this.tracks.findIndex((t) => t.uri === uri);
    if (idx < 0 || idx === this.currentIndex) return false;
    this.currentIndex = idx;
    this.emitQueue();
    return true;
  }

  /**
   * Attach a locally-measured feature estimate to a queued track. Smart shuffle
   * and Endless Wave both read `estimatedFeatures`, so this is how a track the
   * feature mirror does not know still becomes orderable by how it sounds.
   * Returns true when the track was found.
   */
  attachEstimatedFeatures(uri: string, features: unknown): boolean {
    const t = this.tracks.find((x) => x.uri === uri);
    if (!t) return false;
    (t as { estimatedFeatures?: unknown }).estimatedFeatures = features;
    this.emitQueue();
    return true;
  }

  /** Swap two positions (used by the interactive queue editor). */
  swap(a: number, b: number): boolean {
    if (a === b) return false;
    if (a < 0 || b < 0 || a >= this.tracks.length || b >= this.tracks.length) return false;
    [this.tracks[a], this.tracks[b]] = [this.tracks[b], this.tracks[a]];
    if (this.currentIndex === a) this.currentIndex = b;
    else if (this.currentIndex === b) this.currentIndex = a;
    this.emitQueue();
    return true;
  }

  setState(patch: Partial<PlaybackState>): PlaybackState {
    this.state = { ...this.state, ...patch, updatedAt: Date.now() };
    this.emitState();
    return this.state;
  }

  /**
   * Replace the current queue item (e.g. a Spotify release URI that Spotify
   * refuses to stream, swapped for a playable release of the same song).
   * Updates both the queue list and `state.track` so cursor lookups and the
   * Now Playing card stay in sync.
   */
  updateCurrentTrack(track: TrackInfo): void {
    if (this.currentIndex >= 0 && this.currentIndex < this.tracks.length) {
      this.tracks[this.currentIndex] = track;
    }
    this.state = {
      ...this.state,
      track,
      durationMs: track.durationMs,
      updatedAt: Date.now(),
    };
    this.emitQueue();
    this.emitState();
  }

  private emitQueue(): void {
    for (const l of this.listeners) l.onQueueChanged();
  }

  private emitState(): void {
    for (const l of this.listeners) l.onStateChanged(this.state);
  }
}
