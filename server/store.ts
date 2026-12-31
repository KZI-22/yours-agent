/**
 * Session persistence.
 *
 * Sessions are kept in memory for the life of the process, but they are stored
 * as one JSONL file per session plus a small index:
 *
 *   .data/sessions/index.json          sidebar metadata (id, title, timestamps)
 *   .data/sessions/session-<id>.jsonl  typed records: session, messages, pi
 *
 * The old single `.data/sessions.json` is migrated once and renamed to
 * `sessions.json.migrated`, so a restart never loses the previous data. Keeping
 * one file per session means a save only touches the sessions that changed,
 * instead of serialising every conversation on every turn.
 *
 * JSONL is append-friendly: a normal turn appends the new display messages and
 * the new raw pi transcript entries. A rewrite only happens when a session
 * shrinks or its transcript prefix is replaced (for example regeneration or
 * compaction), or when the file was left without a trailing newline.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, SESSIONS_FILE } from "./env.js";
import { atomicWriteFile } from "./file-writes.js";
import { createLogger } from "./log.js";
import type { AttachmentRef } from "./attachments.js";

const log = createLogger("store");

export type ChatRole = "user" | "assistant";

export type ToolCallStatus = "running" | "done" | "error";

/** Display/persistence record for one tool call inside an assistant message. */
export interface ToolCallRecord {
  id: string;
  name: string;
  label: string;
  args: unknown;
  argsPreview: string;
  status: ToolCallStatus;
  startedAt: number;
  durationMs?: number;
  resultPreview?: string;
  isError?: boolean;
  savedPath?: string | null;
  truncated?: boolean;
  originalLength?: number;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  /** Provider-returned thinking text, separate from the answer and raw transcript. */
  thinking?: string;
  /** Emoji reaction the agent attached to this user message via the `react` tool. */
  reaction?: string;
  /** Feed post or inbox message the user chose to discuss. */
  quote?: { postId: string; title: string } | { messageId: string; title: string } | { taskId: string; title: string };
  /** Files and images attached to this message. */
  attachments?: AttachmentRef[];
  /** Sent from the real-time voice conversation. */
  voice?: boolean;
  modelLabel?: string;
  /** Marks an assistant reply to an internal delivery, not a user turn. */
  eventReplyTo?: string;
  /** Regenerating a browser acknowledgement would resubmit the user's task. */
  browserQueued?: boolean;
  createdAt: number;
  toolCalls?: ToolCallRecord[];
}

export interface Session {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  /** Raw pi transcript entries, excluding the system prompt. */
  piMessages: unknown[];
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  preview: string;
  messageCount: number;
  latestEventReplyId?: string;
}

interface SessionIndexEntry {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  preview: string;
  messageCount: number;
}

/** How much of one session has already reached its JSONL file. */
interface PersistedSession {
  exists: boolean;
  endsWithNewline: boolean;
  messageCount: number;
  latestEventReplyId?: string;
  messages: ChatMessage[];
  piMessages: unknown[];
}

const sessions = new Map<string, Session>();
const persisted = new Map<string, PersistedSession>();
const dirty = new Set<string>();
const pendingDeletes = new Set<string>();

let dataDir = DATA_DIR;
let legacyFile = SESSIONS_FILE;
let loaded = false;
let indexDirty = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saving = Promise.resolve();

function sessionsDir(): string {
  return path.join(dataDir, "sessions");
}

function indexFile(): string {
  return path.join(sessionsDir(), "index.json");
}

/** Mirrors context-compaction's archive directory naming. */
function safeSessionId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, "_") || "unknown";
}

function sessionFile(id: string): string {
  return path.join(sessionsDir(), `session-${safeSessionId(id)}.jsonl`);
}

function markIndexDirty(): void {
  indexDirty = true;
  scheduleSave();
}

function markDirty(id: string): void {
  dirty.add(id);
  markIndexDirty();
}

function persistedFromSession(session: Session, endsWithNewline: boolean): PersistedSession {
  return {
    exists: true,
    endsWithNewline,
    messageCount: session.messages.length,
    latestEventReplyId: findLatestEventReply(session.messages),
    messages: [...session.messages],
    piMessages: [...session.piMessages],
  };
}

