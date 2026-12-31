/**
 * Crash-safe bookkeeping for background consolidation.
 *
 * The ledger records how far each session's displayed transcript has been
 * distilled. Each batch commits its SQLite cursor separately so a failed call or a
 * crash replays at worst one batch; notes are written with merge semantics, so a
 * replay does not duplicate events.
 */

import { MEMORY_DIR } from "./env.js";
import { WorkerLedger } from "./background/worker-ledger.js";

export interface SessionConsolidationState {
  /** Message id the session has been consolidated through. */
  processedThrough: string;
  /** createdAt of that message; used when the id is gone after a regeneration. */
  processedAt: number;
  /** Cumulative number of messages processed, for diagnostics. */
  processedCount: number;
  updatedAt: number;
}

export interface ConsolidationLedger {
  version: 1;
  /** Last completed pass, success or failure. */
  lastRunAt: number | null;
  lastError: string | null;
  sessions: Record<string, SessionConsolidationState>;
}

export function emptyLedger(): ConsolidationLedger {
  return { version: 1, lastRunAt: null, lastError: null, sessions: {} };
}

function isState(value: unknown): value is SessionConsolidationState {
  if (!value || typeof value !== "object") return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.processedThrough === "string" &&
    typeof state.processedAt === "number" &&
    Number.isFinite(state.processedAt) &&
    typeof state.processedCount === "number" &&
    Number.isFinite(state.processedCount)
  );
}

/** Both memory workers must reject a damaged cursor rather than replay history. */
export function parseLedger(data: unknown): ConsolidationLedger {
  const saved = data as ConsolidationLedger;
  if (saved?.version !== 1 || !saved.sessions || typeof saved.sessions !== "object" || Array.isArray(saved.sessions) ||
      !(saved.lastRunAt === null || Number.isSafeInteger(saved.lastRunAt)) ||
      !(saved.lastError === null || typeof saved.lastError === "string")) throw new Error("Invalid memory ledger.");
  const ledger = emptyLedger();
  ledger.lastRunAt = saved.lastRunAt;
  ledger.lastError = saved.lastError;
  for (const [id, value] of Object.entries(saved.sessions)) {
    if (!id || id === "__proto__" || !isState(value)) throw new Error("Invalid memory cursor.");
    ledger.sessions[id] = {
      processedThrough: value.processedThrough,
      processedAt: value.processedAt,
      processedCount: value.processedCount,
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    };
  }
  return ledger;
}

const progress = new WorkerLedger("consolidation", "consolidation.json", emptyLedger, raw => parseLedger(JSON.parse(raw)));

export function readLedger(root = MEMORY_DIR): Promise<ConsolidationLedger> {
  return progress.read(root);
}

export async function writeLedger(ledger: ConsolidationLedger, root = MEMORY_DIR): Promise<void> {
  progress.write(root, ledger);
}

/** Drop state for sessions the store no longer knows about. */
export function pruneLedgerSessions(ledger: ConsolidationLedger, existing: ReadonlySet<string>): void {
  for (const id of Object.keys(ledger.sessions)) {
    if (!existing.has(id)) delete ledger.sessions[id];
  }
}

export function markLastRun(
  ledger: ConsolidationLedger,
  at: number,
  error: string | null,
): void {
  ledger.lastRunAt = at;
  ledger.lastError = error;
}

export function updateSessionState(
  ledger: ConsolidationLedger,
  sessionId: string,
  messageId: string,
  messageAt: number,
  processedMessages: number,
  now: number,
): void {
  const previous = ledger.sessions[sessionId];
  ledger.sessions[sessionId] = {
    processedThrough: messageId,
    processedAt: messageAt,
    processedCount: (previous?.processedCount ?? 0) + processedMessages,
    updatedAt: now,
  };
}
