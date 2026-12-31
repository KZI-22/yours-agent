/**
 * Daily notes: one Markdown file per local calendar date under
 * MEMORY_DIR/daily/YYYY-MM-DD.md.
 *
 * The chat prompt never injects these files. The background memory curator
 * appends one block per consolidation batch: "What happened" bullets written by
 * the model, plus a Sessions list the tool renders from the batch (alias, id,
 * title, time range, message count, message index range). Blocks are
 * append-only, so a later pass can never drop an earlier one, and the raw
 * transcript stays reachable through .data/sessions/session-<id>.jsonl.
 *
 * Appends are serialised per directory and atomic, and the file is capped so a
 * single day cannot grow without bound.
 */

import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { secretLines } from "./memory.js";
import { sensitiveLines } from "./sensitive.js";

export const DAILY_NOTE_MAX_CHARS = 10_000;
/** Soft target for the bullets of one block; keeps the note cheap to re-inject. */
export const DAILY_BLOCK_TARGET_CHARS = 600;
/** Hard cap for one block's bullets; a larger append is rejected. */
export const DAILY_BLOCK_MAX_CHARS = 2_000;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PASS_HEADING = /^## Pass \d+ · /gm;
const ALIAS_REFERENCE = /\((s\d+(?:\s*,\s*s\d+)*)\)/g;

export interface DailyNoteSnapshot {
  date: string;
  path: string;
  content: string;
  chars: number;
  limit: number;
  updatedAt: number;
}

/** One session as it appears in a block's Sessions list. */
export interface DailyBlockSession {
  /** Block-local alias shown to the model, e.g. "s1". */
  alias: string;
  /** Full session id, so the transcript stays reachable from the note. */
  id: string;
  title: string;
  /** First and last message this block covers for that session. */
  startAt: number;
  endAt: number;
  messages: number;
  /** First and last zero-based index in the session's displayed message array. */
  startIndex: number;
  endIndex: number;
}

export interface DailyBlock {
  /** When the batch ran, rendered as HH:MM in the block header. */
  at: number;
  /** Bullets from the model, citing session aliases in parentheses. */
  whatHappened: string;
  sessions: readonly DailyBlockSession[];
}

export function dailyNotesDir(root = MEMORY_DIR): string {
  return path.join(root, "daily");
}

export function assertLocalDate(date: string): void {
  if (!DATE_PATTERN.test(date)) {
    throw new Error(`Invalid date "${date}"; expected YYYY-MM-DD.`);
  }
  const [year, month, day] = date.split("-").map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid date "${date}"; that calendar day does not exist.`);
  }
}

export function dailyNotePath(date: string, root = MEMORY_DIR): string {
  assertLocalDate(date);
  return path.join(dailyNotesDir(root), `${date}.md`);
}

/** Current file contents, or an empty string when the note has not been written yet. */
export function readDailyNote(date: string, root = MEMORY_DIR): string {
  try {
    return fs.readFileSync(dailyNotePath(date, root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function readDailyNoteSnapshot(date: string, root = MEMORY_DIR): DailyNoteSnapshot {
  const file = dailyNotePath(date, root);
  try {
    const content = fs.readFileSync(file, "utf8");
    return {
      date,
      path: file,
      content,
      chars: content.length,
      limit: DAILY_NOTE_MAX_CHARS,
      updatedAt: fs.statSync(file).mtimeMs,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      date,
      path: file,
      content: "",
      chars: 0,
      limit: DAILY_NOTE_MAX_CHARS,
      updatedAt: 0,
    };
  }
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Number of blocks already in a note, i.e. the index of the next one minus one. */
export function countDailyBlocks(existing: string): number {
  return (existing.match(PASS_HEADING) ?? []).length;
}

/** One block: header, the model's bullets, then the Sessions list the tool owns. */
export function renderDailyBlock(index: number, block: DailyBlock): string {
  const lines = [
    `## Pass ${index} · ${formatClock(block.at)}`,
    "### What happened",
    block.whatHappened.trim(),
    "### Sessions",
  ];
  for (const session of block.sessions) {
    const range = session.startIndex === session.endIndex
      ? `#${session.startIndex}`
      : `#${session.startIndex}–#${session.endIndex}`;
    lines.push(
      `- \`${session.alias}\` · ${session.id} — ${session.title}` +
        `（${formatClock(session.startAt)}–${formatClock(session.endAt)}，${session.messages} 条，消息 ${range}）`,
    );
  }
  return lines.join("\n");
}

