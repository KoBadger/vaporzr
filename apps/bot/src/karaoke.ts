import type { DeckId, KaraokeEntry, KaraokeState } from '@vaporzr/shared';
import { KaraokeQueue } from '@vaporzr/core/karaoke';
import { replicateStemsEnabled } from '@vaporzr/core/stemSeparation';
import type { DeckController } from './decks.js';

/**
 * Karaoke night, bot side.
 *
 * The queue itself is `@vaporzr/core/karaoke` (pure list + rotation rules).
 * This class is the part that touches the room: it loads the singer's track
 * onto a deck, drops the vocal lane when the track has separated stems, and
 * advances when the deck runs out.
 *
 * Why a deck rather than the normal queue? Because karaoke needs the stem
 * lanes, and those only exist on the deck mixer. A turn is just a deck load
 * with the vocal lane at zero — the same switch the deck page's KARAOKE button
 * uses, so what the room hears and what the screen shows can never disagree.
 */

export interface KaraokeNightOptions {
  decks: DeckController;
  /** Deck turns are loaded on. A is the default; the host can move it. */
  deck?: DeckId;
  /** State push for the stage screen and the panel. */
  onState: (state: KaraokeState) => void;
  /** One-line room announcements (Discord channel or panel toast). */
  announce?: (text: string) => void;
  /** How often the end-of-turn watcher runs. */
  watchMs?: number;
  /**
   * Separate a queued song's stems ahead of its turn. Omitted when no stem
   * backend is configured (see `stemBackendAvailable`), in which case a turn
   * simply plays with the vocals still in.
   */
  prepare?: (query: string) => Promise<'ready' | 'none'>;
  /** Resolve + download a query now, so its turn starts instantly. */
  prefetch?: (query: string) => Promise<unknown>;
  /**
   * Is the bot actually audible in a voice channel? When provided and false,
   * songs queue without autoplaying: a turn nobody can hear would just run
   * out in silence. The watcher starts it once voice is back.
   */
  voiceReady?: () => boolean;
  /**
   * How long a turn waits for its instrumental before playing with vocals
   * anyway. Hosted separation is ~80 s; a queued song normally absorbs it,
   * and this only bites when the stage was empty. Default 90 s.
   */
  prepWaitMs?: number;
  /** Deck entitlement check — karaoke must not be a way around the paywall. */
  deckAllowed?: (deck: DeckId) => boolean;
  /** Persist the night, so a deploy does not wipe the lineup. */
  onSave?: (state: KaraokeState) => void;
}

/** A turn is over this long before the file ends, so the next load is ready. */
const TURN_TAIL_MS = 2500;

/**
 * Is there a stem backend that can separate a song *before* its turn?
 *
 * Hosted Demucs is ~80 s per song, which a queue easily absorbs. The local CPU
 * run is ~29 min per song, so it is only used when explicitly asked for: a
 * preparation step that cannot finish in time is worse than none.
 */
export function stemBackendAvailable(): boolean {
  return replicateStemsEnabled() || process.env.STEMS_LOCAL_DEMUCS === '1';
}

/** Two strikes: a dead link should not haunt the queue all night. */
const MAX_ATTEMPTS = 2;

export class KaraokeNight {
  private readonly opts: KaraokeNightOptions;
  private readonly queue = new KaraokeQueue();
  private open = false;
  private deck: DeckId;
  private instrumental = false;
  private transpose = 0;
  /** Shared lyric-sync nudge (ms), broadcast in state so every screen agrees. */
  private lyricOffsetMs = 0;
  /** Auto-start the next turn when one ends; off = host presses Start next. */
  private autoNext = true;
  /**
   * A turn ended while auto-next was off, so the room is deliberately holding
   * between singers. The watcher must not undo that hold; `advance()` (the
   * host's Start next, an add on an empty stage, a Play now) clears it.
   */
  private holding = false;
  private watch: ReturnType<typeof setInterval> | null = null;
  /** Guards against two loads in flight when a skip lands mid-prepare. */
  private loading = false;
  /** Turn ids already sent for separation, so a re-render never re-queues one. */
  private readonly preparing = new Set<string>();
  /** In-flight separations by turn id, so `advance()` can wait on the same one. */
  private readonly prepPromises = new Map<string, Promise<'ready' | 'none'>>();

