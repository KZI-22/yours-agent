/**
 * Keeps timeline.md in step with the daily notes.
 *
 * An update runs after every consolidation pass and once shortly after
 * startup. It plans which lines are due (changed notes, missing days, lines
 * that aged into a coarser tier), runs the timeline writer in batches, oldest
 * first, and records the note versions each written line reflects. A failed
 * update leaves the ledger untouched for the unwritten lines, so the next run
 * repeats only those; a retry is armed one consolidation interval later.
 */

import fs from "node:fs";

import { CONSOLIDATION_ENABLED, CONSOLIDATION_INTERVAL_MS, MEMORY_DIR } from "./env.js";
import { formatLocalDate } from "./consolidation-format.js";
import { listDailyNoteDates, readDailyNote } from "./notes.js";
import { createLogger, formatDuration } from "./log.js";
import type { Runtime } from "./runtime.js";
import {
  archiveDays,
  hashNote,
  planTimeline,
  readMonthlyEntries,
  readTimelineEntries,
  readTimelineLedger,
  renderTimeline,
  timelinePath,
  writeTimelineLedger,
  type TimelineTarget,
} from "./timeline.js";
import {
  runTimelineAgent,
  targetChars,
  type TimelineAgentInput,
  type TimelineAgentResult,
} from "./timeline-agent.js";

const log = createLogger("timeline");

export const TIMELINE_START_DELAY_MS = 60_000;

export interface TimelineUpdateOptions {
  runtime: Runtime | null;
  root?: string;
  now?: number;
  signal?: AbortSignal;
  runAgent?: (input: TimelineAgentInput) => Promise<TimelineAgentResult>;
}

export interface TimelineUpdateResult {
  ran: boolean;
  written: string[];
  error: string | null;
}

