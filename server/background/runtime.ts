import { createLogger } from "../log.js";

const log = createLogger("background");
const RECONCILE_MS = 60_000;
const MAX_DELAY_MS = 2_147_483_647;

export type Queue = "cron" | "detectors" | "runs" | "reviews" | "delivery" | "delegates";
export type Cancel = () => void;
export type StopConsumer = () => Promise<void>;

interface Consumer {
  /** Recheck eligibility at dispatch; timers and notifications are only hints. */
  run: () => Promise<void>;
  /** Earliest eligible deadline after one pass. Infinity means blocked/empty. */
  next: () => number;
  now: () => number;
}

/** One timer per instance. Independent consumers may run concurrently but
 * never overlap themselves. Work lives in SQLite, not in this wake-up table. */
export class BackgroundRuntime {
  private alarms = new Map<Cancel, { at: number; fire: () => void }>();
  private timer?: ReturnType<typeof setTimeout>;
  private armedAt?: number;
  private listeners = new Map<Queue, () => void>();

  at(at: number, fire: () => void): Cancel {
    const cancel = () => { if (this.alarms.delete(cancel)) this.arm(); };
    this.alarms.set(cancel, { at, fire });
    this.arm();
    return cancel;
  }

  private arm() {
    let earliest = Infinity;
    for (const alarm of this.alarms.values()) earliest = Math.min(earliest, alarm.at);
    if (this.armedAt === earliest) return;
    clearTimeout(this.timer);
    this.armedAt = earliest;
    if (!Number.isFinite(earliest)) return;
    this.timer = setTimeout(() => {
      this.armedAt = undefined;
      const now = Date.now();
      // Snapshot so an immediate re-arm yields to chat and other consumers.
      for (const [cancel, alarm] of [...this.alarms]) {
        if (alarm.at > now || !this.alarms.delete(cancel)) continue;
        try { alarm.fire(); }
        catch { log.warn("A background alarm failed."); }
      }
      this.arm();
    }, Math.min(MAX_DELAY_MS, Math.max(0, earliest - Date.now())));
    this.timer.unref();
  }

  notify(...queues: Queue[]) {
    for (const queue of queues) this.listeners.get(queue)?.();
  }

  consume(name: Queue, consumer: Consumer): StopConsumer {
    if (this.listeners.has(name)) throw new Error(`Duplicate background consumer: ${name}`);
    let cancel: Cancel | undefined;
    let active: Promise<void> | undefined;
    let stopped = false;
    let immediate = false;
    let busy = false;

    const schedule = (delay: number) => {
      cancel?.();
      immediate = delay <= 0;
      cancel = this.at(Date.now() + Math.max(0, delay), start);
    };
    const cycle = async () => {
      let delay = RECONCILE_MS;
      try {
        await consumer.run();
        // Always re-read committed state, including mutations made while busy.
        if (!stopped) delay = Math.min(delay, consumer.next() - consumer.now());
      } catch {
        // A broken query/commit must never cause an immediate retry loop.
        log.warn(`Could not process ${name}; will recheck in one minute.`);
      } finally {
        busy = false;
        if (!stopped) schedule(delay);
      }
    };
    function start() {
      immediate = false;
      if (stopped || busy) return;
      busy = true;
      active = cycle();
    }
    this.listeners.set(name, () => {
      if (!busy && !immediate) schedule(0);
    });
    start();
    return async () => {
      if (!stopped) {
        stopped = true;
        this.listeners.delete(name);
        cancel?.();
      }
      await active;
    };
  }
}
