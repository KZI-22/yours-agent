/**
 * `bash` tool: run a shell command in the workspace.
 *
 * The command runs with the server user's permissions and is not sandboxed.
 * Secrets are stripped from the inherited environment, output is capped, and
 * long output is persisted under `.data/bash-output/` so the transcript stays
 * small.
 */

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolPolicy } from "./tool-permissions.js";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

import { DATA_DIR, WORKSPACE_DIR } from "./env.js";

export const BASH_MAX_LINES = 2000;
export const BASH_MAX_BYTES = 50 * 1024;
const CAPTURE_TAIL_BYTES = 256 * 1024;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;

/** Variables that must not leak into model-run commands. */
const SECRET_ENV = /(^|_)(API_?KEY|ACCESS_?KEY|SECRET|SECRET_?KEY|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)(_|$)/i;
const SECRET_ENV_NAMES = new Set(["CHAT_AUTH_FILE"]);

function shellEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SECRET_ENV.test(key) || SECRET_ENV_NAMES.has(key)) continue;
    env[key] = value;
  }
  return env;
}

function shellConfig(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { file: "/bin/bash", args: ["-lc", command] };
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // The process may have exited between the check and the signal.
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function savedDisplayPath(file: string): string {
  const relative = path.relative(process.cwd(), file);
  return relative && !relative.startsWith("..") ? relative : file;
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.length;
}

/** Keep the tail that fits both caps, never returning a partial trailing line. */
export function truncateTail(
  text: string,
  maxLines = BASH_MAX_LINES,
  maxBytes = BASH_MAX_BYTES,
): { content: string; truncated: boolean; totalLines: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return { content: text, truncated: false, totalLines: lines.length };
  }
  const kept: string[] = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0 && kept.length < maxLines; index -= 1) {
    const line = lines[index];
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.unshift(line);
    bytes += lineBytes;
  }
  return { content: kept.join("\n"), truncated: true, totalLines: lines.length };
}

export interface BashRunResult {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  totalLines: number;
  savedPath: string | null;
  originalBytes: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  error?: string;
}

export interface BashRunOptions {
  cwd?: string;
  signal?: AbortSignal;
  /** Directory for full-output files; defaults to `.data/bash-output`. */
  outputDir?: string;
  /** Capture tail size for very large output; mainly for tests. */
  captureTailBytes?: number;
}

/**
 * Execute a command and return its combined output. Never throws for a
 * non-zero exit code, timeout or abort; those are reported in the result.
 */
export async function runBashCommand(
  params: { command: string; timeout?: number },
  options: BashRunOptions = {},
): Promise<BashRunResult> {
  const command = params.command;
  if (!command.trim()) throw new Error("command 不能为空。");
  let timeoutMs: number | undefined;
  if (params.timeout !== undefined) {
    if (!Number.isFinite(params.timeout) || params.timeout <= 0) {
      throw new Error("timeout 必须是大于 0 的秒数。");
    }
    if (params.timeout > MAX_TIMEOUT_SECONDS) {
      throw new Error(`timeout 最长 ${MAX_TIMEOUT_SECONDS} 秒。`);
    }
    timeoutMs = params.timeout * 1000;
  }

  const cwd = path.resolve(options.cwd ?? WORKSPACE_DIR);
  const stat = await fsp.stat(cwd).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`工作目录不存在：${cwd}`);

  if (options.signal?.aborted) {
    return {
      exitCode: null,
      output: "",
      truncated: false,
      totalLines: 0,
      savedPath: null,
      originalBytes: 0,
      timedOut: false,
      aborted: true,
      durationMs: 0,
    };
  }

  const outputDir = options.outputDir ?? path.join(DATA_DIR, "bash-output");
  await fsp.mkdir(outputDir, { recursive: true });
  const suffix = crypto.randomBytes(4).toString("hex");
  const outputFile = path.join(outputDir, `${stamp(new Date())}-${suffix}.log`);
  const outputStream = fs.createWriteStream(outputFile);
  outputStream.on("error", () => undefined);

  const tailLimit = options.captureTailBytes ?? CAPTURE_TAIL_BYTES;
  let tail: Buffer = Buffer.alloc(0);
  let totalBytes = 0;
  const append = (data: Buffer | string) => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    totalBytes += chunk.length;
    outputStream.write(chunk);
    tail = tail.length === 0 ? chunk : Buffer.concat([tail, chunk]);
    if (tail.length > tailLimit) tail = tail.subarray(tail.length - tailLimit);
  };

  const { file, args } = shellConfig(command);
  const startedAt = Date.now();
  let timedOut = false;
  let aborted = false;
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd,
      env: shellEnv(),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    outputStream.destroy();
    await fsp.rm(outputFile, { force: true });
    throw error;
  }
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  const completion = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code, error: undefined }));
  });

  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs)
    : undefined;
  const onAbort = () => {
    aborted = true;
    killTree(child);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let completionResult: { code: number | null; error?: Error };
  try {
    completionResult = timedOut || aborted
      ? await Promise.race([completion, delay(2500).then(() => ({ code: null }))])
      : await completion;
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }

  await new Promise<void>((resolve) => outputStream.end(resolve));

  const decodeTail = () => {
    // Drop a possibly split UTF-8 sequence at the start of the retained tail.
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start += 1;
    return tail.subarray(start).toString("utf8");
  };
  const needsTail = totalBytes > BASH_MAX_BYTES;
  const tailText = needsTail || completionResult.code === null ? decodeTail() : "";
  let fullText = "";
  if (!needsTail) {
    try {
      fullText = await fsp.readFile(outputFile, "utf8");
    } catch {
      fullText = tailText;
    }
  }
  const source = needsTail ? tailText : fullText;
  const truncation = truncateTail(source);
  const truncated = needsTail || truncation.truncated;
  const totalLines = needsTail ? truncation.totalLines : lineCount(source);

  if (!truncated) await fsp.rm(outputFile, { force: true });

  return {
    exitCode: completionResult.code,
    output: truncation.content,
    truncated,
    totalLines,
    savedPath: truncated ? savedDisplayPath(outputFile) : null,
    originalBytes: totalBytes,
    timedOut,
    aborted,
    durationMs: Date.now() - startedAt,
    error: completionResult.error?.message,
  };
}