/** Greedy batches under the input budget; one target is never split. */
export function planTimelineBatches(
  targets: readonly TimelineTarget[],
  notes: Record<string, string>,
  maxChars: number,
): TimelineTarget[][] {
  const batches: TimelineTarget[][] = [];
  let current: TimelineTarget[] = [];
  let size = 0;
  for (const target of targets) {
    const next = targetChars(target, notes);
    if (current.length > 0 && size + next > maxChars) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(target);
    size += next;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function runTimelineUpdate(options: TimelineUpdateOptions): Promise<TimelineUpdateResult> {
  const root = options.root ?? MEMORY_DIR;
  if (!options.runtime) return { ran: false, written: [], error: "No model configured." };
  const today = formatLocalDate(new Date(options.now ?? Date.now()));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";

  const notes: Record<string, string> = {};
  const noteHashes: Record<string, string> = {};
  for (const date of listDailyNoteDates(root)) {
    const content = readDailyNote(date, root);
    if (!content.trim()) continue;
    notes[date] = content;
    noteHashes[date] = hashNote(content);
  }
  const ledger = await readTimelineLedger(root);
  const entries = readTimelineEntries(root);
  const targets = planTimeline({
    today,
    noteHashes,
    recorded: ledger.notes,
    entries,
  });
  // Recover existing day lines before a roll-up can remove them. Only older
  // notes without a current day line require new text from the writer.
  const liveDays = new Set(targets.filter(target => target.kind === "day").map(target => target.period));
  const copies = new Map<string, string>();
  const backfill: TimelineTarget[] = [];
  const monthly = new Map<string, string>();
  for (const month of new Set(Object.keys(notes).map(date => date.slice(0, 7)))) {
    for (const [date, text] of readMonthlyEntries(month, root)) monthly.set(date, text);
  }
  for (const date of Object.keys(notes)) {
    if (liveDays.has(date)) continue;
    if (ledger.notes[date] === noteHashes[date]) {
      if (monthly.has(date)) continue;
      const line = entries.get(date);
      if (line) {
        copies.set(date, line);
        continue;
      }
    }
    // Only the global target may advance the shared hash for this date.
    backfill.push({ period: date, kind: "day", archiveOnly: true, existing: null, merge: [], notes: [date], dates: [] });
  }
  if (!options.signal?.aborted) await archiveDays(copies, root);
  targets.unshift(...backfill);
  if (targets.length === 0) return { ran: false, written: [], error: null };

  const runAgent = options.runAgent ?? runTimelineAgent;
  // Source text per batch, at about 1.5 characters per token; the timeline
  // itself (5,000 characters), the prompt and the output fit beside it.
  const budget = Math.floor(Math.min(48_000, Math.max(4_000, options.runtime.info.contextWindow - 24_000)) * 1.5);
  const batches = planTimelineBatches(targets, notes, budget);
  const written: string[] = [];
  let error: string | null = null;
  log.info(`start: ${targets.length} line(s) in ${batches.length} batch(es)`);

  for (const batch of batches) {
    if (options.signal?.aborted) {
      error = "aborted";
      break;
    }
    try {
      const result = await runAgent({
        runtime: options.runtime,
        root,
        today,
        timezone,
        timeline: renderTimeline(readTimelineEntries(root)),
        targets: batch,
        notes: Object.fromEntries(batch.flatMap((target) => target.notes.map((date) => [date, notes[date]]))),
        signal: options.signal,
      });
      const done = new Set(result.written);
      if (batch.some(target => !done.has(target.period))) throw new Error("Incomplete timeline batch.");
      for (const target of batch) {
        written.push(target.period);
        for (const date of target.dates) ledger.notes[date] = noteHashes[date];
      }
      await writeTimelineLedger(ledger, root);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      log.warn(`batch failed: ${error}`);
      break;
    }
  }

  if (!options.signal?.aborted) {
    ledger.lastRunAt = options.now ?? Date.now();
    ledger.lastError = error;
  }
  await writeTimelineLedger(ledger, root);
  log.info(`done: ${written.length}/${targets.length} line(s)${error ? `, error: ${error}` : ""}`);
  return { ran: true, written, error };
}

/* ------------------------------- scheduling ------------------------------- */

let active: Promise<void> | null = null;
let controller: AbortController | null = null;
/** Another update was requested while one was running. */
let rerun = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let getRuntime: (() => Runtime | null) | null = null;
let schedulerRoot = MEMORY_DIR;

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Start an update in the background unless one is running; a running one is followed by another. */
export function requestTimelineUpdate(): void {
  if (!getRuntime) return;
  if (active) {
    rerun = true;
    return;
  }
  clearRetry();
  const runtime = getRuntime();
  if (!runtime) return;
  controller = new AbortController();
  const signal = controller.signal;
  const startedAt = Date.now();
  active = runTimelineUpdate({ runtime, root: schedulerRoot, signal })
    .then((result) => {
      if (result.error && !signal.aborted) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          requestTimelineUpdate();
        }, CONSOLIDATION_INTERVAL_MS);
      }
    })
    .catch((caught) => {
      log.error(
        `update failed after ${formatDuration(Date.now() - startedAt)}: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    })
    .finally(() => {
      active = null;
      controller = null;
      if (rerun && !signal.aborted) {
        rerun = false;
        requestTimelineUpdate();
      }
    });
}

/**
 * Enable updates for this process. The timeline follows the daily notes, so it
 * is off when consolidation is off. The first check is delayed so startup work
 * does not compete with it.
 */
export function startTimelineScheduler(options: { getRuntime: () => Runtime | null; root?: string }): () => void {
  if (!CONSOLIDATION_ENABLED) return () => undefined;
  getRuntime = options.getRuntime;
  schedulerRoot = options.root ?? MEMORY_DIR;
  const startup = setTimeout(requestTimelineUpdate, TIMELINE_START_DELAY_MS);
  log.info(`updates after each consolidation pass; file ${timelinePath(schedulerRoot)}`);
  return () => {
    clearTimeout(startup);
    clearRetry();
    getRuntime = null;
    rerun = false;
    controller?.abort();
  };
}

/** Timeline file and last-run status, for the memory API. */
export async function getTimelineStatus(root = MEMORY_DIR) {
  const ledger = await readTimelineLedger(root);
  let content = "";
  try {
    content = fs.readFileSync(timelinePath(root), "utf8");
  } catch {
    content = "";
  }
  return {
    running: active !== null,
    lastRunAt: ledger.lastRunAt,
    lastError: ledger.lastError,
    chars: content.length,
    content,
  };
}
