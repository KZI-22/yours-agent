/**
 * `hot_board` tool for the background feed publisher.
 *
 * The feed skills directory may contain the `last30days-cn` skill, which can
 * fetch the current Chinese-platform hot-search boards (Weibo, Baidu, Douyin,
 * Toutiao, Bilibili, Zhihu). Asking the model to read that skill and then build
 * the right shell command is unreliable: it often skips `skill_view` and goes
 * straight to `web_search`. This tool makes the skill call a normal tool call.
 *
 * The model only chooses an optional topic filter and a per-board limit. The
 * script path, interpreter and arguments are fixed here; the topic is passed as
 * an argv entry, never through a shell. Output is capped and wrapped as
 * untrusted reference data because the rankings come from the open web.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

import { DATA_DIR, FEED_SKILLS_DIR } from "./env.js";
import { truncateHead } from "./local-tools.js";
import { wrapUntrusted } from "./tool-harness.js";

export const HOT_BOARD_SKILL = "last30days-cn";
export const HOT_BOARD_DEFAULT_LIMIT = 10;
export const HOT_BOARD_MAX_LIMIT = 15;
export const HOT_BOARD_TIMEOUT_MS = 120_000;
/** Let the skill's own global timeout fire first, then kill it hard. */
const SCRIPT_TIMEOUT_SECONDS = 90;
const MAX_CAPTURE_BYTES = 512 * 1024;
const MAX_OUTPUT_LINES = 500;
const MAX_OUTPUT_BYTES = 24 * 1024;
const STDERR_TAIL_BYTES = 2 * 1024;

/** Absolute path of the bundled hot-list script for the feed skills root. */
export function hotBoardScriptPath(skillsRoot = FEED_SKILLS_DIR): string {
  return path.join(skillsRoot, HOT_BOARD_SKILL, "scripts", "last30days.py");
}

export function isHotBoardAvailable(skillsRoot = FEED_SKILLS_DIR): boolean {
  return fs.existsSync(hotBoardScriptPath(skillsRoot));
}

export interface HotBoardArgs {
  topic?: string;
  limit?: number;
}

/** Build the argv for `last30days.py --hot ...`, without a shell. */
export function buildHotBoardArgs(params: HotBoardArgs = {}): string[] {
  const topic = params.topic?.trim();
  const rawLimit = params.limit ?? HOT_BOARD_DEFAULT_LIMIT;
  const limit = Math.min(
    HOT_BOARD_MAX_LIMIT,
    Math.max(1, Math.round(Number.isFinite(rawLimit) ? rawLimit : HOT_BOARD_DEFAULT_LIMIT)),
  );
  return [
    "--hot",
    ...(topic ? [topic] : []),
    "--hot-limit",
    String(limit),
    "--emit",
    "compact",
    "--timeout",
    String(SCRIPT_TIMEOUT_SECONDS),
  ];
}

/** Wrap the compact ranking and keep the transcript bounded. */
export function formatHotBoardResult(
  stdout: string,
  meta: { topic?: string; limit: number },
): string {
  const clipped = truncateHead(stdout.trimEnd(), MAX_OUTPUT_LINES, MAX_OUTPUT_BYTES);
  const note = clipped.truncated
    ? `\n\n[... hot_board output truncated after ${MAX_OUTPUT_LINES} lines / ` +
      `${MAX_OUTPUT_BYTES / 1024}KB; ${clipped.totalLines} lines total]`
    : "";
  return wrapUntrusted("hot_board", clipped.content + note, {
    source: HOT_BOARD_SKILL,
    topic: meta.topic,
  });
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: Error;
  stdoutTruncated: boolean;
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // The process may already have exited.
  }
}

function pythonCommand(): string {
  return process.platform === "win32" ? "python" : "python3";
}

