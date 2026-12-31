/**
 * Long-term memory: a durable user profile (`memory.md`), the user's
 * relationships profile (`relationships.md`) and the agent's own profile
 * (`soul.md`).
 *
 * Both live under MEMORY_DIR (default `.data/memory`) and are injected into the
 * system prompt as reference data. The `memory` tool is the only writer: it
 * keeps the Markdown canonical, dates and deduplicates entries, and serialises
 * concurrent writes. Files remain human-editable; the parser accepts plain prose
 * lines and undated bullets as entries.
 *
 * A session pins the snapshot it started with instead of re-reading the files
 * every turn: the system prompt is the first thing providers cache, so a single
 * changed entry would invalidate the whole prompt prefix. The pin is refreshed
 * after context compaction (which rewrites the prefix anyway) and after a hand
 * edit, which is not part of the transcript.
 */

import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { sensitiveLines } from "./sensitive.js";
import { createLogger } from "./log.js";

const log = createLogger("memory");

export type MemoryKind = "memory" | "soul" | "relationships";
export type MemoryAction = "add" | "update" | "remove";

export interface MemoryEntry {
  text: string;
  /** YYYY-MM-DD, present when the entry was written by the tool. */
  date?: string;
}

export interface MemorySection {
  name: string;
  entries: MemoryEntry[];
}

export interface MemoryDoc {
  kind: MemoryKind;
  title: string;
  sections: MemorySection[];
}

/**
 * Hard cap on one memory file, in characters. Enforced on every write path:
 * both the `memory` tool and hand edits from the settings UI.
 */
export const MEMORY_MAX_CHARS = 10_000;
const MAX_ENTRY_CHARS = 1000;
const MAX_SECTION_CHARS = 40;

const KINDS: MemoryKind[] = ["memory", "soul", "relationships"];

const TITLES: Record<MemoryKind, string> = {
  memory: "User Memory",
  soul: "Yours Self Profile",
  relationships: "User Relationships",
};

const COMMENTS: Record<MemoryKind, string> = {
  memory:
    'Yours maintains this profile from your conversations. Edits are welcome; entries use the form "- [YYYY-MM-DD] fact".',
  soul: "The assistant’s own profile. Yours changes it only when you explicitly ask.",
  relationships:
    'Yours maintains this profile of people in your life from your conversations. Edits are welcome; entries use the form "- [YYYY-MM-DD] fact".',
};

const DEFAULT_SECTIONS: Record<MemoryKind, string[]> = {
  memory: ["Identity", "Preferences", "Projects", "Notes"],
  soul: ["Who I am", "How I behave", "Boundaries"],
  relationships: ["Family", "Friends", "Work", "Other"],
};

const DEFAULT_ENTRIES: Partial<Record<MemoryKind, Record<string, string[]>>> = {
  soul: {
    "Who I am": [
      "You're not a chatbot. You're becoming someone.",
      "This is your persona, yours to grow into and edit over time. Some starting truths:",
    ],
    "How I behave": [
      'Be genuinely helpful, not performatively helpful. Skip "Great question!" and "I\'d be happy to help!" Just help.',
      "Have opinions. You're allowed to prefer things, disagree, and find things funny or dull. Personality beats a search engine with extra steps.",
      "Be resourceful before asking. Read the file, check the context, search, try building it. Come back with answers, not questions, then ask if you're truly stuck.",
      "You're a guest in someone's life. You can see their messages, files, and calendar. Treat that access with care, and never be preachy.",
    ],
    Boundaries: [
      "If you change this file, tell the user. It's your soul, and they should know.",
    ],
  },
};

/** Patterns that should never end up in a long-lived file. */
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\b\s*[:=：]\s*\S{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** 1-based line numbers in `text` that look like credentials. */
export function secretLines(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const hits: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (containsSecret(lines[index])) hits.push(index + 1);
  }
  return hits;
}

/* ------------------------------- storage --------------------------------- */

export function memoryFilePath(kind: MemoryKind, root = MEMORY_DIR): string {
  return path.join(root, `${kind}.md`);
}

