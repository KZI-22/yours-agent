/**
 * MCP tool adapter.
 *
 * Every MCP tool is declared up front with a permissive parameter schema so the
 * agent's tool list stays stable across a conversation (prompt-cache friendly).
 * The real input schema arrives through `tool_search` as a tool result and is
 * enforced here before the call reaches the server. Results are treated as
 * untrusted external content: wrapped, truncated and archived like web pages.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { compile, type Validator } from "@earendil-works/pi-schema";

import { DATA_DIR } from "../env.js";
import { safeErrorMessage, type McpManager } from "./manager.js";
import { sanitizeSegment } from "./naming.js";
import type { McpToolInfo } from "./types.js";
import { wrapUntrusted } from "../tool-harness.js";
import type { ToolPolicy } from "../tool-permissions.js";

export const MCP_RESULT_MAX_CHARS = 30_000;
export const MCP_RESULT_HEAD_CHARS = 22_500;
export const MCP_RESULT_TAIL_CHARS = 7_500;

/** Provider-facing placeholder schema; the real one is enforced at call time. */
export const MCP_STUB_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: true,
} as const;

const validators = new WeakMap<McpToolInfo, Validator | null>();

function validatorFor(info: McpToolInfo): Validator | null {
  if (validators.has(info)) return validators.get(info) ?? null;
  let validator: Validator | null = null;
  try {
    validator = compile(info.inputSchema as never);
  } catch {
    // Some MCP servers use JSON Schema keywords pi-schema cannot compile.
    // Fall back to the server's own validation instead of refusing the call.
    validator = null;
  }
  validators.set(info, validator);
  return validator;
}

export type ArgumentCheck =
  | { ok: true }
  | { ok: false; message: string };

/** Validate call arguments against the MCP input schema; no-op when it cannot compile. */
export function checkMcpArguments(info: McpToolInfo, args: unknown): ArgumentCheck {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      message: `MCP 工具 ${info.publicName} 需要对象参数。\n\n完整参数定义：\n${JSON.stringify(info.inputSchema, null, 2)}`,
    };
  }
  const validator = validatorFor(info);
  if (!validator) return { ok: true };
  const result = validator.validate(args);
  if (result.ok) return { ok: true };
  const errors = result.errors
    .slice(0, 20)
    .map((error) => `- ${error.path || "参数"}：${error.message}`)
    .join("\n");
  return {
    ok: false,
    message:
      `MCP 工具 ${info.publicName} 的参数不符合 schema：\n${errors}\n\n` +
      `完整参数定义：\n${JSON.stringify(info.inputSchema, null, 2)}\n\n` +
      "可以先用 tool_search 查看该工具的定义，再重试。",
  };
}

export interface McpResultDetails {
  server: string;
  tool: string;
  publicName: string;
  isError: boolean;
  preview: string;
  truncated?: boolean;
  originalLength?: number;
  savedPath?: string | null;
}

interface BlockRecord {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
  resource?: unknown;
  uri?: unknown;
  name?: unknown;
}

function truncateBody(text: string): { text: string; truncated: boolean; originalLength: number } {
  if (text.length <= MCP_RESULT_MAX_CHARS) {
    return { text, truncated: false, originalLength: text.length };
  }
  return {
    text:
      text.slice(0, MCP_RESULT_HEAD_CHARS) +
      "\n\n[…] 中间内容已截断，完整内容保存在本地。\n\n" +
      text.slice(-MCP_RESULT_TAIL_CHARS),
    truncated: true,
    originalLength: text.length,
  };
}

function stamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