/** True when `snapshot` is still a prefix of `current` (same object references). */
function prefixSame(current: readonly unknown[], snapshot: readonly unknown[]): boolean {
  if (snapshot.length > current.length) return false;
  for (let index = 0; index < snapshot.length; index += 1) {
    if (current[index] !== snapshot[index]) return false;
  }
  return true;
}

function sessionLines(
  session: Session,
  fromMessage: number,
  fromPi: number,
  includeHeader: boolean,
): string {
  const lines: string[] = [];
  if (includeHeader) lines.push(JSON.stringify({ t: "s", v: session.id }));
  for (let index = fromMessage; index < session.messages.length; index += 1) {
    lines.push(JSON.stringify({ t: "m", v: session.messages[index] }));
  }
  for (let index = fromPi; index < session.piMessages.length; index += 1) {
    lines.push(JSON.stringify({ t: "p", v: session.piMessages[index] }));
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

interface ParsedSession {
  headerId: string | null;
  messages: ChatMessage[];
  piMessages: unknown[];
}

function parseSessionText(text: string): ParsedSession {
  const messages: ChatMessage[] = [];
  const piMessages: unknown[] = [];
  let headerId: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: { t?: unknown; v?: unknown };
    try {
      record = JSON.parse(trimmed) as { t?: unknown; v?: unknown };
    } catch {
      // A crash can leave one partial line. Ignore it: the next rewrite drops
      // it, and the rest of the session is still readable.
      continue;
    }
    if (record.t === "s" && typeof record.v === "string") {
      headerId = record.v;
    } else if (record.t === "m" && record.v && typeof record.v === "object") {
      messages.push(record.v as ChatMessage);
    } else if (record.t === "p") {
      piMessages.push(record.v);
    }
  }
  return { headerId, messages, piMessages };
}

function firstUserTitle(messages: readonly ChatMessage[]): string {
  const message = messages.find(
    (item) => item.role === "user" && (item.content.trim() || item.attachments?.length),
  );
  if (!message) return "新对话";
  return (
    message.content.replace(/\s+/g, " ").trim().slice(0, 36) ||
    message.attachments?.[0]?.name.slice(0, 36) ||
    "新对话"
  );
}

function sessionFromText(
  fallbackId: string,
  text: string,
  indexed: ReadonlyMap<string, SessionIndexEntry>,
): Session {
  const parsed = parseSessionText(text);
  const id = parsed.headerId ?? fallbackId;
  const entry = indexed.get(id);
  const firstCreatedAt = parsed.messages[0]?.createdAt;
  const lastCreatedAt = parsed.messages.at(-1)?.createdAt;
  const createdAt = entry?.createdAt ?? firstCreatedAt ?? Date.now();
  return {
    id,
    title: entry?.title ?? firstUserTitle(parsed.messages),
    createdAt,
    updatedAt: Math.max(entry?.updatedAt ?? 0, lastCreatedAt ?? 0, createdAt),
    messages: parsed.messages,
    piMessages: parsed.piMessages,
  };
}

function toIndexEntry(session: Session): SessionIndexEntry {
  const last = session.messages.at(-1);
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    preview: last ? messagePreview(last) : "",
    messageCount: session.messages.length,
  };
}

function isIndexEntry(value: unknown): value is SessionIndexEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<SessionIndexEntry>;
  return (
    typeof entry.id === "string" &&
    typeof entry.title === "string" &&
    typeof entry.createdAt === "number" &&
    typeof entry.updatedAt === "number" &&
    typeof entry.preview === "string" &&
    typeof entry.messageCount === "number"
  );
}

async function readIndex(): Promise<SessionIndexEntry[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(indexFile(), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isIndexEntry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`could not read session index: ${(error as Error).message}`);
    }
    return [];
  }
}

