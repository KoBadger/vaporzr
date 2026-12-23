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
    const s = { guildId, playback, voice };
    const self = {
      mixPick: (DiscordBot.prototype as unknown as Record<string, unknown>).mixPick,
      playTracks: vi.fn(async () => null),
    };
    const pending = { guildId, tracks: [mixTrack('a', 0.3)], clusters: [] };
    const fn = (DiscordBot.prototype as unknown as Record<string, unknown>).queueMix as (
      this: unknown,
      ...args: unknown[]
    ) => Promise<string>;
    const reply = await fn.call(self, s, pending, value, 'tester', async () => true);
    return { reply, playback, voice, self };
  };

  it('turns crossfade on when the guild has it off so a mix actually blends', async () => {
    const { reply, playback, voice } = await invoke('mix-test-guild-off', 'm:full', 0);
    expect(playback.setCrossfade).toHaveBeenCalledWith(expect.any(Number));
    const applied = playback.setCrossfade.mock.calls[0][0] as number;
    expect(applied).toBeGreaterThan(0);
    expect(voice.setFadeOut).toHaveBeenCalledWith(applied / 1000);
    expect(reply).toContain('enabled for the mix');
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
});
