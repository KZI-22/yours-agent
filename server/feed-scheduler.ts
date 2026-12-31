/**
 * Slot scheduler for the feed agent.
 *
 * One pass at each configured local slot (default: every two hours from 08:00
 * to 22:00). The schedule is derived from the feed ledger rather than a stored
 * timer, so a restart keeps the plan and a missed slot runs on the first check
 * after startup, as long as the day's window is still open. Nothing is armed
 * when the feed is disabled or no model is configured.
 *
 * A pass is exclusive: a manual run refuses to start while one is running, and
 * the next slot waits for it instead of overlapping. Stop aborts the active
 * pass; nothing from a stopped run is retried automatically.
 *
 * Timers do not run while the machine sleeps, so a slot callback can fire on
 * the first maintenance wake hours after it was due. A pass started on that
 * wake edge runs against a half-ready machine (the network and the event loop
 * are not reliably usable during a short dark wake) and can stall. A callback
 * that arrives more than the settle window late therefore waits one settle
 * window before it checks again; if the machine sleeps again, the wait repeats
 * until a wake that lasts.
 */

import { backgroundStore } from "./background/store.js";
import type { Cancel } from "./background/runtime.js";
import { FEED_DIR, FEED_ENABLED, MEMORY_DIR } from "./env.js";
import { recordRun, loadLedger, type FeedBoard } from "./feed.js";
import { formatTimes, plannedRunAt } from "./feed-schedule.js";
import { runFeedPass, type FeedPassOptions, type FeedPassResult } from "./feed-agent.js";
import { createLogger, formatDuration } from "./log.js";
import type { Runtime } from "./runtime.js";

const log = createLogger("feed");

/** Startup delay so a restart does not race session loading and MCP connect. */
export const FEED_START_DELAY_MS = 60_000;
/** How long a timer that fired after system sleep waits before it retries. */
export const FEED_WAKE_SETTLE_MS = 60_000;

/**
 * Delay to re-arm when a timer callback arrived late, or null when it was on
 * time. A callback more than the settle window late cannot have run on
 * schedule, so the machine was asleep; waiting keeps a pass off the wake edge.
 */
export function wakeSettleDelayMs(expectedAt: number, firedAt: number): number | null {
  return firedAt - expectedAt > FEED_WAKE_SETTLE_MS ? FEED_WAKE_SETTLE_MS : null;
}

export interface FeedSchedulerOptions {
  getRuntime: () => Runtime | null;
  memoryRoot?: string;
  feedRoot?: string;
  /** A fresh chat request; only the default board uses it. */
  focusTopic?: string;
  runPass?: (options: FeedPassOptions) => Promise<FeedPassResult>;
  startDelayMs?: number;
}

export interface FeedRunState {
  running: boolean;
  lastSummary: string | null;
}

let activePass: Promise<FeedPassResult | null> | null = null;
let activeController: AbortController | null = null;
let lastSummary: string | null = null;
let scheduler: FeedSchedulerState | null = null;
/** Boards waiting for their one-off first pass behind a running pass. */
let pendingBoardRuns: Array<{ board: FeedBoard; options: FeedSchedulerOptions }> = [];

export function feedRunState(): FeedRunState {
  return { running: activePass !== null, lastSummary };
}

function summarize(result: FeedPassResult): string {
  const posts = result.posts.length;
  return (
    `${posts} post(s), ${result.boards} board(s)` +
    (result.errors.length ? `; errors: ${result.errors.join(" | ")}` : "")
  );
}

