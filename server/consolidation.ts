/**
 * Background memory consolidation.
 *
 * A constrained agent turns completed conversations into daily/YYYY-MM-DD.md
 * blocks (one append-only block per pass) and may update memory.md and
 * relationships.md. A pass is
 * event-driven: it runs as soon as one session has SESSION_TURN_THRESHOLD
 * unconsolidated turns, and otherwise one interval after the first
 * unconsolidated turn completed. With no new turns no timer is armed. Passes
 * run alongside an active generation, consolidate only completed turns, and
 * never wait for the UI to be idle.
 *
 * Daily notes live in MEMORY_DIR/daily. SQLite tracks per-session cursors
 * and last-run status separately from the human-readable content.
 *
 * The raw transcript remains in .data/sessions/session-<id>.jsonl; daily notes
 * reference session ids so a later retrieval tool can drill down without
 * duplicating the conversation in Markdown.
 */

import path from "node:path";
import { backgroundStore } from "./background/store.js";
import type { Cancel } from "./background/runtime.js";

import {
  CONSOLIDATION_ENABLED,
  CONSOLIDATION_INTERVAL_MS,
  MEMORY_DIR,
} from "./env.js";
import {
  allSessions,
  type ChatMessage,
  type Session,
} from "./store.js";
import { MEMORY_MAX_CHARS, readMemoryForPrompt } from "./memory.js";
import { DAILY_NOTE_MAX_CHARS, readDailyNote } from "./notes.js";
import {
  markLastRun,
  pruneLedgerSessions,
  readLedger,
  updateSessionState,
  writeLedger,
  type ConsolidationLedger,
  type SessionConsolidationState,
} from "./consolidation-ledger.js";
import {
  runConsolidationAgent,
  type ConsolidationAgentInput,
  type ConsolidationAgentResult,
} from "./consolidation-agent.js";
import {
  formatLocalDate,
  formatLocalDateTime,
  serializeTurn,
  type PendingTurn,
  type SessionBatchBlock,
} from "./consolidation-format.js";
import { createLogger, formatDuration } from "./log.js";
import type { Runtime } from "./runtime.js";

const log = createLogger("consolidation");

/** Maximum number of agent batches one pass may run; the rest waits for the next pass. */
export const MAX_BATCHES_PER_PASS = 12;
export const CONSOLIDATION_START_DELAY_MS = 30_000;

/**
 * A conservative transcript budget. The model also receives the existing daily
 * note, memory.md and relationships.md, the system prompt and tool schemas;
 * subtracting those caps keeps the whole request inside small context windows too.
 */
export function consolidationBatchChars(contextWindow: number): number {
  const inputTokens = Math.max(4_000, contextWindow - 32_000);
  const tokens = Math.min(inputTokens, 48_000);
  return Math.floor(tokens * 1.5);
}

/** Preserve real transcript positions for the reader, but skip standalone notifications. */
export function completedMessageEntries(session: Session): { message: ChatMessage; index: number }[] {
  let end = session.messages.length;
  while (end > 0) {
    const last = session.messages[end - 1];
    if (last.role === "assistant" && !last.eventReplyTo) break;
    end -= 1;
  }
  return session.messages.slice(0, end).flatMap((message, index) => message.eventReplyTo ? [] : [{ message, index }]);
}

/** Completed turns only: drop a trailing user message that has not been answered yet. */
export function completedMessages(session: Session): ChatMessage[] {
  return completedMessageEntries(session).map(({ message }) => message);
}

/**
 * First message not consolidated yet. Normally the recorded id is found
 * directly. If it disappeared (regeneration), resume after the last message at
 * or before the recorded timestamp, so the regenerated answer is processed
 * without replaying the whole session.
 */
export function pendingStartIndex(
  messages: readonly ChatMessage[],
  state?: SessionConsolidationState,
): number {
  if (!state) return 0;
  const found = messages.findIndex((message) => message.id === state.processedThrough);
  if (found !== -1) return found + 1;

  let start = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].createdAt <= state.processedAt) start = index + 1;
  }
  return start;
}

/**
 * Group the unprocessed portion of one session into turns. A turn starts with a
 * user message and keeps the following assistant messages; a turn that crosses
 * midnight stays with its start date.
 */
