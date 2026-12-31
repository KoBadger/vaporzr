/**
 * Process-wide registry of live Spotify resampler children.
 *
 * The go-librespot FIFO has exactly one reader, so at most one resampler can be
 * the real PCM consumer. Every other live one is a leftover (a guild switch, a
 * torn-down feed, an error path that dropped its reference) and it holds a slot
 * in the live-audio pool until it exits. On 2026-12-23 eight such leftovers
 * filled the pool and every new track died with "Process queue timeout", so a
 * new consumer now kills the rest instead of trusting each owner to clean up.
 */
import type { ChildProcess } from 'node:child_process';

const live = new Set<ChildProcess>();

/** Register a spawned resampler; it leaves the registry when the process exits. */
export function trackResampler(proc: ChildProcess): void {
  live.add(proc);
  proc.once('exit', () => live.delete(proc));
}

/** Detach a stdio pipe if the child has one (test fakes may not). */
function detachPipe(pipe: unknown): void {
  if (pipe && typeof (pipe as { destroy?: () => void }).destroy === 'function') {
    try {
      (pipe as { destroy: () => void }).destroy();
    } catch {
      /* already gone */
    }
  }
}

/** Kill every live resampler except `keep` (pass null to kill all). Returns how many were killed. */
export function killStaleResamplers(keep: ChildProcess | null): number {
  let killed = 0;
  for (const proc of live) {
    if (proc === keep) continue;
    // Detach the pipes BEFORE the kill signal: a dying ffmpeg flushes its
    // output buffer on SIGTERM, and anything still arriving on stdout would
    // be handed to whatever handler the old owner installed - heard as old
    // audio (or a byte-shifted partial frame) over the live mix stream.
    detachPipe(proc.stdin);
    detachPipe(proc.stdout);
    detachPipe(proc.stderr);
    try {
      proc.kill('SIGKILL');
      killed++;
    } catch {
      /* already gone */
    }
  }
  return killed;
}

/** How many resamplers are registered (diagnostics and tests). */
export function liveResamplerCount(): number {
  return live.size;
}