function runHotBoard(
  script: string,
  args: string[],
  signal?: AbortSignal,
): Promise<RunResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        stdoutTruncated: false,
      });
      return;
    }

    const outputDir = path.join(DATA_DIR, "feed-hot");
    fs.mkdirSync(outputDir, { recursive: true });

    const child = spawn(pythonCommand(), [script, ...args], {
      cwd: path.dirname(script),
      env: {
        ...process.env,
        LAST30DAYS_OUTPUT_DIR: outputDir,
        PYTHONIOENCODING: "utf-8",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const room = MAX_CAPTURE_BYTES - stdoutBytes;
      if (chunk.length > room) stdoutTruncated = true;
      stdoutChunks.push(chunk.subarray(0, room));
      stdoutBytes += Math.min(chunk.length, room);
    });

    // Only the tail of stderr is useful for an error message.
    let stderrTail: Buffer = Buffer.alloc(0);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = stderrTail.length > 0 ? Buffer.concat([stderrTail, chunk]) : chunk;
      if (stderrTail.length > STDERR_TAIL_BYTES) {
        stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
      }
    });

    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, HOT_BOARD_TIMEOUT_MS);
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const completion = new Promise<{ code: number | null; error?: Error }>((settle) => {
      child.once("error", (error) => settle({ code: null, error }));
      child.once("close", (code) => settle({ code, error: undefined }));
    });

    void completion.then((result) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        code: result.code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: stderrTail.toString("utf8"),
        timedOut,
        aborted,
        spawnError: result.error,
        stdoutTruncated,
      });
    });
  });
}

const hotBoardParameters = obj({
  topic: opt(
    str({
      minLength: 1,
      maxLength: 60,
      description:
        "Optional theme used to filter the hot lists, such as 'AI' or '具身智能'. Omit for the overall boards.",
    }),
  ),
  limit: opt(
    int({
      minimum: 1,
      maximum: HOT_BOARD_MAX_LIMIT,
      description: `Items kept per platform board. Defaults to ${HOT_BOARD_DEFAULT_LIMIT}.`,
    }),
  ),
});

export const hotBoardTool: AgentTool<typeof hotBoardParameters> = {
  name: "hot_board",
  label: "Hot Board",
  description:
    "Read the current hot-search boards on Chinese platforms (Weibo, Baidu, Douyin, Toutiao, Bilibili, Zhihu) through the installed last30days-cn skill. Returns a compact real-time ranking, not full articles. Use it to find leads before web_search; open the original page with web_extract before citing anything. Optionally pass a topic to filter the boards.",
  parameters: hotBoardParameters,
  executionMode: "sequential",
  execute: async (_toolCallId, params, signal) => {
    const script = hotBoardScriptPath();
    if (!fs.existsSync(script)) {
      throw new Error(
        `hot_board is not installed at ${script}. Continue with web_search instead.`,
      );
    }

    const topic = params.topic?.trim() || undefined;
    const limit = params.limit ?? HOT_BOARD_DEFAULT_LIMIT;
    const startedAt = Date.now();
    const result = await runHotBoard(script, buildHotBoardArgs({ topic, limit }), signal);

    if (result.aborted) throw new Error("hot_board was aborted.");
    if (result.spawnError) {
      throw new Error(
        `Could not start ${pythonCommand()} for hot_board: ${result.spawnError.message}. ` +
          "Continue with web_search instead.",
      );
    }
    if (result.timedOut) {
      throw new Error(
        `hot_board timed out after ${HOT_BOARD_TIMEOUT_MS / 1000}s. ` +
          "Continue with web_search instead.",
      );
    }
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(
        `hot_board exited with code ${result.code}${stderr ? `: ${stderr}` : ""}. ` +
          "Continue with web_search instead.",
      );
    }
    if (!result.stdout.trim()) {
      throw new Error("hot_board returned no results. Continue with web_search instead.");
    }

    return {
      content: [
        {
          type: "text",
          text: formatHotBoardResult(result.stdout, { topic, limit }),
        },
      ],
      details: {
        topic,
        limit,
        exitCode: result.code,
        durationMs: Date.now() - startedAt,
        stdoutTruncated: result.stdoutTruncated,
        stderr: result.stderr.trim(),
      },
    };
  },
};
