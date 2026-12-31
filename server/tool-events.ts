/**
 * Structured tool lifecycle events shared by the agent loop, the SSE routes
 * and the session store, plus the preview strings shown in the UI.
 */

import type { AttachmentRef } from "./attachments.js";
import type { ToolCallRecord } from "./store.js";

export interface ToolStartEvent {
  id: string;
  name: string;
  args: unknown;
  argsPreview: string;
  startedAt: number;
}

export interface ToolEndEvent {
  id: string;
  name: string;
  isError: boolean;
  durationMs?: number;
  resultPreview: string;
  browserQueued?: boolean;
  savedPath?: string | null;
  truncated?: boolean;
  originalLength?: number;
  /** Set for the `react` tool: the glyph attached to the user's message. */
  reaction?: string;
  attachment?: AttachmentRef;
}

const TOOL_LABELS: Record<string, string> = {
  browser: "操作浏览器",
  delegate: "委派任务",
  web_search: "搜索网页",
  web_extract: "读取网页",
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  send_file: "发送附件",
  tool_search: "搜索 MCP 工具",
  skill_view: "查看技能",
  memory: "长期记忆",
  react: "贴表情",
  feed_interest: "动态兴趣",
  rail_tickets: "查询火车票",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

/** One-line argument summary: the query/URL/path/command for known tools, else the first string arg. */
export function previewToolArgs(name: string, args: unknown): string {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (name === "browser") return typeof record.action === "string" ? clipPreview(record.action) : "";
  if (name === "delegate") {
    if (record.action === "cancel") return "停止任务";
    return typeof record.prompt === "string" ? clipPreview(record.prompt) : "";
  }
  const preferred =
    name === "web_search"
      ? record.query
      : name === "web_extract"
        ? record.url
        : name === "bash"
          ? record.command
          : name === "read" || name === "write" || name === "edit"
            ? record.path
            : name === "skill_view"
              ? [record.name, record.path]
                  .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                  .join(" · ")
              : name === "memory"
                ? [record.file, record.action, record.section]
                    .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                    .join(" · ")
                : name === "feed_interest"
                  ? [record.action, record.text]
                      .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                      .join(" · ")
                  : name === "react"
                  ? record.emoji
                  : name === "rail_tickets"
                    ? [
                        [record.from, record.to]
                          .filter(
                            (item): item is string =>
                              typeof item === "string" && Boolean(item.trim()),
                          )
                          .join(" → "),
                        typeof record.date === "string" ? record.date : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : undefined;
  const value = preferred ?? Object.values(record).find((item) => typeof item === "string");
  if (typeof value !== "string") return "";
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > 160 ? `${clean.slice(0, 160)}…` : clean;
}

const RESULT_PREVIEW_MAX = 400;

export function clipPreview(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > RESULT_PREVIEW_MAX ? `${clean.slice(0, RESULT_PREVIEW_MAX)}…` : clean;
}

/** Bounded, model-facing-independent summary of a tool result for the transcript UI. */
export function previewToolResult(name: string, result: unknown): string {
  const details = (result as { details?: unknown } | undefined)?.details;
  if (name === "send_file") return clipPreview((details as { attachment?: AttachmentRef })?.attachment?.name ?? "");
  if (name === "browser") return ""; // A page snapshot belongs in tool context, not the UI preview.
  if (name.startsWith("mcp_")) {
    const mcp = details as { preview?: string } | undefined;
    if (typeof mcp?.preview === "string") return clipPreview(mcp.preview);
  }
  if (name === "tool_search") {
    const search = details as
      | { results?: Array<{ name?: string; server?: string }> }
      | undefined;
    if (Array.isArray(search?.results)) {
      return clipPreview(
        search.results
          .map((item) => [item.name, item.server].filter(Boolean).join(" · "))
          .join("\n"),
      );
    }
  }
  if (name === "skill_view") {
    const skill = details as { name?: string; path?: string | null; preview?: string } | undefined;
    if (skill?.name) {
      return clipPreview(
        [`技能 ${skill.name}${skill.path ? ` · ${skill.path}` : ""}`, skill.preview]
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  if (name === "web_search") {
    const results = (details as { results?: Array<{ title?: string; url?: string }> } | undefined)
      ?.results;
    if (Array.isArray(results)) {
      return clipPreview(
        results
          .slice(0, 3)
          .map((item) => [item.title, item.url].filter(Boolean).join(" — "))
          .join("\n"),
      );
    }
  }
  if (name === "web_extract") {
    const page = details as { title?: string; text?: string } | undefined;
    if (page) {
      return clipPreview([page.title, page.text?.slice(0, 240)].filter(Boolean).join("\n"));
    }
  }
  if (name === "read") {
    const file = details as { path?: string; preview?: string } | undefined;
    if (file) return clipPreview([file.path, file.preview].filter(Boolean).join("\n"));
  }
  if (name === "write") {
    const file = details as { path?: string; bytes?: number } | undefined;
    if (file?.path) return clipPreview(`已写入 ${file.path}${file.bytes ? `（${file.bytes} 字节）` : ""}`);
  }
  if (name === "edit") {
    const file = details as { path?: string; blocks?: number } | undefined;
    if (file?.path) return clipPreview(`已替换 ${file.blocks ?? 1} 处 · ${file.path}`);
  }
  if (name === "memory") {
    const memory = details as { message?: string } | undefined;
    if (memory?.message) return clipPreview(memory.message);
  }
  if (name === "react") {
    const reaction = details as { emoji?: string } | undefined;
    if (reaction?.emoji) return clipPreview(`已贴表情 ${reaction.emoji}`);
  }
  if (name === "feed_interest") {
    const interest = details as
      | { action?: string; added?: boolean; triggered?: boolean; entries?: string[] }
      | undefined;
    if (interest) {
      if (interest.action === "remove") return clipPreview("已删除动态兴趣");
      return clipPreview(
        [
          interest.added ? "已记录动态兴趣" : "动态兴趣已存在",
          interest.triggered ? "已触发更新" : undefined,
          interest.entries?.at(-1),
        ]
          .filter(Boolean)
          .join(" · "),
      );
    }
  }
  if (name === "rail_tickets") {
    const rail = details as
      | { date?: string; matched?: number; trains?: Array<{ train?: string }> }
      | undefined;
    if (rail) {
      const trains = (rail.trains ?? [])
        .slice(0, 3)
        .map((train) => train.train)
        .filter(Boolean)
        .join(" ");
      return clipPreview(
        [rail.date, rail.matched === undefined ? undefined : `${rail.matched} 趟`, trains]
          .filter(Boolean)
          .join(" · "),
      );
    }
  }
  if (name === "bash") {
    const command = details as { output?: string; exitCode?: number | null } | undefined;
    if (command) {
      const exit = command.exitCode === 0 || command.exitCode === null ? "" : `退出码 ${command.exitCode}\n`;
      return clipPreview(`${exit}${command.output ?? ""}`);
    }
  }
  if (typeof details === "string") return clipPreview(details);
  if (details === undefined || details === null) return "";
  try {
    return clipPreview(JSON.stringify(details));
  } catch {
    return "";
  }
}

export function toToolCallRecord(event: ToolStartEvent): ToolCallRecord {
  return {
    id: event.id,
    name: event.name,
    label: toolLabel(event.name),
    args: event.args,
    argsPreview: event.argsPreview,
    status: "running",
    startedAt: event.startedAt,
  };
}

export function applyToolEnd(record: ToolCallRecord | undefined, event: ToolEndEvent): void {
  if (!record) return;
  record.status = event.isError ? "error" : "done";
  record.durationMs = event.durationMs;
  record.resultPreview = event.resultPreview;
  record.isError = event.isError;
  record.savedPath = event.savedPath ?? null;
  record.truncated = event.truncated;
  record.originalLength = event.originalLength;
}