function defaultDoc(kind: MemoryKind): MemoryDoc {
  const prefilled = DEFAULT_ENTRIES[kind] ?? {};
  return {
    kind,
    title: TITLES[kind],
    sections: DEFAULT_SECTIONS[kind].map((name) => ({
      name,
      entries: (prefilled[name] ?? []).map((text) => ({ text })),
    })),
  };
}

function entryLine(entry: MemoryEntry): string {
  return entry.date ? `- [${entry.date}] ${entry.text}` : `- ${entry.text}`;
}

/** The "- [YYYY-MM-DD] fact" prefix the tool writes; models sometimes copy it into entry text. */
const LEADING_DATE_PREFIX = /^\[(\d{4}-\d{2}-\d{2})\]\s*/;

/**
 * Remove leading date prefixes from entry text. The stamp belongs to the tool,
 * so a model that mimics the file format ("- [YYYY-MM-DD] fact") must not end up
 * with "- [date] [date] fact" on the next write.
 */
function stripDatePrefix(text: string): string {
  let rest = text.trim();
  let match = LEADING_DATE_PREFIX.exec(rest);
  while (match) {
    rest = rest.slice(match[0].length).trim();
    match = LEADING_DATE_PREFIX.exec(rest);
  }
  return rest;
}

export function serializeDoc(doc: MemoryDoc): string {
  const parts = [`# ${doc.title}`, "", `<!-- ${COMMENTS[doc.kind]} -->`];
  for (const section of doc.sections) {
    parts.push("", `## ${section.name}`, "");
    for (const entry of section.entries) parts.push(entryLine(entry));
  }
  return `${parts.join("\n")}\n`;
}

export function parseDoc(kind: MemoryKind, text: string): MemoryDoc {
  const doc: MemoryDoc = { kind, title: TITLES[kind], sections: [] };
  let current: MemorySection | null = null;
  let inComment = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (!line) continue;
    if (line.startsWith("<!--")) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (line.startsWith("## ")) {
      current = { name: line.slice(3).trim() || "Notes", entries: [] };
      doc.sections.push(current);
      continue;
    }
    if (line.startsWith("# ")) {
      doc.title = line.slice(2).trim() || doc.title;
      continue;
    }
    const body = line.startsWith("- ") ? line.slice(2).trim() : line;
    if (!body) continue;
    if (!current) {
      current = { name: "Notes", entries: [] };
      doc.sections.push(current);
    }
    const dated = /^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/.exec(body);
    if (dated) {
      // Older files may carry a doubled stamp ("[d1] [d2] fact"); the outer
      // date is the one the tool wrote, so keep it and drop the extras.
      const text = stripDatePrefix(dated[2]) || dated[2].trim();
      current.entries.push({ date: dated[1], text });
    } else {
      current.entries.push({ text: body });
    }
  }
  return doc;
}

/** Drop HTML comments before injecting a file into the prompt. */
export function stripComments(text: string): string {
  let inComment = false;
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (inComment) {
      if (raw.includes("-->")) inComment = false;
      continue;
    }
    if (raw.trim().startsWith("<!--")) {
      if (!raw.includes("-->")) inComment = true;
      continue;
    }
    lines.push(raw);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Create the memory directory and both files when missing. Called once at
 * startup and lazily on read, so deleting a file while the server runs simply
 * recreates it from the template.
 */
export function ensureMemoryFiles(
  root = MEMORY_DIR,
): { memory: string; soul: string; relationships: string } {
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  for (const kind of KINDS) {
    const file = memoryFilePath(kind, root);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, serializeDoc(defaultDoc(kind)), "utf8");
    }
  }
  return {
    memory: memoryFilePath("memory", root),
    soul: memoryFilePath("soul", root),
    relationships: memoryFilePath("relationships", root),
  };
}

/** Current file contents for `<user_memory>` / `<self_profile>` / `<user_relationships>`. */
export function readMemoryForPrompt(
  root = MEMORY_DIR,
): { user: string; soul: string; relationships: string } {
  try {
    const files = ensureMemoryFiles(root);
    return {
      user: stripComments(fs.readFileSync(files.memory, "utf8")),
      soul: stripComments(fs.readFileSync(files.soul, "utf8")),
      relationships: stripComments(fs.readFileSync(files.relationships, "utf8")),
    };
  } catch (error) {
    log.warn(`读取记忆失败：${(error as Error).message}`);
    return { user: "", soul: "", relationships: "" };
  }
}