/** Guard against a hallucinated alias: every `(s1)` citation must name a session in this block. */
function assertKnownAliases(body: string, sessions: readonly DailyBlockSession[]): void {
  const known = new Set(sessions.map((session) => session.alias));
  for (const match of body.matchAll(ALIAS_REFERENCE)) {
    for (const alias of match[1].split(/\s*,\s*/)) {
      if (known.has(alias)) continue;
      throw new Error(
        `Unknown session alias "${alias}" in what_happened. Use one of: ${
          [...known].join(", ") || "(none)"
        }. Aliases are the ones listed for this batch.`,
      );
    }
  }
}

/** Validate the model's bullets. Returns the normalised body. */
function blockBody(content: string): string {
  const normalized = `${content ?? ""}`.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    throw new Error("what_happened is empty. Make no call when there is nothing worth recording.");
  }
  if (normalized.includes("\0")) {
    throw new Error("Daily note content must not contain binary characters.");
  }

  const secrets = secretLines(normalized);
  if (secrets.length > 0) {
    const label = secrets.length > 1 ? `lines ${secrets.join(", ")}` : `line ${secrets[0]}`;
    const verb = secrets.length > 1 ? "look" : "looks";
    throw new Error(
      `Daily note ${label} ${verb} like a credential. Nothing was written; remove or redact ${
        secrets.length > 1 ? "them" : "it"
      } and retry.`,
    );
  }

  const personal = sensitiveLines(normalized);
  if (personal.length > 0) {
    const label = personal.length > 1 ? `lines ${personal.join(", ")}` : `line ${personal[0]}`;
    const verb = personal.length > 1 ? "look" : "looks";
    throw new Error(
      `Daily note ${label} ${verb} like personal identifiers (phone, ID card, student ID or email). Nothing was written; summarize the fact without the identifier or leave it out, then retry.`,
    );
  }

  if (normalized.length > DAILY_BLOCK_MAX_CHARS) {
    throw new Error(
      `what_happened is ${normalized.length.toLocaleString("en-US")} characters, over the ${DAILY_BLOCK_MAX_CHARS.toLocaleString("en-US")}-character block limit. Nothing was written; keep the most useful bullets and retry.`,
    );
  }
  return normalized;
}

function mergeNote(date: string, existing: string, blockText: string): string {
  const title = `# ${date}`;
  const previous = existing.replace(/\r\n?/g, "\n").trimEnd();
  if (!previous) return `${title}\n\n${blockText}\n`;
  const base = /^#\s/.test(previous) ? previous : `${title}\n\n${previous}`;
  return `${base}\n\n${blockText}\n`;
}

export interface AppendDailyNoteOptions {
  root?: string;
}

/**
 * Append one block to a daily note. Earlier blocks are never rewritten; a
 * block that would push the file over the cap is rejected with the remaining
 * budget so the model can shorten its own bullets.
 */