export function pendingTurnsForSession(
  session: Session,
  state?: SessionConsolidationState,
): PendingTurn[] {
  const entries = completedMessageEntries(session);
  const start = pendingStartIndex(entries.map(({ message }) => message), state);
  if (start >= entries.length) return [];

  const turns: PendingTurn[] = [];
  let current: PendingTurn | null = null;
  for (const { message, index } of entries.slice(start)) {
    if (message.role === "user" || !current) {
      if (current) turns.push(current);
      current = {
        sessionId: session.id,
        sessionTitle: session.title,
        date: formatLocalDate(new Date(message.createdAt)),
        startAt: message.createdAt,
        endAt: message.createdAt,
        messages: [{ message, index }],
      };
    } else {
      current.messages.push({ message, index });
      current.endAt = message.createdAt;
    }
  }
  if (current) turns.push(current);
  return turns;
}

export function buildPendingTurns(
  sessions: readonly Session[],
  ledger: ConsolidationLedger,
): PendingTurn[] {
  const turns = sessions.flatMap((session) =>
    pendingTurnsForSession(session, ledger.sessions[session.id]),
  );
  return turns.sort(
    (a, b) =>
      a.startAt - b.startAt ||
      a.sessionId.localeCompare(b.sessionId) ||
      (a.messages[0]?.index ?? 0) - (b.messages[0]?.index ?? 0),
  );
}

export function groupTurnsByDate(turns: readonly PendingTurn[]): Map<string, PendingTurn[]> {
  const byDate = new Map<string, PendingTurn[]>();
  for (const turn of turns) {
    const list = byDate.get(turn.date);
    if (list) list.push(turn);
    else byDate.set(turn.date, [turn]);
  }
  return byDate;
}