  constructor(opts: KaraokeNightOptions) {
    this.opts = opts;
    this.deck = opts.deck ?? 'a';
  }

  isOpen(): boolean {
    return this.open;
  }

  state(): KaraokeState {
    return this.queue.state({
      open: this.open,
      instrumental: this.instrumental,
      deck: this.deck,
      transpose: this.transpose,
      lyricOffsetMs: this.lyricOffsetMs,
      autoNext: this.autoNext,
    });
  }

  openNight(): KaraokeState {
    if (!this.open) {
      this.open = true;
      this.startWatch();
      this.opts.announce?.('🎤 Karaoke is open — add a song and take a turn.');
    }
    this.push();
    return this.state();
  }

  closeNight(): KaraokeState {
    this.open = false;
    this.stopWatch();
    this.holding = false;
    this.queue.clear();
    this.preparing.clear();
    this.opts.announce?.('🎤 Karaoke is closed. Thanks for singing.');
    this.push();
    return this.state();
  }

  /**
   * Bring a night back after a restart. The deck is empty and nothing is
   * "on stage", so the queue resumes from the front.
   */
  restore(saved: KaraokeState): KaraokeState {
    if (saved.entries.length === 0 && !saved.open) return this.state();
    this.queue.restore(saved);
    this.open = saved.open;
    this.transpose = Math.max(-6, Math.min(6, Math.round(saved.transpose ?? 0)));
    this.lyricOffsetMs = clampLyricOffset(saved.lyricOffsetMs ?? 0);
    this.autoNext = saved.autoNext !== false;
    if (saved.deck && this.opts.deckAllowed?.(saved.deck) !== false) this.deck = saved.deck;
    if (this.open) {
      this.startWatch();
      this.opts.announce?.(`🎤 Karaoke is back — ${saved.entries.length} in the queue.`);
    }
    this.push();
    return this.state();
  }

  /** Queue a song for someone. Returns the room-facing message. */
  add(singer: string, singerId: string, query: string): string {
    if (!this.open) return 'Karaoke is not running — the host can open it with `V@karaoke`.';
    const result = this.queue.add({ singer, singerId, title: query });
    if (!result.ok) return result.message;
    const entry = result.entry;
    if (entry) {
      // Stems first, in the background: a queued song has the length of the
      // previous singer's turn to become a real karaoke track.
      this.prepareStems(entry);
      this.queue.update(entry.id, { stems: this.opts.prepare ? 'preparing' : 'unknown' });
    }
    this.push();
    // An empty stage should not sit empty while people wait: if nothing is
    // loaded on the stage deck, this new song is up now. A deck that is already
    // playing is left alone, so queueing never hijacks a running set. With no
    // voice to be heard in, the song simply waits in the queue (the watcher
    // starts it when the bot is back in a channel) rather than playing out
    // into silence.
    const slot = this.opts.decks.state()[this.deck];
    const audible = !this.opts.voiceReady || this.opts.voiceReady();
    if (audible && (!slot.source || slot.ended)) void this.advance();
    else if (entry) this.prefetchEntry(entry);
    return result.message;
  }

  /** Drop an entry (host action, or a singer withdrawing). */
  remove(id: string): string {
    const cur = this.queue.current();
    const gone = this.queue.remove(id);
    if (!gone) return 'That turn is already gone.';
    if (cur && cur.id === gone.id) {
      this.opts.decks.stop();
      void this.advance();
    }
    this.push();
    return `Removed **${gone.singer}** — **${gone.title}**.`;
  }

  /**
   * End the current turn early. The singer keeps their place in their own line
   * rather than being dropped, so a botched load does not cost them the night.
   */
  skip(): string {
    const cur = this.queue.current();
    if (!cur) return 'Nobody is on stage right now.';
    this.queue.requeue(cur.id);
    void this.advance(`Skipped **${cur.singer}**.`);
    return `Skipped **${cur.singer}** — **${cur.title}**.`;
  }

