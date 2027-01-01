import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceManager } from '../voice.js';
import { opusPlan, type NativeOpusModule } from '../opusStream.js';

/** VoiceManager with only the connection field the join gates read. */
function voiceWithConnection(status: string | null): VoiceManager {
  const v = new VoiceManager();
  const raw = v as unknown as Record<string, unknown>;
  raw.connection = status === null ? null : { state: { status } };
  return v;
}

describe('VoiceManager connection readiness (the auto-join gate)', () => {
  it('counts only a Ready link as joinable', () => {
    expect(voiceWithConnection('ready').isConnectionReady()).toBe(true);
    for (const status of ['connecting', 'signalling', 'disconnected', 'destroyed']) {
      expect(voiceWithConnection(status).isConnectionReady()).toBe(false);
    }
    expect(voiceWithConnection(null).isConnectionReady()).toBe(false);
  });

  it('keeps isJoined() loose so the auto-resume poll still waits out a reconnect', () => {
    // Regression: the auto-join check used isJoined(), which accepts these
    // non-Ready states — V@p then replied "Added to queue" and never joined.
    expect(voiceWithConnection('connecting').isJoined()).toBe(true);
    expect(voiceWithConnection('disconnected').isJoined()).toBe(true);
    expect(voiceWithConnection('destroyed').isJoined()).toBe(false);
  });

  it('reports the raw link status for logs and /diag', () => {
    expect(voiceWithConnection('connecting').connectionStatus()).toBe('connecting');
    expect(voiceWithConnection('disconnected').connectionStatus()).toBe('disconnected');
    expect(voiceWithConnection(null).connectionStatus()).toBe('none');
  });
});

/** VoiceManager whose link is Ready with a controllable DAVE session. */
function voiceWithDave(dave: unknown): VoiceManager {
  const v = new VoiceManager();
  const raw = v as unknown as Record<string, unknown>;
  raw.connection = { state: { status: 'ready', networking: { state: { dave } } } };
  return v;
}

describe('VoiceManager.waitForAudioReady (the DAVE white-noise gate)', () => {
  it('is ready at once when the DAVE session can encrypt', async () => {
    // Regression: the gate used to accept a merely *present* session object.
    // @discordjs/voice sends PASSTHROUGH frames until the inner davey session
    // reports ready, and DAVE clients decode those as broadband noise.
    const v = voiceWithDave({ protocolVersion: 1, session: { ready: true } });
    expect(await v.waitForAudioReady(200)).toBe(true);
  });

  it('treats a negotiated-off (protocol 0) channel as ready', async () => {
    const v = voiceWithDave({ protocolVersion: 0, session: { ready: false } });
    expect(await v.waitForAudioReady(200)).toBe(true);
  });

  it('starts anyway when the session never becomes ready, rather than dropping the track', async () => {
    // A slow MLS handshake used to time the gate out and make play() throw: the
    // track sat queued with no audio and the panel never showed "playing".
    // Once the link itself is Ready, starting is the lesser evil — the library
    // sends passthrough frames until the session settles.
    const v = voiceWithDave({ protocolVersion: 1, session: { ready: false } });
    expect(await v.waitForAudioReady(250)).toBe(true);
  });

  it('does not strand a channel that never negotiates DAVE', async () => {
    const v = voiceWithDave(undefined);
    expect(await v.waitForAudioReady(900)).toBe(true);
  });
});

