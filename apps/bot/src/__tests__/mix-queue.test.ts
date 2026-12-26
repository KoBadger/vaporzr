import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import type { MixCluster, MixTrack } from '@vaporzr/core/mix';
import { getCrossfadeMs } from '../crossfadeStore.js';
import { DiscordBot } from '../discord.js';

function mixTrack(uri: string, energy: number): MixTrack {
  return {
    uri,
    name: uri,
    artists: ['A'],
    album: '',
    durationMs: 180_000,
    source: 'spotify',
    features: { energy, tempo: 120, key: 0, mode: 1 },
  } as MixTrack;
}

describe('queueMix blending and cluster ordering', () => {
  let tmp: string;
  let savedDir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vaporzr-mixq-'));
    savedDir = config.dataDir;
    config.dataDir = tmp;
  });

  afterEach(() => {
    config.dataDir = savedDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const invoke = async (guildId: string, value: string, crossfadeMs: number) => {
    const { setCrossfadeMs } = await import('../crossfadeStore.js');
    setCrossfadeMs(guildId, crossfadeMs);

    const playback = {
      setCrossfade: vi.fn(),
      refreshCrossfadePlan: vi.fn(),
    };
    const voice = { setFadeOut: vi.fn() };
    const queue = { setState: vi.fn() };
    const s = { guildId, playback, voice, queue };
    const proto = DiscordBot.prototype as unknown as Record<string, unknown>;
    const self = {
      mixPick: proto.mixPick,
      mixConfirmation: proto.mixConfirmation,
      themeColor: () => 0,
      playTracks: vi.fn(async () => null),
      activeMixSources: new Map(),
    };
    const pending = { guildId, tracks: [mixTrack('a', 0.3)], clusters: [] };
    const fn = proto.queueMix as (
      this: unknown,
      ...args: unknown[]
    ) => Promise<string | { embed: { toJSON(): { description?: string } } }>;
    const raw = await fn.call(self, s, pending, value, 'tester', async () => true);
    const reply = typeof raw === 'string' ? raw : (raw.embed.toJSON().description ?? '');
    return { reply, raw, playback, voice, self };
  };

  it('turns crossfade on when the guild has it off so a mix actually blends', async () => {
    const { reply, raw, playback, voice } = await invoke('mix-test-guild-off', 'm:full', 0);
    expect(playback.setCrossfade).toHaveBeenCalledWith(expect.any(Number));
    const applied = playback.setCrossfade.mock.calls[0][0] as number;
    expect(applied).toBeGreaterThan(0);
    expect(voice.setFadeOut).toHaveBeenCalledWith(applied / 1000);
    expect(reply).toContain('enabled for the mix');
    expect(raw).toBeTruthy();
    expect(getCrossfadeMs('mix-test-guild-off')).toBe(applied);
  });

  it('keeps an existing crossfade length and re-aims any armed blend at the mix', async () => {
    const { reply, playback, voice } = await invoke('mix-test-guild-on', 'm:full', 8000);
    expect(playback.setCrossfade).not.toHaveBeenCalled();
    expect(voice.setFadeOut).not.toHaveBeenCalled();
    expect(reply).toContain('8.0s blends on');
    expect(reply).not.toContain('enabled for the mix');
    expect(playback.refreshCrossfadePlan).toHaveBeenCalled();
  });

  it('orders a vibe-group pick by flow rather than raw playlist order', () => {
    const bot = Object.create(DiscordBot.prototype) as DiscordBot;
    const mixPick = (
      bot as unknown as {
        mixPick(p: { tracks: MixTrack[]; clusters: MixCluster[] }, value: string): { tracks: MixTrack[] };
      }
    ).mixPick;
    const cluster: MixCluster = {
      index: 0,
      label: 'Peak',
      emoji: '🔥',
      tracks: [mixTrack('hot', 0.95), mixTrack('mid', 0.55), mixTrack('low', 0.2)],
      avgEnergy: 0.57,
      avgTempo: 120,
      artists: ['A'],
    };
    const out = mixPick({ tracks: cluster.tracks, clusters: [cluster] }, 'c:0');
    expect(out.tracks[0].uri).toBe('low'); // calm start inside the group
    expect(out.tracks.map((t) => t.uri).sort()).toEqual(['hot', 'low', 'mid'].sort());
  });

  it('jumpMixSession brings target vibe tracks next without duplicating them and updates badge', async () => {
    const { QueueManager } = await import('@vaporzr/core/queue');
    const bot = Object.create(DiscordBot.prototype) as DiscordBot;
    const r = bot as unknown as Record<string, unknown>;
    const p1 = mixTrack('peak1', 0.95);
    const p2 = mixTrack('peak2', 0.9);
    const w1 = mixTrack('warm1', 0.2);
    const cluster: MixCluster = {
      index: 0,
      label: 'Peak',
      emoji: '🔥',
      tracks: [p1, p2],
      avgEnergy: 0.92,
      avgTempo: 120,
      artists: ['A'],
    };
    r.activeMixSources = new Map([['jg', { tracks: [p1, p2, w1], clusters: [cluster], at: Date.now() }]]);
    r.mixPick = (DiscordBot.prototype as unknown as Record<string, unknown>).mixPick;

    const item = (id: string) => ({
      uri: id,
      name: id,
      artists: ['A'],
      album: '',
      durationMs: 120_000,
      source: 'spotify' as const,
    });
    const q = new QueueManager();
    q.enqueueMany([item('cur'), item('peak1')], 'tester'); // 'peak1' already queued after current
    q.setState({ playing: true, track: q.getCurrentTrack()! });
    q.setState({
      activeMix: {
        sourceName: 'TestList',
        label: '🌊 Flow',
        value: 'm:vibe',
        startedAt: 1,
        options: [{ value: 'c:0', label: '🔥 Peak' }],
      },
    });
    const playback = { refreshCrossfadePlan: vi.fn() };
    const s = { guildId: 'jg', queue: q, playback };

    const fn = (DiscordBot.prototype as unknown as Record<string, unknown>).jumpMixSession as (
      this: unknown,
      s: unknown,
      v: string,
    ) => string;
    const msg = fn.call(bot, s, 'c:0');

    const snap = q.getSnapshot();
    expect(snap.tracks[snap.currentIndex]?.uri).toBe('cur'); // current song untouched
    const upcomingUris = snap.tracks.slice(snap.currentIndex + 1).map((t) => t.uri);
    expect(upcomingUris.slice(0, 2).sort()).toEqual(['peak1', 'peak2']);
    expect(upcomingUris.filter((u) => u === 'peak1')).toHaveLength(1);
    expect(q.getState().activeMix?.value).toBe('c:0');
    expect(playback.refreshCrossfadePlan).toHaveBeenCalled();
    expect(msg).toContain('Peak');

    // Idle / empty queue (currentIndex -1, not playing): no track may be inserted twice.
    const q2 = new QueueManager();
    q2.setState({
      activeMix: {
        sourceName: 'TestList',
        label: '🌊 Flow',
        value: 'm:vibe',
        startedAt: 1,
        options: [{ value: 'c:0', label: '🔥 Peak' }],
      },
    });
    fn.call(bot, { guildId: 'jg', queue: q2, playback }, 'c:0');
    const uris2 = q2.getSnapshot().tracks.map((t) => t.uri);
    expect([...uris2].sort()).toEqual(['peak1', 'peak2']); // both present once, none duplicated
    expect(q2.getSnapshot().currentIndex).toBe(0);
  });
});
