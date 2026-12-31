/**
 * Local workspace tools: read, write and edit.
 *
 * They run with the server user's permissions, so every path is resolved
 * against the configured workspace and must stay inside it (symlinks are
 * resolved before the check). Sensitive files such as `.env`, stored
 * credentials and Git internals are refused. `bash` cannot be constrained the
 * same way; see bash-tool.ts.
 */

import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";

import { WORKSPACE_DIR } from "./env.js";
import type { ToolPolicy } from "./tool-permissions.js";

export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 50 * 1024;
const READ_MAX_FILE_BYTES = 10 * 1024 * 1024;
const WRITE_MAX_BYTES = 5 * 1024 * 1024;
const DIR_MODE = 0o755;

const SENSITIVE_PATHS = [
  /^\.env(\..*)?$/,
  /(^|\/)\.data\/browser(\/|$)/i,
  /^\.data\/(auth|credentials|settings|permissions)\.json$/i,
  /(^|\/)\.data\/background\.(json|sqlite(?:-(?:wal|shm|journal))?)$/i,
  /^\.git(\/|$)/,
  /(^|\/)\.npmrc$/,
  /(^|\/)\.netrc$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/).+\.(pem|key|p12|pfx)$/i,
];

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Real path of `target`, resolving the deepest existing ancestor for new files. */
function realpathWithMissing(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function isSensitive(relative: string): boolean {
  const posix = relative.split(path.sep).join("/");
  const base = posix.split("/").pop() ?? "";
  if (base === ".env.example") return false;
  return SENSITIVE_PATHS.some((pattern) => pattern.test(posix));
}

/**
 * Resolve a model-supplied path inside the workspace. Throws when the path
 * escapes the workspace (including through a symlink) or targets a sensitive
 * file. Absolute paths are accepted only when they stay inside the workspace.
 */
export function resolveWorkspacePath(input: string, root = WORKSPACE_DIR): string {
  const raw = expandHome(input.trim().replace(/^@/, ""));
  if (!raw) throw new Error("路径不能为空。");
  const rootReal = realpathWithMissing(root);
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(rootReal, raw);
  const resolved = realpathWithMissing(absolute);
  if (!isInside(rootReal, resolved)) {
    throw new Error(`路径超出工作区（${rootReal}）：${input}`);
  }
  const relative = path.relative(rootReal, resolved);
  if (relative && isSensitive(relative)) {
    throw new Error(`拒绝访问敏感文件：${input}`);
  }
  return resolved;
}

export interface HeadTruncation {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  outputLines: number;
  outputBytes: number;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/** Keep the first lines that fit both caps, never returning a partial line. */
export function truncateHead(
  text: string,
  maxLines = READ_MAX_LINES,
  maxBytes = READ_MAX_BYTES,
): HeadTruncation {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = splitLines(text);
  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines: lines.length,
      outputLines: lines.length,
      outputBytes: totalBytes,
    };
  }
  if (Buffer.byteLength(lines[0] ?? "", "utf8") > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines: lines.length,
      outputLines: 0,
      outputBytes: 0,
    };
  }
  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let index = 0; index < lines.length && index < maxLines; index += 1) {
    const line = lines[index];
    const lineBytes = Buffer.byteLength(line, "utf8") + (index > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = "lines";
  const content = kept.join("\n");
  return {
    content,
    truncated: true,
    truncatedBy,
    totalLines: lines.length,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(content, "utf8"),
  };
}

export interface ReadFileResult {
  content: AgentToolResult["content"];
  details: {
    path: string;
    bytes: number;
    totalLines: number;
    /** 1-indexed line to continue from, when more lines can be read. */
    nextOffset: number | null;
    truncated: boolean;
    savedPath: string | null;
    originalLength: number;
    preview: string;
  };
}

function assertText(buffer: Buffer, display: string): string {
  const probe = buffer.subarray(0, 8192);
  if (probe.includes(0)) throw new Error(`无法读取二进制文件：${display}`);
  return buffer.toString("utf8");
}

function previewOf(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export async function readWorkspaceFile(
  params: { path: string; offset?: number; limit?: number },
  root = WORKSPACE_DIR,
): Promise<ReadFileResult> {
  const resolved = resolveWorkspacePath(params.path, root);
  const stat = await fsp.stat(resolved);
  if (stat.isDirectory()) throw new Error(`这是一个目录，不是文件：${params.path}`);
  if (!stat.isFile()) throw new Error(`不是普通文件：${params.path}`);
  if (stat.size > READ_MAX_FILE_BYTES) {
    throw new Error(
      `文件过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），请用 bash 配合 head/sed 读取片段：${params.path}`,
    );
  }
  const text = assertText(await fsp.readFile(resolved), params.path);
  const allLines = text.split("\n");
  const totalLineCount = splitLines(text).length;
  const startLine = params.offset ? Math.max(0, params.offset - 1) : 0;
  if (totalLineCount > 0 && startLine >= totalLineCount) {
    throw new Error(`offset ${params.offset} 超出文件末尾（共 ${totalLineCount} 行）。`);
  }
  const endLine =
    params.limit === undefined ? allLines.length : Math.min(startLine + params.limit, allLines.length);
  const selected = allLines.slice(startLine, endLine).join("\n");
  const truncation = truncateHead(selected);
  const displayStart = startLine + 1;
  let output = truncation.content;
  let nextOffset: number | null = null;

  if (truncation.truncated) {
    if (truncation.outputLines === 0) {
      const bytes = Buffer.byteLength(allLines[startLine] ?? "", "utf8");
      output = `[第 ${displayStart} 行有 ${(bytes / 1024).toFixed(1)}KB，超过 ${READ_MAX_BYTES / 1024}KB 限制。用 bash: sed -n '${displayStart}p' ${params.path} | head -c ${READ_MAX_BYTES}]`;
    } else {
      const displayEnd = displayStart + truncation.outputLines - 1;
      nextOffset = displayEnd + 1;
      const reason =
        truncation.truncatedBy === "bytes"
          ? `（${READ_MAX_BYTES / 1024}KB 限制）`
          : "";
      output += `\n\n[显示第 ${displayStart}-${displayEnd} 行，共 ${totalLineCount} 行${reason}。用 offset=${nextOffset} 继续。]`;
    }
  } else if (params.limit !== undefined && endLine < totalLineCount) {
    nextOffset = endLine + 1;
    output += `\n\n[文件还有 ${totalLineCount - endLine} 行。用 offset=${nextOffset} 继续。]`;
  }

  const bytes = Buffer.byteLength(text, "utf8");
  return {
    content: [{ type: "text", text: output }],
    details: {
      path: params.path,
      bytes,
      totalLines: totalLineCount,
      nextOffset,
      truncated: truncation.truncated,
      savedPath: null,
      originalLength: bytes,
      preview: previewOf(output),
    },
  };
}

export interface WriteFileResult {
  content: AgentToolResult["content"];
  details: { path: string; bytes: number };
}

export async function writeWorkspaceFile(
  params: { path: string; content: string },
  root = WORKSPACE_DIR,
): Promise<WriteFileResult> {
  const resolved = resolveWorkspacePath(params.path, root);
  const bytes = Buffer.byteLength(params.content, "utf8");
  if (bytes > WRITE_MAX_BYTES) {
    throw new Error(`内容过大（${(bytes / 1024 / 1024).toFixed(1)}MB），上限 ${WRITE_MAX_BYTES / 1024 / 1024}MB。`);
  }
  await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: DIR_MODE });
  await fsp.writeFile(resolved, params.content, "utf8");
  return {
    content: [{ type: "text", text: `已写入 ${params.path}` }],
    details: { path: params.path, bytes },
  };
}