  /**
   * End the current turn for good and move on. Unlike `skip()`, the singer
   * does not keep their place — this is "song's done, next singer", whether
   * the song ended early, ran long, or the host is wrapping up. With nobody
   * on stage it simply starts the front of the queue.
   */
  finish(): string {
    const cur = this.queue.current();
    if (!cur) {
      if (this.queue.size === 0) return 'Nobody is on stage and the queue is empty.';
      void this.advance();
      return 'Starting the next singer…';
    }
    this.queue.remove(cur.id);
    void this.advance();
    return `Finished **${cur.singer}** — **${cur.title}**.`;
  }

  /**
   * Jump one queued singer to the front and start them now (the panel row's
   * ▶). The singer who was on stage keeps their place at the back, exactly as
   * if skipped — a jump is a host decision, not a punishment.
   */
  playNow(id: string): string {
    const target = this.queue.list().find((e) => e.id === id);
    if (!target) return 'That turn is already gone.';
    const cur = this.queue.current();
    if (cur?.id === id) return `**${target.singer}** is already on stage.`;
    if (cur) this.queue.requeue(cur.id);
    this.queue.prioritize(id);
    void this.advance();
    return `**${target.singer}** is up next — **${target.title}**.`;
  }

  /** Auto-next on/off. Turning it on fills a held stage straight away. */
  setAutoNext(on: boolean): string {
    this.autoNext = on;
    if (on) {
      this.holding = false;
      this.push();
      if (this.open && !this.queue.current() && this.queue.size > 0) void this.advance();
      return 'Auto-next on — singers follow each other automatically.';
    }
    this.push();
    return 'Auto-next off — the next singer waits for Start next.';
  }

  clear(): string {
    this.queue.clear();
    this.preparing.clear();
    this.opts.decks.stop();
    this.push();
    return 'Sing queue cleared.';
  }

  /** Move the stage deck (the host's "play this on deck B" switch). */
  setDeck(deck: DeckId): string {
    if (this.opts.deckAllowed?.(deck) === false) {
      return `Deck ${deck.toUpperCase()} needs a paid plan — karaoke stays on ${this.deck.toUpperCase()}.`;
    }
    this.deck = deck;
    this.push();
    return `Karaoke turns now load on deck ${deck.toUpperCase()}.`;
  }

  /**
   * Key change for the night, in semitones. Applied to every turn after it is
   * loaded, and carried into the next one.
   */
  setTranspose(semitones: number): string {
    const st = Math.max(-6, Math.min(6, Math.round(Number.isFinite(semitones) ? semitones : 0)));
    this.transpose = st;
    const slot = this.opts.decks.state()[this.deck];
    if (slot.source) this.opts.decks.transpose(this.deck, st);
    this.push();
    return st === 0 ? 'Karaoke back at the original key.' : `Karaoke key: ${st > 0 ? '+' : ''}${st} semitones.`;
  }

  /**
   * The one lyric-sync offset for the whole room. Set from any control
   * surface, broadcast in state, applied by every screen — the alternative
   * (each browser nudging its own local copy) is how the TV ends up a line
   * ahead of the singer's phone.
   */
  setLyricOffset(ms: number): string {
    this.lyricOffsetMs = clampLyricOffset(ms);
    this.push();
    const s = this.lyricOffsetMs;
    return s === 0
      ? 'Lyrics back in sync (0.0 s).'
      : `Lyrics shifted ${s > 0 ? '+' : ''}${(s / 1000).toFixed(1)} s for every screen.`;
  }