/** Start a pass in the background. Returns false when disabled, unconfigured, or already running. */
export function startFeedNow(options: FeedSchedulerOptions): boolean {
  if (!FEED_ENABLED || activePass) return false;
  const runtime = options.getRuntime();
  if (!runtime) return false;

  const controller = new AbortController();
  const runPass = options.runPass ?? runFeedPass;
  const feedRoot = options.feedRoot ?? FEED_DIR;
  const startedAt = Date.now();
  const checkpoint = async (error: string | null) => {
    try {
      await recordRun({ at: Date.now(), error }, feedRoot);
      if (scheduler) scheduler.retryAfter = undefined;
    } catch {
      // A missing checkpoint must not immediately resubmit an expensive pass.
      if (scheduler) scheduler.retryAfter = Date.now() + 5 * 60_000;
      log.warn("Could not save feed progress; delaying the next check.");
    }
  };
  const pass = runPass({
    runtime,
    memoryRoot: options.memoryRoot ?? MEMORY_DIR,
    feedRoot,
    signal: controller.signal,
  })
    .then(async (result) => {
      // A deliberate stop consumes the slot without recording a failure.
      const stopped = controller.signal.aborted;
      const error = stopped || result.errors.length === 0 ? null : result.errors.join(" | ");
      await checkpoint(error);
      lastSummary = summarize(result);
      const line =
        `pass finished in ${formatDuration(Date.now() - startedAt)}: ${lastSummary}` +
        (stopped ? " (stopped)" : "");
      if (error) log.warn(line);
      else log.info(line);
      return result;
    })
    .catch(async (caught) => {
      await checkpoint(controller.signal.aborted ? null : "Feed pass failed.");
      const message = caught instanceof Error ? caught.message : String(caught);
      lastSummary = `failed: ${message}`;
      log.error(`pass failed after ${formatDuration(Date.now() - startedAt)}: ${message}`);
      return null;
    })
    .finally(finishActivePass);

  activePass = pass;
  activeController = controller;
  log.info("pass started");
  return true;
}

/** Clear the active pass, then run a queued board or check the slots. */
function finishActivePass(): void {
  activePass = null;
  activeController = null;
  while (pendingBoardRuns.length) {
    const queued = pendingBoardRuns.shift()!;
    const runtime = queued.options.getRuntime();
    if (!runtime) continue;
    startBoardPass(queued.board, queued.options, runtime);
    return;
  }
  if (scheduler) void check(scheduler);
}

/**
 * Run one board immediately, without touching the global ledger: a freshly
 * created board gets its first pass right away and the regular slots continue
 * as planned. A request that arrives while another pass is running is queued
 * so two model runs never fetch the web at the same time.
 */
export function startBoardNow(board: FeedBoard, options: FeedSchedulerOptions): boolean {
  if (!FEED_ENABLED) return false;
  const runtime = options.getRuntime();
  if (!runtime) return false;
  if (activePass) {
    const queued = pendingBoardRuns.find((item) => item.board.id === board.id);
    if (queued) {
      // A newer request supersedes the queued focus but still runs once.
      queued.options = options;
    } else {
      pendingBoardRuns.push({ board, options });
    }
    log.info(`board "${board.name}" queued behind the running pass`);
    return true;
  }
  startBoardPass(board, options, runtime);
  return true;
}

/** One-board pass used for a board that was just created. */
function startBoardPass(board: FeedBoard, options: FeedSchedulerOptions, runtime: Runtime): void {
  const controller = new AbortController();
  const runPass = options.runPass ?? runFeedPass;
  const feedRoot = options.feedRoot ?? FEED_DIR;
  const startedAt = Date.now();
  const pass = runPass({
    runtime,
    memoryRoot: options.memoryRoot ?? MEMORY_DIR,
    feedRoot,
    focusTopic: options.focusTopic,
    signal: controller.signal,
    listBoards: async () => [board],
  })
    .then((result) => {
      lastSummary = `${board.name}: ${summarize(result)}`;
      const line =
        `board "${board.name}" first pass in ${formatDuration(Date.now() - startedAt)}: ` +
        summarize(result) +
        (controller.signal.aborted ? " (stopped)" : "");
      if (result.errors.length) log.warn(line);
      else log.info(line);
      return result;
    })
    .catch((caught) => {
      const message = caught instanceof Error ? caught.message : String(caught);
      lastSummary = `board "${board.name}" failed: ${message}`;
      log.error(
        `board "${board.name}" first pass failed after ${formatDuration(Date.now() - startedAt)}: ` +
          message,
      );
      return null;
    })
    .finally(finishActivePass);

  activePass = pass;
  activeController = controller;
  log.info(`board "${board.name}" first pass started`);
}

