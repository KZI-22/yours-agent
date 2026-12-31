import assert from "node:assert/strict";
import { test } from "node:test";

import { scoreTool, searchTools } from "./mcp/search.js";
import type { McpToolInfo } from "./mcp/types.js";

function info(overrides: Partial<McpToolInfo> & Pick<McpToolInfo, "publicName">): McpToolInfo {
  return {
    publicName: overrides.publicName,
    server: overrides.server ?? "github",
    serverSegment: overrides.serverSegment ?? overrides.server ?? "github",
    toolName: overrides.toolName ?? overrides.publicName.replace(/^mcp_/, ""),
    description: overrides.description ?? "",
    fullDescription: overrides.fullDescription ?? overrides.description ?? "",
    inputSchema: overrides.inputSchema ?? { type: "object", properties: {} },
    timeoutMs: 60_000,
  };
}

const tools = [
  info({
    publicName: "mcp_github_create_issue",
    server: "github",
    toolName: "create_issue",
    description: "Create a new issue in a repository.",
  }),
  info({
    publicName: "mcp_github_search_code",
    server: "github",
    toolName: "search_code",
    description: "Search code across repositories.",
  }),
  info({
    publicName: "mcp_docs_search",
    server: "docs",
    toolName: "search",
    description: "Search internal documentation.",
  }),
];

test("exact name matches outrank description matches", () => {
  const results = searchTools(tools, "mcp_github_create_issue");
  assert.equal(results[0].publicName, "mcp_github_create_issue");
  assert.ok(scoreTool(tools[0], "mcp_github_create_issue") > scoreTool(tools[1], "mcp_github_create_issue"));
});

test("keyword and server filters narrow results", () => {
  assert.deepEqual(
    searchTools(tools, "search").map((tool) => tool.publicName),
    ["mcp_docs_search", "mcp_github_search_code"],
  );
  assert.deepEqual(
    searchTools(tools, "search", { server: "docs" }).map((tool) => tool.publicName),
    ["mcp_docs_search"],
  );
});

test("prefix queries and wildcard listing work", () => {
  assert.deepEqual(
    searchTools(tools, "mcp_github_").map((tool) => tool.publicName),
    ["mcp_github_create_issue", "mcp_github_search_code"],
  );
  assert.equal(searchTools(tools, "*").length, 3);
});

test("limit is clamped and non-matches return nothing", () => {
  assert.equal(searchTools(tools, "*", { limit: 1 }).length, 1);
  assert.equal(searchTools(tools, "nothing-here").length, 0);
});