export function appendDailyNoteBlock(
  date: string,
  block: DailyBlock,
  options: AppendDailyNoteOptions = {},
): Promise<DailyNoteSnapshot> {
  const root = options.root ?? MEMORY_DIR;

  return enqueueFileTask(dailyNotesDir(root), async () => {
    const file = dailyNotePath(date, root);
    if (typeof block.whatHappened !== "string") {
      throw new Error("what_happened must be text.");
    }
    const body = blockBody(block.whatHappened);
    for (const session of block.sessions) {
      if (!/^s\d+$/.test(session.alias)) {
        throw new Error(`Invalid session alias "${session.alias}"; expected the form s1.`);
      }
      if (!session.id) throw new Error(`Session "${session.alias}" has no id.`);
    }
    assertKnownAliases(body, block.sessions);

    let existing = "";
    try {
      existing = await fs.promises.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const text = renderDailyBlock(countDailyBlocks(existing) + 1, {
      ...block,
      whatHappened: body,
    });
    const merged = mergeNote(date, existing, text);
    if (merged.length > DAILY_NOTE_MAX_CHARS) {
      const allowed = DAILY_NOTE_MAX_CHARS - text.length;
      throw new Error(
        allowed > 0
          ? `daily/${date}.md would be ${merged.length.toLocaleString("en-US")} characters, over the ${DAILY_NOTE_MAX_CHARS.toLocaleString("en-US")} limit. Nothing was written and earlier blocks cannot change; shorten these bullets to at most ${allowed.toLocaleString("en-US")} characters and call append_daily_note again.`
          : `daily/${date}.md is full (${existing.length.toLocaleString("en-US")}/${DAILY_NOTE_MAX_CHARS.toLocaleString("en-US")} characters) and earlier blocks cannot change. Nothing was written; keep the fact out of the note and record it in memory.md only if it is durable.`,
      );
    }

    await atomicWriteFile(file, merged);
    return readDailyNoteSnapshot(date, root);
  });
}

/** Dates that already have a note, oldest first. */
export function listDailyNoteDates(root = MEMORY_DIR): string[] {
  try {
    return fs
      .readdirSync(dailyNotesDir(root))
      .flatMap((name) => {
        const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name);
        return match ? [match[1]] : [];
      })
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const dailyBlockParameters = obj({
  date: str({
    description: "Local calendar date in YYYY-MM-DD format. Only dates in this consolidation batch are accepted.",
  }),
  what_happened: str({
    description:
      "Markdown bullets for this batch: one short, self-contained fact per line, each ending with the session alias it came from, for example `- ... (s1)` or `- ... (s1, s2)`. Do not add headings, a block header or a session list; the tool writes them.",
  }),
});

export interface AppendDailyNoteToolOptions {
  root?: string;
  /** Dates this agent run may write; prevents a hallucinated date from creating a stray file. */
  allowedDates?: ReadonlySet<string>;
  /** Sessions of this batch; their aliases are what the bullets cite. */
  sessions: readonly DailyBlockSession[];
  /** When this batch ran; rendered in the block header. */
  at: number;
  onWrite?: (snapshot: DailyNoteSnapshot) => void;
}

export function appendDailyNoteTool(
  options: AppendDailyNoteToolOptions,
): AgentTool<typeof dailyBlockParameters> {
  return {
    name: "append_daily_note",
    label: "append_daily_note",
    description: `Append this batch's block to the daily note for one local date. Pass only the "What happened" bullets; the tool writes the block header and the session list, and earlier blocks are never rewritten. End every bullet with the session alias it came from, for example \`- ... (s1)\`. Keep the bullets short: at most ${DAILY_BLOCK_TARGET_CHARS.toLocaleString("en-US")} characters. The file is capped at ${DAILY_NOTE_MAX_CHARS.toLocaleString("en-US")} characters in total. Never store secrets, credentials, personal identifiers (phone, ID card, student ID, email) or detailed device/file inventories.`,
    parameters: dailyBlockParameters,
    executionMode: "sequential",
    execute: async (_toolCallId, params) => {
      if (options.allowedDates && !options.allowedDates.has(params.date)) {
        throw new Error(
          `This batch may only write: ${[...options.allowedDates].join(", ")}. Received "${params.date}".`,
        );
      }
      const snapshot = await appendDailyNoteBlock(
        params.date,
        {
          at: options.at,
          whatHappened: params.what_happened,
          sessions: options.sessions,
        },
        { root: options.root },
      );
      options.onWrite?.(snapshot);
      return {
        content: [
          {
            type: "text",
            text: `Appended a block to daily/${snapshot.date}.md (${snapshot.chars}/${snapshot.limit} characters).`,
          },
        ],
        details: snapshot,
      };
    },
  };
}
