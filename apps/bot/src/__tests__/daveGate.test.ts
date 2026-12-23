import { describe, expect, it } from 'vitest';
import {
  DAVE_BYTES_PER_MS,
  DAVE_HOLD_MAX_MS,
  DAVE_RECONNECT_COOLDOWN_MS,
  DaveOutputGate,
  daveGateVerdict,
  daveSendSafe,
  shouldReconnectDave,
} from '../daveGate.js';

const maxHoldBytes = DAVE_HOLD_MAX_MS * DAVE_BYTES_PER_MS;

describe('daveSendSafe (per-packet, last-step guard)', () => {
  it('allows packets when E2EE is not in play', () => {
    expect(daveSendSafe({ encryptionOn: false, session: null })).toBe(true);
  });

  it('allows packets only from a ready session or protocol 0', () => {
    expect(daveSendSafe({ encryptionOn: true, session: { ready: true, protocolVersion: 1 } })).toBe(true);
    expect(daveSendSafe({ encryptionOn: true, session: { ready: false, protocolVersion: 0 } })).toBe(true);
  });

  it('withholds packets when the session lost readiness mid-stream', () => {
    expect(daveSendSafe({ encryptionOn: true, session: { ready: false, protocolVersion: 1 } })).toBe(false);
  });

  it('withholds packets while a committed transition never executed', () => {
    // ready stays true on a missed execute, so readiness alone cannot catch the
    // stale-epoch desync — the bot keeps encrypting with the previous group key
    // while every listener has moved on, which reads as static.
    expect(
      daveSendSafe({ encryptionOn: true, session: { ready: true, protocolVersion: 1, staleTransition: true } }),
    ).toBe(false);
  });

  it('withholds packets when no session exists', () => {
    expect(daveSendSafe({ encryptionOn: true, session: null })).toBe(false);
  });
});

describe('daveGateVerdict', () => {
  it('opens immediately when E2EE is not in play', () => {
    expect(
      daveGateVerdict({
        encryptionOn: false,
        session: null,
        elapsedMs: 0,
        heldBytes: 0,
      }),
    ).toBe('open');
  });

  it('opens when the session is ready', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: { ready: true, protocolVersion: 1 },
        elapsedMs: 0,
        heldBytes: 0,
      }),
    ).toBe('open');
  });

  it('opens when the channel negotiated DAVE off (protocol 0)', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: { ready: false, protocolVersion: 0 },
        elapsedMs: 0,
        heldBytes: 0,
      }),
    ).toBe('open');
  });

  it('holds a not-ready session — plaintext would decode as static', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: { ready: false, protocolVersion: 1 },
        elapsedMs: 5_000,
        heldBytes: 0,
      }),
    ).toBe('hold');
  });

  it('holds a stale pending transition even though the session reports ready', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: { ready: true, protocolVersion: 1, staleTransition: true },
        elapsedMs: 0,
        heldBytes: 0,
      }),
    ).toBe('hold');
  });

  it('holds before the grace period when no session object exists yet', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: null,
        elapsedMs: 200,
        heldBytes: 0,
      }),
    ).toBe('hold');
  });

  it('holds while no session object ever appears', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: null,
        elapsedMs: 2_000,
        heldBytes: 0,
      }),
    ).toBe('hold');
  });

  it('overflows instead of buffering forever', () => {
    expect(
      daveGateVerdict({
        encryptionOn: true,
        session: { ready: false, protocolVersion: 1 },
        elapsedMs: 30_000,
        heldBytes: maxHoldBytes + 1,
      }),
    ).toBe('overflow');
  });
});

