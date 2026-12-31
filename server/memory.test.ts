import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  applyMemoryOperation,
  applyMemoryOperations,
  createMemoryOnlyTool,
  ensureMemoryFiles,
  MEMORY_MAX_CHARS,
  memoryFilePath,
  memoryTool,
  parseDoc,
  readMemoryForPrompt,
  readMemorySnapshot,
  refreshSessionMemory,
  releaseSessionMemory,
  serializeDoc,
  sessionMemory,
  stripComments,
  writeMemoryFile,
  type MemoryDoc,
} from "./memory.js";

function memoryRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-memory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function readDoc(root: string, kind: "memory" | "soul" | "relationships" = "memory"): MemoryDoc {
  return parseDoc(kind, fs.readFileSync(memoryFilePath(kind, root), "utf8"));
}

test("ensureMemoryFiles writes canonical templates once", (t) => {
  const root = memoryRoot(t);
  const files = ensureMemoryFiles(root);
  assert.equal(files.memory, path.join(root, "memory.md"));
  assert.equal(files.soul, path.join(root, "soul.md"));
  assert.equal(files.relationships, path.join(root, "relationships.md"));

  const memory = readDoc(root);
  assert.deepEqual(
    memory.sections.map((section) => section.name),
    ["Identity", "Preferences", "Projects", "Notes"],
  );

  const soul = readDoc(root, "soul");
  assert.deepEqual(
    soul.sections.map((section) => section.name),
    ["Who I am", "How I behave", "Boundaries"],
  );
  assert.ok(soul.sections[0].entries.some((entry) => entry.text.includes("You're not a chatbot")));

  const before = fs.readFileSync(files.memory, "utf8");
  ensureMemoryFiles(root);
  assert.equal(fs.readFileSync(files.memory, "utf8"), before);
});