describe('VoiceManager.daveSessionStatus (live E2EE telemetry)', () => {
  it('surfaces the stale-epoch shape that still encrypts and still sounds like static', () => {
    // `ready` true while the group is reinitialising (or the privacy code is
    // gone) is the one desync the send guard cannot see. /health must show it.
    const v = voiceWithDave({
      protocolVersion: 1,
      session: { ready: true },
      reinitializing: true,
      voicePrivacyCode: null,
      lastTransitionId: 7,
    });
    const s = v.daveSessionStatus();
    expect(s.protocolVersion).toBe(1);
    expect(s.ready).toBe(true);
    expect(s.reinitializing).toBe(true);
    expect(s.privacyCode).toBe(false);
    expect(s.lastTransitionId).toBe(7);
  });

  it('reports a negotiated-off (protocol 0) channel as healthy plaintext', () => {
    const v = voiceWithDave({ protocolVersion: 0, session: { ready: false }, voicePrivacyCode: 'abc' });
    const s = v.daveSessionStatus();
    expect(s.protocolVersion).toBe(0);
    expect(s.privacyCode).toBe(true);
  });

  it('returns nulls when the link has no DAVE session at all', () => {
    const v = voiceWithDave(undefined);
    const s = v.daveSessionStatus();
    expect(s.protocolVersion).toBeNull();
    expect(s.ready).toBeNull();
    expect(s.reinitializing).toBeNull();
  });

  it('flags a transition that was committed but never executed', () => {
    // The static case the readiness checks cannot see: ready is true, but the
    // group moved on without this bot. pendingTransitions is the wrapper's map.
    const v = voiceWithDave({
      protocolVersion: 1,
      session: { ready: true },
      pendingTransitions: new Map([[12, 1]]),
    });
    const raw = v as unknown as Record<string, unknown>;
    raw.pendingTransitionSince = Date.now() - 10_000;
    const s = v.daveSessionStatus();
    expect(s.pendingTransitions).toBe(1);
    expect(s.staleTransition).toBe(true);
  });

  it('clears the stale flag once the transition executes', () => {
    const v = voiceWithDave({
      protocolVersion: 1,
      session: { ready: true },
      pendingTransitions: new Map(),
    });
    const raw = v as unknown as Record<string, unknown>;
    raw.pendingTransitionSince = Date.now() - 10_000;
    const s = v.daveSessionStatus();
    expect(s.pendingTransitions).toBe(0);
    expect(s.staleTransition).toBe(false);
  });

  it('reports whether this manager believes the link is encrypted', () => {
    const v = voiceWithDave({ protocolVersion: 0 });
    const raw = v as unknown as Record<string, unknown>;
    raw.daveEncryption = false;
    expect(v.daveSessionStatus().enabled).toBe(false);
    raw.daveEncryption = true;
    raw.daveConfirmedOff = false;
    expect(v.daveSessionStatus().enabled).toBe(true);
  });

  it('does not throw — and so does not hang /health — when the bot is not in voice', () => {
    // Regression from the first /health telemetry build: daveSessionState()
    // dereferenced a null connection. The throw escaped to the process-wide
    // uncaughtException handler *after* the /health socket opened, so the
    // endpoint hung (no bytes) instead of answering.
    const v = new VoiceManager();
    (v as unknown as Record<string, unknown>).connection = null;
    const s = v.daveSessionStatus();
    expect(s.protocolVersion).toBeNull();
    expect(s.ready).toBeNull();
    // DAVE is on by default and must stay on: Discord rejects protocol 0 with
    // close code 4017, so "enabled: false" means "cannot join", not "plaintext".
    expect(s.enabled).toBe(true);
  });
});

