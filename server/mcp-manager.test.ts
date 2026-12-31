import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("manager connects to a stdio MCP server, lists and calls tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yours-mcp-manager-"));
  const configFile = path.join(dir, "mcp.json");
  fs.writeFileSync(configFile, JSON.stringify({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [path.resolve("server/mcp/fixture-test-server.mjs")],
        connectTimeoutMs: 15_000,
      },
    },
  }), "utf8");

  // env.ts reads these at import time, so configure the process before loading
  // the manager module.
  process.env.YOURS_MCP_CONFIG = configFile;
  process.env.YOURS_MCP = "on";
  const { McpManager } = await import("./mcp/manager.js");
  const manager = new McpManager();

  try {
    await manager.initialize();
    await manager.waitReady(10_000);

    const status = manager.status();
    assert.equal(status.error, null);
    assert.equal(status.servers.length, 1);
    assert.equal(status.servers[0].name, "fixture");
    assert.equal(status.servers[0].state, "ready", status.servers[0].error);
    assert.equal(status.toolCount, 2);

    const names = manager.toolInfosList().map((info) => info.publicName);
    assert.deepEqual(names, ["mcp_fixture_echo", "mcp_fixture_fail"]);

    const found = manager.search("echo");
    assert.equal(found[0]?.publicName, "mcp_fixture_echo");

    const { buildAgentTools } = await import("./tools.js");
    const toolNames = buildAgentTools(manager).map((tool) => tool.name);
    assert.ok(toolNames.includes("tool_search"));
    assert.ok(toolNames.includes("mcp_fixture_echo"));
    assert.equal(toolNames.filter((name) => name === "tool_search").length, 1);

    const result = await manager.callTool("mcp_fixture_echo", { text: "hi" });
    const content = result.content as Array<{ type: string; text?: string }>;
    assert.equal(content[0]?.type, "text");
    assert.equal(content[0]?.text, "echo:hi");

    const failed = await manager.callTool("mcp_fixture_fail", {});
    assert.equal(failed.isError, true);

    await assert.rejects(manager.callTool("mcp_missing", {}), /未知的 MCP 工具/);
  } finally {
    await manager.close();
  }

  // A failed server is retried by reload when its config is fixed.
  fs.writeFileSync(configFile, JSON.stringify({
    mcpServers: {
      fixture: { command: path.join(dir, "missing-command"), args: [] },
    },
  }), "utf8");
  const retrying = new McpManager();
  try {
    await retrying.initialize();
    await retrying.waitReady(5_000);
    assert.equal(retrying.status().servers[0]?.state, "error");

    fs.writeFileSync(configFile, JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [path.resolve("server/mcp/fixture-test-server.mjs")],
          connectTimeoutMs: 15_000,
        },
      },
    }), "utf8");
    await retrying.reload();
    assert.equal(retrying.status().servers[0]?.state, "ready", retrying.status().servers[0]?.error);
    assert.equal(retrying.status().toolCount, 2);
  } finally {
    await retrying.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