/** Abort the running pass and drop queued board runs. */
export function stopFeedNow(): boolean {
  if (!activeController) return false;
  log.info("stop requested");
  pendingBoardRuns.length = 0;
  activeController.abort();
  return true;
}

interface FeedSchedulerState {
  options: FeedSchedulerOptions;
  times: readonly number[];
  cancel?: Cancel;
  retryAfter?: number;
  stopped: boolean;
}

function clearTimer(state: FeedSchedulerState): void {
  state.cancel?.();
  state.cancel = undefined;
}

function arm(state: FeedSchedulerState, delayMs: number): void {
  clearTimer(state);
  const expectedAt = Date.now() + Math.max(0, delayMs);
  state.cancel = backgroundStore.runtime.at(expectedAt, () => {
    state.cancel = undefined;
    const firedAt = Date.now();
    const lateBy = firedAt - expectedAt;
    const settle = wakeSettleDelayMs(expectedAt, firedAt);
    if (settle !== null) {
      // The machine was asleep and just woke. Do not start a pass on the
      // wake-up edge; wait until it has stayed awake for a moment.
      log.info(
        `timer fired ${formatDuration(lateBy)} late (system slept); ` +
          `waiting ${formatDuration(settle)} for the system to settle`,
      );
      arm(state, settle);
      return;
    }
    if (lateBy > 5_000) log.info(`timer fired ${formatDuration(lateBy)} late`);
    void check(state);
  });
}

async function check(state: FeedSchedulerState): Promise<void> {
  if (state.stopped || activePass) return;
  if (state.retryAfter && state.retryAfter > Date.now()) return arm(state, state.retryAfter - Date.now());
  try {
    if (!state.options.getRuntime()) {
      // No model yet; retry later because the user may configure one.
      log.debug("no model: skipping pass, checking again in 5m");
      arm(state, 5 * 60_000);
      return;
    }
    const ledger = await loadLedger(state.options.feedRoot ?? FEED_DIR);
    if (state.stopped || activePass) return;
    const now = Date.now();
    const dueAt = plannedRunAt(now, ledger.lastRunAt, state.times);
    if (dueAt <= now) {
      if (!startFeedNow(state.options)) arm(state, 5 * 60_000);
      return;
    }
    log.info(
      `next check in ${formatDuration(dueAt - now)}` +
        (ledger.lastError ? ` (last error: ${ledger.lastError})` : ""),
    );
    arm(state, dueAt - now);
  } catch (caught) {
    log.warn(`schedule check failed: ${(caught as Error).message}`);
    if (!state.stopped) arm(state, 5 * 60_000);
  }
}

/**
 * Start the slot scheduler. The returned function stops the timer and aborts
 * an in-flight pass.
 */
export function startFeedScheduler(
  options: FeedSchedulerOptions & { times: readonly number[] },
): () => Promise<void> {
  if (!FEED_ENABLED) {
    log.info("disabled by YOURS_FEED");
    return async () => undefined;
  }
  const state: FeedSchedulerState = {
    options,
    times: options.times,
    stopped: false,
  };
  scheduler = state;
  arm(state, options.startDelayMs ?? FEED_START_DELAY_MS);
  log.info(`passes at ${formatTimes(options.times)} local`);
  return async () => {
    if (state.stopped) return;
    state.stopped = true;
    clearTimer(state);
    if (scheduler === state) scheduler = null;
    pendingBoardRuns.length = 0;
    activeController?.abort();
    await activePass;
  };
}
