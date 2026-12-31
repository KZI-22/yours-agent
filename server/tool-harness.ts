/**
 * Harness-level policy for tool results.
 *
 * Web output is untrusted: it is wrapped in <untrusted_tool_result> tags and
 * long pages are truncated before they reach the model. The full text is
 * written to .data/web-extracts/ so the workspace read tool can retrieve it.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AfterToolCallContext, AfterToolCallResult } from "@earendil-works/pi-agent-core";

import { DATA_DIR } from "./env.js";
import type { WebCoverImage } from "./web-extract.js";

export const EXTRACT_MAX_CHARS = 15_000;
export const EXTRACT_HEAD_CHARS = 11_250; // 3/4 of the limit
export const EXTRACT_TAIL_CHARS = 3_750; // 1/4 of the limit

export interface WebExtractDetails {
  url: string;
  title: string;
  text: string;
  coverImage?: WebCoverImage;
  siteName?: string;
  byline?: string;
  lang?: string;
}

export interface TruncatedExtract {
  text: string;
  truncated: boolean;
  originalLength: number;
}

/** Keep the first 11250 and last 3750 characters once the body exceeds 15000. */
export function truncateExtractText(text: string): TruncatedExtract {
  if (text.length <= EXTRACT_MAX_CHARS) {
    return { text, truncated: false, originalLength: text.length };
  }
  return {
    text: text.slice(0, EXTRACT_HEAD_CHARS) + text.slice(-EXTRACT_TAIL_CHARS),
    truncated: true,
    originalLength: text.length,
  };
}

function stamp(date: Date): string {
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

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_").slice(0, 60) || "page";
  } catch {
    return "page";
  }
}

/**
 * Persist the untruncated body. Returns a path relative to the working
 * directory, or null when the write fails.
 */
export function saveExtractFullText(
  text: string,
  meta: { url: string; title?: string },
  directory = path.join(DATA_DIR, "web-extracts"),
): string | null {
  try {
    fs.mkdirSync(directory, { recursive: true });
    const hash = crypto.createHash("sha1").update(`${meta.url}\n${text}`).digest("hex").slice(0, 8);
    const file = path.join(directory, `${stamp(new Date())}-${safeHost(meta.url)}-${hash}.txt`);
    const header = `URL: ${meta.url}\nTitle: ${meta.title ?? ""}\n\n`;
    fs.writeFileSync(file, `${header}${text}\n`, "utf8");
    return path.relative(process.cwd(), file) || file;
  } catch {
    return null;
  }
}

/** Prevent page content from closing or forging the untrusted wrapper. */
export function neutralizeUntrustedTags(text: string): string {
  return text.replace(/<\/?untrusted_tool_result[^>]*>/gi, "[tag-removed]");
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function wrapUntrusted(
  tool: string,
  body: string,
  attributes: Record<string, string | undefined> = {},
): string {
  const attrs = Object.entries(attributes)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`)
    .join("");
  return [
    `<untrusted_tool_result tool="${escapeAttribute(tool)}"${attrs}>`,
    neutralizeUntrustedTags(body),
    "</untrusted_tool_result>",
  ].join("\n");
}

export interface ExtractPolicyResult {
  content: string;
  savedPath: string | null;
  truncated: boolean;
  originalLength: number;
}

export function buildExtractPolicy(
  details: WebExtractDetails,
  directory?: string,
): ExtractPolicyResult {
  const { text, truncated, originalLength } = truncateExtractText(details.text);
  let note = "";
  let savedPath: string | null = null;
  if (truncated) {
    savedPath = saveExtractFullText(details.text, details, directory);
    const savedHint = savedPath ? `完整内容：${savedPath}` : "完整内容保存失败";
    note =
      `[harness] 正文共 ${originalLength} 字符，超过 ${EXTRACT_MAX_CHARS} 字符上限，` +
      `已保留前 ${EXTRACT_HEAD_CHARS} 与后 ${EXTRACT_TAIL_CHARS} 字符。${savedHint}\n\n`;
  }
  const header = [`Title: ${details.title}`, `URL: ${details.url}`].join("\n");
  return {
    content: `${note}${wrapUntrusted("web_extract", `${header}\n\n${text}`, { url: details.url })}`,
    savedPath,
    truncated,
    originalLength,
  };
}

export function buildExtractContent(details: WebExtractDetails, directory?: string): string {
  return buildExtractPolicy(details, directory).content;
}

/** Agent `afterToolCall` hook: apply truncation and persistence to web_extract results. */
export async function applyToolResultPolicy(
  context: AfterToolCallContext,
): Promise<AfterToolCallResult | undefined> {
  if (context.isError || context.toolCall.name !== "web_extract") return undefined;
  const details = context.result.details as WebExtractDetails | undefined;
  if (!details || typeof details.text !== "string" || !details.text.trim()) return undefined;
  const policy = buildExtractPolicy(details);
  return {
    content: [{ type: "text", text: policy.content }],
    details: {
      ...details,
      savedPath: policy.savedPath,
      truncated: policy.truncated,
      originalLength: policy.originalLength,
    },
  };
}
