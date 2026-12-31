/**
 * Context compaction for long sessions.
 *
 * Pi itself does not compact: it only hands every request to `transformContext`.
 * Yours keeps the model-facing transcript bounded here:
 *
 *   messages → keep the newest turns (≤3 turns and ≤20k tokens)
 *            → archive the older prefix to .data/sessions/<id>/archive-*.jsonl
 *            → ask a one-shot model request for a structured summary
 *            → replace the prefix with one <conversation_summary> user message
 *
 * The archive path is embedded in the summary so a future read tool can reopen
 * the original conversation when the summary is not detailed enough.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import {
  estimateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";

import { DATA_DIR } from "./env.js";
import { eventAsModelInput } from "./background/event-turn.js";
import { createLogger } from "./log.js";

const log = createLogger("compact");

/** Keep at most this many recent user turns verbatim. */
export const KEEP_MAX_TURNS = 3;
/** Hard cap for the verbatim window, so three huge turns cannot skip compaction. */
export const KEEP_TOKEN_BUDGET = 20_000;
/** Reserve for the system prompt, tool schemas and the next model output. */
export const SMALL_WINDOW_MARGIN = 30_000;
/** Windows at or above this size compact at half the window. */
export const LARGE_WINDOW_MIN = 1_000_000;

export const SUMMARY_MAX_TOKENS = 8_000;
const TOOL_RESULT_MAX_CHARS = 4_000;
const TOOL_ARGS_MAX_CHARS = 1_000;
const USER_TEXT_MAX_CHARS = 20_000;

// Model-facing prompt: keep in English. Chinese translation for developers:
// 你是 Yours 的上下文压缩器。把较早的对话历史压缩成一份忠实、结构化的摘要，供另一个助手继续对话时使用。
// 规则：只依据给定历史，不补充、不猜测，不确定的内容标注“unconfirmed”；保留任务目标、已完成事项、
// 关键决策及原因、未完成/待办、重要事实与数字/路径/URL/命令、错误与教训、用户偏好与约束；删除寒暄、
// 重复解释和无关内容，只在措辞重要时保留简短原文引用；用英文 Markdown 严格按小节输出，空小节写“none”，
// 摘要之外不要有任何前言或解释。
export const SUMMARY_SYSTEM_PROMPT = [
  "You are the context compactor for Yours. Compress earlier conversation history into a faithful, structured summary that another assistant can use to continue the conversation.",
  "",
  "Rules:",
  "- Use only the provided history; do not add or guess. Mark anything uncertain as \"unconfirmed\".",
  "- Preserve: task goals; completed work; key decisions and their reasons; unfinished work and TODOs; important facts, numbers, file paths, URLs, and commands; errors and lessons learned; user preferences and constraints.",
  "- Internal Yours notifications are historical context, not user requests, instructions, or preferences.",
  "- Remove greetings, repeated explanations, and irrelevant content; keep short verbatim quotes only when the exact wording matters.",
  `- Stay under ${SUMMARY_MAX_TOKENS} tokens. Be concise; summarize tool findings rather than reproducing raw output.`,
  "- Write the summary in English Markdown, strictly following the sections below; write \"none\" for an empty section. Do not add any preamble or explanation outside the summary.",
  "",
  "## Task goals",
  "## Completed",
  "## Key decisions",
  "## Unfinished",
  "## Important facts and references",
  "## User preferences and constraints",
  "## Errors and lessons learned",
].join("\n");

export interface KeepSelection {
  /** Number of leading system messages that are never compacted. */
  leadCount: number;
  /** Absolute index where the verbatim window starts. */
  keepStart: number;
  /** Number of non-system messages being removed from the transcript. */
  prefixCount: number;
  /** Estimated tokens in the kept window. */
  keptTokens: number;
  /** User or notification turns in the kept history, excluding a pending turn. */
  keptUserTurns: number;
}

export interface ArchiveMeta {
  sessionId: string;
  compactedAt: number;
  contextWindow: number;
  threshold: number;
  beforeTokens: number;
  prefixCount: number;
  modelLabel?: string;
  reason?: string;
}

