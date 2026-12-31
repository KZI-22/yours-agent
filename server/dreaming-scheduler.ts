import { backgroundStore } from "./background/store.js";
import type { Cancel } from "./background/runtime.js";
import {
  DREAMING_ENABLED,
  DREAMING_IDLE_MS,
  DREAMING_TIME,
  MEMORY_DIR,
} from "./env.js";
import { readDreamLedger, writeDreamLedger, type DreamLedger } from "./dreaming-ledger.js";
import { runDreamPass } from "./dreaming.js";
import { createLogger } from "./log.js";
import type { Runtime } from "./runtime.js";
import { allSessions, type Session } from "./store.js";

const log = createLogger("dreaming");
const CHECK_MS = 15 * 60_000;
const RETRY_MS = 60 * 60_000;

/** Use calendar arithmetic, including on 23/25-hour days. */
function slot(at: number, minutes: number, delta = 0) {
  const day = new Date(at);
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate() + delta,
    Math.floor(minutes / 60),
    minutes % 60,
  ).getTime();
}

function afterWindow(start: number, now: number) {
  const end = new Date(start);
  end.setHours(end.getHours() + 6);
  return now >= end.getTime();
}

export function nextDreamSlot(now: number, minutes: number, first = false) {
  const today = slot(now, minutes);
  const last = today > now ? slot(now, minutes, -1) : today;
  if (first && !afterWindow(last, now)) return last;
  return today > now ? today : slot(now, minutes, 1);
}

interface Options {
  getRuntime: () => Runtime | null;
  isBusy: () => boolean;
  root?: string;
  listSessions?: () => Session[];
  enabled?: boolean;
  minutes?: number;
  idleMs?: number;
  now?: () => number;
  runPass?: typeof runDreamPass;
}

export async function startDreamScheduler(options: Options) {
  const {
    getRuntime,
    isBusy,
    root = MEMORY_DIR,
    listSessions = allSessions,
    enabled = DREAMING_ENABLED,
    minutes = DREAMING_TIME,
    idleMs = DREAMING_IDLE_MS,
    now = Date.now,
    runPass = runDreamPass,
  } = options;
  let ledger: DreamLedger;
  try {
    ledger = await readDreamLedger(root);
  } catch {
    log.warn("Cannot load dreaming progress; scheduler disabled to avoid replaying history. Check SQLite and the legacy ledger.");
    return {
      run: () => false,
      status: () => ({ enabled: false, running: false, available: false, lastRunAt: null, lastSuccessAt: null, lastResult: "failed", lastError: "Cannot load dreaming progress; check SQLite and the legacy ledger.", nextRunAt: null }),
      activity: () => undefined,
      stop: async () => undefined,
    };
  }
  const started = now();
  if (enabled && ledger.nextSlot === null) {
    ledger.nextSlot = nextDreamSlot(started, minutes, true);
    await writeDreamLedger(root, ledger);
  }
  let lastActivity = listSessions().reduce(
    (at, session) => Math.max(at, session.messages.at(-1)?.createdAt ?? 0),
    0,
  );
  let cancel: Cancel | undefined;
  let nextCheck: number | null = null;
  let active: Promise<void> | null = null;
  let stopped = false;
  let catchUp = ledger.nextSlot !== null && ledger.nextSlot < started;
  const controller = new AbortController();

  function arm(at: number) {
    cancel?.();
    if (!enabled || stopped || active) return;
    nextCheck = at;
    cancel = backgroundStore.runtime.at(Date.now() + Math.max(0, at - now()), () => {
      // A late timer indicates sleep. Wait out short maintenance wakes before catch-up.
      if (now() - at > 60_000 && now() >= ledger.nextSlot!) {
        catchUp = true;
        arm(now() + 60_000);
      } else check();
    });
  }

  function check() {
    if (stopped || active || !enabled) return;
    const at = now();
    const due = ledger.nextSlot!;
    if (due > at) return arm(due);
    if (!catchUp && afterWindow(due, at)) {
      ledger.nextSlot = nextDreamSlot(at, minutes);
      arm(ledger.nextSlot);
      return;
    }
    if (
      ledger.lastError &&
      ledger.lastRunAt &&
      ledger.lastRunAt + RETRY_MS > at
    ) {
      return arm(ledger.lastRunAt + RETRY_MS);
    }
    if (isBusy() || at - lastActivity < idleMs || !getRuntime())
      return arm(at + CHECK_MS);
    run(false);
  }

  async function execute(manual: boolean, runtime: Runtime) {
    const activity = lastActivity;
    try {
      const result = await runPass({
        runtime,
        root,
        listSessions,
        ledger,
        signal: controller.signal,
        shouldPause: () =>
          isBusy() ||
          lastActivity !== activity ||
          getRuntime() !== runtime ||
          (!manual && !catchUp && afterWindow(ledger.nextSlot!, now())),
      });
      if (stopped) return;
      ledger.lastResult = result;
      ledger.lastRunAt = now();
      ledger.lastError = null;
      if (result !== "paused") {
        ledger.lastSuccessAt = now();
        ledger.nextSlot = nextDreamSlot(now(), minutes);
        catchUp = false;
      } else if (manual) {
        ledger.nextSlot = Math.min(ledger.nextSlot!, now());
        catchUp = true;
      }
      log.info(`pass: ${result}`);
    } catch {
      if (stopped) return;
      // Provider or tool errors can contain entire messages or tool arguments.
      ledger.lastError =
        "Reflection failed. Check the model and guide, then retry.";
      ledger.lastResult = "failed";
      ledger.lastRunAt = now();
      log.warn(ledger.lastError);
    }
    await writeDreamLedger(root, ledger);
  }

  function run(manual = true) {
    const runtime = getRuntime();
    if (!enabled || stopped || active || isBusy() || !runtime)
      return false;
    cancel?.();
    nextCheck = null;
    active = execute(manual, runtime)
      .catch(() => {
        ledger.lastError = "Could not save reflection progress.";
        ledger.lastResult = "failed";
        ledger.lastRunAt = now();
        log.warn(ledger.lastError);
      })
      .finally(() => {
        active = null;
        if (ledger.lastResult === "paused") arm(now() + CHECK_MS);
        else check();
      });
    return true;
  }

  function status() {
    return {
      enabled,
      running: active !== null,
      available: enabled && getRuntime() !== null && !isBusy(),
      lastRunAt: ledger.lastRunAt,
      lastSuccessAt: ledger.lastSuccessAt,
      lastResult: ledger.lastResult,
      lastError: ledger.lastError,
      nextRunAt: nextCheck,
    };
  }

  if (enabled) {
    arm(Math.max(started + 30_000, ledger.nextSlot!));
    log.info(`next check at ${new Date(nextCheck!).toLocaleString()}`);
  }
  return {
    run: () => run(),
    status,
    activity: () => {
      lastActivity = now();
    },
    async stop() {
      stopped = true;
      cancel?.();
      controller.abort();
      await active;
    },
  };
}
