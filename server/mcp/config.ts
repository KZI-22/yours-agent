/**
 * `.data/mcp.json` loader, using the Claude-compatible `mcpServers` shape.
 *
 * The file is user-owned and gitignored. `${VAR}` in env/headers is resolved
 * from the process environment when a server connects, so tokens never live in
 * the JSON file. Config errors are reported through the status API instead of
 * crashing the server.
 */

import fs from "node:fs";
import path from "node:path";

import { MCP_FILE } from "../env.js";
import type { McpServerConfig, McpTransportKind } from "./types.js";

export interface LoadedMcpConfig {
  file: string;
  servers: McpServerConfig[];
}

const MAX_DESCRIPTION = 300;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} 必须是非空字符串。`);
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${label} 必须是字符串。`);
  return value.trim() || undefined;
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error(`${label} 必须是键值对象。`);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") throw new Error(`${label}.${key} 必须是字符串。`);
    result[key] = entry;
  }
  return result;
}

function stringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} 必须是字符串数组。`);
  }
  return value as string[];
}

function positiveInteger(
  value: unknown,
  label: string,
  fallback: number,
  max: number,
): number {
  if (value === undefined || value === null) return fallback;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${label} 必须是正整数。`);
  return Math.min(number, max);
}

function singleLine(text: string, max = MAX_DESCRIPTION): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function parseServer(name: string, raw: unknown, configDir: string): McpServerConfig {
  if (!isRecord(raw)) throw new Error(`mcpServers.${name} 必须是对象。`);
  const command = optionalString(raw.command, `mcpServers.${name}.command`);
  const url = optionalString(raw.url, `mcpServers.${name}.url`);
  if (Boolean(command) === Boolean(url)) {
    throw new Error(`mcpServers.${name} 需要且只能提供 command（stdio）或 url（HTTP）之一。`);
  }

  let transport: McpTransportKind;
  if (command) {
    transport = "stdio";
  } else {
    transport = "http";
    let parsed: URL;
    try {
      parsed = new URL(url!);
    } catch {
      throw new Error(`mcpServers.${name}.url 必须是完整的 http(s) 地址。`);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error(`mcpServers.${name}.url 必须使用 http(s)，且不能内嵌账号密码。`);
    }
  }

  const rawCwd = optionalString(raw.cwd, `mcpServers.${name}.cwd`);
  const description = optionalString(raw.description, `mcpServers.${name}.description`);
  return {
    name,
    transport,
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    args: stringArray(raw.args, `mcpServers.${name}.args`),
    env: stringMap(raw.env, `mcpServers.${name}.env`),
    ...(rawCwd ? { cwd: path.resolve(configDir, rawCwd) } : {}),
    headers: stringMap(raw.headers, `mcpServers.${name}.headers`),
    ...(description ? { description: singleLine(description) } : {}),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    timeoutMs: positiveInteger(
      raw.timeoutMs,
      `mcpServers.${name}.timeoutMs`,
      DEFAULT_TIMEOUT_MS,
      600_000,
    ),
    connectTimeoutMs: positiveInteger(
      raw.connectTimeoutMs,
      `mcpServers.${name}.connectTimeoutMs`,
      DEFAULT_CONNECT_TIMEOUT_MS,
      120_000,
    ),
  };
}

export function parseMcpConfig(value: unknown, file = MCP_FILE): LoadedMcpConfig {
  if (!isRecord(value)) throw new Error("MCP 配置必须是 JSON 对象。");
  const rawServers = value.mcpServers;
  if (rawServers === undefined || rawServers === null) {
    return { file, servers: [] };
  }
  if (!isRecord(rawServers)) throw new Error("mcpServers 必须是对象。");

  const configDir = path.dirname(file);
  const servers: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (const [rawName, rawServer] of Object.entries(rawServers)) {
    const name = rawName.trim();
    if (!name) throw new Error("mcpServers 的服务名不能为空。");
    if (seen.has(name.toLowerCase())) throw new Error(`mcpServers 中存在重复服务名：${name}`);
    seen.add(name.toLowerCase());
    servers.push(parseServer(name, rawServer, configDir));
  }
  return { file, servers };
}

/** Read the config file. A missing file means "no MCP servers", not an error. */
export function loadMcpConfig(file = MCP_FILE): LoadedMcpConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file, servers: [] };
    }
    throw new Error(`无法读取 MCP 配置：${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MCP 配置文件不是合法的 JSON。");
  }
  return parseMcpConfig(parsed, file);
}

export function mcpConfigExists(file = MCP_FILE): boolean {
  return fs.existsSync(file);
}

const TEMPLATE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Resolve `${VAR}` entries for one server. Missing variables fail the server
 * connection rather than sending a literal placeholder as a credential.
 */
export function resolveServerSecrets(
  server: McpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): { env: Record<string, string>; headers: Record<string, string> } {
  const expand = (values: Record<string, string>, label: string): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
      result[key] = value.replace(TEMPLATE, (_match, variable: string) => {
        const resolved = env[variable];
        if (resolved === undefined) {
          throw new Error(`mcpServers.${server.name}.${label}.${key} 引用了未设置的环境变量 ${variable}。`);
        }
        return resolved;
      });
    }
    return result;
  };
  return { env: expand(server.env, "env"), headers: expand(server.headers, "headers") };
}

/**
 * Poll the config file and call `onChange` after edits. `fs.watch` is unreliable
 * for atomic replaces and missing files, so watchFile's stat polling is used.
 */
export function watchMcpConfig(
  onChange: () => void,
  file = MCP_FILE,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const handler = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, 400);
  };
  fs.watchFile(file, { interval: 1000 }, handler);
  return () => {
    if (timer) clearTimeout(timer);
    fs.unwatchFile(file, handler);
  };
}
