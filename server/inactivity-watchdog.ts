/**
 * Inactivity watchdog for background agents.
 *
 * A run is aborted when it has seen no model or tool event for `timeoutMs`.
 * Time the process itself was not running does not count: a sleeping machine
 * freezes timers, so the first tick after a wake can show hours of "idle" for
 * a run that was merely suspended. A tick that arrives far later than
 * scheduled means the event loop was frozen; the activity clock restarts from
 * the resume instead of counting that gap. A stream that hangs while the
 * process actually runs still trips the watchdog after `timeoutMs`.
 */

/** Default watchdog interval. */
export const WATCHDOG_TICK_MS = 30_000;

export interface InactivityWatchdogOptions {
  /** Abort the run after this much running time without activity. */
  timeoutMs: number;
  /** The run went quiet for `timeoutMs` of running time: abort it. Called once. */
  onStall: (idleMs: number) => void;
  /** The event loop was frozen (system sleep, debugger pause); clock restarted. */
  onSuspend?: (gapMs: number) => void;
  /** Test seams; production uses the defaults. */
  tickMs?: number;
  now?: () => number;
}

export interface InactivityWatchdog {
  /** Record model or tool activity. */
  touch(): void;
  /** Run one check; the internal timer calls this on its own. */
  check(): void;
  /** Stop watching. Safe to call more than once. */
  stop(): void;
}

export function createInactivityWatchdog(options: InactivityWatchdogOptions): InactivityWatchdog {
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? WATCHDOG_TICK_MS;
  // Three missed ticks is far beyond normal timer jitter, so the loop froze.
  const suspendGapMs = tickMs * 3;
  let lastActivity = now();
  let lastTick = lastActivity;
  let stalled = false;
  let stopped = false;

  const check = (): void => {
    if (stopped) return;
    const at = now();
    const sinceLastTick = at - lastTick;
    lastTick = at;
    if (sinceLastTick > suspendGapMs) {
      lastActivity = at;
      options.onSuspend?.(sinceLastTick);
      return;
    }
    if (stalled) return;
    const idleMs = at - lastActivity;
    if (idleMs <= options.timeoutMs) return;
    stalled = true;
    options.onStall(idleMs);
  };

  const timer = setInterval(check, tickMs);
  return {
    touch: () => {
      lastActivity = now();
    },
    check,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