describe('VoiceManager.makeResource (encoder injection)', () => {
  it('encodes through the injected Opus loader, so the send path stays covered', () => {
    const v = new VoiceManager();
    const encoder = { encode: () => Buffer.alloc(4), applyEncoderCTL: () => {} };
    v.setOpusLoader(
      () =>
        ({
          OpusEncoder: function OpusEncoder() {
            return encoder;
          },
        }) as unknown as NativeOpusModule,
    );
    const pcm = new PassThrough();
    const res = (v as unknown as { makeResource(stream: PassThrough): unknown }).makeResource(pcm);
    expect(res).toBeTruthy();
    expect(opusPlan()?.module).toBe('@discordjs/opus');
    pcm.destroy();
  });

  it('re-reads the channel bitrate at stream start (raised after join takes effect next track)', () => {
    // Regression: bitrate was negotiated only at join, so a channel raised in
    // Discord while the bot was sitting in it (e.g. 46 -> 384 kbps) left the
    // encoder at the join-time cap across every track — a quality drop that
    // raising the channel slider appeared not to fix.
    const v = new VoiceManager();
    const encoder = { encode: () => Buffer.alloc(4), applyEncoderCTL: () => {} };
    v.setOpusLoader(
      () =>
        ({
          OpusEncoder: function OpusEncoder() {
            return encoder;
          },
        }) as unknown as NativeOpusModule,
    );
    const raw = v as unknown as Record<string, unknown>;
    const channel = { bitrate: 46_000, guild: { premiumTier: 3 }, setBitrate: async () => ({}) };
    raw.lastChannelTarget = channel;
    raw.opusBitrate = 46_000;

    const pcm1 = new PassThrough();
    (v as unknown as { makeResource(stream: PassThrough): unknown }).makeResource(pcm1);
    expect(opusPlan()?.bitrate).toBe(46_000);

    channel.bitrate = 384_000; // raised in Discord while the bot sits in the channel
    const pcm2 = new PassThrough();
    (v as unknown as { makeResource(stream: PassThrough): unknown }).makeResource(pcm2);
    expect(opusPlan()?.bitrate).toBe(384_000);
    expect(v.opusStatus().channel).toBe(384_000);
    pcm1.destroy();
    pcm2.destroy();
  });
});

describe('VoiceManager.voiceDiagnostics (why a join never reached Ready)', () => {
  it('reports no link and an empty log before the first join', () => {
    const v = new VoiceManager();
    const d = v.voiceDiagnostics();
    expect(d.status).toBeNull();
    expect(d.networkingCode).toBeNull();
    expect(d.lastCloseCode).toBeNull();
    expect(d.log).toEqual([]);
  });

  it('surfaces the close code the library hides in a Signalling retry loop', () => {
    // 4017 never reaches Disconnected — @discordjs/voice re-signals instead — so
    // without the recorded code the only symptom is a 30s timeout.
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.lastVoiceCloseCode = 4017;
    raw.voiceLog = [{ at: 1, event: 'voice socket closed (4017 E2EE/DAVE required)' }];
    raw.connection = { state: { status: 'signalling', networking: { state: { code: 1 } } } };
    const d = v.voiceDiagnostics();
    expect(d.status).toBe('signalling');
    expect(d.networkingCode).toBe(1);
    expect(d.lastCloseCode).toBe(4017);
    expect(d.log.at(-1)?.event).toContain('E2EE/DAVE required');
  });
});

describe('VoiceManager.automatic rejoin (a dropped link must not silence the room)', () => {
  afterEach(() => vi.useRealTimers());

  it('rejoins the last channel a couple of seconds after the drop', async () => {
    vi.useFakeTimers();
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.lastGuildId = 'g1';
    raw.lastChannelId = 'c1';
    raw.lastAdapterCreator = () => ({});
    const join = vi.spyOn(v, 'join').mockResolvedValue(true);

    (v as unknown as { scheduleRejoin(): void }).scheduleRejoin();
    expect(join).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(join).toHaveBeenCalledWith('g1', 'c1', expect.any(Function), undefined);
  });

  it('keeps backing off when the rejoin fails', async () => {
    vi.useFakeTimers();
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.lastGuildId = 'g1';
    raw.lastChannelId = 'c1';
    raw.lastAdapterCreator = () => ({});
    const join = vi.spyOn(v, 'join').mockRejectedValue(new Error('no route'));

    (v as unknown as { scheduleRejoin(): void }).scheduleRejoin();
    await vi.advanceTimersByTimeAsync(2_000); // attempt 1
    await vi.advanceTimersByTimeAsync(4_000); // attempt 2 (backed off past 2s)
    expect(join).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending rejoin on an explicit leave', async () => {
    vi.useFakeTimers();
    const v = new VoiceManager();
    const raw = v as unknown as Record<string, unknown>;
    raw.lastGuildId = 'g1';
    raw.lastChannelId = 'c1';
    raw.lastAdapterCreator = () => ({});
    const join = vi.spyOn(v, 'join').mockResolvedValue(true);

    (v as unknown as { scheduleRejoin(): void }).scheduleRejoin();
    v.leave();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(join).not.toHaveBeenCalled();
  });
});
