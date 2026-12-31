import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  HOT_BOARD_DEFAULT_LIMIT,
  HOT_BOARD_MAX_LIMIT,
  buildHotBoardArgs,
  formatHotBoardResult,
  hotBoardScriptPath,
  isHotBoardAvailable,
} from "./hot-board-tool.js";

test("hot_board builds the fixed hot-list command", () => {
  assert.deepEqual(buildHotBoardArgs(), [
    "--hot",
    "--hot-limit",
    String(HOT_BOARD_DEFAULT_LIMIT),
    "--emit",
    "compact",
    "--timeout",
    "90",
  ]);
  assert.deepEqual(buildHotBoardArgs({ topic: "  AI  ", limit: 5 }), [
    "--hot",
    "AI",
    "--hot-limit",
    "5",
    "--emit",
    "compact",
    "--timeout",
    "90",
  ]);
});

test("hot_board clamps the per-board limit", () => {
  const limitOf = (limit: number) => {
    const args = buildHotBoardArgs({ limit });
    return args[args.indexOf("--hot-limit") + 1];
  };
  assert.equal(limitOf(0), "1");
  assert.equal(limitOf(99), String(HOT_BOARD_MAX_LIMIT));
  assert.equal(limitOf(5.6), "6");
});

test("hot_board wraps its output as untrusted data", () => {
  const result = formatHotBoardResult("🔥 全网热榜\n1. 某条热点", { topic: "AI", limit: 5 });
  assert.match(result, /^<untrusted_tool_result tool="hot_board"/);
  assert.match(result, /source="last30days-cn"/);
  assert.match(result, /topic="AI"/);
  assert.match(result, /某条热点/);
  assert.match(result, /<\/untrusted_tool_result>$/);
});

test("hot_board truncates long output", () => {
  const result = formatHotBoardResult("line\n".repeat(1_000), { limit: 10 });
  assert.match(result, /hot_board output truncated/);
  assert.match(result, /1000 lines total/);
});

test("hot_board availability follows the installed script", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-hot-board-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(hotBoardScriptPath(root), path.join(root, "last30days-cn", "scripts", "last30days.py"));
  assert.equal(isHotBoardAvailable(root), false);
  const script = hotBoardScriptPath(root);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "#!/usr/bin/env python3\n");
  assert.equal(isHotBoardAvailable(root), true);
});
