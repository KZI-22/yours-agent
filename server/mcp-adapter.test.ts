import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { McpToolInfo } from "./mcp/types.js";
import {
  MCP_RESULT_MAX_CHARS,
  checkMcpArguments,
  convertMcpResult,
} from "./mcp/adapter.js";

function info(overrides: Partial<McpToolInfo> = {}): McpToolInfo {
  return {
    publicName: "mcp_fixture_echo",
    server: "fixture",
    serverSegment: "fixture",
    toolName: "echo",
    description: "Echo text.",
    fullDescription: "Echo the given text back.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    ...overrides,
  };
}

test("arguments are checked against the real input schema", () => {
  const tool = info();
  assert.equal(checkMcpArguments(tool, { text: "hello" }).ok, true);
  const missing = checkMcpArguments(tool, {});
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.message, /text/);
  assert.match(missing.ok ? "" : missing.message, /"required"/);
  const wrongType = checkMcpArguments(tool, { text: 42 });
  assert.equal(wrongType.ok, false);

  const stringOnly = info({ inputSchema: { type: "object", properties: {} } });
  assert.equal(checkMcpArguments(stringOnly, { anything: true }).ok, true);
});

test("text results are wrapped as untrusted content", () => {
  const { result } = convertMcpResult(info(), {
    content: [{ type: "text", text: "hello world" }],
  });
  const text = result.content[0] as { type: string; text: string };
  assert.equal(text.type, "text");
  assert.match(text.text, /<untrusted_tool_result tool="mcp_fixture_echo"/);
  assert.match(text.text, /hello world/);
  assert.match(text.text, /<\/untrusted_tool_result>/);
  assert.equal(result.details?.preview, "hello world");
  assert.equal(result.isError, undefined);
});

test("structured content, images and errors survive conversion", () => {
  const { result } = convertMcpResult(info(), {
    content: [
      { type: "text", text: "see chart" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
    structuredContent: { value: 3 },
    isError: true,
  });
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[1], {
    type: "image",
    data: "aGVsbG8=",
    mimeType: "image/png",
  });
  const text = result.content[0] as { type: string; text: string };
  assert.match(text.text, /see chart/);
  assert.match(text.text, /"value": 3/);
  assert.equal(result.isError, true);
  assert.equal(result.details?.isError, true);
});

test("long results are truncated and archived", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yours-mcp-result-"));
  const body = "x".repeat(MCP_RESULT_MAX_CHARS + 500);
  const { result } = convertMcpResult(info(), {
    content: [{ type: "text", text: body }],
  }, dir);
  const text = result.content[0] as { type: string; text: string };
  assert.match(text.text, /\[harness\]/);
  assert.equal(result.details?.truncated, true);
  assert.equal(result.details?.originalLength, MCP_RESULT_MAX_CHARS + 500);
  assert.ok(result.details?.savedPath);
  const saved = fs.readFileSync(path.resolve(result.details!.savedPath!), "utf8");
  assert.ok(saved.includes(body));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("compatibility toolResult payloads are rendered as JSON", () => {
  const { result } = convertMcpResult(info(), { toolResult: { ok: true } });
  const text = result.content[0] as { type: string; text: string };
  assert.match(text.text, /"ok": true/);
});