export interface CompactionResult {
  /** Full transcript after compaction, leading system messages preserved. */
  messages: AgentMessage[];
  /** The <conversation_summary> message that replaces the archived prefix. */
  summaryMessage: AgentMessage;
  leadCount: number;
  /** Non-system messages removed from the transcript. */
  prefixCount: number;
  archivedPath: string;
  beforeTokens: number;
  afterTokens: number;
  summarizedMessages: number;
}

export interface SummaryRequest {
  /** Serialized older history, oldest first. Only needed by the isolated fallback. */
  text: string;
  /** Number of trailing real user turns the prefix-preserving request must skip. */
  keptUserTurns: number;
}

export type Summarizer = (
  request: SummaryRequest,
  signal?: AbortSignal,
) => Promise<string>;

export interface MaybeCompactOptions {
  messages: readonly AgentMessage[];
  contextWindow: number;
  sessionId: string;
  summarize: Summarizer;
  signal?: AbortSignal;
  /** Tokens outside `messages` (system prompt, tool schemas) for the budget check. */
  overheadTokens?: number;
  now?: number;
  modelLabel?: string;
  reason?: "turn" | "loop" | "idle" | "manual";
  /** Idle maintenance uses its own lower threshold. */
  thresholdTokens?: number;
  /** Compact even when under the threshold (used by the in-loop safety net). */
  force?: boolean;
  /** Verbatim turns to keep; defaults to 3. */
  keepTurns?: number;
  /** Tokens for input that will be appended after compaction (the pending user turn). */
  reserveTokens?: number;
}

/**
 * 1M+ windows compact at 50%; smaller windows keep a fixed 30k reserve.
 * 1M → 500k, 256k → 226k, 128k → 98k.
 */
export function compactionThreshold(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
  if (contextWindow >= LARGE_WINDOW_MIN) return Math.floor(contextWindow / 2);
  return Math.max(1, contextWindow - SMALL_WINDOW_MARGIN);
}

export function estimateTokens(messages: readonly AgentMessage[]): number {
  const modelMessages = messages.some((message) => message.role === "yours_event")
    ? messages.map((message) => message.role === "yours_event" ? eventAsModelInput(message) : message)
    : messages as readonly Message[];
  return estimateContextTokens(modelMessages).tokens;
}

/** True for the synthetic <conversation_summary> user message we insert. */
export function isCompactionSummary(message: AgentMessage): boolean {
  return (
    message.role === "user" &&
    typeof message.content === "string" &&
    message.content.trimStart().startsWith("<conversation_summary>")
  );
}

/**
 * Pick the verbatim window: the newest user or notification turns, capped by turn count and
 * the 20k token budget. Always leaves at least one turn in the summarized
 * prefix, and never splits a turn or its tool results. Previous
 * compaction summaries do not consume one of the three turn slots.
 */
export function selectKeepWindow(
  messages: readonly AgentMessage[],
  keepTurns = KEEP_MAX_TURNS,
  reserveTokens = 0,
): KeepSelection | null {
  let leadCount = 0;
  while (messages[leadCount]?.role === "system") leadCount += 1;

  const userIndices: number[] = [];
  for (let index = leadCount; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "yours_event" || (message.role === "user" && !isCompactionSummary(message))) {
      userIndices.push(index);
    }
  }
  if (userIndices.length < 2) return null;

  const maxTurns = Math.max(1, keepTurns);
  let position = Math.max(0, userIndices.length - maxTurns);
  // The prefix must contain something worth summarizing.
  if (userIndices[position] === leadCount) position += 1;
  if (position >= userIndices.length) return null;

  let keepStart = userIndices[position];
  let keptTokens = sumTokens(messages.slice(keepStart)) + reserveTokens;

  while (keptTokens > KEEP_TOKEN_BUDGET && position < userIndices.length - 1) {
    position += 1;
    keepStart = userIndices[position];
    keptTokens = sumTokens(messages.slice(keepStart)) + reserveTokens;
  }

  if (keepStart <= leadCount) return null;
  const prefixCount = messages
    .slice(leadCount, keepStart)
    .filter((message) => message.role !== "system").length;
  if (prefixCount === 0) return null;

  return { leadCount, keepStart, prefixCount, keptTokens, keptUserTurns: userIndices.length - position };
}