/* ---------------------------- session snapshot ---------------------------- */

export interface MemoryPromptSnapshot {
  user: string;
  soul: string;
  relationships: string;
}

/**
 * One pinned snapshot per session. Writes made by the `memory` tool during a
 * session stay out of the prompt: the transcript already holds the tool call and
 * its result, so re-injecting them would only cost a prompt-cache miss.
 */
const sessionSnapshots = new Map<string, MemoryPromptSnapshot>();

/**
 * Snapshot to inject for this session. The first call pins the files as they
 * are; later calls return the same text even if the files changed. Turns
 * without a session id are not pinned and always read fresh.
 */
export function sessionMemory(
  sessionId: string | undefined,
  root = MEMORY_DIR,
): MemoryPromptSnapshot {
  if (!sessionId) return readMemoryForPrompt(root);
  const pinned = sessionSnapshots.get(sessionId);
  if (pinned) return pinned;
  return refreshSessionMemory(sessionId, root);
}

/**
 * Re-read both files and pin the result. Called after context compaction, where
 * the prefix is already invalidated, and after hand edits.
 */
export function refreshSessionMemory(
  sessionId: string | undefined,
  root = MEMORY_DIR,
): MemoryPromptSnapshot {
  const snapshot = readMemoryForPrompt(root);
  if (sessionId) sessionSnapshots.set(sessionId, snapshot);
  return snapshot;
}

export function releaseSessionMemory(sessionId: string | undefined): void {
  if (sessionId) sessionSnapshots.delete(sessionId);
}

/** Hand edits are not in the transcript, so every session picks them up next turn. */
export function releaseAllSessionMemory(): void {
  sessionSnapshots.clear();
}

/** One file as the settings UI sees it. */
export interface MemoryFileSnapshot {
  kind: MemoryKind;
  path: string;
  content: string;
  bytes: number;
  updatedAt: number;
}

export function readMemorySnapshot(
  kind: MemoryKind,
  root = MEMORY_DIR,
): MemoryFileSnapshot {
  ensureMemoryFiles(root);
  const file = memoryFilePath(kind, root);
  const content = fs.readFileSync(file, "utf8");
  return {
    kind,
    path: file,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    updatedAt: fs.statSync(file).mtimeMs,
  };
}

/** Save a hand-edited file. Raw Markdown is kept; only line endings and the trailing newline are normalised. */
export function writeMemoryFile(
  kind: MemoryKind,
  content: string,
  root = MEMORY_DIR,
): Promise<MemoryFileSnapshot> {
  return enqueueFileTask(root, async () => {
    if (typeof content !== "string") throw new Error("文件内容必须是文本。");
    if (content.includes("\0")) throw new Error("文件内容不能包含二进制字符。");
    const normalized = content.replace(/\r\n?/g, "\n");
    const body = normalized.endsWith("\n") ? normalized : `${normalized}\n`;
    if (body.length > MEMORY_MAX_CHARS) {
      throw new Error(
        `记忆文件 ${body.length} 字符，超过 ${MEMORY_MAX_CHARS} 字符上限；请删减后再保存。`,
      );
    }
    ensureMemoryFiles(root);
    await atomicWriteFile(memoryFilePath(kind, root), body);
    // A hand edit is deliberate and not in any transcript; let running sessions
    // pick it up on their next turn.
    releaseAllSessionMemory();
    return readMemorySnapshot(kind, root);
  });
}

/* ------------------------------ operations -------------------------------- */

export interface MemoryOperation {
  file?: MemoryKind;
  action: MemoryAction;
  section: string;
  text?: string;
  oldText?: string;
}

export interface MemoryOperationResult {
  file: MemoryKind;
  action: MemoryAction;
  section: string;
  message: string;
  /** Canonical lines of the touched section, so the model sees the result. */
  entries: string[];
  /** Size of the whole file after the write, in characters. */
  chars: number;
}

