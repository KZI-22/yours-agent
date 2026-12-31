import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { parseMcpConfig, resolveServerSecrets } from "./mcp/config.js";

const FILE = path.join("/tmp", "yours-test", ".data", "mcp.json");

test("parses Claude-compatible stdio and HTTP servers", () => {
  const config = parseMcpConfig({
    mcpServers: {
      filesystem: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: { TOKEN: "${FIXTURE_TOKEN}" },
        cwd: "./workspace",
        description: "  local   files ",
      },
      docs: {
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        enabled: false,
        timeoutMs: 15_000,
      },
    },
  }, FILE);

  assert.equal(config.servers.length, 2);
  const [filesystem, docs] = config.servers;
  assert.equal(filesystem.transport, "stdio");
  assert.equal(filesystem.command, "npx");
  assert.deepEqual(filesystem.args, ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]);
  assert.equal(filesystem.cwd, path.resolve("/tmp/yours-test/.data", "./workspace"));
  assert.equal(filesystem.description, "local files");
  assert.equal(filesystem.enabled, true);
  assert.equal(filesystem.timeoutMs, 60_000);
  assert.equal(docs.transport, "http");
  assert.equal(docs.url, "https://example.com/mcp");
  assert.equal(docs.enabled, false);
  assert.equal(docs.timeoutMs, 15_000);
});

test("rejects malformed server entries", () => {
  assert.throws(() => parseMcpConfig({ mcpServers: { a: {} } }, FILE), /command.*url/);
  assert.throws(
    () => parseMcpConfig({ mcpServers: { a: { command: "x", url: "https://x.test" } } }, FILE),
    /command.*url/,
  );
  assert.throws(
    () => parseMcpConfig({ mcpServers: { a: { url: "ftp://x.test" } } }, FILE),
    /http\(s\)/,
  );
  assert.throws(
    () => parseMcpConfig({ mcpServers: { a: { url: "https://x.test", args: [1] } } }, FILE),
    /字符串数组/,
  );
  assert.throws(
    () => parseMcpConfig({ mcpServers: { a: { url: "https://x.test", env: [] } } }, FILE),
    /键值对象/,
  );
  assert.throws(() => parseMcpConfig({ mcpServers: [] }, FILE), /mcpServers/);
});

test("missing config file yields an empty server list", async () => {
  const { loadMcpConfig } = await import("./mcp/config.js");
  const config = loadMcpConfig(path.join("/tmp", "yours-test", "missing", "mcp.json"));
  assert.deepEqual(config.servers, []);
});

test("${VAR} is resolved from the environment and missing variables fail", () => {
  const config = parseMcpConfig({
    mcpServers: {
      docs: {
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer ${YOURS_TEST_TOKEN}" },
        env: { OTHER: "plain" },
      },
    },
  }, FILE);
  const resolved = resolveServerSecrets(config.servers[0], { YOURS_TEST_TOKEN: "secret" });
  assert.equal(resolved.headers.Authorization, "Bearer secret");
  assert.equal(resolved.env.OTHER, "plain");

  assert.throws(
    () => resolveServerSecrets(config.servers[0], {}),
    /YOURS_TEST_TOKEN/,
  );
});