describe('DaveOutputGate', () => {
  const chunk = (n: number) => Buffer.alloc(3840, n);

  function makeGate(overrides: { ready?: boolean; protocolVersion?: number; maxHoldBytes?: number } = {}) {
    let clock = 0;
    let session: { ready: boolean; protocolVersion: number } | null =
      overrides.ready === undefined && overrides.protocolVersion === undefined
        ? null
        : { ready: overrides.ready ?? false, protocolVersion: overrides.protocolVersion ?? 1 };
    const opened: number[] = [];
    const overflows: number[] = [];
    const gate = new DaveOutputGate({
      encryptionOn: () => true,
      session: () => session,
      maxHoldBytes: overrides.maxHoldBytes,
      now: () => clock,
      onOpen: (ms) => opened.push(ms),
      onOverflow: (n) => overflows.push(n),
    });
    return {
      gate,
      opened,
      overflows,
      advance: (ms: number) => {
        clock += ms;
      },
      setSession: (next: { ready: boolean; protocolVersion: number } | null) => {
        session = next;
      },
    };
  }

  it('releases nothing while the session is not ready', () => {
    const { gate } = makeGate({ ready: false });
    expect(gate.push(chunk(1))).toEqual([]);
    expect(gate.push(chunk(2))).toEqual([]);
    expect(gate.holding).toBe(true);
    expect(gate.stats()).toMatchObject({ open: false, overflows: 0, heldBytes: 7680 });
  });

  it('drain() does not release a backlog that is still waiting', () => {
    const { gate } = makeGate({ ready: false });
    gate.push(chunk(1));
    gate.push(chunk(2));
    expect(gate.drain()).toEqual([]);
    expect(gate.stats().open).toBe(false);
  });

  it('releases the backlog ahead of the new chunk once ready', () => {
    const { gate, setSession } = makeGate({ ready: false });
    gate.push(chunk(1));
    gate.push(chunk(2));
    setSession({ ready: true, protocolVersion: 1 });
    const out = gate.push(chunk(3));
    expect(out.map((b) => b[0])).toEqual([1, 2, 3]);
    expect(gate.holding).toBe(false);
    expect(gate.stats().open).toBe(true);
  });

  it('drain() releases the backlog when the session becomes ready', () => {
    const { gate, setSession, advance } = makeGate({ ready: false });
    gate.push(chunk(7));
    advance(900);
    setSession({ ready: true, protocolVersion: 1 });
    const out = gate.drain();
    expect(out).toHaveLength(1);
    expect(out[0][0]).toBe(7);
    expect(gate.stats().waitedMs).toBe(900);
  });

  it('opens when the channel is not E2EE', () => {
    const { gate } = makeGate({ protocolVersion: 0 });
    expect(gate.push(chunk(9))).toHaveLength(1);
  });

  it('keeps holding when no session object ever appears', () => {
    const { gate, advance } = makeGate();
    expect(gate.push(chunk(1))).toEqual([]);
    advance(2_000);
    expect(gate.push(chunk(2))).toEqual([]);
    advance(60_000);
    expect(gate.push(chunk(3))).toEqual([]);
    expect(gate.stats().open).toBe(false);
  });

  it('drops rather than sends when a session never appears', () => {
    const { gate, advance, overflows } = makeGate({ maxHoldBytes: 1000 });
    expect(gate.push(chunk(1))).toEqual([]);
    advance(9_000);
    expect(gate.push(chunk(2))).toEqual([]);
    expect(overflows).toEqual([1]);
  });

  it('drops the backlog instead of growing without bound', () => {
    const { gate, overflows, advance } = makeGate({ ready: false, maxHoldBytes: 1000 });
    expect(gate.stats().lastOverflowAt).toBeNull();
    expect(gate.push(chunk(1))).toEqual([]);
    advance(50);
    expect(gate.push(chunk(2))).toEqual([]); // 3840 held > 1000 -> overflow
    expect(overflows).toEqual([1]);
    expect(gate.stats()).toMatchObject({ open: false, heldBytes: 0, overflows: 1, lastOverflowAt: 50 });
    expect(gate.holding).toBe(false);
  });

  describe('live (non-buffering) mode', () => {
    it('returns same-length silence while holding and never replays a backlog on open', () => {
      let clock = 0;
      let ready = false;
      const opened: number[] = [];
      const gate = new DaveOutputGate({
        live: true,
        encryptionOn: () => true,
        session: () => ({ ready, protocolVersion: 1 }),
        now: () => clock,
        onOpen: (ms) => opened.push(ms),
      });
      const real = Buffer.alloc(3840, 7);

      const s1 = gate.pushLive(real);
      expect(s1.length).toBe(real.length);
      expect(s1.every((b) => b === 0)).toBe(true); // silence, not music
      expect(gate.holding).toBe(true);
      expect(gate.stats().heldBytes).toBe(0); // nothing buffered

      clock += 1200;
      ready = true;
      const out = gate.pushLive(real);
      expect(out.equals(real)).toBe(true); // live chunk immediately
      expect(gate.pushLive(real).equals(real)).toBe(true); // no old audio dumped after it
      expect(gate.holding).toBe(false);
      expect(opened).toEqual([1200]);
    });

    it('fires overflow once per sustained hold so recovery can re-signal', () => {
      let clock = 0;
      const overflows: number[] = [];
      const gate = new DaveOutputGate({
        live: true,
        encryptionOn: () => true,
        session: () => ({ ready: false, protocolVersion: 1 }),
        now: () => clock,
        onOverflow: (n) => overflows.push(n),
      });
      gate.pushLive(chunk(1));
      clock += DAVE_HOLD_MAX_MS + 100;
      gate.drain();
      clock += 30_000;
      gate.pushLive(chunk(2));
      expect(overflows).toHaveLength(1); // once per hold, not every tick
    });
  });
});

describe('shouldReconnectDave', () => {
  it('reconnects once a stalled handshake has overflowed and the cooldown has passed', () => {
    expect(
      shouldReconnectDave({
        encryptionOn: true,
        connectionStatus: 'ready',
        lastReconnectAt: 0,
        now: 1_000_000,
      }),
    ).toBe(true);
  });

  it('never reconnects inside the cooldown, however many backlogs are dropped', () => {
    const now = 1_000_000;
    // Same instant as the previous reconnect, and again one millisecond short of
    // the cooldown: without this the gate would rejoin Discord in a loop.
    expect(shouldReconnectDave({ encryptionOn: true, connectionStatus: 'ready', lastReconnectAt: now, now })).toBe(
      false,
    );
    expect(
      shouldReconnectDave({
        encryptionOn: true,
        connectionStatus: 'ready',
        lastReconnectAt: now,
        now: now + DAVE_RECONNECT_COOLDOWN_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldReconnectDave({
        encryptionOn: true,
        connectionStatus: 'ready',
        lastReconnectAt: now,
        now: now + DAVE_RECONNECT_COOLDOWN_MS,
      }),
    ).toBe(true);
  });

  it('does nothing on a channel that is not E2EE or a dead connection', () => {
    expect(shouldReconnectDave({ encryptionOn: false, connectionStatus: 'ready', lastReconnectAt: 0, now: 1 })).toBe(
      false,
    );
    expect(shouldReconnectDave({ encryptionOn: true, connectionStatus: 'destroyed', lastReconnectAt: 0, now: 1 })).toBe(
      false,
    );
  });
});
