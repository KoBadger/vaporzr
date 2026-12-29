import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pickNextTrack: vi.fn(),
  resolveCandidate: vi.fn(),
}));

vi.mock('@vaporzr/core/endlesswave', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vaporzr/core/endlesswave')>();
  return {
    ...actual,
    pickNextTrack: (...args: unknown[]) => mocks.pickNextTrack(...args),
    resolveCandidate: (...args: unknown[]) => mocks.resolveCandidate(...args),
  };
});

import * as EW from '@vaporzr/core/endlesswave';
import { QueueManager } from '@vaporzr/core/queue';
import type { TrackInfo } from '@vaporzr/shared';
import { DiscordBot } from '../discord.js';

const track = (uri: string): Omit<TrackInfo, 'addedBy' | 'addedAt'> => ({
  uri,
  name: uri,
  artists: ['Artist'],
  album: '',
  durationMs: 180_000,
  source: 'spotify',
});

const candidate = { uri: 'spotify:track:new', name: 'new', artists: ['Artist'] };
const resolvedTrack: TrackInfo = {
  ...track('spotify:track:new'),
  addedBy: 'endless-wave',
  addedAt: Date.now(),
};

function makeBot() {
  const proto = DiscordBot.prototype as unknown as Record<string, unknown>;
  const bot = Object.create(DiscordBot.prototype) as Record<string, unknown>;
  bot.bridge = { broadcast: vi.fn() };
  bot.moodFlowOn = new Set<string>();
  bot.moodTopUpBusy = new Set<string>();
  bot.ewRetryAfter = new Map<string, number>();
  bot.ewBusy = new Set<string>();
  bot.ewAheadOverride = new Map<string, number>([['guild', 1]]);
  bot.ewStartedUri = new Map<string, string>();
  bot.ewTrackLore = new Map<string, string>();
  bot.stats = { noteQueued: vi.fn() };
  const topUpWave = proto.topUpWave as (this: unknown, s: unknown) => Promise<void>;
  return { bot, run: (s: unknown) => topUpWave.call(bot, s) };
}

function makeSession(opts: { joined?: boolean; paused?: boolean; playing?: boolean; seedPlayed?: boolean }) {
  const queue = new QueueManager();
  queue.enqueueMany([track('stale-a'), track('stale-b')], 'user');
  const current = queue.getCurrentTrack()!;
  queue.setState({
    playing: opts.playing ?? true,
    track: current,
    durationMs: current.durationMs,
    source: current.source,
  });
  const endlessWave = EW.createState();
  EW.setMode(endlessWave, 'smart');
  if (opts.seedPlayed) EW.markPlayed(endlessWave, current.uri, current.name, current.artists);
  const playback = {
    isUserPaused: vi.fn(() => opts.paused ?? false),
    play: vi.fn(async () => {}),
    playAt: vi.fn(),
  };
  const voice = { isJoined: vi.fn(() => opts.joined ?? true) };
  const s = { guildId: 'guild', queue, endlessWave, voice, playback };
  return { s, queue, playback };
}

describe('autoplay top-up guards', () => {
  beforeEach(() => {
    mocks.pickNextTrack.mockReset();
    mocks.resolveCandidate.mockReset();
    mocks.pickNextTrack.mockResolvedValue(candidate);
    mocks.resolveCandidate.mockResolvedValue(resolvedTrack);
  });

  it('does not queue or start while disconnected', async () => {
    const { run } = makeBot();
    const { s, queue, playback } = makeSession({ joined: false, playing: false });
    const before = queue.getSnapshot().tracks.length;

    await run(s);

    expect(queue.getSnapshot().tracks).toHaveLength(before);
    expect(mocks.pickNextTrack).not.toHaveBeenCalled();
    expect(playback.play).not.toHaveBeenCalled();
  });

  it('does not queue or start while the user has paused', async () => {
    const { run } = makeBot();
    const { s, queue, playback } = makeSession({ paused: true, playing: false });
    const before = queue.getSnapshot().tracks.length;

    await run(s);

    expect(queue.getSnapshot().tracks).toHaveLength(before);
    expect(mocks.pickNextTrack).not.toHaveBeenCalled();
    expect(playback.play).not.toHaveBeenCalled();
  });

  it('refills without walking the cursor off a playing duplicate or restarting it', async () => {
    const { run } = makeBot();
    const { s, queue, playback } = makeSession({ playing: true, seedPlayed: true });

    await run(s);

    const snap = queue.getSnapshot();
    expect(snap.tracks.map((t) => t.uri)).toEqual(['stale-a', 'stale-b', 'spotify:track:new']);
    expect(snap.currentIndex).toBe(0);
    expect(s.queue.getCurrentTrack()?.uri).toBe('stale-a');
    expect(playback.play).not.toHaveBeenCalled();
  });

  it('appends lookahead to an idle restored queue without resuming its stale current track', async () => {
    const { run } = makeBot();
    const { s, queue, playback } = makeSession({ playing: false, seedPlayed: false });

    await run(s);

    const snap = queue.getSnapshot();
    expect(snap.tracks).toHaveLength(3);
    expect(snap.currentIndex).toBe(0);
    expect(s.queue.getCurrentTrack()?.uri).toBe('stale-a');
    expect(playback.play).not.toHaveBeenCalled();
  });

  it('starts the first new track when autoplay revives a finished queue', async () => {
    const { run } = makeBot();
    const { s, queue, playback } = makeSession({ playing: false, seedPlayed: true });
    queue.next();
    queue.markPlayedThrough();

    await run(s);

    const snap = queue.getSnapshot();
    expect(snap.currentIndex).toBe(2);
    expect(s.queue.getCurrentTrack()?.uri).toBe('spotify:track:new');
    expect(playback.play).toHaveBeenCalledTimes(1);
  });
});
