import { spawn } from "node:child_process";
import { lookup } from "node:dns";
import fs from "node:fs/promises";
import { get } from "node:https";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import ipaddr from "ipaddr.js";
import type { HookDefinition } from "./store.js";
import { bashPath, killShellTree } from "../shell.js";

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;

export type Detection = (
  | { outcome: "no_change"; state?: unknown }
  | { outcome: "wake"; eventKey?: string; data: unknown; state?: unknown }
) & { log?: string };

export function publicHttpsUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      isIP(url.hostname) || !url.hostname.includes(".") || url.hostname.endsWith(".") ||
      /(?:^|\.)(localhost|local|internal|test|invalid|onion)$/i.test(url.hostname)) {
    throw new Error("A source must be a public HTTPS hostname without credentials, custom port or fragment.");
  }
  return url;
}

/** GET only, no redirects, cookies, proxy or inherited user headers. Connect to
 * the exact DNS result checked by this lookup, not a second DNS resolution. */
export function fetchPublicSource(input: string, signal: AbortSignal): Promise<Buffer> {
  const url = publicHttpsUrl(input);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(`Could not read public source ${url.hostname}.`));
    const request = get(url, {
      agent: false, family: 4, signal,
      headers: { "User-Agent": "Yours Hook Reader/1.0", "Accept-Encoding": "identity" },
      lookup(host, _options, callback) {
        lookup(host, { family: 4 }, (error, address, family) => {
          if (error) return callback(error, address, family);
          if (ipaddr.parse(address).range() !== "unicast") return callback(new Error("Non-public IPv4"), "", 4);
          callback(null, address, family);
        });
      },
    }, (response) => {
      response.on("error", fail);
      if (response.statusCode !== 200 || Number(response.headers["content-length"]) > MAX_SOURCE_BYTES ||
          (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
        response.destroy();
        reject(new Error(`Unsupported response from ${url.hostname} (HTTP ${response.statusCode}; redirects are not followed).`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_SOURCE_BYTES) response.destroy(new Error("Source too large"));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    request.on("error", fail);
  });
}

function bash(script: string, cwd: string, signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    if (!bashPath) throw new Error("Watches require Git Bash. Install Git for Windows and restart Yours.");
    const child = spawn(bashPath, ["--noprofile", "--norc", script], {
      cwd, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0;
    let failure: unknown;
    let groupStopped = false;
    const stopGroup = () => {
      if (groupStopped || child.pid === undefined) return;
      groupStopped = true;
      killShellTree(child);
    };
    const stop = (error: unknown) => {
      failure ??= error;
      stopGroup();
      // A separately detached descendant may still hold an inherited pipe.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const collect = (list: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop(new Error("Hook exceeded its output limit."));
      else list.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => { failure ??= error; });
    child.on("exit", stopGroup);
    child.on("close", (code, exitSignal) => {
      signal.removeEventListener("abort", abort);
      const diagnostics = Buffer.concat(stderr).toString();
      if (failure !== undefined) reject(failure);
      else if (code !== 0) reject(new Error(diagnostics.trim().slice(0, 2000) || `Bash exited with ${exitSignal ?? `status ${code}`}.`));
      else resolve({ stdout: Buffer.concat(stdout).toString(), stderr: diagnostics });
    });
  });
}

export function parseDetection(stdout: string, stderr = ""): Detection {
  const decoded = JSON.parse(stdout) as Record<string, unknown> | null;
  if (!decoded || Array.isArray(decoded) || (decoded.outcome !== "silent" && decoded.outcome !== "no_change" && decoded.outcome !== "wake")) {
    throw new Error("Script must output one JSON object with outcome silent, no_change or wake.");
  }
  const log = stderr.trim().slice(0, 2000) || undefined;
  const state = decoded.state;
  if (state !== undefined && Buffer.byteLength(JSON.stringify(state)) > 8192) throw new Error("Hook state exceeds 8 KiB.");
  if (decoded.outcome !== "wake") return { outcome: "no_change", state, log };
  const eventKey = decoded.event_key;
  if (eventKey !== undefined && (typeof eventKey !== "string" || !eventKey.trim() || eventKey.length > 256)) {
    throw new Error("event_key must be a non-empty string of at most 256 characters when provided.");
  }
  if (decoded.data === undefined || Buffer.byteLength(JSON.stringify(decoded.data)) > 8192) {
    throw new Error("wake requires data (at most 8 KiB).");
  }
  return { outcome: "wake", eventKey: eventKey?.trim(), data: decoded.data, state, log };
}

export async function runHookScript(hook: HookDefinition, parent: AbortSignal, timeoutMs = 30_000): Promise<Detection> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([parent, timeout]);
  signal.throwIfAborted();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "yours-hook-"));
  try {
    await fs.writeFile(path.join(cwd, "script.sh"), hook.script, { mode: 0o600 });
    await fs.writeFile(path.join(cwd, "state.json"), JSON.stringify(hook.state), { mode: 0o600 });
    const output = await bash("./script.sh", cwd, signal);
    return parseDetection(output.stdout, output.stderr);
  } catch (error) {
    if (timeout.aborted && signal.reason === timeout.reason) throw new Error(`Hook timed out after ${timeoutMs / 1000} seconds.`);
    throw error;
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
