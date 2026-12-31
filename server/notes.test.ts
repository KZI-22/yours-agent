import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DAILY_BLOCK_MAX_CHARS,
  DAILY_NOTE_MAX_CHARS,
  appendDailyNoteBlock,
  appendDailyNoteTool,
  dailyNotePath,
  listDailyNoteDates,
  readDailyNote,
  readDailyNoteSnapshot,
  type DailyBlock,
  type DailyBlockSession,
} from "./notes.js";

function noteRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-notes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function clock(day: number, hour: number, minute: number): number {
  return new Date(2026, 11, day, hour, minute, 0, 0).getTime();
}

function session(
  alias: string,
  id: string,
  title: string,
  startAt: number,
  endAt: number,
  messages: number,
  startIndex = 0,
  endIndex = messages - 1,
): DailyBlockSession {
  return { alias, id, title, startAt, endAt, messages, startIndex, endIndex };
}

function block(whatHappened: string, sessions: DailyBlockSession[], at = clock(7, 13, 42)): DailyBlock {
  return { at, whatHappened, sessions };
}

test("appendDailyNoteBlock writes the title, the bullets and the tool-owned session list", async (t) => {
  const root = noteRoot(t);
  const snapshot = await appendDailyNoteBlock(
    "2026-12-07",
    block("- 写了一条笔记 (s1)\n- 又一个决定 (s1, s2)", [
      session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 6, 12, 17),
      session("s2", "uuid-2", "别的事", clock(7, 13, 35), clock(7, 13, 41), 1, 4, 4),
    ]),
    { root },
  );

  assert.equal(snapshot.date, "2026-12-07");
  assert.equal(snapshot.path, dailyNotePath("2026-12-07", root));
  assert.equal(snapshot.chars, snapshot.content.length);
  assert.ok(snapshot.updatedAt > 0);
  assert.equal(
    snapshot.content,
    [
      "# 2026-12-07",
      "",
      "## Pass 1 · 13:42",
      "### What happened",
      "- 写了一条笔记 (s1)",
      "- 又一个决定 (s1, s2)",
      "### Sessions",
      "- `s1` · uuid-1 — 回忆（13:10–13:40，6 条，消息 #12–#17）",
      "- `s2` · uuid-2 — 别的事（13:35–13:41，1 条，消息 #4）",
      "",
    ].join("\n"),
  );
  assert.equal(readDailyNote("2026-12-07", root), snapshot.content);
});

test("a later append keeps the earlier block and numbers the new one", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 6)];
  const first = await appendDailyNoteBlock("2026-12-07", block("- 上午的事 (s1)", sessions), { root });
  const second = await appendDailyNoteBlock(
    "2026-12-07",
    block("- 下午的事 (s1)", sessions, clock(7, 15, 20)),
    { root },
  );

  assert.match(second.content, /## Pass 1 · 13:42/);
  assert.match(second.content, /## Pass 2 · 15:20/);
  assert.ok(second.content.startsWith(first.content.trimEnd()));
  assert.equal(second.content.match(/## Pass/g)?.length, 2);
});

test("readDailyNote returns an empty string for a missing date", (t) => {
  const root = noteRoot(t);
  assert.equal(readDailyNote("2026-12-07", root), "");
  const snapshot = readDailyNoteSnapshot("2026-12-07", root);
  assert.equal(snapshot.content, "");
  assert.equal(snapshot.chars, 0);
  assert.equal(snapshot.updatedAt, 0);
});

test("invalid dates are rejected", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(
    appendDailyNoteBlock("2026-02-30", block("- x (s1)", sessions), { root }),
    /does not exist/,
  );
  await assert.rejects(
    appendDailyNoteBlock("2026/12/07", block("- x (s1)", sessions), { root }),
    /YYYY-MM-DD/,
  );
});

test("empty, binary and credential-looking bullets are refused", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(appendDailyNoteBlock("2026-12-07", block("  \n", sessions), { root }), /is empty/);
  await assert.rejects(appendDailyNoteBlock("2026-12-07", block("a\0b", sessions), { root }), /binary/);
  await assert.rejects(
    appendDailyNoteBlock(
      "2026-12-07",
      block("- api_key: sk-abcdefghijklmnopqrstuvwxyz123456 (s1)", sessions),
      { root },
    ),
    /line 1 looks like a credential/,
  );
  assert.equal(readDailyNote("2026-12-07", root), "");
});

test("bullets with personal identifiers are refused", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(
    appendDailyNoteBlock("2026-12-07", block("- 用户电话 13800138000 (s1)", sessions), { root }),
    /personal identifiers/,
  );
  assert.equal(readDailyNote("2026-12-07", root), "");
});

test("an alias that is not in the batch is refused", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(
    appendDailyNoteBlock("2026-12-07", block("- 记错了会话 (s2)", sessions), { root }),
    /Unknown session alias "s2"/,
  );
  assert.equal(readDailyNote("2026-12-07", root), "");
});

test("a block over the block limit is refused without writing", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(
    appendDailyNoteBlock(
      "2026-12-07",
      block(`- ${"x".repeat(DAILY_BLOCK_MAX_CHARS)} (s1)`, sessions),
      { root },
    ),
    /block limit/,
  );
  assert.equal(readDailyNote("2026-12-07", root), "");
});

test("a block that would overflow the note is refused and earlier blocks are kept", async (t) => {
  const root = noteRoot(t);
  const file = dailyNotePath("2026-12-07", root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seeded = `# 2026-12-07\n\n${"x".repeat(DAILY_NOTE_MAX_CHARS - 100)}\n`;
  fs.writeFileSync(file, seeded, "utf8");

  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await assert.rejects(
    appendDailyNoteBlock("2026-12-07", block(`- ${"y".repeat(500)} (s1)`, sessions), { root }),
    (error: Error) => {
      assert.match(error.message, /over the 10,000 limit/);
      assert.match(error.message, /Nothing was written/);
      assert.match(error.message, /shorten these bullets to at most/);
      return true;
    },
  );
  assert.equal(readDailyNote("2026-12-07", root), seeded);
});

test("listDailyNoteDates returns only date-shaped notes, oldest first", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  await appendDailyNoteBlock("2026-12-08", block("- 八号 (s1)", sessions), { root });
  await appendDailyNoteBlock("2026-12-07", block("- 七号 (s1)", sessions), { root });
  fs.writeFileSync(path.join(root, "daily", "notes.md"), "ignored");
  assert.deepEqual(listDailyNoteDates(root), ["2026-12-07", "2026-12-08"]);
});

test("appendDailyNoteTool writes only allowed dates and reports the snapshot", async (t) => {
  const root = noteRoot(t);
  const sessions = [session("s1", "uuid-1", "回忆", clock(7, 13, 10), clock(7, 13, 40), 2)];
  let appended = "";
  const tool = appendDailyNoteTool({
    root,
    allowedDates: new Set(["2026-12-07"]),
    sessions,
    at: clock(7, 13, 42),
    onWrite: (snapshot) => {
      appended = snapshot.content;
    },
  });

  const result = await tool.execute(
    "call-1",
    { date: "2026-12-07", what_happened: "- 通过工具追加 (s1)" },
    undefined,
  );
  assert.match(
    result.content[0].type === "text" ? result.content[0].text : "",
    /Appended a block to daily\/2026-12-07\.md/,
  );
  assert.match(appended, /- 通过工具追加 \(s1\)/);
  assert.match(readDailyNote("2026-12-07", root), /### Sessions/);

  await assert.rejects(
    tool.execute("call-2", { date: "2026-12-08", what_happened: "- 越界 (s1)" }, undefined),
    /may only write/,
  );
});
