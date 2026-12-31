/**
 * Formatting for background memory consolidation.
 *
 * Everything here produces model-facing text, so all fixed labels are English.
 * Conversation text itself is kept in its original language. Long user,
 * assistant and tool output is clipped; the raw transcript remains in
 * .data/sessions/session-<id>.jsonl for later retrieval, outside the curator's
 * workspace.
 */

import type { ChatMessage } from "./store.js";

export const MESSAGE_MAX_CHARS = 3_000;
export const TOOL_ARGS_MAX_CHARS = 400;
export const TOOL_RESULT_MAX_CHARS = 600;

export interface PendingTurnMessage {
  message: ChatMessage;
  /** Index in the session's completed message array. */
  index: number;
}

export interface PendingTurn {
  sessionId: string;
  sessionTitle: string;
  /** Local date of the turn's first message; a turn crossing midnight stays with its start date. */
  date: string;
  startAt: number;
  endAt: number;
  messages: PendingTurnMessage[];
}

export interface SessionBatchBlock {
  sessionId: string;
  title: string;
  turns: PendingTurn[];
}

export function formatLocalDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Local noon of a `YYYY-MM-DD` date. Noon, because `new Date("YYYY-MM-DD")`
 * is parsed as UTC midnight and lands on the previous day in negative offsets.
 */
export function parseLocalDate(date: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid local date "${date}"; expected YYYY-MM-DD.`);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
}

export function formatLocalDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${formatLocalDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatLocalTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… (truncated)`;
}

/** Session titles come from user text; keep them on one line and out of tag syntax. */
export function safeSessionTitle(title: string): string {
  const normalized = title.replace(/\s+/g, " ").replace(/[<>]/g, "").trim().slice(0, 120);
  return normalized || "(untitled)";
}

function toolLine(message: ChatMessage): string[] {
  const calls = message.toolCalls ?? [];
  const lines: string[] = [];
  for (const call of calls) {
    if (call.name === "react") continue;
    const args = call.argsPreview?.trim() || "{}";
    if (call.isError || call.status === "error") {
      const reason = call.resultPreview?.trim() || "failed";
      lines.push(
        `(tool ${call.name} ${clipText(args, TOOL_ARGS_MAX_CHARS)} → error: ${clipText(reason, TOOL_RESULT_MAX_CHARS)})`,
      );
      continue;
    }
    const result = call.resultPreview?.trim();
    lines.push(
      `(tool ${call.name} ${clipText(args, TOOL_ARGS_MAX_CHARS)}${result ? ` → ${clipText(result, TOOL_RESULT_MAX_CHARS)}` : ""})`,
    );
  }
  return lines;
}

function messageText(message: ChatMessage, maxChars: number): string {
  const attached = message.attachments?.length
    ? `(attached: ${message.attachments.map((item) => item.name).join(", ")})`
    : "";
  const body = [clipText(message.content.trim(), maxChars), attached].filter(Boolean).join("\n");
  const tools = toolLine(message);
  if (!body && tools.length === 0) return "";
  const label = message.role === "user" ? "user" : "assistant";
  return [`[${formatLocalDateTime(message.createdAt)}] ${label}:`, body, ...tools]
    .filter((line, index) => index !== 1 || line.length > 0)
    .join("\n");
}

/** One turn, without a session header; used for batch files and size estimates. */
export function serializeTurn(turn: PendingTurn): string {
  return turn.messages
    .map(({ message }) => messageText(message, MESSAGE_MAX_CHARS))
    .filter(Boolean)
    .join("\n\n");
}

/** Block-local alias shared by the batch file and the daily block. */
export function sessionAlias(index: number): string {
  return `s${index + 1}`;
}

/** One read-only file containing only this session's turns from the current batch. */
export function serializeSessionBlock(block: SessionBatchBlock, index: number): string {
  // The ordinary read tool rejects binary files; render any transcript NULs as text.
  return [`# Session ${sessionAlias(index)}`, ...block.turns.map(serializeTurn).filter(Boolean)]
    .join("\n\n")
    .replaceAll("\0", "\\0");
}
