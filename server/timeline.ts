/**
 * Conversation timeline: the layer above the daily notes.
 *
 *   transcript → daily/YYYY-MM-DD.md → timeline.md + monthly/YYYY-MM.md
 *
 * timeline.md is a small index of what happened when: one line per recent day,
 * one per Monday–Sunday week further back and one per month before that. Chat
 * pins it with the profile snapshot, so the model can notice that a request
 * relates to an earlier conversation and drill down through the daily note to
 * the original messages.
 *
 * Tiers are decided by code, never by the model:
 * - a day keeps its own line until its whole week is older than DAY_WINDOW_DAYS;
 * - a week keeps its line until its whole month (by the week's Thursday, as in
 *   ISO weeks) ends before WEEK_WINDOW_MONTHS ago;
 * - everything older is one line per month.
 * The background timeline agent only writes the text of the periods that
 * planTimeline() asks for, through timeline_write. The whole file is capped at
 * TIMELINE_MAX_CHARS; a write that would exceed it is rejected with the numbers
 * so the model can shorten older lines in the same batch.
 *
 * timeline.json records which version of each daily note the timeline already
 * reflects, so only changed days are rewritten and a missed or failed run
 * catches up on the next one.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, obj, str } from "@earendil-works/pi-schema";

import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { formatLocalDate, parseLocalDate } from "./consolidation-format.js";
import { secretLines } from "./memory.js";
import { sensitiveLines } from "./sensitive.js";

export const TIMELINE_MAX_CHARS = 5_000;
/** Hard cap for one line's text. */
export const TIMELINE_ENTRY_MAX_CHARS = 300;
/** Soft targets the prompt asks for, per tier. */
export const TIMELINE_ENTRY_TARGETS = { day: 100, week: 150, month: 200 } as const;
/** Days stay individual until their whole week is older than this. */
export const DAY_WINDOW_DAYS = 14;
/** Weeks stay individual until their whole month ended this many months ago. */
export const WEEK_WINDOW_MONTHS = 3;

export type PeriodKind = keyof typeof TIMELINE_ENTRY_TARGETS;

const TITLE = "# Conversation Timeline";
const SECTIONS: { kind: PeriodKind; heading: string }[] = [
  { kind: "day", heading: "## Days" },
  { kind: "week", heading: "## Weeks" },
  { kind: "month", heading: "## Months" },
];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const WEEK_KEY = /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/;
const MONTH_KEY = /^(\d{4})-(\d{2})$/;
const ENTRY_LINE = /^- (\d{4}-\d{2}(?:-\d{2}(?:~\d{4}-\d{2}-\d{2})?)?)(?: \([A-Za-z]{3}\))?: (.+)$/;

/* --------------------------------- dates ---------------------------------- */

function validDay(value: string): boolean {
  if (!DAY_KEY.test(value)) return false;
  try {
    return formatLocalDate(parseLocalDate(value)) === value;
  } catch {
    return false;
  }
}

export function shiftDate(date: string, days: number): string {
  const value = parseLocalDate(date);
  value.setDate(value.getDate() + days);
  return formatLocalDate(value);
}

/** The Monday–Sunday week containing `date`, as `YYYY-MM-DD~YYYY-MM-DD`. */
export function weekKey(date: string): string {
  const offset = (parseLocalDate(date).getDay() + 6) % 7;
  const start = shiftDate(date, -offset);
  return `${start}~${shiftDate(start, 6)}`;
}

/** A week belongs to the month of its Thursday, like ISO weeks belong to a year. */
export function weekMonth(week: string): string {
  return shiftDate(week.slice(0, 10), 3).slice(0, 7);
}

function monthEnd(month: string): string {
  const [, year, value] = MONTH_KEY.exec(month)!;
  return formatLocalDate(new Date(Number(year), Number(value), 0, 12));
}

function monthsBefore(date: string, months: number): string {
  const value = parseLocalDate(date);
  value.setMonth(value.getMonth() - months);
  return formatLocalDate(value);
}

export function periodKind(period: string): PeriodKind | null {
  if (validDay(period)) return "day";
  const week = WEEK_KEY.exec(period);
  if (week) {
    return validDay(week[1]) && validDay(week[2]) && weekKey(week[1]) === period ? "week" : null;
  }
  const month = MONTH_KEY.exec(period);
  if (month && Number(month[2]) >= 1 && Number(month[2]) <= 12) return "month";
  return null;
}

/** The period whose line should account for a daily note on `date`. */
export function periodForDate(date: string, today: string): string {
  const week = weekKey(date);
  if (week.slice(11) >= shiftDate(today, -(DAY_WINDOW_DAYS - 1))) return date;
  const month = weekMonth(week);
  if (monthEnd(month) >= monthsBefore(today, WEEK_WINDOW_MONTHS)) return week;
  return month;
}

