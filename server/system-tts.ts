/**
 * macOS system TTS (`say`) for users who have no cloud speech key.
 *
 * This is intentionally a local, keyless fallback: `say` ships with macOS and
 * can write a 16-bit PCM WAV with `--data-format=LEI16@22050`, which the browser
 * decodes like any other TTS response. Text goes through stdin so it is never
 * parsed as a command-line option, and no shell is involved.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TIMEOUT_MS = 30_000;
const DEFAULT_RATE = 180;
const MIN_RATE = 80;
const MAX_RATE = 400;

/** A local TTS failure with the HTTP status the API route should use. */
export class SystemTtsError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "SystemTtsError";
  }
}

export interface SystemTtsOptions {
  /** A voice installed in macOS, e.g. Tingting; "default" uses the system voice. */
  voice?: string;
  /** Multiplier around 180 words per minute. */
  speed?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Synthesize one chunk with macOS `say` and return a browser-decodable WAV. */
export async function synthesizeSystemSpeech(
  text: string,
  options: SystemTtsOptions = {},
): Promise<{ audio: Buffer; mimeType: string }> {
  if (process.platform !== "darwin") throw new SystemTtsError("系统语音仅支持 macOS。", 400);
  const content = text.trim();
  if (!content) throw new SystemTtsError("没有可以朗读的文字。", 400);

  const file = path.join(os.tmpdir(), `yours-tts-${randomUUID()}.wav`);
  const voice = options.voice?.trim();
  const rate = Math.max(MIN_RATE, Math.min(MAX_RATE, Math.round(DEFAULT_RATE * (options.speed ?? 1))));
  const args: string[] = [];
  if (voice && voice !== "default") args.push("-v", voice);
  args.push("-r", String(rate), "-o", file, "--data-format=LEI16@22050");
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  return await new Promise<{ audio: Buffer; mimeType: string }>((resolve, reject) => {
    let settled = false;
    let child: ChildProcess | null = null;
    let stderr = "";
    const timer = setTimeout(() => fail(new SystemTtsError("系统语音合成超时。", 504)), timeoutMs);

    const cleanup = () => {
      try {
        child?.kill("SIGTERM");
      } catch {
        // already exited
      }
      void fsp.rm(file, { force: true });
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      callback();
    };
    const fail = (error: Error) => finish(() => {
      cleanup();
      reject(error);
    });
    const succeed = (audio: Buffer) => finish(() => {
      void fsp.rm(file, { force: true });
      resolve({ audio, mimeType: "audio/wav" });
    });
    const onAbort = () => fail(new SystemTtsError("语音合成已取消。", 499));

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn("/usr/bin/say", args, { stdio: ["pipe", "ignore", "pipe"] });
    } catch (error) {
      fail(new SystemTtsError(`无法启动系统语音（${(error as Error).message}）。`, 502));
      return;
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 400) stderr += chunk.toString();
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      fail(new SystemTtsError(
        error.code === "ENOENT"
          ? "当前系统没有 say 命令，请改用其他语音合成。"
          : `系统语音合成失败（${error.message}）。`,
        502,
      ));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail = stderr.trim().slice(0, 200);
        fail(new SystemTtsError(`系统语音合成失败${detail ? `（${detail}）` : ""}。`, 502));
        return;
      }
      void fsp.readFile(file)
        .then((audio) => {
          if (settled) return;
          if (audio.length < 12 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") {
            fail(new SystemTtsError("系统语音没有返回有效的 WAV 音频。", 502));
            return;
          }
          succeed(audio);
        })
        .catch((error: Error) => {
          fail(new SystemTtsError(`读取系统语音结果失败（${error.message}）。`, 502));
        });
    });
    child.stdin?.on("error", () => {
      // `say` may exit before consuming all input; the close handler reports it.
    });
    child.stdin?.end(content);
  });
}
