/** Keyword search over MCP tool stubs; `tool_search` exposes this to the model. */

import type { McpToolInfo } from "./types.js";

function normalize(value: string): string {
  return value.toLowerCase();
}

/** Score one tool for a query. Returns 0 when it does not match. */
export function scoreTool(
  tool: Pick<McpToolInfo, "publicName" | "server" | "toolName" | "description">,
  query: string,
): number {
  const full = normalize(query).trim();
  if (!full || full === "*") return 1;
  const name = normalize(tool.publicName);
  const toolName = normalize(tool.toolName);
  const server = normalize(tool.server);
  const description = normalize(tool.description);

  let score = 0;
  if (name === full) score += 1000;
  else if (name.includes(full)) score += 400;
  if (toolName === full) score += 300;
  else if (toolName.includes(full)) score += 200;
  if (server === full) score += 150;
  else if (server.includes(full)) score += 100;
  if (description.includes(full)) score += 60;

  for (const token of full.split(/\s+/).filter(Boolean)) {
    if (name.includes(token)) score += 80;
    if (toolName.includes(token)) score += 60;
    if (server.includes(token)) score += 40;
    if (description.includes(token)) score += 15;
  }
  return score;
}

export interface SearchOptions {
  server?: string;
  limit?: number;
}

/** Filter by server, rank by score, and keep at most `limit` results. */
export function searchTools(
  tools: McpToolInfo[],
  query: string,
  options: SearchOptions = {},
): McpToolInfo[] {
  const server = options.server?.trim().toLowerCase();
  const limit = Math.max(1, Math.min(options.limit ?? 5, 10));
  const matches = tools
    .filter((tool) => !server
      || normalize(tool.server).includes(server)
      || normalize(tool.serverSegment).includes(server))
    .map((tool) => ({ tool, score: scoreTool(tool, query) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.publicName.localeCompare(b.tool.publicName))
    .slice(0, limit)
    .map((item) => item.tool);
  return matches;
}
