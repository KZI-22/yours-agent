/**
 * MCP connection manager.
 *
 * Servers connect in the background; the agent takes a snapshot of the current
 * tool list at the start of each run. Tool names and order are deterministic so
 * a stable config produces a stable prompt prefix. The manager only exposes
 * metadata and calls; result formatting lives in adapter.ts.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema, type Tool as McpSdkTool } from "@modelcontextprotocol/sdk/types.js";

import { MCP_ENABLED, MCP_FILE } from "../env.js";
import {
  loadMcpConfig,
  mcpConfigExists,
  resolveServerSecrets,
} from "./config.js";
import { sanitizeSegment, uniquePublicName } from "./naming.js";
import { searchTools } from "./search.js";
import type {
  McpServerConfig,
  McpServerState,
  McpServerStatus,
  McpStatus,
  McpToolInfo,
} from "./types.js";

const CLIENT_INFO = { name: "yours", version: "0.1.0" } as const;
const MAX_TOOLS_PER_SERVER = 2_000;

interface Connection {
  config: McpServerConfig;
  fingerprint: string;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport | null;
  state: McpServerState;
  error: string | null;
  rawTools: McpSdkTool[];
}

export function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?…")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function oneLine(text: string | undefined, max: number): string {
  if (!text) return "";
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function asSchema(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { type: "object", properties: {} };
}

function fingerprint(config: McpServerConfig): string {
  return JSON.stringify(config);
}

export class McpManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly order: string[] = [];
  private readonly connections = new Map<string, Connection>();
  private toolInfos: McpToolInfo[] = [];
  private byName = new Map<string, McpToolInfo>();
  private configError: string | null = null;
  private initPromise: Promise<void> | null = null;
  private startedAt = 0;
  private reloadChain: Promise<void> = Promise.resolve();

  /** Load the config and start connecting every enabled server. Idempotent. */
  initialize(): Promise<void> {
    this.startedAt ||= Date.now();
    this.initPromise ??= this.loadAndConnect();
    return this.initPromise;
  }

  /** Wait a bounded time for the first connection pass, usually before the first chat. */
  async waitReady(timeoutMs: number): Promise<void> {
    if (!MCP_ENABLED) return;
    this.startedAt ||= Date.now();
    const remaining = Math.max(0, timeoutMs - (Date.now() - this.startedAt));
    if (remaining === 0) return;
    const ready = this.initialize();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      ready,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  toolInfosList(): McpToolInfo[] {
    return this.toolInfos;
  }

  toolCount(): number {
    return this.toolInfos.length;
  }

  info(publicName: string): McpToolInfo | undefined {
    return this.byName.get(publicName);
  }

  search(query: string, server?: string, limit?: number): McpToolInfo[] {
    return searchTools(this.toolInfos, query, { server, limit });
  }

  async callTool(
    publicName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Awaited<ReturnType<Client["callTool"]>>> {
    const info = this.byName.get(publicName);
    if (!info) throw new Error(`未知的 MCP 工具：${publicName}`);
    const connection = this.connections.get(info.server);
    if (!connection || connection.state !== "ready") {
      throw new Error(`MCP 服务 ${info.server} 当前不可用。`);
    }
    return connection.client.callTool(
      { name: info.toolName, arguments: args },
      undefined,
      { signal, timeout: timeoutMs ?? info.timeoutMs },
    );
  }

  status(): McpStatus {
    const servers: McpServerStatus[] = [];
    for (const name of this.order) {
      const config = this.configs.get(name);
      if (!config) continue;
      const connection = this.connections.get(name);
      servers.push({
        name,
        transport: config.transport,
        enabled: config.enabled,
        state: !config.enabled ? "disabled" : connection?.state ?? "idle",
        toolCount: connection?.rawTools.length ?? 0,
        ...(config.description ? { description: config.description } : {}),
        ...(connection?.error ? { error: connection.error } : {}),
      });
    }
    return {
      enabled: MCP_ENABLED,
      configPath: MCP_FILE,
      configured: mcpConfigExists(MCP_FILE),
      error: this.configError,
      toolCount: this.toolInfos.length,
      servers,
    };
  }

  /** Re-read the config and apply only the differences. Concurrent calls are serialized. */
  reload(): Promise<void> {
    this.reloadChain = this.reloadChain
      .catch(() => undefined)
      .then(() => this.applyReload());
    return this.reloadChain;
  }

  async close(): Promise<void> {
    const closing = [...this.connections.values()];
    this.connections.clear();
    this.toolInfos = [];
    this.byName.clear();
    await Promise.all(closing.map(async (connection) => {
      try {
        await connection.client.close();
      } catch {
        // Already closed.
      }
    }));
  }

  private async loadAndConnect(): Promise<void> {
    if (!MCP_ENABLED) return;
    let loaded;
    try {
      loaded = loadMcpConfig(MCP_FILE);
    } catch (error) {
      this.configError = safeErrorMessage(error);
      return;
    }
    this.applyConfig(loaded.servers);
    this.rebuildIndex();
    await Promise.allSettled(
      [...this.connections.values()]
        .filter((connection) => connection.state === "idle" || connection.state === "error")
        .map((connection) => this.connect(connection)),
    );
    this.rebuildIndex();
  }

  private async applyReload(): Promise<void> {
    if (!MCP_ENABLED) {
      await this.close();
      this.configError = null;
      return;
    }
    let loaded;
    try {
      loaded = loadMcpConfig(MCP_FILE);
    } catch (error) {
      // Keep working servers when a half-written config is saved.
      this.configError = safeErrorMessage(error);
      return;
    }
    this.configError = null;

    const next = new Map(loaded.servers.map((server) => [server.name, server]));
    for (const [name, connection] of [...this.connections]) {
      const config = next.get(name);
      if (!config || !config.enabled || fingerprint(config) !== connection.fingerprint) {
        this.connections.delete(name);
        try {
          await connection.client.close();
        } catch {
          // Already closed.
        }
      }
    }
    this.applyConfig(loaded.servers);
    this.rebuildIndex();
    await Promise.allSettled(
      [...this.connections.values()]
        .filter((connection) => connection.state === "idle" || connection.state === "error")
        .map((connection) => this.connect(connection)),
    );
    this.rebuildIndex();
  }

  private applyConfig(servers: McpServerConfig[]) {
    this.configs.clear();
    this.order.splice(0, this.order.length);
    for (const server of servers) {
      this.configs.set(server.name, server);
      this.order.push(server.name);
      if (!server.enabled || this.connections.has(server.name)) continue;
      this.connections.set(server.name, this.createConnection(server));
    }
  }

  private createConnection(config: McpServerConfig): Connection {
    const connection: Connection = {
      config,
      fingerprint: fingerprint(config),
      client: undefined as unknown as Client,
      transport: null,
      state: config.enabled ? "idle" : "disabled",
      error: null,
      rawTools: [],
    };
    connection.client = this.createClient(connection);
    return connection;
  }

  /** A fresh client for each attempt; a failed connect cannot be reused safely. */
  private createClient(connection: Connection): Client {
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    client.onerror = (error) => {
      connection.error = safeErrorMessage(error);
    };
    client.onclose = () => {
      if (connection.state === "ready" || connection.state === "connecting") {
        connection.state = "error";
        connection.error ??= "连接已关闭。";
        this.rebuildIndex();
      }
    };
    return client;
  }

  private async connect(connection: Connection): Promise<void> {
    // Reload may retry a failed server; discard the old client and its transport.
    const previous = connection.client;
    previous.onclose = undefined;
    previous.onerror = undefined;
    try {
      await previous.close();
    } catch {
      // Never connected or already closed.
    }
    connection.client = this.createClient(connection);
    connection.transport = null;
    connection.rawTools = [];
    connection.state = "connecting";
    connection.error = null;
    let stderrTail = "";

    try {
      const secrets = resolveServerSecrets(connection.config);
      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (connection.config.transport === "stdio") {
        transport = new StdioClientTransport({
          command: connection.config.command!,
          args: connection.config.args,
          env: { ...getDefaultEnvironment(), ...secrets.env },
          ...(connection.config.cwd ? { cwd: connection.config.cwd } : {}),
          stderr: "pipe",
        });
        transport.stderr?.on("data", (chunk: Buffer | string) => {
          stderrTail = `${stderrTail}${chunk.toString()}`.slice(-2_000);
        });
      } else {
        transport = new StreamableHTTPClientTransport(new URL(connection.config.url!), {
          requestInit: { headers: secrets.headers },
        });
      }
      connection.transport = transport;

      connection.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          await this.refreshTools(connection);
        } catch (error) {
          connection.error = safeErrorMessage(error);
        }
      });

      await connection.client.connect(transport, {
        timeout: connection.config.connectTimeoutMs,
      });
      await this.refreshTools(connection);
      connection.state = "ready";
      connection.error = null;
    } catch (error) {
      connection.state = "error";
      const detail = safeErrorMessage(error);
      connection.error = stderrTail
        ? `${detail}（stderr: ${oneLine(stderrTail, 200)}）`
        : detail;
      try {
        await connection.client.close();
      } catch {
        // Ignore cleanup failures.
      }
    }
  }

  private async refreshTools(connection: Connection): Promise<void> {
    const tools: McpSdkTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const result = await connection.client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: connection.config.connectTimeoutMs },
      );
      tools.push(...result.tools);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    if (tools.length > MAX_TOOLS_PER_SERVER) {
      throw new Error(`MCP 服务 ${connection.config.name} 返回了超过 ${MAX_TOOLS_PER_SERVER} 个工具。`);
    }
    connection.rawTools = tools;
    if (connection.state !== "connecting") connection.state = "ready";
    this.rebuildIndex();
  }

  /** Assign deterministic public names and rebuild the searchable index. */
  private rebuildIndex(): void {
    const used = new Set<string>();
    const infos: McpToolInfo[] = [];
    for (const name of this.order) {
      const connection = this.connections.get(name);
      if (!connection || connection.state !== "ready") continue;
      const seen = new Set<string>();
      const tools = [...connection.rawTools].sort((a, b) => a.name.localeCompare(b.name));
      for (const tool of tools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        const fullDescription = oneLine(tool.description, 2_000);
        const description = fullDescription
          || `MCP tool ${tool.name} from server ${name}.`;
        infos.push({
          publicName: uniquePublicName(name, tool.name, used),
          server: name,
          serverSegment: sanitizeSegment(name),
          toolName: tool.name,
          description,
          fullDescription,
          inputSchema: asSchema(tool.inputSchema),
          ...(tool.annotations
            ? { annotations: tool.annotations as Record<string, unknown> }
            : {}),
          timeoutMs: connection.config.timeoutMs,
        });
      }
    }
    this.toolInfos = infos;
    this.byName = new Map(infos.map((info) => [info.publicName, info]));
  }
}

export const mcpManager = new McpManager();
