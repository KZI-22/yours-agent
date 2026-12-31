import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_TOOL_NAME,
  isMcpToolName,
  sanitizeSegment,
  uniquePublicName,
} from "./mcp/naming.js";

test("sanitizeSegment produces provider-safe, lowercase names", () => {
  assert.equal(sanitizeSegment("My Server!"), "my_server");
  assert.equal(sanitizeSegment("  a.b/c  "), "a_b_c");
  assert.equal(sanitizeSegment("___"), "tool");
});

test("public names carry the mcp_ prefix and a server/tool namespace", () => {
  const used = new Set<string>();
  assert.equal(uniquePublicName("github", "create_issue", used), "mcp_github_create_issue");
  assert.equal(uniquePublicName("Docs Site", "search", used), "mcp_docs_site_search");
  assert.ok(isMcpToolName("mcp_x_y"));
  assert.equal(isMcpToolName("web_search"), false);
});

test("long names are truncated to 64 characters with a stable hash", () => {
  const used = new Set<string>();
  const longTool = "x".repeat(120);
  const first = uniquePublicName("server", longTool, used);
  const second = uniquePublicName("server", longTool, used);
  assert.ok(first.length <= MAX_TOOL_NAME);
  assert.ok(first.startsWith("mcp_server_x"));
  assert.notEqual(first, second);
  assert.ok(second.length <= MAX_TOOL_NAME);
});

test("different servers that sanitize to the same segment do not collide", () => {
  const used = new Set<string>();
  const first = uniquePublicName("a.b", "x", used);
  const second = uniquePublicName("a_b", "x", used);
  const third = uniquePublicName("A-B", "x", used);
  assert.equal(new Set([first, second, third]).size, 3);
  for (const name of [first, second, third]) assert.ok(name.length <= MAX_TOOL_NAME);
});
