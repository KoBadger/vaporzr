import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceManager } from '../voice.js';

const hoisted = vi.hoisted(() => ({
  connections: [] as FakeConnection[],
  joinCalls: 0,
}));

interface FakeConnection extends EventEmitter {
  state: { status: string; networking?: { state?: { dave?: { protocolVersion: number; ready: boolean } } } };
  receiver: { speaking: EventEmitter };
  adapter: { sendPayload: () => boolean; destroy: () => void };
  destroy: () => void;
  subscribe: () => void;
  prepareAudioPacket: () => void;
  setStatus(status: string): void;
}

vi.mock('@discordjs/voice', async () => {
  const events = await import('node:events');
  const EE = events.EventEmitter;
  class FakeVoiceConnection extends EE {
    state: FakeConnection['state'] = { status: 'signalling' };
    receiver = { speaking: new EE() };
    adapter!: FakeConnection['adapter'];
    subscribe = vi.fn();
    prepareAudioPacket = vi.fn();
    destroy = vi.fn(() => {
      // Mirrors discord.js: destroying ANY connection for a guild deletes the
      // adapter entry unconditionally, even if a newer connection owns it.
      this.setStatus('destroyed');
      this.adapter?.destroy();
    });
    setStatus(status: string): void {
      const old = this.state;
      const networking =
        status === 'ready' ? { state: { dave: { protocolVersion: 0, ready: false } } } : old.networking;
      this.state = { ...old, status, networking };
      const next = this.state;
      this.emit('stateChange', old, next);
      this.emit(status, old, next);
    }
  }
  return {
    VoiceConnectionStatus: {
      Signalling: 'signalling',
      Connecting: 'connecting',
      Ready: 'ready',
      Disconnected: 'disconnected',
      Destroyed: 'destroyed',
    },
    AudioPlayerStatus: { Idle: 'idle', Playing: 'playing' },
    NoSubscriberBehavior: { Pause: 'pause' },
    StreamType: { Raw: 'raw', OggOpus: 'ogg' },
    EndBehaviorType: { AfterSilence: 'afterSilence' },
    joinVoiceChannel: vi.fn((opts: { adapterCreator: (callbacks: unknown) => unknown }) => {
      hoisted.joinCalls++;
      const adapter = opts.adapterCreator({ onVoiceServerUpdate() {}, onVoiceStateUpdate() {}, destroy() {} }) as
        FakeConnection['adapter'] | undefined;
      const conn = new FakeVoiceConnection() as unknown as FakeConnection;
      conn.adapter = adapter ?? { sendPayload: vi.fn(() => true), destroy: vi.fn() };
      hoisted.connections.push(conn);
      return conn;
    }),
    createAudioPlayer: vi.fn(() => {
      const p = new EE() as InstanceType<typeof EE> & {
        state: { status: string };
        play: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
      };
      p.state = { status: 'idle' };
      p.play = vi.fn();
      p.stop = vi.fn();
      return p;
    }),
    createAudioResource: vi.fn(),
    entersState: vi.fn(),
  };
});