/** Where an existing line belongs today; a period never moves to a finer tier. */
function desiredPeriod(period: string, today: string): string {
  const kind = periodKind(period);
  if (kind === "day") return periodForDate(period, today);
  if (kind === "week") {
    const target = periodForDate(period.slice(0, 10), today);
    return periodKind(target) === "month" ? target : period;
  }
  return period;
}

function coversDate(period: string, date: string): boolean {
  if (period === date) return true;
  const week = weekKey(date);
  return period === week || period === weekMonth(week);
}

function periodStart(period: string): string {
  return periodKind(period) === "month" ? `${period}-01` : period.slice(0, 10);
}

/* ------------------------------- the file --------------------------------- */

export type TimelineEntries = Map<string, string>;

export function timelinePath(root = MEMORY_DIR): string {
  return path.join(root, "timeline.md");
}

/** Lines that do not follow the `- <period>: text` format are dropped. */
export function parseTimeline(text: string): TimelineEntries {
  const entries: TimelineEntries = new Map();
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const match = ENTRY_LINE.exec(line.trim());
    if (!match || !periodKind(match[1])) continue;
    const body = match[2].trim();
    if (body) entries.set(match[1], body);
  }
  return entries;
}

function entryLine(period: string, text: string): string {
  const label = periodKind(period) === "day"
    ? `${period} (${WEEKDAYS[parseLocalDate(period).getDay()]})`
    : period;
  return `- ${label}: ${text}`;
}

/** Newest first within each tier, so the most recent context is read first. */
export function renderTimeline(entries: TimelineEntries): string {
  const parts = [TITLE];
  for (const section of SECTIONS) {
    const periods = [...entries.keys()]
      .filter((period) => periodKind(period) === section.kind)
      .sort((a, b) => periodStart(b).localeCompare(periodStart(a)));
    if (periods.length === 0) continue;
    parts.push("", section.heading, ...periods.map((period) => entryLine(period, entries.get(period)!)));
  }
  return `${parts.join("\n")}\n`;
}

export function readTimelineEntries(root = MEMORY_DIR): TimelineEntries {
  return readIndex(timelinePath(root));
}

function readIndex(file: string): TimelineEntries {
  try {
    return parseTimeline(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
}

function monthlyPath(month: string, root: string): string {
  if (typeof month !== "string" || periodKind(month) !== "month") {
    throw new Error("Invalid month; expected YYYY-MM with a month from 01 to 12.");
  }
  return path.join(root, "monthly", `${month}.md`);
}

/** Calendar months, even for dates whose ISO week rolls up under a different month. */
export function readMonthlyEntries(month: string, root = MEMORY_DIR): TimelineEntries {
  const entries = readIndex(monthlyPath(month, root));
  for (const [date, text] of entries) {
    if (!date.startsWith(`${month}-`) || !validDay(date) || text.length > TIMELINE_ENTRY_MAX_CHARS) {
      entries.delete(date);
    }
  }
  return entries;
}

export async function archiveDays(days: TimelineEntries, root: string): Promise<void> {
  const months = new Map<string, TimelineEntries>();
  for (const [date, text] of days) {
    if (!validDay(date)) throw new Error("Invalid monthly index date.");
    const month = date.slice(0, 7);
    if (!months.has(month)) months.set(month, new Map());
    months.get(month)!.set(date, assertEntryText(date, text));
  }
  for (const [month, changes] of months) {
    const file = monthlyPath(month, root);
    await enqueueFileTask(file, async () => {
      const entries = readMonthlyEntries(month, root);
      for (const [date, text] of changes) entries.set(date, text);
      const lines = [...entries.keys()].sort().map(date => entryLine(date, entries.get(date)!));
      await atomicWriteFile(file, `# ${month}\n\n${lines.join("\n")}\n`);
    });
  }
}

/** Timeline body for the system prompt, without the file title; empty when there is none. */
export function readTimelineForPrompt(root = MEMORY_DIR): string {
  try {
    const entries = readTimelineEntries(root);
    if (entries.size === 0) return "";
    return renderTimeline(entries).slice(TITLE.length).trim();
  } catch {
    return "";
  }
}

/**
 * Pinned with the session's memory snapshot: a new snapshot (new session,
 * compaction, hand edit of a profile) reads the file again, so a background
 * update never changes the system prompt of a running conversation.
 */
const pinned = new WeakMap<object, string>();

export function sessionTimeline(snapshot: object, root = MEMORY_DIR): string {
  let text = pinned.get(snapshot);
  if (text === undefined) {
    text = readTimelineForPrompt(root);
    pinned.set(snapshot, text);
  }
  return text;
}

/* -------------------------------- ledger ---------------------------------- */

export interface TimelineLedger {
  version: 1;
  /** Daily note date → hash of the content the timeline already reflects. */
  notes: Record<string, string>;
  lastRunAt: number | null;
  lastError: string | null;
}

export function timelineLedgerPath(root = MEMORY_DIR): string {
  return path.join(root, "timeline.json");
}

export function hashNote(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export async function readTimelineLedger(root = MEMORY_DIR): Promise<TimelineLedger> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(timelineLedgerPath(root), "utf8"));
    const notes: Record<string, string> = {};
    if (parsed?.notes && typeof parsed.notes === "object") {
      for (const [date, hash] of Object.entries(parsed.notes)) {
        if (validDay(date) && typeof hash === "string") notes[date] = hash;
      }
    }
    return {
      version: 1,
      notes,
      lastRunAt: typeof parsed?.lastRunAt === "number" ? parsed.lastRunAt : null,
      lastError: typeof parsed?.lastError === "string" ? parsed.lastError : null,
    };
  } catch {
    return { version: 1, notes: {}, lastRunAt: null, lastError: null };
  }
}