async function writeIndex(): Promise<void> {
  const entries = [...sessions.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(toIndexEntry);
  indexDirty = false;
  await atomicWriteFile(indexFile(), `${JSON.stringify(entries, null, 2)}\n`);
}

async function readSessionFiles(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    return names.filter((name) => name.startsWith("session-") && name.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`could not list sessions: ${(error as Error).message}`);
    }
    return [];
  }
}

/** Persist one dirty session, appending when the in-memory prefix is unchanged. */
async function persistSession(session: Session, atomic = false): Promise<void> {
  // A reply can arrive during any await. Only acknowledge the exact prefix we write.
  const next = persistedFromSession(session, true);
  const snapshot = { ...session, messages: next.messages, piMessages: next.piMessages };
  const state = persisted.get(session.id);
  const file = sessionFile(session.id);
  let appendable = Boolean(
    !atomic && state?.exists &&
      state.endsWithNewline &&
      prefixSame(snapshot.messages, state.messages) &&
      prefixSame(snapshot.piMessages, state.piMessages),
  );
  if (appendable) {
    try {
      await fs.access(file);
    } catch {
      appendable = false;
    }
  }

  if (appendable) {
    const chunk = sessionLines(
      snapshot,
      state!.messageCount,
      state!.piMessages.length,
      false,
    );
    if (!chunk) return;
    try {
      await fs.appendFile(file, chunk, "utf8");
      persisted.set(session.id, next);
      return;
    } catch (error) {
      log.warn(`append to ${file} failed, rewriting: ${(error as Error).message}`);
    }
  }

  await atomicWriteFile(file, sessionLines(snapshot, 0, 0, true));
  persisted.set(session.id, next);
}

/** Move the old single-file store aside; never delete it. */
async function renameLegacyFile(): Promise<string> {
  let target = `${legacyFile}.migrated`;
  try {
    await fs.access(target);
    target = `${legacyFile}.migrated-${Date.now()}`;
  } catch {
    // No previous migration.
  }
  await fs.rename(legacyFile, target);
  return target;
}

async function migrateLegacy(): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(legacyFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`could not read ${legacyFile}: ${(error as Error).message}`);
    }
    return;
  }

  let parsed: Session[];
  try {
    parsed = JSON.parse(raw) as Session[];
  } catch (error) {
    log.warn(`could not parse ${legacyFile}; leaving it untouched: ${(error as Error).message}`);
    return;
  }
  if (!Array.isArray(parsed)) {
    log.warn(`${legacyFile} is not a session array; leaving it untouched`);
    return;
  }

  for (const item of parsed) {
    if (!item?.id) continue;
    const session: Session = {
      ...item,
      messages: Array.isArray(item.messages) ? item.messages : [],
      piMessages: Array.isArray(item.piMessages) ? item.piMessages : [],
    };
    sessions.set(session.id, session);
    dirty.add(session.id);
    indexDirty = true;
  }

  try {
    const complete = await flush();
    if (!complete) {
      await removeNewSessionFiles();
      log.warn(`session migration incomplete; ${legacyFile} was kept`);
      return;
    }
    const target = await renameLegacyFile();
    log.info(`migrated ${sessions.size} session(s) to ${sessionsDir()}; old store → ${target}`);
  } catch (error) {
    await removeNewSessionFiles();
    log.warn(`session migration failed; ${legacyFile} was kept: ${(error as Error).message}`);
  }
}

/** Roll back a failed migration; only used when the directory had no session files. */
async function removeNewSessionFiles(): Promise<void> {
  const dir = sessionsDir();
  try {
    const names = await fs.readdir(dir);
    await Promise.all(
      names
        .filter((name) => name === "index.json" || (name.startsWith("session-") && name.endsWith(".jsonl")))
        .map((name) => fs.rm(path.join(dir, name), { force: true })),
    );
  } catch {
    // Best effort; the legacy file is still intact either way.
  }
  sessions.clear();
  persisted.clear();
  dirty.clear();
  indexDirty = false;
}

