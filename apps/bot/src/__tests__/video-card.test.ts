import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { config } from '@vaporzr/core/config';
import type { TrackInfo } from '@vaporzr/shared';
import { DiscordBot, isOfficialMusicChannel } from '../discord.js';
import type { Session } from '../session.js';

interface Harness {
  panels: Map<string, unknown>;
  npMessages: Map<string, unknown>;
  miniNp: Map<string, unknown>;
  miniTrackUri: Map<string, unknown>;
  lastTextChannel: Map<string, unknown>;
  weaselVjGuilds: Set<string>;
  weaselListenGuilds: Set<string>;
  videoCardsOff: Set<string>;
  videoCardIds: Map<string, { id: string; official: boolean } | null>;
  videoCardPosted: Map<string, string>;
  videoCardInFlight: Set<string>;
  videoCardMessage: Map<string, { channelId: string; messageId: string }>;
  videoChecked: Map<string, string>;
  bridge: { setTrackVideo: ReturnType<typeof vi.fn> };
  handleWeaselRequest(
    s: Session,
    prompt: string,
    opts: {
      scopeId: string;
      guildId: string | null;
      channelId?: string | null;
      userId: string;
      username: string;
      ensureJoin: () => Promise<unknown>;
    },
  ): Promise<string>;
  maybeAttachVideo(s: Session, track: TrackInfo): Promise<void>;
  savePanelRegistrations(): Promise<void>;
  loadPanelRegistrations(): Promise<void>;
}

function harness(over: Record<string, unknown> = {}): { b: Harness; save: ReturnType<typeof vi.fn> } {
  const save = vi.fn();
  const { bridge: bridgeOver, ...rest } = over;
  const bridge = {
    setTrackVideo: vi.fn(),
    getTheme: () => ({ embedColor: 0x00ffcc }),
    ...(bridgeOver as Record<string, unknown> | undefined),
  };
  const b = Object.assign(Object.create(DiscordBot.prototype), {
    panels: new Map(),
    npMessages: new Map(),
    miniNp: new Map(),
    miniTrackUri: new Map(),
    lastTextChannel: new Map(),
    weaselVjGuilds: new Set<string>(),
    weaselListenGuilds: new Set<string>(),
    videoCardsOff: new Set<string>(),
    videoCardIds: new Map(),
    videoCardPosted: new Map(),
    videoCardInFlight: new Set(),
    videoCardMessage: new Map(),
    videoChecked: new Map(),
    ewTrackLore: new Map(),
    bridge,
    scheduleSavePanels: save,
    ...rest,
  }) as unknown as Harness;
  return { b, save };
}

const opts = {
  scopeId: 'guild1',
  guildId: 'guild1',
  userId: 'user1',
  username: 'tester',
  ensureJoin: async () => undefined,
};

const track: TrackInfo = {
  uri: 'spotify:track:x',
  name: 'Song',
  artists: ['Artist'],
  album: '',
  durationMs: 180_000,
  addedBy: 'user1',
  addedAt: 0,
};

describe('official music channel detection', () => {
  it('accepts the artist, Topic and VEVO channels', () => {
    expect(isOfficialMusicChannel('Sublime', ['Sublime'])).toBe(true);
    expect(isOfficialMusicChannel('Sublime - Topic', ['Sublime'])).toBe(true);
    expect(isOfficialMusicChannel('SublimeVEVO', ['Sublime'])).toBe(true);
    expect(isOfficialMusicChannel('Sublime Official', ['Sublime'])).toBe(true);
    expect(isOfficialMusicChannel('The Neighbourhood - Topic', ['The Neighbourhood'])).toBe(true);
    expect(isOfficialMusicChannel('A$AP RockyVEVO', ['A$AP Rocky'])).toBe(true);
  });

  it('rejects fan uploads and background channels', () => {
    expect(isOfficialMusicChannel('SomeGuyBeats', ['Sublime'])).toBe(false);
    expect(isOfficialMusicChannel('Chill Nation', ['Sublime'])).toBe(false);
    expect(isOfficialMusicChannel('Official Sublime', ['Sublime'])).toBe(false);
    expect(isOfficialMusicChannel('', ['Sublime'])).toBe(false);
    expect(isOfficialMusicChannel('Sublime - Topic', [])).toBe(false);
  });
});

