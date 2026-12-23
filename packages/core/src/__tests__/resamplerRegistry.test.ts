import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { killStaleResamplers, liveResamplerCount, trackResampler } from '../resamplerRegistry.js';

function fakeProc() {
  const proc = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  proc.kill = vi.fn();
  return proc;
}

describe('resamplerRegistry', () => {
  it('kills every live resampler except the one taking over', () => {
    // Regression (2026-12-23): eight idle resamplers held every live-audio
    // slot, so each new track waited 15 s and died with "Process queue timeout".
    const a = fakeProc();
    const b = fakeProc();
    const keep = fakeProc();
    trackResampler(a as never);
    trackResampler(b as never);
    trackResampler(keep as never);
    expect(liveResamplerCount()).toBe(3);

    expect(killStaleResamplers(keep as never)).toBe(2);

    expect(a.kill).toHaveBeenCalled();
    expect(b.kill).toHaveBeenCalled();
    expect(keep.kill).not.toHaveBeenCalled();
    a.emit('exit', 0, null);
    b.emit('exit', 0, null);
    keep.emit('exit', 0, null);
    expect(liveResamplerCount()).toBe(0);
  });

  it('forgets a resampler once it exits', () => {
    const p = fakeProc();
    trackResampler(p as never);
    expect(liveResamplerCount()).toBe(1);
    p.emit('exit', 0, null);
    expect(liveResamplerCount()).toBe(0);
  });
});