  /** Load the next turn, if the stage is free. */
  async advance(reason?: string): Promise<string> {
    if (!this.open || this.loading) return '';
    // Any real start (auto handoff, the host's Start next, an add on an
    // empty stage) ends the between-singers hold.
    this.holding = false;
    if (!this.queue.current()) {
      this.push();
    }
    let turn = this.queue.next();
    if (!turn) {
      this.push();
      return reason ?? 'Nobody left in the sing queue.';
    }
    this.loading = true;
    this.queue.update(turn.id, { status: 'preparing', deck: this.deck, detail: 'loading' });
    this.push();
    try {
      // A turn whose instrumental is still separating waits for it (bounded):
      // loading now would bake in the vocals-in version, because the deck
      // reads the stems cache at load time and never re-reads it mid-turn.
      // This is the empty-stage case — a queued song has had a whole turn to
      // prepare, so usually there is nothing to wait on.
      const prep = this.prepPromises.get(turn.id);
      if (prep) {
        this.queue.update(turn.id, { detail: 'separating the instrumental…' });
        this.push();
        const outcome = await raceWithTimeout(prep, this.opts.prepWaitMs ?? 90_000);
        // Skipped or removed while we waited: the watcher picks the next turn.
        if (this.queue.current()?.id !== turn.id) return '';
        if (outcome === 'ready') this.queue.update(turn.id, { stems: 'ready' });
        else if (outcome === 'timeout') this.queue.update(turn.id, { stems: 'none' });
        turn = { ...turn, stems: outcome === 'ready' ? 'ready' : outcome === 'timeout' ? 'none' : turn.stems };
        if (outcome === 'timeout') {
          this.opts.announce?.(`🎚 **${turn.singer}**'s instrumental isn't ready yet — starting with the vocals in.`);
        }
      }
      const query = turn.uri || `${turn.title}${turn.artist ? ` ${turn.artist}` : ''}`;
      const result = await this.opts.decks.load(this.deck, query);
      if (!result.ok) {
        this.fail(turn, result.message);
        return result.message;
      }
      const slot = this.opts.decks.state()[this.deck];
      const stems = slot.stems;
      const vocals = stems ? stems.lanes.indexOf('vocals') : -1;
      this.instrumental = vocals >= 0;
      if (vocals >= 0) this.opts.decks.stemGain(this.deck, 'vocals', 0);
      if (this.transpose !== 0) this.opts.decks.transpose(this.deck, this.transpose);
      const title = slot.source?.title ?? turn.title;
      const artist = slot.source?.artist ?? turn.artist;
      this.queue.update(turn.id, {
        status: 'ready',
        title,
        artist,
        deck: this.deck,
        durationMs: slot.durationMs || turn.durationMs,
        stems: this.instrumental ? 'ready' : (turn.stems ?? 'none'),
        attempts: 0,
        detail: this.instrumental ? undefined : 'no separated stems — vocals still audible',
      });
      this.opts.decks.play(this.deck);
      this.opts.announce?.(
        `🎤 **${turn.singer}** — **${title}**${artist ? ` (${artist})` : ''}` +
          (this.instrumental ? '' : '\n> ⚠️ No instrumental for this one — it plays with the vocals.'),
      );
      this.push();
      this.prefetchNext();
      return result.message;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.fail(turn, message);
      return message;
    } finally {
      this.loading = false;
    }
  }

  /** Stop the watcher (bot shutdown / guild teardown). */
  dispose(): void {
    this.stopWatch();
    this.open = false;
  }

  /**
   * A turn that will not load is retried once — a link can be transient — and
   * dropped on the second failure instead of resurfacing every rotation.
   */
  private fail(turn: KaraokeEntry, message: string): void {
    const attempts = (turn.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      this.queue.remove(turn.id);
      this.opts.announce?.(`Couldn't load **${turn.title}** for ${turn.singer} — dropped from the queue.`);
    } else {
      this.queue.update(turn.id, { status: 'failed', attempts, detail: message });
      this.opts.announce?.(`Couldn't load **${turn.title}** for ${turn.singer} — moving on.`);
    }
    this.push();
    // Keep the night rolling after the finally block clears `loading`.
    setTimeout(() => {
      if (this.open) void this.advance();
    }, 500).unref?.();
  }

  /** Warm the following turn while this one plays. */
  private prefetchNext(): void {
    const cur = this.queue.current();
    const next = this.queue.list().find((e) => e.id !== cur?.id);
    if (next) this.prefetchEntry(next);
  }

  /** Resolve and download one entry now, so its turn does not wait on the network. */
  private prefetchEntry(entry: KaraokeEntry): void {
    if (!this.opts.prefetch) return;
    const query = entry.uri || `${entry.title}${entry.artist ? ` ${entry.artist}` : ''}`;
    void this.opts.prefetch(query).catch(() => {});
  }

