/** Shared MCP types that do not depend on the SDK. */

export type McpTransportKind = "stdio" | "http";

export type McpServerState = "disabled" | "idle" | "connecting" | "ready" | "error";

export interface McpServerConfig {
  /** Config key, also shown in the UI. */
  name: string;
  transport: McpTransportKind;
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  description?: string;
  enabled: boolean;
  /** Per tools/call request timeout. */
  timeoutMs: number;
  /** Connection/initialization timeout. */
  connectTimeoutMs: number;
}

/** One MCP tool as it appears in the agent's tool list. */
export interface McpToolInfo {
  /** Provider-safe name: mcp_<server>_<tool>. */
  publicName: string;
  /** Original config key. */
  server: string;
  /** Sanitized server segment used in publicName. */
  serverSegment: string;
  /** Original MCP tool name. */
  toolName: string;
  /** One-line description injected into the tool declaration. */
  description: string;
  /** Longer description returned by tool_search. */
  fullDescription: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  timeoutMs: number;
}

export interface McpServerStatus {
  name: string;
  transport: McpTransportKind;
  enabled: boolean;
  state: McpServerState;
  toolCount: number;
  description?: string;
  error?: string;
}

export interface McpStatus {
  enabled: boolean;
  configPath: string;
  configured: boolean;
  error: string | null;
  toolCount: number;
  servers: McpServerStatus[];
}
