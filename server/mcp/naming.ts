/**
 * Public names for MCP tools.
 *
 * MCP tool names are not required to be valid provider function names, so every
 * server/tool pair becomes `mcp_<server>_<tool>` in the agent's tool list. The
 * prefix also gives the model a stable namespace for `tool_search` queries.
 * Names are capped at 64 characters (the OpenAI/Anthropic function-name limit);
 * truncation appends a short hash so two long names cannot collapse into one.
 */

import crypto from "node:crypto";

export const MCP_PREFIX = "mcp_";
export const MAX_TOOL_NAME = 64;

/** Lowercase and reduce to the provider-safe `[a-z0-9_-]` alphabet. */
export function sanitizeSegment(raw: string): string {
  const value = raw
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[-_]+|[-_]+$/g, "");
  return value || "tool";
}

export function shortHash(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 6);
}

/**
 * Allocate a public tool name that is unique for the given tool universe.
 * `used` is shared across every server so two servers with similar names cannot
 * overwrite each other's declarations.
 */
export function uniquePublicName(
  server: string,
  tool: string,
  used: Set<string>,
): string {
  let serverSegment = sanitizeSegment(server);
  if (serverSegment.length > 24) {
    serverSegment = `${serverSegment.slice(0, 17)}_${shortHash(server)}`;
  }
  const toolSegment = sanitizeSegment(tool);
  const base = `${MCP_PREFIX}${serverSegment}_${toolSegment}`;

  let name = base.length <= MAX_TOOL_NAME ? base : truncateWithHash(base, `${server}\0${tool}`);
  let attempt = 1;
  while (used.has(name)) {
    attempt += 1;
    name = truncateWithHash(base, `${server}\0${tool}\0${attempt}`);
  }
  used.add(name);
  return name;
}

function truncateWithHash(base: string, seed: string): string {
  const hash = shortHash(seed);
  const suffix = `_${hash}`;
  return `${base.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
}

/** Whether a tool name was produced by this module. */
export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_PREFIX);
}