describe('official video cards toggle', () => {
  it('turning videos off deletes the card currently in the channel', async () => {
    const deleted: string[] = [];
    const channel = {
      isTextBased: () => true,
      messages: {
        fetch: vi.fn(async (id: string) => ({
          delete: async () => {
            deleted.push(id);
          },
        })),
      },
    };
    const { b, save } = harness({
      client: { channels: { cache: new Map([['chan1', channel]]) } },
      videoCardMessage: new Map([['guild1', { channelId: 'chan1', messageId: 'card1' }]]),
      videoCardPosted: new Map([['guild1', track.uri]]),
    });

    const reply = await b.handleWeaselRequest({} as Session, 'videos off', opts);

    expect(reply).toContain('OFF');
    expect(b.videoCardsOff.has('guild1')).toBe(true);
    expect(b.videoCardMessage.has('guild1')).toBe(false);
    expect(b.videoCardPosted.has('guild1')).toBe(false);
    expect(deleted).toEqual(['card1']);
    expect(save).toHaveBeenCalled();
  });

  it('does not post a card while off, but still resolves the video for the visualizer', async () => {
    const send = vi.fn();
    const channel = { isTextBased: () => true, send, messages: { fetch: vi.fn() } };
    const { b } = harness({
      client: { channels: { cache: new Map([['chan1', channel]]) } },
      videoCardsOff: new Set(['guild1']),
      videoCardIds: new Map([[track.uri, { id: 'vid1', official: true }]]),
      miniNp: new Map([['guild1', { channelId: 'chan1', messageId: 'strip' }]]),
    });
    const s = {
      guildId: 'guild1',
      queue: { getCurrentTrack: () => track },
    } as unknown as Session;

    await b.maybeAttachVideo(s, track);

    expect(send).not.toHaveBeenCalled();
    expect(b.bridge.setTrackVideo).toHaveBeenCalledWith(track.uri, 'vid1', true);
    expect(b.videoCardPosted.has('guild1')).toBe(false);
  });

  it('removes a card posted while the switch was being turned off', async () => {
    const sent = { id: 'card2', delete: vi.fn(async () => undefined) };
    let resolveSend!: (v: unknown) => void;
    let markSent!: () => void;
    const sendCalled = new Promise<void>((r) => {
      markSent = r;
    });
    const send = vi.fn(
      () =>
        new Promise((r) => {
          resolveSend = r;
          markSent();
        }),
    );
    const channel = { isTextBased: () => true, send, messages: { fetch: vi.fn() } };
    const { b } = harness({
      client: { channels: { cache: new Map([['chan1', channel]]) } },
      videoCardIds: new Map([[track.uri, { id: 'vid1', official: true }]]),
      miniNp: new Map([['guild1', { channelId: 'chan1', messageId: 'strip' }]]),
    });
    const s = {
      guildId: 'guild1',
      queue: { getCurrentTrack: () => track },
    } as unknown as Session;

    const pending = b.maybeAttachVideo(s, track);
    await sendCalled;
    b.videoCardsOff.add('guild1');
    resolveSend(sent);
    await pending;

    expect(sent.delete).toHaveBeenCalled();
    expect(b.videoCardMessage.has('guild1')).toBe(false);
  });

  it('persists the toggle and tracked card across a restart', async () => {
    const original = config.dataDir;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vzr-video-card-'));
    try {
      config.dataDir = tmp;
      const a = harness({
        videoCardsOff: new Set(['guild1']),
        videoCardMessage: new Map([['guild1', { channelId: 'chan1', messageId: 'card1' }]]),
      });
      await a.b.savePanelRegistrations();

      const b = harness();
      await b.b.loadPanelRegistrations();

      expect(b.b.videoCardsOff.has('guild1')).toBe(true);
      expect(b.b.videoCardMessage.get('guild1')).toEqual({ channelId: 'chan1', messageId: 'card1' });
    } finally {
      config.dataDir = original;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