export async function writeTimelineLedger(ledger: TimelineLedger, root = MEMORY_DIR): Promise<void> {
  await atomicWriteFile(timelineLedgerPath(root), `${JSON.stringify(ledger, null, 2)}\n`);
}

/* -------------------------------- planning -------------------------------- */

export interface TimelineTarget {
  /** Backfill a day already covered by a coarser line, without expanding timeline.md. */
  archiveOnly?: boolean;
  period: string;
  kind: PeriodKind;
  /** Current text of this period's line, if it has one. */
  existing: string | null;
  /** Finer lines folded into this one; they are removed when it is written. */
  merge: { period: string; text: string }[];
  /** Daily notes the model must read for this line. */
  notes: string[];
  /** Every daily note this line accounts for; recorded once it is written. */
  dates: string[];
}

export interface TimelinePlanInput {
  today: string;
  /** Daily note date → hash of its current content. */
  noteHashes: Record<string, string>;
  /** Daily note date → hash the timeline already reflects. */
  recorded: Record<string, string>;
  entries: TimelineEntries;
}

/**
 * Which lines must be written now, oldest first: a line is due when one of its
 * daily notes changed since it was written, when it does not exist yet, or when
 * finer lines have aged into it.
 */
export function planTimeline(input: TimelinePlanInput): TimelineTarget[] {
  const groups = new Map<string, { dates: string[]; merge: string[] }>();
  const group = (period: string) => {
    let value = groups.get(period);
    if (!value) {
      value = { dates: [], merge: [] };
      groups.set(period, value);
    }
    return value;
  };
  for (const date of Object.keys(input.noteHashes)) {
    if (validDay(date)) group(periodForDate(date, input.today)).dates.push(date);
  }
  for (const period of input.entries.keys()) {
    const target = desiredPeriod(period, input.today);
    if (target !== period) group(target).merge.push(period);
  }

  const targets: TimelineTarget[] = [];
  for (const [period, { dates, merge }] of groups) {
    const existing = input.entries.get(period) ?? null;
    const changed = new Set(dates.filter((date) => input.recorded[date] !== input.noteHashes[date]));
    if (existing !== null && changed.size === 0 && merge.length === 0) continue;
    const notes = dates.filter((date) =>
      changed.has(date) || (existing === null && !merge.some((line) => coversDate(line, date))),
    );
    targets.push({
      period,
      kind: periodKind(period)!,
      existing,
      merge: merge.sort().map((line) => ({ period: line, text: input.entries.get(line)! })),
      notes: notes.sort(),
      dates: dates.sort(),
    });
  }
  return targets.sort((a, b) => periodStart(a.period).localeCompare(periodStart(b.period)));
}

/* ------------------------------- write tool ------------------------------- */

const num = (value: number) => value.toLocaleString("en-US");

function assertEntryText(period: string, text: unknown): string {
  if (typeof text !== "string") throw new Error(`Text for ${period} must be a string.`);
  const value = text.replace(/\s+/g, " ").trim();
  if (!value) throw new Error(`Text for ${period} is empty.`);
  if (/[<>]/.test(value)) throw new Error(`Text for ${period} must not contain angle brackets.`);
  if (value.length > TIMELINE_ENTRY_MAX_CHARS) {
    throw new Error(
      `Text for ${period} is ${num(value.length)} characters, over the ${num(TIMELINE_ENTRY_MAX_CHARS)}-character line limit. Nothing was written; shorten it and retry.`,
    );
  }
  if (secretLines(value).length > 0) {
    throw new Error(`Text for ${period} looks like a credential. Nothing was written; leave it out and retry.`);
  }
  if (sensitiveLines(value).length > 0) {
    throw new Error(
      `Text for ${period} looks like a personal identifier (phone, ID card, student ID or email). Nothing was written; leave it out and retry.`,
    );
  }
  return value;
}