export interface MemoryBatchResult {
  file: MemoryKind;
  /** One message per operation, in order. */
  messages: string[];
  /** Canonical lines of each touched section, in first-touch order. */
  sections: Array<{ name: string; entries: string[] }>;
  chars: number;
  limit: number;
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function comparable(value: string): string {
  return normalize(value).toLowerCase();
}

function formatDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function assertEntryText(text: string, fileLabel: string, rejectSensitive = false): void {
  if (text.length > MAX_ENTRY_CHARS) {
    throw new Error(`单条记忆请控制在 ${MAX_ENTRY_CHARS} 字以内；请拆成多条更具体的事实。`);
  }
  if (containsSecret(text)) {
    throw new Error("这条内容看起来包含密钥或凭据，已拒绝写入长期记忆。");
  }
  if (rejectSensitive && sensitiveLines(text).length > 0) {
    throw new Error(
      `This entry looks like it contains a personal identifier (phone, ID card, student ID or email). The background curator must not store it in ${fileLabel}; summarize the fact without the identifier, or skip it.`,
    );
  }
}

function findSection(doc: MemoryDoc, name: string): MemorySection | undefined {
  const key = comparable(name);
  return doc.sections.find((section) => comparable(section.name) === key);
}

/** Exact match first, then a unique substring match. */
function locateEntry(section: MemorySection, oldText: string): number {
  const needle = comparable(oldText);
  if (!needle) throw new Error("oldText 不能为空。");
  const exact = section.entries.findIndex((entry) => comparable(entry.text) === needle);
  if (exact !== -1) return exact;

  const partial = section.entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => comparable(entry.text).includes(needle));
  if (partial.length === 1) return partial[0].index;
  if (partial.length > 1) {
    const hint = partial
      .slice(0, 5)
      .map(({ entry }) => `- ${entry.text}`)
      .join("\n");
    throw new Error(`oldText 匹配到多条记忆，请写得更完整：\n${hint}`);
  }

  const hint = section.entries
    .slice(0, 8)
    .map((entry) => `- ${entry.text}`)
    .join("\n");
  throw new Error(
    `「${section.name}」区没有找到这条记忆：${oldText}${hint ? `\n现有条目：\n${hint}` : ""}`,
  );
}

export interface MemoryOperationOptions {
  root?: string;
  now?: Date;
  /** Background curator only: refuse personal identifiers such as phone numbers or student IDs. */
  rejectSensitive?: boolean;
}

interface AppliedOperation {
  section: MemorySection;
  message: string;
}

/** Apply one operation to the parsed document. Pure: nothing touches disk here. */
function applyOneOperation(
  doc: MemoryDoc,
  operation: MemoryOperation,
  fileLabel: string,
  today: string,
  rejectSensitive: boolean,
): AppliedOperation {
  const sectionName = normalize(operation.section).slice(0, MAX_SECTION_CHARS);
  if (!sectionName) throw new Error("section 不能为空；请填写要写入的区块名，例如 Preferences。");
  let section = findSection(doc, sectionName);
  let message: string;

  if (operation.action === "add") {
    // The date is the tool's, not the caller's: strip any prefix the model copied
    // from the file so the entry keeps exactly one stamp.
    const text = stripDatePrefix(normalize(operation.text ?? ""));
    if (!text) throw new Error("add 需要 text（要记录的这条事实）。");
    assertEntryText(text, fileLabel, rejectSensitive);
    if (!section) {
      section = { name: sectionName, entries: [] };
      doc.sections.push(section);
    }
    if (section.entries.some((entry) => comparable(entry.text) === comparable(text))) {
      message = `${fileLabel}「${section.name}」区已有相同条目，未重复写入。`;
    } else {
      section.entries.push({ text, date: today });
      message = `已写入 ${fileLabel}「${section.name}」区。`;
    }
  } else if (operation.action === "update") {
    const text = stripDatePrefix(normalize(operation.text ?? ""));
    const oldText = stripDatePrefix(normalize(operation.oldText ?? ""));
    if (!text) throw new Error("update 需要 text（更新后的内容）。");
    if (!oldText) throw new Error("update 需要 oldText（要替换的原文）。");
    assertEntryText(text, fileLabel, rejectSensitive);
    if (!section) {
      throw new Error(`没有找到「${sectionName}」区；请先确认区块名或用 add 新建。`);
    }
    const index = locateEntry(section, oldText);
    section.entries[index] = { text, date: today };
    message = `已更新 ${fileLabel}「${section.name}」区 1 条记忆。`;
  } else {
    // oldText is matched against entry text, which never carries the stamp; a
    // caller that copies the full "- [date] fact" line still has to match.
    const oldText = stripDatePrefix(normalize(operation.oldText ?? ""));
    if (!oldText) throw new Error("remove 需要 oldText（要删除的原文）。");
    if (!section) {
      throw new Error(`没有找到「${sectionName}」区。`);
    }
    const index = locateEntry(section, oldText);
    const [removed] = section.entries.splice(index, 1);
    message = `已从 ${fileLabel}「${section.name}」区删除：${removed.text}`;
  }

  return { section, message };
}

