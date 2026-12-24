/**
 * Pool / DAVE tripwires — pure evaluation of `/health` counters into a list of
 * active problem strings. Used by `/health` (`tripwires.ok` for Uptime Kuma),
 * by a 30 s in-process self-check that logs `[tripwire]` to Docker logs, and by
 * the GitHub watchdog. Pure so alert thresholds are unit-testable.
 */
export interface TripwireInput {
  ffmpeg: {
    live: { active: number; queued: number; maxConcurrent: number; totalTimedOut?: number };
    transcode: { queued: number; maxConcurrent: number };
  };
  dave: {
    overflows: number;
    lastOverflowAt: number | null;
  };
  now?: number;
}

/** Pool is saturated or queueing; DAVE dropped audio within this window. */
export const DAVE_OVERFLOW_WARN_WINDOW_MS = 30 * 60_000;

export function evaluateTripwires(input: TripwireInput): string[] {
  const alerts: string[] = [];
  const live = input.ffmpeg.live;
  const max = live.maxConcurrent || 8;
  if (live.active >= max || live.queued > 0) {
    alerts.push(`live-audio pool saturated (${live.active}/${max} active, ${live.queued} queued)`);
  }
  if (input.ffmpeg.transcode.queued > 5) {
    alerts.push(`ffmpeg transcode queue backing up (${input.ffmpeg.transcode.queued} queued)`);
  }
  const now = input.now ?? Date.now();
  const lastOverflow = input.dave.lastOverflowAt ?? 0;
  if (lastOverflow > 0 && now - lastOverflow < DAVE_OVERFLOW_WARN_WINDOW_MS) {
    alerts.push('DAVE gate dropped audio within the last 30 minutes');
  }
  return alerts;
}