test("the default profile uses Yours and custom headings are preserved in the prompt", (t) => {
  const root = memoryRoot(t);
  const { soul } = ensureMemoryFiles(root);
  assert.match(readMemoryForPrompt(root).soul, /^# Yours Self Profile\n/);
  fs.writeFileSync(soul, "# Yours Self Profile (custom)");
  assert.equal(readMemoryForPrompt(root).soul, "# Yours Self Profile (custom)");
});

test("parseDoc accepts prose lines, undated bullets and comments", () => {
  const doc = parseDoc(
    "memory",
    [
      "# My Profile",
      "",
      "<!-- a comment",
      "spanning lines -->",
      "",
      "## Identity",
      "",
      "- [2026-12-04] 称呼 hjk",
      "- plain bullet",
      "loose prose line",
      "",
      "## Notes",
      "",
      "- [2026-12-01] 喜欢简洁的代码注释",
    ].join("\n"),
  );
  assert.equal(doc.title, "My Profile");
  assert.deepEqual(doc.sections[0].entries, [
    { date: "2026-12-04", text: "称呼 hjk" },
    { text: "plain bullet" },
    { text: "loose prose line" },
  ]);
});

test("serializeDoc is canonical and idempotent", () => {
  const doc = parseDoc(
    "memory",
    [
      "# My Profile",
      "",
      "<!-- a comment -->",
      "",
      "## Identity",
      "",
      "- [2026-12-04] 称呼 hjk",
      "",
      "## Notes",
      "",
      "- 一条没有日期的笔记",
      "",
    ].join("\n"),
  );
  const canonical = serializeDoc(doc);
  assert.match(canonical, /^# My Profile/);
  assert.match(canonical, /<!-- Yours maintains this profile/);
  assert.match(canonical, /- \[2026-12-04\] 称呼 hjk/);
  assert.match(canonical, /- 一条没有日期的笔记/);
  assert.equal(serializeDoc(parseDoc("memory", canonical)), canonical);
});

test("add creates a section, dates the entry and ignores duplicates", async (t) => {
  const root = memoryRoot(t);
  const first = await applyMemoryOperation(
    { action: "add", section: "Identity", text: "称呼 hjk" },
    { root, now: new Date(2026, 11, 4) },
  );
  assert.match(first.message, /已写入/);
  assert.deepEqual(first.entries, ["- [2026-12-04] 称呼 hjk"]);

  const duplicate = await applyMemoryOperation(
    { action: "add", section: "identity", text: "称呼   hjk" },
    { root },
  );
  assert.match(duplicate.message, /未重复写入/);

  await applyMemoryOperation(
    { action: "add", section: "Preferences", text: "偏好中文交流" },
    { root },
  );
  const doc = readDoc(root);
  const identity = doc.sections.find((section) => section.name === "Identity");
  assert.equal(identity?.entries.length, 1);
  assert.ok(doc.sections.some((section) => section.name === "Preferences"));
});

test("a date copied into entry text is not stamped twice", async (t) => {
  const root = memoryRoot(t);
  const added = await applyMemoryOperation(
    { action: "add", section: "Notes", text: "[2026-12-08] [2026-12-08] 已装好 agent-browser" },
    { root, now: new Date(2026, 11, 8) },
  );
  assert.deepEqual(added.entries, ["- [2026-12-08] 已装好 agent-browser"]);
  assert.doesNotMatch(readMemoryForPrompt(root).user, /\[2026-12-08\] \[2026-12-08\]/);
});

test("a doubled date already in the file collapses on the next write", async (t) => {
  const root = memoryRoot(t);
  ensureMemoryFiles(root);
  fs.writeFileSync(
    memoryFilePath("memory", root),
    "# User Memory\n\n## Notes\n\n- [2026-12-08] [2026-12-08] 已装好 agent-browser\n",
    "utf8",
  );
  await applyMemoryOperation(
    { action: "add", section: "Notes", text: "另一条" },
    { root, now: new Date(2026, 11, 9) },
  );
  const doc = readDoc(root);
  const notes = doc.sections.find((section) => section.name === "Notes");
  assert.deepEqual(
    notes?.entries.map((entry) => [entry.date, entry.text]),
    [
      ["2026-12-08", "已装好 agent-browser"],
      ["2026-12-09", "另一条"],
    ],
  );
});

test("update and remove accept an oldText copied with its date prefix", async (t) => {
  const root = memoryRoot(t);
  await applyMemoryOperation(
    { action: "add", section: "Preferences", text: "偏好简洁注释" },
    { root, now: new Date(2026, 11, 4) },
  );
  const updated = await applyMemoryOperation(
    {
      action: "update",
      section: "Preferences",
      oldText: "[2026-12-04] 偏好简洁注释",
      text: "偏好详细注释",
    },
    { root, now: new Date(2026, 11, 5) },
  );
  assert.deepEqual(updated.entries, ["- [2026-12-05] 偏好详细注释"]);

  const removed = await applyMemoryOperation(
    { action: "remove", section: "Preferences", oldText: "[2026-12-05] 偏好详细注释" },
    { root },
  );
  assert.match(removed.message, /已从/);
});

test("update and remove match oldText without the date prefix", async (t) => {
  const root = memoryRoot(t);
  await applyMemoryOperation(
    { action: "add", section: "Preferences", text: "偏好简洁注释" },
    { root, now: new Date(2026, 11, 4) },
  );
  const updated = await applyMemoryOperation(
    {
      action: "update",
      section: "Preferences",
      oldText: "偏好简洁注释",
      text: "偏好详细注释",
    },
    { root, now: new Date(2026, 11, 5) },
  );
  assert.match(updated.message, /已更新/);
  assert.deepEqual(updated.entries, ["- [2026-12-05] 偏好详细注释"]);

  const removed = await applyMemoryOperation(
    { action: "remove", section: "Preferences", oldText: "详细注释" },
    { root },
  );
  assert.match(removed.message, /已从/);
  assert.deepEqual(readDoc(root).sections.find((s) => s.name === "Preferences")?.entries, []);

  await assert.rejects(
    applyMemoryOperation(
      { action: "update", section: "Preferences", oldText: "不存在", text: "新" },
      { root },
    ),
    /没有找到这条记忆/,
  );
  await assert.rejects(
    applyMemoryOperation({ action: "remove", section: "Missing", oldText: "x" }, { root }),
    /没有找到「Missing」区/,
  );
});

test("secret-looking entries are refused", async (t) => {
  const root = memoryRoot(t);
  await assert.rejects(
    applyMemoryOperation(
      { action: "add", section: "Notes", text: "api_key: sk-abcdefghijklmnopqrstuvwxyz123456" },
      { root },
    ),
    /密钥或凭据/,
  );
  await assert.rejects(
    applyMemoryOperation(
      { action: "add", section: "Notes", text: "password: hunter2hunter2" },
      { root },
    ),
    /密钥或凭据/,
  );
});

test("concurrent writes are serialised", async (t) => {
  const root = memoryRoot(t);
  await Promise.all(
    Array.from({ length: 8 }, (_value, index) =>
      applyMemoryOperation(
        { action: "add", section: "Projects", text: `项目 ${index + 1}` },
        { root },
      ),
    ),
  );
  const projects = readDoc(root).sections.find((section) => section.name === "Projects");
  assert.equal(projects?.entries.length, 8);
});

test("readMemoryForPrompt strips comments and includes every profile", (t) => {
  const root = memoryRoot(t);
  const prompt = readMemoryForPrompt(root);
  assert.match(prompt.user, /## Identity/);
  assert.doesNotMatch(prompt.user, /<!--/);
  assert.match(prompt.soul, /## Who I am/);
  assert.doesNotMatch(prompt.soul, /<!--/);
  assert.match(prompt.relationships, /## Family/);
  assert.doesNotMatch(prompt.relationships, /<!--/);
});

test("stripComments removes multi-line comments and extra blank lines", () => {
  const text = "# T\n\n<!-- a\nb\n-->\n\n## A\n\n- x\n";
  assert.equal(stripComments(text), "# T\n\n## A\n\n- x");
});

test("soul writes go to soul.md only", async (t) => {
  const root = memoryRoot(t);
  await applyMemoryOperation(
    { file: "soul", action: "add", section: "How I behave", text: "回答尽量简洁" },
    { root },
  );
  const entries =
    readDoc(root, "soul").sections
      .find((section) => section.name === "How I behave")
      ?.entries.map((entry) => entry.text) ?? [];
  assert.equal(entries.at(-1), "回答尽量简洁");
  assert.ok(entries.some((text) => text.startsWith("Be genuinely helpful")));
  assert.equal(
    readDoc(root, "memory").sections.find((section) => section.name === "How I behave"),
    undefined,
  );
});

test("writeMemoryFile normalises line endings and returns a snapshot", async (t) => {
  const root = memoryRoot(t);
  const snapshot = await writeMemoryFile("memory", "# A\r\n\r\n## Identity\r\n- x", root);
  assert.equal(snapshot.content, "# A\n\n## Identity\n- x\n");
  assert.equal(snapshot.bytes, Buffer.byteLength(snapshot.content, "utf8"));
  assert.equal(snapshot.kind, "memory");
  assert.match(snapshot.path, /memory\.md$/);
  assert.ok(snapshot.updatedAt > 0);
  assert.equal(fs.readFileSync(snapshot.path, "utf8"), snapshot.content);
  assert.equal(readMemorySnapshot("memory", root).content, snapshot.content);
});

test("writeMemoryFile rejects binary and oversized content", async (t) => {
  const root = memoryRoot(t);
  await assert.rejects(writeMemoryFile("memory", "a\0b", root), /二进制/);
  await assert.rejects(
    writeMemoryFile("memory", "x".repeat(MEMORY_MAX_CHARS + 1), root),
    /字符上限/,
  );
});

test("the background memory policy refuses personal identifiers", async (t) => {
  const root = memoryRoot(t);
  await assert.rejects(
    applyMemoryOperation(
      { action: "add", section: "Notes", text: "用户电话 13800138000" },
      { root, rejectSensitive: true },
    ),
    /personal identifier/,
  );
  // The chat tool may be explicitly asked to remember the same fact.
  await applyMemoryOperation(
    { action: "add", section: "Notes", text: "用户电话 13800138000" },
    { root },
  );
  assert.match(readMemoryForPrompt(root).user, /13800138000/);
});

test("the background memory tool is locked to memory.md and honours its root", async (t) => {
  const root = memoryRoot(t);
  const tool = createMemoryOnlyTool(root);
  const prepared = tool.prepareArguments!({
    file: "soul",
    operations: [{ action: "add", section: "Notes", text: "后台写入" }],
  });
  assert.equal("file" in prepared, false);

  const result = await tool.execute("call-1", prepared, undefined);
  assert.match(result.content[0].type === "text" ? result.content[0].text : "", /memory\.md is now/);
  assert.match(readMemoryForPrompt(root).user, /后台写入/);
  assert.doesNotMatch(readMemoryForPrompt(root).soul, /后台写入/);

  await assert.rejects(
    tool.execute(
      "call-2",
      tool.prepareArguments!({
        operations: [{ action: "add", section: "Notes", text: "学号：25723522" }],
      }),
      undefined,
    ),
    /personal identifier/,
  );

  // The curator may also maintain relationships.md, still without touching soul.md.
  const relationshipArgs = tool.prepareArguments!({
    file: "relationships",
    operations: [{ action: "add", section: "Friends", text: "小林是大学室友" }],
  });
  await tool.execute("call-3", relationshipArgs, undefined);
  assert.match(readMemoryForPrompt(root).relationships, /小林是大学室友/);
  assert.doesNotMatch(readMemoryForPrompt(root).user, /小林是大学室友/);
  assert.doesNotMatch(readMemoryForPrompt(root).soul, /小林是大学室友/);
  await assert.rejects(
    tool.execute(
      "call-4",
      { file: "soul", operations: [{ action: "add", section: "Notes", text: "越权" }] },
      undefined,
    ),
    /cannot edit soul\.md/,
  );
});

test("the background memory tool dates entries with the conversation day", async (t) => {
  const root = memoryRoot(t);
  const tool = createMemoryOnlyTool(root, new Date(2026, 11, 7, 12));
  const prepared = tool.prepareArguments!({
    operations: [{ action: "add", section: "Notes", text: "昨天定下的方案" }],
  });
  await tool.execute("call-1", prepared, undefined);
  assert.match(readMemoryForPrompt(root).user, /- \[2026-12-07\] 昨天定下的方案/);
});

test("hand edits are visible to the prompt and to the agent tool", async (t) => {
  const root = memoryRoot(t);
  await writeMemoryFile(
    "memory",
    "# User Memory\n\n<!-- note -->\n\n## Identity\n\n- [2026-12-04] 手写条目\n",
    root,
  );
  assert.match(readMemoryForPrompt(root).user, /手写条目/);
  assert.doesNotMatch(readMemoryForPrompt(root).user, /<!--/);
  await applyMemoryOperation(
    { action: "add", section: "Identity", text: "工具追加条目" },
    { root },
  );
  const doc = readDoc(root);
  assert.deepEqual(
    doc.sections.find((section) => section.name === "Identity")?.entries.map((entry) => entry.text),
    ["手写条目", "工具追加条目"],
  );
});

test("session memory stays pinned until an explicit refresh", async (t) => {
  const root = memoryRoot(t);
  ensureMemoryFiles(root);
  const sessionId = `pin-${Date.now()}-${Math.random()}`;
  t.after(() => releaseSessionMemory(sessionId));

  const first = sessionMemory(sessionId, root);
  assert.doesNotMatch(first.user, /本轮写入/);

  await applyMemoryOperation({ action: "add", section: "Notes", text: "本轮写入" }, { root });
  assert.equal(sessionMemory(sessionId, root).user, first.user);
  assert.match(readMemoryForPrompt(root).user, /本轮写入/);

  const refreshed = refreshSessionMemory(sessionId, root);
  assert.match(refreshed.user, /本轮写入/);
  assert.equal(sessionMemory(sessionId, root).user, refreshed.user);

  releaseSessionMemory(sessionId);
  await applyMemoryOperation({ action: "add", section: "Notes", text: "释放后写入" }, { root });
  assert.match(sessionMemory(sessionId, root).user, /释放后写入/);
});

test("hand edits clear every pinned session", async (t) => {
  const root = memoryRoot(t);
  ensureMemoryFiles(root);
  const sessionId = `edit-${Date.now()}-${Math.random()}`;
  t.after(() => releaseSessionMemory(sessionId));

  const pinned = sessionMemory(sessionId, root);
  await writeMemoryFile("memory", "# User Memory\n\n## Identity\n\n- 手改条目\n", root);
  const after = sessionMemory(sessionId, root);
  assert.notEqual(after.user, pinned.user);
  assert.match(after.user, /手改条目/);
});

test("turns without a session id always read the files fresh", async (t) => {
  const root = memoryRoot(t);
  ensureMemoryFiles(root);
  const first = sessionMemory(undefined, root);
  await applyMemoryOperation({ action: "add", section: "Notes", text: "无会话写入" }, { root });
  const next = sessionMemory(undefined, root);
  assert.notEqual(next.user, first.user);
  assert.match(next.user, /无会话写入/);
});

test("a batch applies every operation atomically", async (t) => {
  const root = memoryRoot(t);
  const result = await applyMemoryOperations(
    [
      { action: "add", section: "Notes", text: "第一条" },
      { action: "add", section: "Notes", text: "第二条" },
      { action: "remove", section: "Notes", oldText: "第一条" },
    ],
    { root },
  );
  assert.equal(result.messages.length, 3);
  assert.deepEqual(result.sections.map((section) => section.name), ["Notes"]);
  assert.match(result.sections[0].entries.join("\n"), /第二条/);
  assert.ok(result.chars <= MEMORY_MAX_CHARS);

  const entries = readDoc(root).sections.find((section) => section.name === "Notes")?.entries ?? [];
  assert.deepEqual(entries.map((entry) => entry.text), ["第二条"]);
});

test("a failed operation writes nothing", async (t) => {
  const root = memoryRoot(t);
  await assert.rejects(
    applyMemoryOperations(
      [
        { action: "add", section: "Notes", text: "不该落盘" },
        { action: "remove", section: "Notes", oldText: "不存在" },
      ],
      { root },
    ),
    /没有找到这条记忆/,
  );
  assert.doesNotMatch(readMemoryForPrompt(root).user, /不该落盘/);
});

test("writes over 10000 characters are refused with a maintenance report", async (t) => {
  const root = memoryRoot(t);
  await writeMemoryFile("memory", `# User Memory\n\n## Notes\n\n- ${"x".repeat(9_800)}\n`, root);
  const before = fs.readFileSync(memoryFilePath("memory", root), "utf8");
  assert.ok(before.length <= MEMORY_MAX_CHARS);

  await assert.rejects(
    applyMemoryOperation({ action: "add", section: "Notes", text: "y".repeat(300) }, { root }),
    (error: Error) => {
      assert.match(error.message, /memory\.md is at [\d,]+\/10,000 characters/);
      assert.match(error.message, /would write [\d,]+ characters \(\+\d+\), exceeding the limit by \d+/);
      assert.match(error.message, /Nothing was written/);
      assert.match(error.message, /current entries below/);
      assert.match(error.message, /## Current entries/);
      assert.match(error.message, /x{100}/);
      return true;
    },
  );
  assert.equal(fs.readFileSync(memoryFilePath("memory", root), "utf8"), before);
});

test("the limit is checked on the batch result, not each operation", async (t) => {
  const root = memoryRoot(t);
  const filler = `- ${"x".repeat(9_800)}`;
  await writeMemoryFile("memory", `# User Memory\n\n## Notes\n\n${filler}\n`, root);

  const result = await applyMemoryOperations(
    [
      { action: "remove", section: "Notes", oldText: "x".repeat(9_800) },
      { action: "add", section: "Notes", text: "腾出空间后的新条目" },
    ],
    { root },
  );
  assert.ok(result.chars <= MEMORY_MAX_CHARS);
  assert.match(readMemoryForPrompt(root).user, /腾出空间后的新条目/);
  assert.doesNotMatch(readMemoryForPrompt(root).user, /x{100}/);
});

test("the memory tool accepts a single operation and the older flat shape", async (t) => {
  const root = memoryRoot(t);
  const prepare = memoryTool.prepareArguments!;

  const flat = prepare({ file: "memory", action: "add", section: "Notes", text: "扁平参数" });
  assert.equal(flat.file, "memory");
  assert.equal(flat.operations.length, 1);
  assert.equal(flat.operations[0].text, "扁平参数");

  const single = prepare({ operations: { action: "add", section: "Notes", text: "单个对象" } });
  assert.equal(single.operations.length, 1);

  const batch = prepare({ operations: [{ action: "add", section: "Notes", text: "批量" }] });
  assert.equal(batch.operations.length, 1);

  await applyMemoryOperations(flat.operations, { root, file: flat.file });
  assert.match(readMemoryForPrompt(root).user, /扁平参数/);
});