export async function loadSessions(): Promise<void> {
  if (loaded) return;
  loaded = true;

  const dir = sessionsDir();
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    log.warn(`could not create ${dir}: ${(error as Error).message}`);
    return;
  }

  const files = await readSessionFiles(dir);
  if (files.length === 0) {
    await migrateLegacy();
    if (sessions.size === 0) {
      // A crash can leave an index with no JSONL files behind. Drop it so the
      // next start does not keep reading stale sidebar entries.
      try {
        await writeIndex();
      } catch (error) {
        log.warn(`could not reset session index: ${(error as Error).message}`);
      }
    }
    return;
  }

  const index = await readIndex();
  const indexed = new Map(index.map((entry) => [entry.id, entry]));
  let needsIndex = index.length === 0;

  for (const name of files) {
    const fallbackId = name.slice("session-".length, -".jsonl".length);
    try {
      const text = await fs.readFile(path.join(dir, name), "utf8");
      const session = sessionFromText(fallbackId, text, indexed);
      sessions.set(session.id, session);
      persisted.set(session.id, persistedFromSession(session, text.length === 0 || text.endsWith("\n")));
      const known = indexed.get(session.id) ?? indexed.get(fallbackId);
      indexed.delete(session.id);
      indexed.delete(fallbackId);
      // A crash can write JSONL lines but not the index. Rebuild when the
      // message count disagrees so previews and timestamps catch up.
      if (!known || known.messageCount !== session.messages.length) needsIndex = true;
    } catch (error) {
      log.warn(`could not load ${name}: ${(error as Error).message}`);
      needsIndex = true;
    }
  }

  // Entries without a file are stale; rebuild the index from what is on disk.
  if (indexed.size > 0) needsIndex = true;
  if (needsIndex) {
    try {
      await writeIndex();
    } catch (error) {
      log.warn(`could not rebuild session index: ${(error as Error).message}`);
    }
  }
  if (files.length > 0) log.info(`loaded ${sessions.size} session(s) from ${dir}`);
}

export function listSessions(): SessionSummary[] {
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(sessionSummary);
}

function findLatestEventReply(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].eventReplyTo) return messages[i].id;
  }
}

export function sessionSummary(session: Session): SessionSummary {
  const last = session.messages.at(-1);
  return { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt,
    preview: last ? messagePreview(last) : "", messageCount: session.messages.length,
    latestEventReplyId: persisted.get(session.id)?.latestEventReplyId };
}

/** Sidebar preview: the text, else what was attached, else the first tool. */
export function messagePreview(message: ChatMessage): string {
  const text = message.content.replace(/\s+/g, " ").trim();
  if (text) return text.slice(0, 90);
  if (message.attachments?.length) return attachmentLabel(message.attachments);
  return message.toolCalls?.[0]?.label ?? "";
}

function attachmentLabel(attachments: readonly AttachmentRef[]): string {
  const images = attachments.filter((item) => item.kind === "image").length;
  if (images === attachments.length) return images === 1 ? "[图片]" : `[${images} 张图片]`;
  const first = attachments.find((item) => item.kind !== "image")!;
  return attachments.length === 1 ? `[文件] ${first.name}` : `[${attachments.length} 个附件] ${first.name}`;
}

/** Every attachment id referenced by a session's visible messages. */
export function sessionAttachmentIds(session: Session): string[] {
  return session.messages.flatMap((message) => message.attachments?.map((item) => item.id) ?? []);
}

/** Background notifications are not new foreground activity. */
export function latestForegroundId(session: Session) {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (!session.messages[i].eventReplyTo) return session.messages[i].id;
  }
  return undefined;
}

export function getSession(id: string): Session | undefined {
  return sessions.get(id);
}

