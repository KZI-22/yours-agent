/** Independent cursors, schedule and run status for nightly reflection. */
import { WorkerLedger } from "./background/worker-ledger.js";
import {
  emptyLedger,
  parseLedger,
  type ConsolidationLedger,
} from "./consolidation-ledger.js";

export interface DreamLedger extends ConsolidationLedger {
  nextSlot: number | null;
  lastSuccessAt: number | null;
  lastResult: "updated" | "unchanged" | "empty" | "paused" | "failed" | null;
}

export function emptyDreamLedger(): DreamLedger {
  return {
    ...emptyLedger(),
    nextSlot: null,
    lastSuccessAt: null,
    lastResult: null,
  };
}

function parseDreamLedger(raw: string): DreamLedger {
  const data = JSON.parse(raw) as DreamLedger;
  const cursors = parseLedger(data);
  if (
    ![data.nextSlot, data.lastSuccessAt].every(
      (n) => n === null || Number.isSafeInteger(n),
    ) ||
    ![null, "updated", "unchanged", "empty", "paused", "failed"].includes(data.lastResult)
  ) {
    throw new Error("Invalid dreaming ledger.");
  }
  // Older v1 ledgers also stored line hashes and candidates. Keep progress, not
  // the retired editing protocol; the SQLite import drops those extra fields.
  return {
    ...cursors,
    nextSlot: data.nextSlot,
    lastSuccessAt: data.lastSuccessAt,
    lastResult: data.lastResult,
  };
}

const progress = new WorkerLedger("dreaming", "dreaming.json", emptyDreamLedger, parseDreamLedger);

export function readDreamLedger(root: string) {
  return progress.read(root);
}

/** Only the single-flight scheduler writes this ledger. */
export async function writeDreamLedger(root: string, ledger: DreamLedger) {
  progress.write(root, ledger);
}