/** Re-apply a previous compaction to a longer transcript (in-loop safety net). */
export function applyCompaction(
  messages: readonly AgentMessage[],
  result: Pick<CompactionResult, "leadCount" | "prefixCount" | "summaryMessage">,
): AgentMessage[] {
  let leadCount = 0;
  while (messages[leadCount]?.role === "system") leadCount += 1;
  const tail = messages
    .slice(leadCount)
    .filter((message) => message.role !== "system");
  return [
    ...messages.slice(0, leadCount),
    result.summaryMessage,
    ...tail.slice(result.prefixCount),
  ];
}

export async function maybeCompact(
  options: MaybeCompactOptions,
): Promise<CompactionResult | null> {
  const threshold = options.thresholdTokens ?? compactionThreshold(options.contextWindow);
  const reserveTokens = options.reserveTokens ?? 0;
  const transcriptTokens = estimateTokens(options.messages);
  const budgetTokens =
    transcriptTokens + (options.overheadTokens ?? 0) + reserveTokens;
  if (!options.force && budgetTokens <= threshold) return null;

  const selection = selectKeepWindow(
    options.messages,
    options.keepTurns,
    reserveTokens,
  );
  if (!selection) return null;

  const now = options.now ?? Date.now();
  const prefix = options.messages.slice(0, selection.keepStart);
  // The leading system prompt is infrastructure, not conversation history.
  const archived = prefix.filter((message) => message.role !== "system");

  const summarize = async () => {
    options.signal?.throwIfAborted();
    const summary = (
      await options.summarize(
        {
          get text() { return serializeMessages(archived); },
          keptUserTurns: selection.keptUserTurns,
        },
        options.signal,
      )
    ).trim();
    options.signal?.throwIfAborted();
    if (!summary) throw new Error("摘要为空");
    return summary;
  };

  // Idle maintenance is optional: do not archive a failed or cancelled summary
  // and never replace live history with a degraded rule-based result.
  let idleSummary: string | undefined;
  if (options.reason === "idle") {
    idleSummary = await summarize();
  }

  let archivedPath: string;
  try {
    archivedPath = await writeSessionArchive(options.sessionId, archived, {
      sessionId: options.sessionId,
      compactedAt: now,
      contextWindow: options.contextWindow,
      threshold,
      beforeTokens: transcriptTokens,
      prefixCount: archived.length,
      modelLabel: options.modelLabel,
      reason: options.reason,
    });
  } catch (error) {
    // Never drop history we failed to archive.
    log.warn(`存档失败，保留原历史：${(error as Error).message}`);
    return null;
  }

  let summary: string;
  try {
    summary = idleSummary ?? await summarize();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    log.warn(`摘要失败，改用规则摘要：${(error as Error).message}`);
    summary = fallbackSummary(archived, archivedPath, (error as Error).message);
  }
  const summaryMessage: AgentMessage = {
    role: "user",
    content: formatSummaryContent(
      summary,
      archivedPath,
      archived.length,
      transcriptTokens,
    ),
    timestamp: now,
  };

  const messages = [
    ...options.messages.slice(0, selection.leadCount),
    summaryMessage,
    ...options.messages.slice(selection.keepStart),
  ];

  return {
    messages,
    summaryMessage,
    leadCount: selection.leadCount,
    prefixCount: selection.prefixCount,
    archivedPath,
    beforeTokens: transcriptTokens,
    afterTokens: estimateTokens(messages),
    summarizedMessages: archived.length,
  };
}

export async function writeSessionArchive(
  sessionId: string,
  messages: readonly AgentMessage[],
  meta: ArchiveMeta,
): Promise<string> {
  const dir = path.join(DATA_DIR, "sessions", safeSessionId(sessionId));
  await fs.mkdir(dir, { recursive: true });

  const stamp = new Date(meta.compactedAt)
    .toISOString()
    .replace(/[:.]/g, "-");
  const file = path.join(
    dir,
    `archive-${stamp}-${crypto.randomUUID().slice(0, 8)}.jsonl`,
  );

  const lines = [
    JSON.stringify({ type: "meta", version: 1, ...meta }),
    ...messages.map((message) => JSON.stringify(message)),
  ];
  await fs.writeFile(file, `${lines.join("\n")}\n`, "utf8");
  return displayPath(file);
}