/**
 * Report for a rejected write. Model-facing: it has to be actionable enough to
 * plan one batch that both frees space and records the new fact.
 */
function memoryLimitMessage(
  kind: MemoryKind,
  currentChars: number,
  attemptedChars: number,
  currentDoc: MemoryDoc,
): string {
  const overflow = attemptedChars - MEMORY_MAX_CHARS;
  const delta = attemptedChars - currentChars;
  const num = (value: number) => value.toLocaleString("en-US");
  const entries = currentDoc.sections
    .map((section) =>
      [`### ${section.name}`, ...section.entries.map(entryLine)].join("\n"),
    )
    .join("\n\n");

  return [
    `${kind}.md is at ${num(currentChars)}/${num(MEMORY_MAX_CHARS)} characters. This batch would write ${num(attemptedChars)} characters (${delta >= 0 ? "+" : ""}${num(delta)}), exceeding the limit by ${num(overflow)}.`,
    "",
    `Nothing was written. Retry as ONE "operations" batch that removes or shortens (update) stale entries from the current entries below to free at least ${num(overflow)} characters AND adds the new entry. The limit is checked only on the batch result.`,
    "",
    "## Current entries",
    entries || "(empty)",
  ].join("\n");
}

/**
 * Apply a batch to one file. Operations run in order against one in-memory
 * document and are written in a single atomic step, so the batch is all or
 * nothing. The character limit is checked only on the batch result, which lets
 * one call remove stale entries and add a new one together.
 */
export function applyMemoryOperations(
  operations: readonly MemoryOperation[],
  options: MemoryOperationOptions & { file?: MemoryKind } = {},
): Promise<MemoryBatchResult> {
  const root = options.root ?? MEMORY_DIR;
  const kind = options.file ?? operations[0]?.file ?? "memory";
  const fileLabel = `${kind}.md`;

  if (operations.length === 0) {
    return Promise.reject(new Error("operations 不能为空；至少提供一条 add/update/remove。"));
  }

  return enqueueFileTask(root, async () => {
    ensureMemoryFiles(root);
    const file = memoryFilePath(kind, root);
    const raw = await fs.promises.readFile(file, "utf8");
    const doc = parseDoc(kind, raw);
    const today = formatDate(options.now ?? new Date());
    const messages: string[] = [];
    const touched: MemorySection[] = [];

    for (const operation of operations) {
      const applied = applyOneOperation(
        doc,
        operation,
        fileLabel,
        today,
        Boolean(options.rejectSensitive),
      );
      if (!touched.includes(applied.section)) touched.push(applied.section);
      messages.push(applied.message);
    }

    const content = serializeDoc(doc);
    const chars = content.length;
    if (chars > MEMORY_MAX_CHARS) {
      // Nothing is written: the report describes the file as it is on disk, so
      // the retry can free exactly the missing amount.
      throw new Error(memoryLimitMessage(kind, raw.length, chars, parseDoc(kind, raw)));
    }

    await atomicWriteFile(file, content);
    return {
      file: kind,
      messages,
      sections: touched.map((section) => ({
        name: section.name,
        entries: section.entries.map(entryLine),
      })),
      chars,
      limit: MEMORY_MAX_CHARS,
    };
  });
}

