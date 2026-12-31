import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyToolEnd,
  clipPreview,
  previewToolArgs,
  previewToolResult,
  toToolCallRecord,
  toolLabel,
} from "./tool-events.js";

test("toolLabel names known tools and falls back to the raw name", () => {
  assert.equal(toolLabel("web_search"), "搜索网页");
  assert.equal(toolLabel("web_extract"), "读取网页");
  assert.equal(toolLabel("read"), "读取文件");
  assert.equal(toolLabel("write"), "写入文件");
  assert.equal(toolLabel("edit"), "编辑文件");
  assert.equal(toolLabel("bash"), "执行命令");
  assert.equal(toolLabel("skill_view"), "查看技能");
  assert.equal(toolLabel("memory"), "长期记忆");
  assert.equal(toolLabel("react"), "贴表情");
  assert.equal(toolLabel("feed_interest"), "动态兴趣");
  assert.equal(toolLabel("rail_tickets"), "查询火车票");
  assert.equal(toolLabel("custom"), "custom");
});

test("previewToolArgs picks query/url/path/command and clips long values", () => {
  assert.equal(previewToolArgs("web_search", { query: "  node   lts " }), "node lts");
  assert.equal(
    previewToolArgs("web_extract", { url: "https://example.com/a" }),
    "https://example.com/a",
  );
  assert.equal(previewToolArgs("read", { path: "src/App.tsx", offset: 10 }), "src/App.tsx");
  assert.equal(previewToolArgs("write", { path: "a.txt", content: "hello" }), "a.txt");
  assert.equal(previewToolArgs("edit", { path: "a.txt", edits: [] }), "a.txt");
  assert.equal(previewToolArgs("bash", { command: "npm   test" }), "npm test");
  assert.equal(previewToolArgs("delegate", { action: "cancel", agent: "browser", task_id: "test" }), "停止任务");
  assert.equal(previewToolArgs("delegate", { action: "reply", prompt: "CANCEL" }), "CANCEL");
  assert.equal(previewToolArgs("skill_view", { name: "demo" }), "demo");
  assert.equal(
    previewToolArgs("skill_view", { name: "demo", path: " references/a.md " }),
    "demo · references/a.md",
  );
  assert.equal(
    previewToolArgs("memory", { file: "memory", action: "add", section: "Preferences" }),
    "memory · add · Preferences",
  );
  assert.equal(previewToolArgs("react", { emoji: "👍" }), "👍");
  assert.equal(
    previewToolArgs("feed_interest", { action: "add", text: "AI coding agents" }),
    "add · AI coding agents",
  );
  assert.equal(
    previewToolArgs("rail_tickets", { from: "北京南", to: "上海虹桥", date: "2026-12-11" }),
    "北京南 → 上海虹桥 · 2026-12-11",
  );
  assert.equal(previewToolArgs("custom", { path: "/tmp/x" }), "/tmp/x");
  const long = "x".repeat(200);
  assert.equal(previewToolArgs("web_search", { query: long }).length, 161);
  assert.ok(previewToolArgs("web_search", { query: long }).endsWith("…"));
  assert.equal(previewToolArgs("web_search", { query: 42 }), "");
});

test("previewToolResult formats local tool details", () => {
  const read = previewToolResult("read", { details: { path: "a.txt", preview: "hello" } });
  assert.match(read, /a\.txt hello/);
  assert.match(previewToolResult("write", { details: { path: "a.txt", bytes: 5 } }), /已写入 a\.txt/);
  assert.match(
    previewToolResult("edit", { details: { path: "a.txt", blocks: 2 } }),
    /已替换 2 处 · a\.txt/,
  );
  assert.equal(
    previewToolResult("memory", {
      details: { file: "memory", action: "add", section: "Preferences", message: "已写入 memory.md「Preferences」区。" },
    }),
    "已写入 memory.md「Preferences」区。",
  );
  const bash = previewToolResult("bash", { details: { output: "ok", exitCode: 0 } });
  assert.equal(bash, "ok");
  assert.match(
    previewToolResult("bash", { details: { output: "bad", exitCode: 2 } }),
    /退出码 2/,
  );
  const skill = previewToolResult("skill_view", {
    details: { name: "demo", path: "references/a.md", preview: "reference text" },
  });
  assert.match(skill, /技能 demo · references\/a\.md/);
  assert.match(skill, /reference text/);
  assert.equal(previewToolResult("react", { details: { emoji: "👍" } }), "已贴表情 👍");
  assert.match(
    previewToolResult("feed_interest", {
      details: { action: "add", added: true, triggered: true, entries: ["- [2026-12-11] AI agents"] },
    }),
    /已记录动态兴趣 · 已触发更新/,
  );
  assert.equal(
    previewToolResult("rail_tickets", {
      details: {
        date: "2026-12-11",
        matched: 3,
        trains: [{ train: "G531" }, { train: "G547" }, { train: "G1" }, { train: "G3" }],
      },
    }),
    "2026-12-11 · 3 趟 · G531 G547 G1",
  );
});

test("previewToolResult formats search hits and extract pages", () => {
  const search = previewToolResult("web_search", {
    details: {
      results: [
        { title: "A", url: "https://a.test" },
        { title: "B", url: "https://b.test" },
      ],
    },
  });
  assert.match(search, /A — https:\/\/a\.test/);
  assert.match(search, /B — https:\/\/b\.test/);

  const extract = previewToolResult("web_extract", {
    details: { title: "Title", text: "body ".repeat(100) },
  });
  assert.ok(extract.startsWith("Title body"));
  assert.ok(extract.length <= 401);
});

test("clipPreview collapses whitespace and caps length", () => {
  assert.equal(clipPreview(" a\n\nb\t c "), "a b c");
  assert.equal(clipPreview("y".repeat(500)).length, 401);
});

test("tool call records move from running to done/error", () => {
  const record = toToolCallRecord({
    id: "call-1",
    name: "web_search",
    args: { query: "q" },
    argsPreview: "q",
    startedAt: 1000,
  });
  assert.equal(record.status, "running");
  assert.equal(record.label, "搜索网页");

  applyToolEnd(record, {
    id: "call-1",
    name: "web_search",
    isError: false,
    durationMs: 42,
    resultPreview: "hit",
  });
  assert.equal(record.status, "done");
  assert.equal(record.durationMs, 42);
  assert.equal(record.resultPreview, "hit");
  assert.equal(record.savedPath, null);

  const failed = toToolCallRecord({
    id: "call-2",
    name: "web_extract",
    args: { url: "https://x.test" },
    argsPreview: "https://x.test",
    startedAt: 2000,
  });
  applyToolEnd(failed, {
    id: "call-2",
    name: "web_extract",
    isError: true,
    resultPreview: "",
  });
  assert.equal(failed.status, "error");
  assert.equal(failed.isError, true);
});