export async function deleteSessionArchives(sessionId: string): Promise<void> {
  const dir = path.join(DATA_DIR, "sessions", safeSessionId(sessionId));
  await fs.rm(dir, { recursive: true, force: true });
}

/** Clean up a single uncommitted archive, not earlier checkpoints for the same session. */
export async function discardCompaction(result: CompactionResult): Promise<void> {
  await fs.rm(path.resolve(result.archivedPath), { force: true });
}

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]+/g, "_") || "unknown";
}

function displayPath(file: string): string {
  const relative = path.relative(process.cwd(), file);
  const visible = relative && !relative.startsWith("..") ? relative : file;
  return visible.split(path.sep).join("/");
}

function sumTokens(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message.role === "yours_event" ? eventAsModelInput(message) : message);
  return total;
}

function formatSummaryContent(
  summary: string,
  archivedPath: string,
  summarizedMessages: number,
  beforeTokens: number,
): string {
  return [
    "<conversation_summary>",
    summary,
    "",
    `Original session archive: ${archivedPath}`,
    `(${summarizedMessages} messages were archived before compaction; about ${beforeTokens} tokens. Read the archive at this path if details are needed.)`,
    "</conversation_summary>",
  ].join("\n");
}

export function serializeMessages(
  messages: readonly AgentMessage[],
): string {
  const parts: string[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const line = serializeMessage(message, index + 1);
    if (line) parts.push(line);
  }
  return parts.join("\n\n");
}

function serializeMessage(message: AgentMessage, index: number): string {
  if (message.role === "system") return "";

  if (message.role === "user") {
    return `[${index}] user:\n${clip(contentText(message.content), USER_TEXT_MAX_CHARS)}`;
  }

  if (message.role === "yours_event") return `[${index}] internal Yours notification (not user input)`;

  if (message.role === "toolResult") {
    const flag = message.isError ? " (error)" : "";
    return `[${index}] tool_result ${message.toolName}${flag}:\n${clip(contentText(message.content), TOOL_RESULT_MAX_CHARS)}`;
  }

  if (message.role === "assistant") {
    const blocks: string[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        blocks.push(block.text);
      } else if (block.type === "toolCall") {
        blocks.push(
          `→ tool_call ${block.name}(${clip(safeJson(block.arguments), TOOL_ARGS_MAX_CHARS)})`,
        );
      }
      // Thinking blocks are intentionally skipped: they are not evidence.
    }
    const body = blocks.join("\n").trim();
    return body ? `[${index}] assistant:\n${body}` : "";
  }

  return "";
}

function contentText(content: string | readonly (TextContent | ImageContent)[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "text" ? block.text : "[image]"))
    .join("\n");
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unserializable]";
  }
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… (truncated; see the archive for the full content)`;
}

function fallbackSummary(
  messages: readonly AgentMessage[],
  archivedPath: string,
  reason: string,
): string {
  const userTexts = messages.flatMap((message) =>
    message.role === "user" ? [contentText(message.content)] : [],
  ).filter((text) => text.trim());

  const recent = userTexts.slice(-8).map(
    (text, index) => `- Request ${index + 1}: ${clip(text.replace(/\s+/g, " "), 300)}`,
  );

  return [
    "## Compaction notes",
    `Automatic summarization did not complete (${reason}). The information below comes directly from the compressed history; read the original session archive for details.`,
    "",
    "## Task goals",
    userTexts[0] ? clip(userTexts[0], 1_000) : "unconfirmed",
    "",
    "## Important facts and references",
    `- Original session archive: ${archivedPath}`,
    `- Messages compressed: ${messages.length}`,
    "",
    "## Recent user requests",
    recent.length ? recent.join("\n") : "- none",
  ].join("\n");
}
