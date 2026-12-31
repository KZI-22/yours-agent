/**
 * Minimal process logger.
 *
 * One line per event: local timestamp, level, subsystem tag, message. Lines go
 * to stdout (so a redirected `tsx watch` terminal keeps working) and, when a
 * file is configured, to a size-rotated file. The file is appended per line,
 * so an editor tailing it sees events as they happen.
 *
 * Rotation keeps `maxFiles` files in total: `yours.log` is the active file and
 * `yours.log.1` … `yours.log.(maxFiles-1)` are the previous ones. A line that
 * would push the active file past `maxBytes` rotates first; the total on disk
 * is therefore bounded by `maxBytes * maxFiles`.
 */

import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const SEVERITY: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LABEL: Record<LogLevel, string> = {
  debug: "DEBUG",
  info: "INFO ",
  warn: "WARN ",
  error: "ERROR",
};

export interface LogConfig {
  level: LogLevel;
  /** Absolute path, or null to write to stdout only. */
  file: string | null;
  maxBytes: number;
  /** Total files kept, including the active one. */
  maxFiles: number;
  /** Mirror every line to stdout as well. */
  mirror: boolean;
  /** Test seam. */
  now: () => Date;
}

const DEFAULT_CONFIG: LogConfig = {
  level: "info",
  file: null,
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 3,
  mirror: true,
  now: () => new Date(),
};

let config: LogConfig = { ...DEFAULT_CONFIG };
/** Bytes currently in the active file; -1 until the size is known. */
let fileBytes = -1;

/**
 * Replace the logger configuration. Called once at startup from the process
 * entry point; tests use it with a temp file and `mirror: false`.
 */
export function configureLogging(options: Partial<LogConfig>): void {
  config = { ...DEFAULT_CONFIG, ...options };
  fileBytes = -1;
  if (!config.file) return;
  try {
    fs.mkdirSync(path.dirname(config.file), { recursive: true });
    fileBytes = fs.statSync(config.file).size;
  } catch {
    // A missing file starts at zero; an unusable path is reported on write.
    fileBytes = 0;
  }
}

/** Restore defaults; used between tests. */
export function resetLogging(): void {
  config = { ...DEFAULT_CONFIG };
  fileBytes = -1;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** `2026-12-10 08:08:03.123 WARN  [feed] message` */
export function formatLogLine(at: Date, level: LogLevel, tag: string, message: string): string {
  const stamp =
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${pad(at.getMilliseconds(), 3)}`;
  return `${stamp} ${LABEL[level]} [${tag}] ${message}\n`;
}

/** `850ms`, `12.3s`, `2m05s`, `11h46m`; used in lifecycle and model logs. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1_000);
    return `${minutes}m${pad(seconds)}s`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return `${hours}h${pad(minutes)}m`;
}

function rotate(file: string, maxFiles: number): void {
  try {
    // Drop the oldest, shift the rest one slot, then move the active file.
    fs.rmSync(`${file}.${maxFiles - 1}`, { force: true });
    for (let index = maxFiles - 2; index >= 1; index -= 1) {
      const from = `${file}.${index}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${file}.${index + 1}`);
    }
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`);
  } catch {
    // If rotation fails, keep appending; the size cap is best-effort.
  }
  fileBytes = 0;
}

function emit(level: LogLevel, tag: string, message: string): void {
  if (SEVERITY[level] < SEVERITY[config.level]) return;
  const line = formatLogLine(config.now(), level, tag, message);
  if (config.mirror) process.stdout.write(line);
  if (!config.file) return;

  const bytes = Buffer.byteLength(line);
  if (fileBytes < 0) {
    try {
      fileBytes = fs.statSync(config.file).size;
    } catch {
      fileBytes = 0;
    }
  }
  if (fileBytes + bytes > config.maxBytes) rotate(config.file, config.maxFiles);
  try {
    fs.appendFileSync(config.file, line, { mode: 0o600 });
    fileBytes += bytes;
  } catch (error) {
    process.stderr.write(`[log] could not write ${config.file}: ${(error as Error).message}\n`);
  }
}

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** A logger bound to one subsystem tag. `createLogger("feed").info(...)`. */
export function createLogger(tag: string): Logger {
  return {
    debug: (message) => emit("debug", tag, message),
    info: (message) => emit("info", tag, message),
    warn: (message) => emit("warn", tag, message),
    error: (message) => emit("error", tag, message),
  };
}