  /** Background separation: a queued song becomes a karaoke song while it waits. */
  private prepareStems(entry: KaraokeEntry): void {
    const prepare = this.opts.prepare;
    if (!prepare || this.preparing.has(entry.id)) return;
    this.preparing.add(entry.id);
    const query = entry.uri || `${entry.title}${entry.artist ? ` ${entry.artist}` : ''}`;
    const promise = prepare(query)
      .then((outcome): 'ready' | 'none' => {
        // The current turn is handled by advance(); everyone else is told now.
        if (this.queue.current()?.id !== entry.id) {
          this.queue.update(entry.id, { stems: outcome });
          this.push();
        }
        return outcome;
      })
      .catch((): 'ready' | 'none' => {
        this.queue.update(entry.id, { stems: 'none' });
        this.push();
        return 'none';
      })
      .finally(() => {
        this.preparing.delete(entry.id);
        this.prepPromises.delete(entry.id);
      });
    this.prepPromises.set(entry.id, promise);
  }

  private startWatch(): void {
    if (this.watch) return;
    this.watch = setInterval(() => this.checkTurn(), this.opts.watchMs ?? 1000);
    this.watch.unref?.();
  }

  private stopWatch(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
  }

  /**
   * End-of-turn detection. The mixer's `ended` flag is authoritative when the
   * file runs out; the position check covers a deck that was left paused on the
   * last few seconds (a skip, a drop-out, a browser that stopped pulling PCM).
   */
  private checkTurn(): void {
    if (!this.open || this.loading) return;
    const cur = this.queue.current();
    if (!cur) {
      // Nobody on stage but a line is waiting — after a restart, or because
      // the bot had no voice channel when the song was queued. Start the
      // front of the queue once the stage deck is free and we are audible;
      // a deck that is playing something else (a DJ set) is left alone.
      if (this.queue.size === 0) return;
      // Holding between singers is a deliberate pause (auto-next off): the
      // watcher only fills a stage that is empty by accident — a restart, or
      // the bot regaining its voice channel.
      if (this.holding) return;
      if (this.opts.voiceReady && !this.opts.voiceReady()) return;
      const slot = this.opts.decks.state()[this.deck];
      if (slot.source && !slot.ended) return;
      void this.advance();
      return;
    }
    if (cur.status !== 'ready') return;
    const slot = this.opts.decks.state()[this.deck];
    if (!slot.source) return;
    const nearEnd = slot.durationMs > 0 && slot.positionMs >= slot.durationMs - TURN_TAIL_MS;
    if (slot.ended || nearEnd) {
      // A finished turn leaves the queue. Without this the singer who just sang
      // would still be first in line the next time anyone looked. (An explicit
      // skip requeues instead, because a broken load should not cost a turn.)
      const finished = cur;
      this.queue.remove(cur.id);
      if (this.autoNext) {
        void this.advance();
      } else if (this.queue.size > 0) {
        // Hold the stage until the host presses Start next (intros, breaks).
        this.holding = true;
        this.opts.announce?.(`🎤 **${finished.singer}** finished. Auto-next is off — press **Start next** when ready.`);
        this.push();
      }
    }
  }

  private push(): void {
    const state = this.state();
    this.opts.onState(state);
    this.opts.onSave?.(state);
  }
}

/** The shared lyric nudge, clamped to the same ±5 s the screens ever offered. */
function clampLyricOffset(ms: number): number {
  const n = Number.isFinite(ms) ? Math.round(ms) : 0;
  return Math.max(-5000, Math.min(5000, n));
}

/** Resolve with the promise, or `'timeout'` after `ms` — whichever is first. */
function raceWithTimeout(promise: Promise<'ready' | 'none'>, ms: number): Promise<'ready' | 'none' | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve('none');
      },
    );
  });
}

/** Announce helper: the queue as a chat list. */
export function karaokeQueueText(state: KaraokeState, max = 10): string {
  if (state.entries.length === 0) return 'The sing queue is empty.';
  const lines = state.entries.slice(0, max).map((e: KaraokeEntry, i: number) => {
    const badge = e.id === state.current?.id ? '🎤' : `${i + 1}.`;
    const artist = e.artist ? ` — ${e.artist}` : '';
    const note =
      e.status === 'failed' ? ' (will be skipped)' : e.stems === 'preparing' ? ' (preparing instrumental…)' : '';
    return `${badge} **${e.singer}**: ${e.title}${artist}${note}`;
  });
  const rest = state.entries.length - max;
  if (rest > 0) lines.push(`…and ${rest} more.`);
  return lines.join('\n');
}
