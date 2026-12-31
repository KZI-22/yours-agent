/**
 * One-off backfill: add message index ranges to existing daily-note Sessions
 * lines. New blocks already include `消息 #start–#end`; older notes only have
 * the time range and message count. This script matches each old line to the
 * session's stored messages by local date, clock range and message count.
 *
 * Usage:
 *   npx tsx scripts/backfill-daily-note-ranges.ts            # dry run
 *   npx tsx scripts/backfill-daily-note-ranges.ts --write    # write changes
 */

import "../server/env.js";
import fs from "node:fs/promises";

import { MEMORY_DIR } from "../server/env.js";
import { DAILY_NOTE_MAX_CHARS, dailyNotePath, listDailyNoteDates } from "../server/notes.js";
import { atomicWriteFile } from "../server/file-writes.js";
import { formatLocalDate } from "../server/consolidation-format.js";
import { getSession, loadSessions } from "../server/store.js";

const WRITE = process.argv.includes("--write");

const SESSION_LINE =
  /^- (`s\d+`) · ([0-9a-fA-F-]+) — (.*)（(\d{2}):(\d{2})–(\d{2}):(\d{2})，(\d+) 条(?:，消息 #(\d+)(?:–#(\d+))?)?）$/;

interface Item {
  index: number;
  createdAt: number;
  date: string;
  clock: string;
}

interface FileResult {
  date: string;
  path: string;
  changed: boolean;
  linesChanged: number;
  unresolved: string[];
  overflow: boolean;
}

function clockOf(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function itemsFor(session: { messages: Array<{ createdAt: number; eventReplyTo?: string }> }): Item[] {
  return session.messages.flatMap((message, index) =>
    message.eventReplyTo
      ? []
      : [{
          index,
          createdAt: message.createdAt,
          date: formatLocalDate(new Date(message.createdAt)),
          clock: clockOf(message.createdAt),
        }],
  );
}

function findWindow(
  items: readonly Item[],
  date: string,
  startClock: string,
  endClock: string,
  count: number,
  minIndex: number,
): { start: number; end: number } | null {
  if (count <= 0) return null;
  for (let position = 0; position + count <= items.length; position += 1) {
    const first = items[position];
    const last = items[position + count - 1];
    if (first.date !== date) continue;
    if (first.clock !== startClock || last.clock !== endClock) continue;
    if (first.index <= minIndex) continue;
    // Minute-resolution clocks can make adjacent windows look identical. Blocks
    // for a session are appended in message order, so the earliest unclaimed
    // window is the one this block consolidated.
    return { start: first.index, end: last.index };
  }
  return null;
}

async function backfillDate(date: string): Promise<FileResult> {
  const file = dailyNotePath(date, MEMORY_DIR);
  const content = await fs.readFile(file, "utf8");
  const lines = content.split("\n");
  const lastEndBySession = new Map<string, number>();
  const unresolved: string[] = [];
  let changed = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const match = SESSION_LINE.exec(lines[lineIndex]);
    if (!match) continue;
    const [, alias, sessionId, title, startHour, startMinute, endHour, endMinute, countText, rangeStart, rangeEnd] = match;
    const count = Number(countText);
    const lastEnd = lastEndBySession.get(sessionId) ?? -1;

    if (rangeStart !== undefined) {
      const end = rangeEnd === undefined ? Number(rangeStart) : Number(rangeEnd);
      lastEndBySession.set(sessionId, Math.max(lastEnd, end));
      continue;
    }

    const session = getSession(sessionId);
    if (!session) {
      unresolved.push(`${alias} · ${sessionId}: session not found`);
      continue;
    }
    const window = findWindow(
      itemsFor(session),
      date,
      `${startHour}:${startMinute}`,
      `${endHour}:${endMinute}`,
      count,
      lastEnd,
    );
    if (!window) {
      unresolved.push(`${alias} · ${sessionId}: no unique message window (${startHour}:${startMinute}–${endHour}:${endMinute}, ${count} 条)`);
      continue;
    }

    const range = window.start === window.end ? `#${window.start}` : `#${window.start}–#${window.end}`;
    lines[lineIndex] =
      `- ${alias} · ${sessionId} — ${title}（${startHour}:${startMinute}–${endHour}:${endMinute}，${count} 条，消息 ${range}）`;
    lastEndBySession.set(sessionId, window.end);
    changed += 1;
  }

  const next = lines.join("\n");
  const overflow = next.length > DAILY_NOTE_MAX_CHARS;
  if (WRITE && changed > 0 && !overflow) {
    await atomicWriteFile(file, next);
  }
  return {
    date,
    path: file,
    changed: changed > 0,
    linesChanged: changed,
    unresolved,
    overflow,
  };
}

async function main(): Promise<void> {
  await loadSessions();
  const dates = listDailyNoteDates(MEMORY_DIR);
  const results: FileResult[] = [];
  for (const date of dates) {
    results.push(await backfillDate(date));
  }

  let totalChanged = 0;
  let totalUnresolved = 0;
  for (const result of results) {
    totalChanged += result.linesChanged;
    totalUnresolved += result.unresolved.length;
    if (!result.changed && result.unresolved.length === 0 && !result.overflow) continue;
    const flags = [
      result.changed ? `${result.linesChanged} line(s) ${WRITE ? "updated" : "would update"}` : "",
      result.overflow ? "SKIPPED: would exceed note cap" : "",
    ].filter(Boolean).join(", ");
    console.log(`${result.date}: ${flags || "no change"}`);
    for (const message of result.unresolved) console.log(`  unresolved: ${message}`);
  }
  console.log(
    `${WRITE ? "Wrote" : "Dry run"}: ${totalChanged} line(s) across ${results.length} note(s), ${totalUnresolved} unresolved.` +
      (WRITE ? "" : " Re-run with --write to apply."),
  );
}

await main();