/** Mimics discord.js Guild#voiceAdapterCreator: one adapter per guild, destroy is unconditional. */
function fakeAdapterCreator(adapters: Map<string, unknown>, guildId = 'g1') {
  return (methods: unknown) => {
    adapters.set(guildId, methods);
    return {
      sendPayload: vi.fn(() => true),
      destroy: vi.fn(() => {
        adapters.delete(guildId);
      }),
    };
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('VoiceManager.join concurrency', () => {
  beforeEach(() => {
    hoisted.connections.length = 0;
    hoisted.joinCalls = 0;
  });

  it('coalesces simultaneous joins for the same channel into one voice connection', async () => {
    const adapters = new Map<string, unknown>();
    const creator = fakeAdapterCreator(adapters);
    const v = new VoiceManager();
    const a = v.join('g1', 'c1', creator);
    const b = v.join('g1', 'c1', creator);
    await flush();
    expect(hoisted.joinCalls).toBe(1);
    expect(hoisted.connections).toHaveLength(1);
    hoisted.connections[0]!.setStatus('ready');
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
    expect(adapters.has('g1')).toBe(true);
    v.leave();
  });

  it('aborts a superseded join waiting on bitrate before it creates a connection', async () => {
    const adapters = new Map<string, unknown>();
    const creator = fakeAdapterCreator(adapters);
    const v = new VoiceManager();
    const raw = v as unknown as {
      resolveChannelBitrate: (c?: unknown) => Promise<void>;
    };
    const original = raw.resolveChannelBitrate.bind(v);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    raw.resolveChannelBitrate = async (c?: unknown) => {
      if (call++ === 0) {
        await gate;
        return;
      }
      return original(c);
    };

    const oldJoin = v.join('g1', 'old-channel', creator);
    await flush();
    const newJoin = v.join('g1', 'new-channel', creator);
    await flush();
    expect(hoisted.connections).toHaveLength(1);
    const fresh = hoisted.connections[0]!;
    fresh.setStatus('ready');
    await expect(newJoin).resolves.toBe(true);

    releaseFirst();
    await expect(oldJoin).resolves.toBe(false);
    expect(hoisted.connections).toHaveLength(1);
    expect(fresh.state.status).toBe('ready');
    expect(adapters.has('g1')).toBe(true);
    v.leave();
  });

  it('wakes an old waitForReady when superseded and leaves the new link/adapter alive', async () => {
    const adapters = new Map<string, unknown>();
    const creator = fakeAdapterCreator(adapters);
    const v = new VoiceManager();
    const oldJoin = v.join('g1', 'old-channel', creator);
    await flush();
    expect(hoisted.connections).toHaveLength(1);
    const stale = hoisted.connections[0]!;

    const newJoin = v.join('g1', 'new-channel', creator);
    await flush();
    expect(hoisted.connections).toHaveLength(2);
    const fresh = hoisted.connections[1]!;
    fresh.setStatus('ready');
    await expect(newJoin).resolves.toBe(true);

    // The stale connection was destroyed by leave(); its waiter must abort
    // immediately instead of retrying/destroying the newer adapter later.
    await expect(oldJoin).resolves.toBe(false);
    expect(stale.state.status).toBe('destroyed');
    expect(fresh.state.status).toBe('ready');
    expect(adapters.has('g1')).toBe(true);
    v.leave();
  });

  it('notifies playback to clear stale feeds when a fresh link becomes ready', async () => {
    const adapters = new Map<string, unknown>();
    const creator = fakeAdapterCreator(adapters);
    const v = new VoiceManager();
    const cleared = vi.fn();
    v.setOnVoiceLinkJoined(cleared);
    const join = v.join('g1', 'c1', creator);
    await flush();
    hoisted.connections[0]!.setStatus('ready');
    await expect(join).resolves.toBe(true);
    expect(cleared).toHaveBeenCalledTimes(1);
    v.leave();
  });

  it('failsafe hard reset rejoins the remembered channel from scratch', async () => {
    const adapters = new Map<string, unknown>();
    const creator = fakeAdapterCreator(adapters);
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.lastGuildId = 'g1';
    raw.lastChannelId = 'c1';
    raw.lastAdapterCreator = creator;
    raw.channelId = 'c1';

    const p = v.hardResetAndRejoin();
    await flush();
    expect(hoisted.connections).toHaveLength(1);
    hoisted.connections[0]!.setStatus('ready');
    await expect(p).resolves.toBe(true);
    v.leave();
  });

  it('failsafe hard reset without a remembered channel just resets and stays out', async () => {
    const v = new VoiceManager();
    await expect(v.hardResetAndRejoin()).resolves.toBe(false);
    expect(hoisted.connections).toHaveLength(0);
  });
});
