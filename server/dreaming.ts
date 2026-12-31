import fs from "node:fs";
import path from "node:path";
import {
  ALIGNMENT_MAX_CHARS,
  readAlignment,
  validateAlignment,
  writeAlignment,
} from "./alignment.js";
import { advanceLedger, buildPendingTurns } from "./consolidation.js";
import type { PendingTurn } from "./consolidation-format.js";
import { pruneLedgerSessions } from "./consolidation-ledger.js";
import { reflect } from "./dreaming-agent.js";
import { dreamHistory, type DreamRecord } from "./dreaming-history.js";
import { writeDreamLedger, type DreamLedger } from "./dreaming-ledger.js";
import { createLogger } from "./log.js";
import { readMemoryForPrompt } from "./memory.js";
import type { Runtime } from "./runtime.js";
import type { Session } from "./store.js";

const log = createLogger("dreaming");

/** The single-flight scheduler only logs committed batches, never private drafts. */
async function appendDreamLog(root: string, before: string, after: string, reasons: string[]) {
  const file = path.join(root, "dreaming-log.md");
  const changed = before !== after;
  const length = changed ? `${before.length} → ${after.length}` : String(after.length);
  const entry = [
    fs.existsSync(file) ? "" : "# Dreaming Log\n",
    `## ${new Date().toLocaleString("sv-SE")}`,
    "",
    `- 结果：${changed ? "更新" : "未更新"}`,
    `- 指南长度：${length} / ${ALIGNMENT_MAX_CHARS}`,
    ...reasons,
    "",
  ];
  await fs.promises.appendFile(file, entry.join("\n"), { mode: 0o600 });
}

interface Batch {
  turns: PendingTurn[];
  pages: DreamRecord[][];
}

/** Never clip what a user said. Only a single oversized turn needs multiple pages;
 * its pages share one commit so a failed final page cannot skip the rest. */
function* dreamBatches(
  turns: PendingTurn[],
  budget: number,
  history: ReturnType<typeof dreamHistory>,
): Generator<Batch> {
  let batch: Batch = { turns: [], pages: [[]] };
  let size = 0;
  for (const turn of turns) {
    const records: DreamRecord[] = [];
    for (const { message } of turn.messages) {
      const { message: text, ...base } = history.record(message);
      let start = 0;
      let part = 1;
      do {
        let end = Math.min(start + budget - 256, text.length);
        while (
          JSON.stringify({ ...base, message: text.slice(start, end) }).length +
            32 >
          budget
        ) {
          end = start + Math.floor((end - start) / 2);
        }
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        records.push({
          ...base,
          message: text.slice(start, end),
          part: part++,
        });
        start = end;
      } while (start < text.length);
    }
    if (batch.turns.length && size + JSON.stringify(records).length > budget) {
      yield batch;
      batch = { turns: [], pages: [[]] };
      size = 0;
    }
    batch.turns.push(turn);
    for (const record of records) {
      const length = JSON.stringify(record).length + 1;
      if (size + length > budget) {
        batch.pages.push([]);
        size = 0;
      }
      batch.pages.at(-1)!.push(record);
      size += length;
    }
    if (batch.pages.length > 1) {
      yield batch;
      batch = { turns: [], pages: [[]] };
      size = 0;
    }
  }
  if (batch.turns.length) yield batch;
}

export interface DreamPassOptions {
  runtime: Runtime;
  root: string;
  ledger: DreamLedger;
  listSessions: () => Session[];
  signal: AbortSignal;
  shouldPause: () => boolean;
  runAgent?: typeof reflect;
}

/** Only a successful durable batch may advance the live ledger. */
export async function runDreamPass(options: DreamPassOptions) {
  const { runtime, ledger, root, listSessions, signal, shouldPause } = options;
  signal.throwIfAborted();
  const sessions = listSessions();
  pruneLedgerSessions(ledger, new Set(sessions.map((s) => s.id)));
  const pending = buildPendingTurns(sessions, ledger);
  if (!pending.length) return "empty";
  const history = dreamHistory(sessions);
  const profiles = readMemoryForPrompt(root);
  // Reserve room for lookbacks, profiles and draft revisions in the same loop.
  const window = runtime.info.contextWindow;
  const budget = Math.max(3_000, Math.min(60_000, Math.floor(window / 2) - 8_000));
  let changed = false;
  for (const batch of dreamBatches(pending, budget, history)) {
    const seen = new Set<number>();
    const pause = () => shouldPause() || !history.current(seen, listSessions());
    const snapshot = readAlignment(root);
    let guide = snapshot.content;
    validateAlignment(guide);
    const reasons: string[] = [];
    for (const [index, records] of batch.pages.entries()) {
      signal.throwIfAborted();
      for (const record of records) seen.add(record.number);
      if (pause()) return "paused";
      const decision = await (options.runAgent ?? reflect)({
        runtime,
        profiles,
        guide,
        records,
        browse: (params) => history.browse(params, seen),
        shouldPause: pause,
        signal,
      });
      if (decision === null) return "paused";
      if ("content" in decision) {
        guide = decision.content;
      } else {
        const label = batch.pages.length === 1 ? "原因" : `第 ${index + 1} 页未更新原因`;
        const plain = decision.reason.replace(/[\\`*_\[\]~]/g, "\\$&");
        reasons.push(`- ${label}：${plain}`);
      }
    }
    signal.throwIfAborted();
    if (pause()) return "paused";
    await writeAlignment(guide, snapshot.revision, root);
    changed ||= guide !== snapshot.content;
    const draft = structuredClone(ledger);
    advanceLedger(draft, batch.turns, Date.now());
    await writeDreamLedger(root, draft);
    Object.assign(ledger, draft);
    try {
      await appendDreamLog(root, snapshot.content, guide, reasons);
    } catch {
      // A diagnostic failure must not replay a committed batch.
      log.warn("Could not append to dreaming-log.md after a successful reflection.");
    }
  }
  return changed ? "updated" : "unchanged";
}