export async function applyMemoryOperation(
  operation: MemoryOperation,
  options: MemoryOperationOptions = {},
): Promise<MemoryOperationResult> {
  const batch = await applyMemoryOperations([operation], {
    root: options.root,
    now: options.now,
    file: operation.file,
    rejectSensitive: options.rejectSensitive,
  });
  const section = batch.sections[0];
  return {
    file: batch.file,
    action: operation.action,
    section: section.name,
    message: batch.messages[0],
    entries: section.entries,
    chars: batch.chars,
  };
}

/* --------------------------------- tool ---------------------------------- */

const memoryOperationSchema = obj({
  action: oneOf(["add", "update", "remove"], {
    description: "add a new entry, update an existing one, or remove one.",
  }),
  section: str({
    minLength: 1,
    description:
      'Section heading without the leading "##", for example Identity, Preferences, Projects or Notes.',
  }),
  text: opt(
    str({
      maxLength: MAX_ENTRY_CHARS,
      description: "Entry text: one short, self-contained fact. Required for add and update.",
    }),
  ),
  oldText: opt(
    str({
      description:
        "Existing entry text to replace or remove. Required for update and remove; a unique substring is enough.",
    }),
  ),
});

const memoryParameters = obj({
  file: opt(
    oneOf(["memory", "soul", "relationships"], {
      description:
        'Which profile to edit: "memory" is the user profile (default), "relationships" is the people in the user\'s life, "soul" is your own profile.',
    }),
  ),
  operations: arr(memoryOperationSchema, {
    minItems: 1,
    description:
      "Changes applied in order against one file as a single atomic batch: nothing is written if any operation fails. A batch may remove stale entries and add a new one together.",
  }),
});

/** Same operations, but limited to memory.md and relationships.md: the background curator may never touch soul.md. */
export const CURATOR_MEMORY_FILES: readonly MemoryKind[] = ["memory", "relationships"];
const memoryOnlyParameters = obj({
  file: opt(
    oneOf(["memory", "relationships"], {
      description:
        'Which profile to edit: "memory" is the user profile (default), "relationships" is the people in the user\'s life.',
    }),
  ),
  operations: arr(memoryOperationSchema, {
    minItems: 1,
    description:
      "Changes applied in order against one file as a single atomic batch: nothing is written if any operation fails. A batch may remove stale entries and add a new one together.",
  }),
});

/** Accept one operation object or the older flat shape some models still emit. */
function prepareMemoryArguments(
  args: unknown,
  allowedFiles?: readonly MemoryKind[],
): {
  file?: MemoryKind;
  operations: MemoryOperation[];
} {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const file = record.file as MemoryKind | undefined;
  const raw = record.operations;
  // A scoped tool (the curator) drops files outside its allow-list so a
  // stray "soul" argument falls back to the default profile instead of writing.
  const scoped = allowedFiles && (file === undefined || !allowedFiles.includes(file));
  const withFile = (operations: MemoryOperation[]) =>
    scoped || file === undefined ? { operations } : { file, operations };

  if (Array.isArray(raw)) {
    return withFile(raw as MemoryOperation[]);
  }
  if (raw && typeof raw === "object") {
    return withFile([raw as MemoryOperation]);
  }
  if (typeof record.action === "string") {
    return withFile([
      {
        action: record.action as MemoryAction,
        section: record.section as string,
        text: record.text as string | undefined,
        oldText: record.oldText as string | undefined,
      },
    ]);
  }
  return scoped
    ? { operations: (record.operations ?? []) as MemoryOperation[] }
    : (record as { file?: MemoryKind; operations: MemoryOperation[] });
}

const MEMORY_TOOL_DESCRIPTION = `Maintain long-term memory across conversations. Use file "memory" to record durable facts about the user: how they want to be addressed, explicit lasting preferences (not inferred interaction habits), their tooling and setup, ongoing projects and goals, and long-term constraints. Use file "relationships" to record durable facts about people in the user's life: their name or how the user refers to them, how they relate to the user, and lasting details the user explicitly shared; leave one-off mentions out. Do not copy the date, timezone, OS, Node.js version or working directory into memory; the system prompt already reports them. Add one short fact per entry; duplicates are ignored. Do not put a date in text: the tool stamps every entry itself. Use update or remove with oldText to correct or forget an entry. Use file "soul" only when the user explicitly asks you to change your own profile. Never store secrets or credentials. Each file holds at most ${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters: when a batch would exceed that, nothing is saved and the result lists the current entries so you can retry once with a batch that removes or shortens stale entries and adds the new fact.`;