function limitMessage(current: TimelineEntries, currentChars: number, attemptedChars: number): string {
  const overflow = attemptedChars - TIMELINE_MAX_CHARS;
  const delta = attemptedChars - currentChars;
  return [
    `timeline.md is at ${num(currentChars)}/${num(TIMELINE_MAX_CHARS)} characters. This batch would write ${num(attemptedChars)} characters (${delta >= 0 ? "+" : ""}${num(delta)}), exceeding the limit by ${num(overflow)}.`,
    "",
    `Nothing was written. Retry as ONE batch that contains these lines AND shorter rewrites of existing lines, usually the oldest weeks and months, freeing at least ${num(overflow)} characters. The limit is checked only on the batch result.`,
    "",
    "## Current timeline",
    renderTimeline(current).slice(TITLE.length).trim() || "(empty)",
  ].join("\n");
}

const timelineWriteParameters = obj({
  entries: arr(
    obj({
      period: str({
        description: "A period from <targets>, or an existing timeline line you are shortening to make room. Copy it exactly.",
      }),
      text: str({ description: "One line of plain text for that period; no line breaks." }),
    }),
    {
      minItems: 1,
      description: "All lines are validated before writing. Each affected file is replaced atomically.",
    },
  ),
});

export interface TimelineWriteToolOptions {
  root?: string;
  targets: readonly TimelineTarget[];
  /** Target periods written by this call. */
  onWrite?: (periods: string[]) => void;
}

export function createTimelineWriteTool(options: TimelineWriteToolOptions): AgentTool<typeof timelineWriteParameters> {
  const root = options.root ?? MEMORY_DIR;
  const targets = new Map(options.targets.map((target) => [target.period, target]));
  return {
    name: "timeline_write",
    label: "timeline_write",
    description: `Write timeline entries. Each entry sets the text for one period: a period listed in <targets>, or an existing line you rewrite shorter to make room. Archive-only days go to the monthly index, not timeline.md. Writing a roll-up removes the finer lines it merges from timeline.md. The global file is capped at ${num(TIMELINE_MAX_CHARS)} characters and each line at ${num(TIMELINE_ENTRY_MAX_CHARS)}; a batch over the cap is rejected with the current timeline so you can retry with shorter older lines in the same batch.`,
    parameters: timelineWriteParameters,
    executionMode: "sequential",
    execute: async (_toolCallId, params) =>
      enqueueFileTask(timelinePath(root), async () => {
        const current = readTimelineEntries(root);
        const next: TimelineEntries = new Map(current);
        const days: TimelineEntries = new Map();
        const seen = new Set<string>();
        const written: string[] = [];
        for (const entry of params.entries ?? []) {
          const period = typeof entry?.period === "string" ? entry.period.trim() : "";
          if (seen.has(period)) throw new Error(`Period ${period} appears twice in this batch.`);
          seen.add(period);
          if (!targets.has(period) && !current.has(period)) {
            throw new Error(
              `Unknown period "${period}". Use a period from <targets> (${[...targets.keys()].join(", ")}) or an existing line of the timeline.`,
            );
          }
          const target = targets.get(period);
          const text = assertEntryText(period, entry.text);
          if (!target?.archiveOnly) next.set(period, text);
          if (target?.kind === "day") days.set(period, text);
          if (target) written.push(period);
        }
        for (const period of written) {
          for (const line of targets.get(period)!.merge) next.delete(line.period);
        }
        const before = renderTimeline(current).length;
        const rendered = renderTimeline(next);
        if (rendered.length > TIMELINE_MAX_CHARS) throw new Error(limitMessage(current, before, rendered.length));
        // Validate the entire batch first. Publish day rows before roll-ups and ledger hashes.
        await archiveDays(days, root);
        if ([...seen].some(period => !targets.get(period)?.archiveOnly)) {
          await atomicWriteFile(timelinePath(root), rendered);
        }
        options.onWrite?.(written);
        return {
          content: [{
            type: "text",
            text: `Wrote ${seen.size} line(s). timeline.md is now ${num(rendered.length)}/${num(TIMELINE_MAX_CHARS)} characters.`,
          }],
          details: { written, chars: rendered.length, limit: TIMELINE_MAX_CHARS },
        };
      }),
  };
}