/** Every session, oldest first. Used by background consolidation, not the UI. */
export function allSessions(): Session[] {
  return [...sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function createSession(title = "新对话"): Session {
  const now = Date.now();
  const session: Session = {
    id: crypto.randomUUID(),
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
    piMessages: [],
  };
  sessions.set(session.id, session);
  pendingDeletes.delete(session.id);
  markDirty(session.id);
  return session;
}

export function deleteSession(id: string): boolean {
  const existed = sessions.delete(id);
  if (!existed) return false;
  dirty.delete(id);
  persisted.delete(id);
  pendingDeletes.add(id);
  // Best effort now; flush retries if this fails.
  void fs.rm(sessionFile(id), { force: true }).catch((error) => {
    log.warn(`could not remove ${sessionFile(id)}: ${(error as Error).message}`);
  });
  markIndexDirty();
  return true;
}

export function renameSession(id: string, title: string): Session | undefined {
  const session = sessions.get(id);
  if (!session) return undefined;
  session.title = title.trim().slice(0, 80) || "新对话";
  session.updatedAt = Date.now();
  markDirty(id);
  return session;
}

export function touchSession(session: Session) {
  session.updatedAt = Date.now();
  markDirty(session.id);
}

export function appendMessage(session: Session, message: ChatMessage) {
  session.messages.push(message);
  session.updatedAt = Date.now();
  if (session.title === "新对话" && message.role === "user") {
    session.title = message.content.replace(/\s+/g, " ").trim().slice(0, 36)
      || message.attachments?.[0]?.name.slice(0, 36)
      || "新对话";
  }
  markDirty(session.id);
}

export function setPiMessages(session: Session, messages: unknown[]) {
  session.piMessages = messages;
  markDirty(session.id);
}

/** Save the notification and raw transcript together, then publish them to readers. */
export function commitEventReply(session: Session, message: ChatMessage, piMessages: unknown[]): Promise<void> {
  const commit = saving.then(async () => {
    if (sessions.get(session.id) !== session) return;
    const snapshot = { ...session, updatedAt: Math.max(session.updatedAt, message.createdAt),
      messages: [...session.messages, message], piMessages };
    await persistSession(snapshot, true);
    if (sessions.get(session.id) !== session) {
      persisted.delete(session.id);
      await fs.rm(sessionFile(session.id), { force: true });
      return;
    }
    session.messages = snapshot.messages;
    session.piMessages = piMessages;
    session.updatedAt = Math.max(session.updatedAt, snapshot.updatedAt);
    markIndexDirty();
  });
  saving = commit.catch(() => undefined);
  return commit;
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving = saving.then(async () => {
      await flush();
    }).catch((error) => {
      log.warn(`save failed: ${(error as Error).message}`);
    });
  }, 120);
}

/** Write dirty sessions and the index. Returns false when any write failed. */
export async function flush(): Promise<boolean> {
  await fs.mkdir(sessionsDir(), { recursive: true });
  let failed = false;

  for (const id of [...dirty]) {
    dirty.delete(id);
    const session = sessions.get(id);
    if (!session) continue;
    try {
      await persistSession(session);
    } catch (error) {
      dirty.add(id);
      failed = true;
      log.warn(`could not save session ${id}: ${(error as Error).message}`);
    }
  }

  for (const id of [...pendingDeletes]) {
    pendingDeletes.delete(id);
    try {
      await fs.rm(sessionFile(id), { force: true });
    } catch (error) {
      pendingDeletes.add(id);
      failed = true;
      log.warn(`could not remove session ${id}: ${(error as Error).message}`);
    }
  }

  // The index describes the JSONL files, so it must not claim data that a
  // failed session write did not reach disk.
  if (loaded && indexDirty && !failed && !dirty.size && !pendingDeletes.size) {
    try {
      await writeIndex();
    } catch (error) {
      failed = true;
      log.warn(`could not write session index: ${(error as Error).message}`);
    }
  }
  if (failed) indexDirty = true;
  return !failed;
}

export async function flushNow(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const commit = saving.then(flush);
  saving = commit.then(() => undefined, () => undefined);
  await commit;
}

/**
 * Test seam: point the store at a temporary directory and clear all module
 * state. Production always uses DATA_DIR / SESSIONS_FILE.
 */
export async function configureStoreForTests(root: string): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  await saving.catch(() => undefined);
  dataDir = path.resolve(root);
  legacyFile = path.join(dataDir, "sessions.json");
  sessions.clear();
  persisted.clear();
  dirty.clear();
  pendingDeletes.clear();
  loaded = false;
  indexDirty = false;
  saving = Promise.resolve();
}