function appendStatus(text: string, status: string): string {
  return text ? `${text}\n\n${status}` : status;
}

const bashParameters = obj({
  command: str({ description: "Shell command to execute in the workspace." }),
  timeout: opt(
    num({
      description: `Timeout in seconds. No default; maximum ${MAX_TIMEOUT_SECONDS}.`,
    }),
  ),
});

export const bashTool: AgentTool<typeof bashParameters> & ToolPolicy = {
  permission: "ask",
  name: "bash",
  label: "bash",
  description: `Execute a bash command in the workspace. Returns stdout and stderr. Output is truncated to the last ${BASH_MAX_LINES} lines or ${BASH_MAX_BYTES / 1024}KB (whichever comes first); full output is saved locally. Optionally provide a timeout in seconds. The command runs with the user's permissions and is not sandboxed; prefer read/write/edit for file changes.`,
  parameters: bashParameters,
  executionMode: "sequential",
  execute: async (_toolCallId, params, signal) => {
    // Catch legacy skill commands and common desktop URL launchers. This is a
    // routing guardrail, not a sandbox for arbitrary shell programs.
    const cli = /(?:^|[;&|(\s])(?:[\w./~-]+\/)?agent-browser(?:\s|$)/i;
    const desktop = /(?:^|[;&|\n(])\s*(?:open|xdg-open|google-chrome|chromium|firefox)\s+[^\n;&|]*https?:\/\//i;
    if (cli.test(params.command) || desktop.test(params.command)) {
      throw new Error("Use the built-in browser tool, never a shell browser or a desktop browser. If unavailable, report that limitation.");
    }
    const result = await runBashCommand(params, { signal });
    let output = result.output;
    const statuses: string[] = [];
    if (result.truncated) {
      statuses.push(
        `[输出已截断，仅保留最后 ${BASH_MAX_LINES} 行 / ${BASH_MAX_BYTES / 1024}KB。完整输出：${result.savedPath}]`,
      );
    }
    if (result.error) statuses.push(`Command failed: ${result.error}`);
    if (result.timedOut) statuses.push(`Command timed out after ${params.timeout} seconds`);
    else if (result.aborted) statuses.push("Command aborted");
    else if (result.exitCode !== 0 && result.exitCode !== null) {
      statuses.push(`Command exited with code ${result.exitCode}`);
    }
    output = output || (statuses.length ? "" : "(no output)");
    for (const status of statuses) output = appendStatus(output, status);
    const isError =
      Boolean(result.error) || result.timedOut || result.aborted || result.exitCode !== 0;
    return {
      content: [{ type: "text", text: output }],
      details: {
        exitCode: result.exitCode,
        output,
        truncated: result.truncated,
        totalLines: result.totalLines,
        savedPath: result.savedPath,
        originalLength: result.originalBytes,
        durationMs: result.durationMs,
      },
      isError,
    };
  },
};