/** Greedy chunking under the transcript budget; a single turn is never split. */
export function planTurnChunks(turns: readonly PendingTurn[], maxChars: number): PendingTurn[][] {
  const chunks: PendingTurn[][] = [];
  let current: PendingTurn[] = [];
  let size = 0;

  for (const turn of turns) {
    const nextSize = serializeTurn(turn).length + 40;
    if (current.length > 0 && size + nextSize > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(turn);
    size += nextSize;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function buildSessionBlocks(chunk: readonly PendingTurn[]): SessionBatchBlock[] {
  const grouped = new Map<string, PendingTurn[]>();
  for (const turn of chunk) {
    const list = grouped.get(turn.sessionId);
    if (list) list.push(turn);
    else grouped.set(turn.sessionId, [turn]);
  }

  const blocks: SessionBatchBlock[] = [];
  for (const [sessionId, turns] of grouped) {
    blocks.push({
      sessionId,
      title: turns[0].sessionTitle,
      turns,
    });
  }

  return blocks.sort(
    (a, b) => (a.turns[0]?.startAt ?? 0) - (b.turns[0]?.startAt ?? 0),
  );
}

export function advanceLedger(ledger: ConsolidationLedger, turns: readonly PendingTurn[], now: number): void {
  const last = new Map<string, { id: string; at: number; count: number }>();
  for (const turn of turns) {
    const final = turn.messages.at(-1)?.message;
    if (!final) continue;
    const previous = last.get(turn.sessionId);
    last.set(turn.sessionId, {
      id: final.id,
      at: final.createdAt,
      count: (previous?.count ?? 0) + turn.messages.length,
    });
  }
  for (const [sessionId, value] of last) {
    updateSessionState(ledger, sessionId, value.id, value.at, value.count, now);
  }
}

export interface ConsolidationPassOptions {
  runtime: Runtime | null;
  root?: string;
  now?: number;
  signal?: AbortSignal;
  listSessions?: () => Session[];
  runAgent?: (input: ConsolidationAgentInput) => Promise<ConsolidationAgentResult>;
  maxBatches?: number;
}

export interface ConsolidationPassResult {
  /** A pass started and pending work was present. */
  ran: boolean;
  pendingTurns: number;
  batches: number;
  dates: string[];
  processedMessages: number;
  error: string | null;
}

/**
 * One consolidation pass. It is safe to call concurrently with chat turns:
 * only completed turns are selected, notes are separate files, and memory
 * writes are serialised by the memory tool's own queue.
 */
export async function runConsolidationPass(
  options: ConsolidationPassOptions,
): Promise<ConsolidationPassResult> {
  const root = options.root ?? MEMORY_DIR;
  const now = options.now ?? Date.now();
  if (options.signal?.aborted) {
    return { ran: false, pendingTurns: 0, batches: 0, dates: [], processedMessages: 0, error: "aborted" };
  }
  if (!options.runtime) {
    return {
      ran: false,
      pendingTurns: 0,
      batches: 0,
      dates: [],
      processedMessages: 0,
      error: "No model configured.",
    };
  }

  const ledger = await readLedger(root);
  const sessions = (options.listSessions ?? allSessions)();
  pruneLedgerSessions(ledger, new Set(sessions.map((session) => session.id)));
  const pending = buildPendingTurns(sessions, ledger);

  if (pending.length === 0) {
    markLastRun(ledger, now, null);
    await writeLedger(ledger, root);
    return { ran: false, pendingTurns: 0, batches: 0, dates: [], processedMessages: 0, error: null };
  }

  const runAgent = options.runAgent ?? runConsolidationAgent;
  const maxBatches = options.maxBatches ?? MAX_BATCHES_PER_PASS;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  const baseBudget = consolidationBatchChars(options.runtime.info.contextWindow);
  const transcriptBudget = Math.max(
    4_000,
    baseBudget - DAILY_NOTE_MAX_CHARS - MEMORY_MAX_CHARS * 2,
  );

  const byDate = groupTurnsByDate(pending);
  const dates = [...byDate.keys()].sort();
  const updatedDates: string[] = [];
  let batches = 0;
  let processedMessages = 0;
  let error: string | null = null;

  log.info(
    `start: ${pending.length} pending turn(s), ${dates.length} date(s), budget ${transcriptBudget} chars`,
  );

  outer: for (const date of dates) {
    const chunks = planTurnChunks(byDate.get(date) ?? [], transcriptBudget);
    for (let index = 0; index < chunks.length; index += 1) {
      if (batches >= maxBatches) break outer;
      if (options.signal?.aborted) {
        error = "aborted";
        break outer;
      }
      const chunk = chunks[index];
      const dailyNote = readDailyNote(date, root);
      const profiles = readMemoryForPrompt(root);
      const blocks = buildSessionBlocks(chunk);

      try {
        const result = await runAgent({
          runtime: options.runtime,
          root,
          date,
          timezone,
          now,
          batchIndex: index + 1,
          batchCount: chunks.length,
          dailyNote,
          memory: profiles.user,
          relationships: profiles.relationships,
          sessions: blocks,
          signal: options.signal,
        });

        // Persist the cursor after each batch, so a later failure replays only
        // the failed batch. Notes are merge-oriented, so a replay is safe.
        advanceLedger(ledger, chunk, now);
        await writeLedger(ledger, root);

        batches += 1;
        processedMessages += chunk.reduce((sum, turn) => sum + turn.messages.length, 0);
        if (result.wroteDailyNote && !updatedDates.includes(date)) updatedDates.push(date);
        log.info(
          `${date} batch ${index + 1}/${chunks.length}: ` +
            `${chunk.length} turn(s), ${result.wroteDailyNote ? "note updated" : "no note write"}` +
            (result.memoryCalls ? `, memory ${result.memoryCalls} call(s)` : ""),
        );
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        log.warn(`${date} batch ${index + 1}/${chunks.length} failed: ${error}`);
        break outer;
      }
    }
  }

  // A shutdown abort must not push the next run out by a full interval.
  if (!options.signal?.aborted) markLastRun(ledger, now, error);
  await writeLedger(ledger, root);

  log.info(
    `pass: ${batches} batch(es), ${processedMessages} message(s)` +
      (updatedDates.length ? `, updated ${updatedDates.join(", ")}` : "") +
      (error ? `, error: ${error}` : ""),
  );

  return {
    ran: true,
    pendingTurns: pending.length,
    batches,
    dates: updatedDates,
    processedMessages,
    error,
  };
}

/* ------------------------------- scheduling ------------------------------- */

/**
 * A session with this many unconsolidated turns is consolidated right away.
 * Counted per session: turns spread over several sessions wait for the timer.
 */
export const SESSION_TURN_THRESHOLD = 10;

export type ConsolidationTrigger = "turns" | "timer" | "retry";

export interface ConsolidationPlan {
  /** When the next pass should start; a time at or before now means immediately. */
  dueAt: number;
  reason: ConsolidationTrigger;
}

export interface ConsolidationPlanOptions {
  intervalMs: number;
  turnThreshold?: number;
  /** When the most recent pass failed, if it did. */
  failedAt?: number | null;
}

/**
 * When the next pass is due. It is derived from the transcript and the ledger
 * rather than a stored timer, so a restart keeps the same schedule:
 * - no unconsolidated turns: no pass;
 * - a session has `turnThreshold` unconsolidated turns: due when that turn
 *   completed, i.e. immediately;
 * - otherwise one interval after the earliest unconsolidated turn completed.
 *   Later turns, in any session, never push that deadline out.
 * After a failed pass nothing runs until one interval after the failure, so a
 * broken model is not retried after every chat turn.
 */
export function planNextConsolidation(
  sessions: readonly Session[],
  ledger: ConsolidationLedger,
  options: ConsolidationPlanOptions,
): ConsolidationPlan | null {
  const threshold = Math.max(1, options.turnThreshold ?? SESSION_TURN_THRESHOLD);
  let plan: ConsolidationPlan | null = null;
  for (const session of sessions) {
    const turns = pendingTurnsForSession(session, ledger.sessions[session.id]);
    if (turns.length === 0) continue;
    const timerAt = turns[0].endAt + options.intervalMs;
    if (!plan || timerAt < plan.dueAt) plan = { dueAt: timerAt, reason: "timer" };
    if (turns.length >= threshold) {
      const fullAt = turns[threshold - 1].endAt;
      if (fullAt < plan.dueAt) plan = { dueAt: fullAt, reason: "turns" };
    }
  }
  if (plan && options.failedAt != null) {
    const retryAt = options.failedAt + options.intervalMs;
    if (plan.dueAt < retryAt) plan = { dueAt: retryAt, reason: "retry" };
  }
  return plan;
}

function describeTrigger(reason: ConsolidationTrigger): string {
  if (reason === "turns") return `a session reached ${SESSION_TURN_THRESHOLD} turns`;
  if (reason === "retry") return "retry after a failed pass";
  return "interval since the first new turn";
}

export interface ConsolidationStatus {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRunAt: number | null;
  lastError: string | null;
  lastSummary: string | null;
  /** Planned start of the next pass; null when nothing is pending or a pass is running. */
  nextRunAt: number | null;
  nextRunReason: ConsolidationTrigger | null;
}

let activePass: Promise<ConsolidationPassResult | null> | null = null;
let activeController: AbortController | null = null;
let lastSummary: string | null = null;
/** When the last pass in this process failed; also covers failures the ledger could not record. */
let lastFailureAt: number | null = null;
let nextRun: ConsolidationPlan | null = null;
let scheduler: SchedulerState | null = null;

export interface StartConsolidationOptions {
  getRuntime: () => Runtime | null;
  root?: string;
  runPass?: (options: ConsolidationPassOptions) => Promise<ConsolidationPassResult>;
  listSessions?: () => Session[];
  now?: number;
  onPass?: (result: ConsolidationPassResult) => void;
}

function summarizeResult(result: ConsolidationPassResult): string {
  if (!result.ran) return result.error ?? "no new messages";
  return (
    `${result.batches} batch(es), ${result.processedMessages} message(s), ${result.dates.length} date(s)` +
    (result.error ? `; error: ${result.error}` : "")
  );
}

/** Start a pass in the background. Returns false when disabled, unconfigured, or already running. */
export function startConsolidationNow(options: StartConsolidationOptions): boolean {
  if (!CONSOLIDATION_ENABLED || activePass) return false;
  const runtime = options.getRuntime();
  if (!runtime) return false;

  const controller = new AbortController();
  const root = options.root ?? MEMORY_DIR;
  const runPass = options.runPass ?? runConsolidationPass;
  const startedAt = Date.now();
  const pass = runPass({
    runtime,
    root,
    now: options.now ?? Date.now(),
    signal: controller.signal,
    listSessions: options.listSessions,
  })
    .then((result) => {
      lastSummary = summarizeResult(result);
      options.onPass?.(result);
      if (!controller.signal.aborted) lastFailureAt = result.error ? Date.now() : null;
      return result;
    })
    .catch((caught) => {
      const message = caught instanceof Error ? caught.message : String(caught);
      lastSummary = `failed: ${message}`;
      if (!controller.signal.aborted) {
        lastFailureAt = Date.now();
        log.error(`pass failed after ${formatDuration(Date.now() - startedAt)}: ${message}`);
      }
      return null;
    })
    .finally(() => {
      activePass = null;
      activeController = null;
      // Re-plan from the updated ledger: turns that completed during the pass,
      // the rest after the batch limit, or a retry after a failure.
      if (scheduler) void checkSchedule(scheduler);
    });

  activePass = pass;
  activeController = controller;
  nextRun = null;
  return true;
}

export async function getConsolidationStatus(root = MEMORY_DIR): Promise<ConsolidationStatus> {
  const ledger = await readLedger(root);
  return {
    enabled: CONSOLIDATION_ENABLED,
    running: activePass !== null,
    intervalMs: CONSOLIDATION_INTERVAL_MS,
    lastRunAt: ledger.lastRunAt,
    lastError: ledger.lastError,
    lastSummary,
    nextRunAt: nextRun?.dueAt ?? null,
    nextRunReason: nextRun?.reason ?? null,
  };
}

export interface ConsolidationSchedulerOptions extends StartConsolidationOptions {
  intervalMs?: number;
  startDelayMs?: number;
}

interface SchedulerState {
  options: StartConsolidationOptions;
  root: string;
  intervalMs: number;
  cancel?: Cancel;
  stopped: boolean;
}

function clearScheduleTimer(state: SchedulerState): void {
  state.cancel?.();
  state.cancel = undefined;
}

function setScheduleTimer(state: SchedulerState, delayMs: number): void {
  clearScheduleTimer(state);
  state.cancel = backgroundStore.runtime.at(Date.now() + delayMs, () => {
    state.cancel = undefined;
    void checkSchedule(state);
  });
}

function failureTime(ledger: ConsolidationLedger): number | null {
  const recorded = ledger.lastError !== null ? ledger.lastRunAt : null;
  if (recorded === null) return lastFailureAt;
  return lastFailureAt === null ? recorded : Math.max(recorded, lastFailureAt);
}

/**
 * Re-plan the next pass: start it when due, otherwise sleep until it is due,
 * or stay idle without a timer when nothing is pending. Idempotent; it runs at
 * startup, after every chat turn, when the timer fires and after every pass.
 */
async function checkSchedule(state: SchedulerState): Promise<void> {
  if (state.stopped || activePass) return;
  try {
    const ledger = await readLedger(state.root);
    // A pass may have started, or the scheduler stopped, while reading.
    if (state.stopped || activePass) return;
    const previous = nextRun;
    nextRun = null;
    clearScheduleTimer(state);
    if (!state.options.getRuntime()) return;

    const plan = planNextConsolidation((state.options.listSessions ?? allSessions)(), ledger, {
      intervalMs: state.intervalMs,
      failedAt: failureTime(ledger),
    });
    if (!plan) return;
    const now = Date.now();
    if (plan.dueAt <= now) {
      log.info(`due: ${describeTrigger(plan.reason)}`);
      startConsolidationNow(state.options);
      return;
    }
    nextRun = plan;
    if (previous?.dueAt !== plan.dueAt) {
      log.info(
        `next pass at ${formatLocalDateTime(plan.dueAt)} (${describeTrigger(plan.reason)})`,
      );
    }
    setScheduleTimer(state, plan.dueAt - now);
  } catch (caught) {
    log.warn(
      `schedule check failed: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
    // Check again later instead of going silent until the next chat turn.
    if (!state.stopped) setScheduleTimer(state, state.intervalMs);
  }
}

/**
 * Call after a chat turn is stored. The first new turn arms the timer; a
 * session's tenth unconsolidated turn starts a pass immediately.
 */
export function notifyConsolidationActivity(): Promise<void> {
  return scheduler ? checkSchedule(scheduler) : Promise.resolve();
}

/**
 * In-process, event-driven scheduler. Nothing is armed while no turn is
 * pending; the deadline is re-derived from the transcript on every check, so a
 * restart that missed a deadline catches up on the first check. The returned
 * function stops the timer and aborts an in-flight run.
 */
export function startConsolidationScheduler(
  options: ConsolidationSchedulerOptions,
): () => Promise<void> {
  if (!CONSOLIDATION_ENABLED) {
    log.info("disabled by YOURS_CONSOLIDATION");
    return async () => undefined;
  }

  const state: SchedulerState = {
    options,
    root: options.root ?? MEMORY_DIR,
    intervalMs: options.intervalMs ?? CONSOLIDATION_INTERVAL_MS,
    stopped: false,
  };
  scheduler = state;
  // The first check is delayed so startup work does not compete with a backfill.
  setScheduleTimer(state, options.startDelayMs ?? CONSOLIDATION_START_DELAY_MS);

  log.info(
    `${Math.round(state.intervalMs / 60_000)} min after the first new turn, ` +
      `or at ${SESSION_TURN_THRESHOLD} turns in one session; notes in ${path.join(state.root, "daily")}`,
  );

  return async () => {
    if (state.stopped) return;
    state.stopped = true;
    clearScheduleTimer(state);
    if (scheduler === state) {
      scheduler = null;
      nextRun = null;
    }
    activeController?.abort();
    await activePass;
  };
}