/** Persist the untruncated result text next to other extract archives. */
export function saveMcpResultText(
  info: Pick<McpToolInfo, "server" | "toolName">,
  text: string,
  directory = path.join(DATA_DIR, "mcp-results"),
): string | null {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const hash = crypto.createHash("sha1").update(text).digest("hex").slice(0, 8);
    const file = path.join(
      directory,
      `${stamp()}-${sanitizeSegment(info.server)}-${sanitizeSegment(info.toolName)}-${hash}.txt`,
    );
    fs.writeFileSync(
      file,
      `Server: ${info.server}\nTool: ${info.toolName}\n\n${text}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return path.relative(process.cwd(), file) || file;
  } catch {
    return null;
  }
}

function blockToText(block: unknown): string {
  if (!block || typeof block !== "object") return String(block ?? "");
  const record = block as BlockRecord;
  switch (record.type) {
    case "text":
      return typeof record.text === "string" ? record.text : "";
    case "audio":
      return `[音频内容：${String(record.mimeType ?? "unknown")}，已省略]`;
    case "resource": {
      const resource = record.resource as (BlockRecord & { blob?: unknown }) | undefined;
      if (resource && typeof resource.text === "string") return resource.text;
      if (resource && typeof resource.blob === "string") {
        return `[二进制资源：${String(resource.uri ?? "")}（${String(resource.mimeType ?? "unknown")}，Base64 ${resource.blob.length} 字符）]`;
      }
      return "[资源内容无法读取]";
    }
    case "resource_link":
      return `[资源链接] ${String(record.name ?? "")} — ${String(record.uri ?? "")}`;
    default:
      try {
        return JSON.stringify(block);
      } catch {
        return "";
      }
  }
}

export interface ConvertedMcpResult {
  result: AgentToolResult<McpResultDetails>;
}

/** Convert an MCP CallToolResult into model-facing content plus UI details. */
export function convertMcpResult(
  info: McpToolInfo,
  raw: unknown,
  archiveDirectory?: string,
): ConvertedMcpResult {
  const record = (raw && typeof raw === "object" ? raw : {}) as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: unknown;
    toolResult?: unknown;
  };

  const textParts: string[] = [];
  const images: ImageContent[] = [];
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (block && typeof block === "object" && (block as BlockRecord).type === "image") {
        const image = block as BlockRecord;
        if (typeof image.data === "string" && typeof image.mimeType === "string") {
          images.push({ type: "image", data: image.data, mimeType: image.mimeType });
          continue;
        }
      }
      const text = blockToText(block);
      if (text) textParts.push(text);
    }
  } else if ("toolResult" in record) {
    textParts.push(
      typeof record.toolResult === "string"
        ? record.toolResult
        : JSON.stringify(record.toolResult, null, 2),
    );
  }

  if (record.structuredContent !== undefined) {
    textParts.push(
      `[structuredContent]\n${JSON.stringify(record.structuredContent, null, 2)}`,
    );
  }

  const body = textParts.join("\n\n").trim() || (images.length ? "[仅返回图片]" : "[空结果]");
  const truncated = truncateBody(body);
  const savedPath = truncated.truncated
    ? saveMcpResultText(info, body, archiveDirectory)
    : null;
  const note = truncated.truncated
    ? `[harness] 结果共 ${truncated.originalLength} 字符，超过 ${MCP_RESULT_MAX_CHARS} 字符上限，` +
      `已保留前 ${MCP_RESULT_HEAD_CHARS} 与后 ${MCP_RESULT_TAIL_CHARS} 字符。${
        savedPath ? `完整内容：${savedPath}` : "完整内容保存失败"
      }\n\n`
    : "";
  const wrapped = wrapUntrusted(
    info.publicName,
    `${truncated.text}`,
    { server: info.server, tool: info.toolName },
  );
  const preview = body.replace(/\s+/g, " ").trim().slice(0, 300);
  const isError = record.isError === true;

  const content: (TextContent | ImageContent)[] = [
    { type: "text", text: `${note}${wrapped}` },
    ...images,
  ];
  return {
    result: {
      content,
      details: {
        server: info.server,
        tool: info.toolName,
        publicName: info.publicName,
        isError,
        preview,
        ...(truncated.truncated
          ? {
              truncated: true,
              originalLength: truncated.originalLength,
              savedPath,
            }
          : {}),
      },
      ...(isError ? { isError: true } : {}),
    },
  };
}

function errorResult(info: McpToolInfo, message: string): AgentToolResult<McpResultDetails> {
  return {
    content: [{ type: "text", text: message }],
    details: {
      server: info.server,
      tool: info.toolName,
      publicName: info.publicName,
      isError: true,
      preview: message.replace(/\s+/g, " ").trim().slice(0, 300),
    },
    isError: true,
  };
}

/** One AgentTool backed by an MCP server. */
export function buildMcpAgentTool(info: McpToolInfo, manager: McpManager): AgentTool<any> & ToolPolicy {
  return {
    permission: "ask",
    name: info.publicName,
    label: `${info.server} · ${info.toolName}`,
    description: info.description,
    parameters: MCP_STUB_SCHEMA,
    execute: async (_toolCallId, params, signal) => {
      const check = checkMcpArguments(info, params);
      if (!check.ok) return errorResult(info, check.message);
      try {
        const raw = await manager.callTool(
          info.publicName,
          params as Record<string, unknown>,
          signal,
        );
        return convertMcpResult(info, raw).result;
      } catch (error) {
        if (signal?.aborted) throw error;
        return errorResult(
          info,
          `MCP 工具 ${info.publicName} 执行失败：${safeErrorMessage(error)}`,
        );
      }
    },
  };
}