export interface EditFileResult {
  content: AgentToolResult["content"];
  details: { path: string; blocks: number; bytes: number };
}

function normalizeForEdit(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export async function editWorkspaceFile(
  params: { path: string; edits: Array<{ oldText: string; newText: string }> },
  root = WORKSPACE_DIR,
): Promise<EditFileResult> {
  if (!params.edits.length) throw new Error("edits 至少需要一项替换。");
  const resolved = resolveWorkspacePath(params.path, root);
  let buffer: Buffer;
  try {
    buffer = await fsp.readFile(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`无法编辑文件：${params.path}${code ? `（${code}）` : ""}`);
  }
  const raw = assertText(buffer, params.path);
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = bom ? raw.slice(1) : raw;
  const usesCrlf = content.includes("\r\n");
  const normalized = normalizeForEdit(content);

  const ranges: Array<{ start: number; end: number; newText: string }> = [];
  for (const [index, edit] of params.edits.entries()) {
    if (edit.oldText.length === 0) {
      throw new Error(`第 ${index + 1} 项 oldText 为空；请提供要替换的原文。`);
    }
    const start = normalized.indexOf(edit.oldText);
    if (start === -1) {
      throw new Error(
        `第 ${index + 1} 项 oldText 未在文件中找到。请先 read 文件并原样复制要替换的文本。`,
      );
    }
    if (normalized.indexOf(edit.oldText, start + 1) !== -1) {
      throw new Error(
        `第 ${index + 1} 项 oldText 在文件中出现多次，请包含更多上下文使其唯一。`,
      );
    }
    ranges.push({
      start,
      end: start + edit.oldText.length,
      newText: normalizeForEdit(edit.newText),
    });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].start < ranges[index - 1].end) {
      throw new Error("edits 之间存在重叠，请合并相邻修改。");
    }
  }

  let next = normalized;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const range = ranges[index];
    next = `${next.slice(0, range.start)}${range.newText}${next.slice(range.end)}`;
  }
  const finalContent = bom + (usesCrlf ? next.replace(/\n/g, "\r\n") : next);
  await fsp.writeFile(resolved, finalContent, "utf8");
  return {
    content: [{ type: "text", text: `已替换 ${params.edits.length} 处：${params.path}` }],
    details: {
      path: params.path,
      blocks: params.edits.length,
      bytes: Buffer.byteLength(finalContent, "utf8"),
    },
  };
}

