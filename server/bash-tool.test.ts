import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { bashTool, runBashCommand, truncateTail } from "./bash-tool.js";

function workspace(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-bash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("runBashCommand runs in the workspace and returns combined output", async (t) => {
  const root = workspace(t);
  const pwd = process.platform === "win32" ? "pwd -W" : "pwd";
  const result = await runBashCommand({ command: `printf 'hello\\n'; echo err >&2; ${pwd}` }, { cwd: root });
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /hello/);
  assert.match(result.output, /err/);
  assert.ok(result.output.includes(fs.realpathSync(root).split(path.sep).join("/")));
  assert.equal(result.truncated, false);
  assert.equal(result.savedPath, null);
});

test("runBashCommand reports non-zero exit codes without throwing", async (t) => {
  const root = workspace(t);
  const result = await runBashCommand({ command: "echo boom; exit 3" }, { cwd: root });
  assert.equal(result.exitCode, 3);
  assert.match(result.output, /boom/);

  const toolResult = await bashTool.execute("call-1", { command: "exit 7" });
  assert.equal(toolResult.isError, true);
  assert.match((toolResult.content[0] as { text: string }).text, /Command exited with code 7/);
});

test("runBashCommand strips secret-looking environment variables", async (t) => {
  const root = workspace(t);
  const key = "YOURS_TEST_API_KEY";
  const previous = process.env[key];
  process.env[key] = "super-secret";
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const result = await runBashCommand({ command: `printf '%s' "$${key}"` }, { cwd: root });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.trim(), "");
});

test("runBashCommand truncates large output and keeps the full log", async (t) => {
  const root = workspace(t);
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "yours-bash-out-"));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const result = await runBashCommand(
    { command: "seq 1 20000" },
    { cwd: root, outputDir },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.ok(result.savedPath);
  const saved = path.isAbsolute(result.savedPath!) ? result.savedPath! : path.resolve(process.cwd(), result.savedPath!);
  assert.ok(fs.existsSync(saved));
  assert.equal(fs.readFileSync(saved, "utf8").trim().split("\n").length, 20000);
  assert.match(result.output, /20000$/);
  assert.doesNotMatch(result.output, /^1\n/);
});

test("runBashCommand times out and kills the command", async (t) => {
  const root = workspace(t);
  const started = Date.now();
  const result = await runBashCommand({ command: "sleep 5", timeout: 0.2 }, { cwd: root });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 4000, `timed out too slowly: ${Date.now() - started}ms`);
});

test("runBashCommand honours abort signals", async (t) => {
  const root = workspace(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const result = await runBashCommand(
    { command: "sleep 5" },
    { cwd: root, signal: controller.signal },
  );
  assert.equal(result.aborted, true);
});

test("truncateTail keeps the last complete lines", () => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  const result = truncateTail(text, 5, 1024);
  assert.equal(result.truncated, true);
  assert.equal(result.content, ["line 26", "line 27", "line 28", "line 29", "line 30"].join("\n"));
});
