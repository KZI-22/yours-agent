import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  configureLogging,
  createLogger,
  formatDuration,
  formatLogLine,
  resetLogging,
} from "./log.js";

function tempDir(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-log-"));
  t.after(() => {
    resetLogging();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("logs carry a timestamp, level and tag", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "logs", "yours.log");
  configureLogging({ file, mirror: false, level: "debug" });
  createLogger("feed").info("pass started");
  const line = fs.readFileSync(file, "utf8").trimEnd();
  assert.match(line, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO {2}\[feed\] pass started$/);
});

test("the configured level hides quieter lines", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "yours.log");
  configureLogging({ file, mirror: false, level: "warn" });
  const log = createLogger("test");
  log.debug("hidden debug");
  log.info("hidden info");
  log.warn("shown warn");
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /hidden/);
  assert.match(text, /WARN {2}\[test\] shown warn/);
});

test("the file rotates at the size limit and keeps a bounded number of files", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "yours.log");
  // Each line is ~80 bytes; a 300-byte cap rotates every few lines.
  configureLogging({ file, mirror: false, maxBytes: 300, maxFiles: 3 });
  const log = createLogger("rotate");
  for (let index = 0; index < 30; index += 1) log.info(`line ${index} ${"x".repeat(40)}`);
  for (const name of ["yours.log", "yours.log.1", "yours.log.2"]) {
    const target = path.join(root, name);
    assert.equal(fs.existsSync(target), true, `${name} should exist`);
    assert.ok(fs.statSync(target).size <= 300, `${name} must respect the cap`);
  }
  assert.equal(fs.existsSync(path.join(root, "yours.log.3")), false);
  // The newest line lives in the active file; older lines in the rotated ones.
  assert.match(fs.readFileSync(file, "utf8"), /line 29 /);
  assert.match(fs.readFileSync(`${file}.1`, "utf8"), /line \d+ /);
});

test("duration formatting stays readable", () => {
  assert.equal(formatDuration(850), "850ms");
  assert.equal(formatDuration(12_300), "12.3s");
  assert.equal(formatDuration(125_000), "2m05s");
  assert.equal(formatDuration(11 * 3_600_000 + 46 * 60_000), "11h46m");
});

test("a line can be formatted without touching the filesystem", () => {
  const at = new Date(2026, 11, 10, 8, 8, 3, 12);
  assert.equal(
    formatLogLine(at, "warn", "feed", "timer fired late").trimEnd(),
    "2026-12-10 08:08:03.012 WARN  [feed] timer fired late",
  );
});