/* ------------------------------- tools ---------------------------------- */

const readParameters = obj({
  path: str({ description: "File path, relative to the workspace root or absolute inside it." }),
  offset: opt(int({ minimum: 1, description: "1-indexed line to start reading from." })),
  limit: opt(int({ minimum: 1, description: "Maximum number of lines to read." })),
});

export function createReadTool(root = WORKSPACE_DIR): AgentTool<typeof readParameters, ReadFileResult["details"]> {
  return {
    name: "read",
    label: "read",
    description: `Read a file inside the workspace. Text only; output is truncated to ${READ_MAX_LINES} lines or ${READ_MAX_BYTES / 1024}KB (whichever comes first). Use offset/limit for large files and continue with the next offset until complete.`,
    parameters: readParameters,
    execute: async (_toolCallId, params) => readWorkspaceFile(params, root),
  };
}

export const readTool = { ...createReadTool(), permission: "local" as const };

const writeParameters = obj({
  path: str({ description: "File path, relative to the workspace root or absolute inside it." }),
  content: str({ description: "Full content to write." }),
});

export const writeTool: AgentTool<typeof writeParameters> & ToolPolicy = {
  permission: "ask",
  name: "write",
  label: "write",
  description:
    "Create or completely overwrite a file inside the workspace. Parent directories are created automatically. Use edit for targeted changes to an existing file.",
  parameters: writeParameters,
  executionMode: "sequential",
  execute: async (_toolCallId, params) => writeWorkspaceFile(params),
};

const editEntry = obj({
  oldText: str({
    description:
      "Exact text to replace. It must occur exactly once in the original file and must not overlap another edit.",
  }),
  newText: str({ description: "Replacement text." }),
});

const editParameters = obj({
  path: str({ description: "File path, relative to the workspace root or absolute inside it." }),
  edits: arr(editEntry, {
    minItems: 1,
    description:
      "Targeted replacements, all matched against the original file. Merge nearby changes into one edit instead of overlapping them.",
  }),
});

/** Accept the older single-edit shape some models still emit. */
function prepareEditArguments(args: unknown): { path: string; edits: Array<{ oldText: string; newText: string }> } {
  const record = args && typeof args === "object" ? { ...(args as Record<string, unknown>) } : {};
  if (typeof record.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(record.edits);
      record.edits = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      // Leave it to schema validation to produce a clear error.
    }
  } else if (
    record.edits &&
    !Array.isArray(record.edits) &&
    typeof (record.edits as Record<string, unknown>).oldText === "string"
  ) {
    record.edits = [record.edits];
  }
  if (
    !Array.isArray(record.edits) &&
    typeof record.oldText === "string" &&
    typeof record.newText === "string"
  ) {
    record.edits = [{ oldText: record.oldText, newText: record.newText }];
    delete record.oldText;
    delete record.newText;
  }
  return record as { path: string; edits: Array<{ oldText: string; newText: string }> };
}

export const editTool: AgentTool<typeof editParameters> & ToolPolicy = {
  permission: "ask",
  name: "edit",
  label: "edit",
  description:
    "Edit one file inside the workspace with exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. Batch changes to one file in a single call; merge nearby changes instead of emitting overlapping edits.",
  parameters: editParameters,
  executionMode: "sequential",
  prepareArguments: prepareEditArguments,
  execute: async (_toolCallId, params) => editWorkspaceFile(params),
};
