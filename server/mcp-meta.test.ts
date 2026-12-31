import assert from "node:assert/strict";
import { test } from "node:test";

import { formatToolSearchResult } from "./mcp/meta-tools.js";
import { buildSystemPrompt } from "./prompt.js";
import type { McpToolInfo } from "./mcp/types.js";

function info(overrides: Partial<McpToolInfo> & Pick<McpToolInfo, "publicName">): McpToolInfo {
  return {
    publicName: overrides.publicName,
    server: overrides.server ?? "github",
    serverSegment: overrides.serverSegment ?? "github",
    toolName: overrides.toolName ?? "create_issue",
    description: overrides.description ?? "Create an issue.",
    fullDescription: overrides.fullDescription ?? "Create a new issue in a repository.",
    inputSchema: overrides.inputSchema ?? {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
    timeoutMs: 60_000,
  };
}

test("search results include the complete parameter schema", () => {
  const tool = info({ publicName: "mcp_github_create_issue" });
  const text = formatToolSearchResult("create", [tool], [tool]);
  assert.match(text, /mcp_github_create_issue/);
  assert.match(text, /server: github/);
  assert.match(text, /"title"/);
  assert.match(text, /外部 MCP server/);
});

test("no-match output lists connected servers and tool counts", () => {
  const tools = [
    info({ publicName: "mcp_github_create_issue" }),
    info({ publicName: "mcp_docs_search", server: "docs", serverSegment: "docs", toolName: "search" }),
  ];
  const text = formatToolSearchResult("nothing", [], tools);
  assert.match(text, /没有找到匹配/);
  assert.match(text, /github（1 个工具）/);
  assert.match(text, /docs（1 个工具）/);
  assert.match(text, /"\*"/);
});

test("system prompt mentions tool_search only when MCP tools are present", () => {
  const withMcp = buildSystemPrompt({ toolsEnabled: true, mcpToolsEnabled: true });
  assert.match(withMcp, /tool_search/);
  assert.match(withMcp, /mcp_<server>_<tool>/);
  assert.match(withMcp, /untrusted_tool_result/);

  const withoutMcp = buildSystemPrompt({ toolsEnabled: true, mcpToolsEnabled: false });
  assert.doesNotMatch(withoutMcp, /tool_search/);
});