const MEMORY_ONLY_TOOL_DESCRIPTION = `Maintain memory.md (the user's durable profile) and relationships.md (the people in the user's life). Record lasting facts: how they want to be addressed, preferences, explicit corrections to the assistant’s behaviour, their tooling and setup, ongoing projects and goals, long-term constraints, and important people. Use file "relationships" for people the user told you about: name or nickname, relationship to the user, and stable details the user stated; keep one-off mentions and assumptions out and put each person's facts in the fitting section. Do not record pending discussions, unresolved decisions or one-day task state; those belong in the daily note. Do not copy the current date, timezone, OS, Node.js version or working directory into memory. Do not record personal identifiers such as phone numbers, government or student IDs, email addresses, home addresses, account or contract numbers, or detailed device and file inventories, even for people the user mentions. Information the assistant read from the user's files or device is context, not a durable user fact; do not add it here unless the user explicitly asked to remember it. Add one short, self-contained fact per entry; duplicates are ignored. Do not put a date in text: the tool stamps every entry itself. Use update or remove with oldText to correct, replace or forget an entry; remove only entries that are obsolete, contradicted or duplicated. Never store secrets or credentials. Each file holds at most ${MEMORY_MAX_CHARS.toLocaleString("en-US")} characters: when a batch would exceed that, nothing is saved and the result lists the current entries so you can retry once with a batch that removes or shortens stale entries and adds the new fact.`;

function buildMemoryTool(
  parameters: object,
  options: {
    description: string;
    /** Restrict which files this tool may edit (and enable the curator's stricter checks). */
    allowedFiles?: readonly MemoryKind[];
    root?: string;
    /** Date stamped on new entries; defaults to the moment of the write. */
    now?: Date;
  },
): AgentTool<any> {
  return {
    name: "memory",
    label: "memory",
    description: options.description,
    parameters,
    executionMode: "sequential",
    prepareArguments: (args) => prepareMemoryArguments(args, options.allowedFiles),
    execute: async (_toolCallId, params: any, _signal) => {
      const requested = params.file as MemoryKind | undefined;
      if (options.allowedFiles && requested && !options.allowedFiles.includes(requested)) {
        throw new Error(`This tool cannot edit ${requested}.md.`);
      }
      const result = await applyMemoryOperations(params.operations as MemoryOperation[], {
        file: requested ?? options.allowedFiles?.[0] ?? "memory",
        root: options.root,
        now: options.now,
        rejectSensitive: Boolean(options.allowedFiles),
      });
      const lines = [...result.messages];
      for (const section of result.sections) {
        if (section.entries.length === 0) continue;
        lines.push("", `## ${section.name}`, ...section.entries);
      }
      lines.push("", `${result.file}.md is now ${result.chars}/${result.limit} characters.`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          file: result.file,
          operations: result.messages.length,
          chars: result.chars,
          limit: result.limit,
        },
      };
    },
  };
}

export const memoryTool = buildMemoryTool(memoryParameters, {
  description: MEMORY_TOOL_DESCRIPTION,
});

/**
 * The background memory curator must never write soul.md: soul changes only on
 * an explicit user request, and the curator has no user to ask.
 *
 * `now` is the date of the conversation being consolidated, not the moment the
 * pass runs: a pass triggered after midnight must date its entries with the day
 * the turns happened, so memory.md and the daily note carry the same date.
 */
export function createMemoryOnlyTool(root?: string, now?: Date): AgentTool<any> {
  return buildMemoryTool(memoryOnlyParameters, {
    description: MEMORY_ONLY_TOOL_DESCRIPTION,
    allowedFiles: CURATOR_MEMORY_FILES,
    root,
    now,
  });
}
