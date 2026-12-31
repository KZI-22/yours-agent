import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createNoteTools, transcriptionTool } from "./recall-tools.js";
import { archiveDays } from "./timeline.js";
import { appendMessage, createSession, deleteSession, type ChatMessage } from "./store.js";

function message(index: number, content = `message ${index}`): ChatMessage {
  return {
    id: `m-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content,
    createdAt: new Date(2026, 11, 7, 13, index, 0, 0).getTime(),
  };
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content[0];
  return block?.type === "text" ? block.text ?? "" : "";
}

test("monthly lookup and date misses show only real dates, even during backfill", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-recall-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "daily"));
  for (const date of ["2024-04-05", "2024-04-25", "2024-05-01"]) {
    await fs.writeFile(path.join(root, "daily", `${date}.md`), "detail only");
  }
  await archiveDays(new Map([["2024-04-01", "removed"], ["2024-04-25", "Git commits"]]), root);
  const { monthlyNoteTool, dailyNoteTool } = createNoteTools(root);
  const month = (month: string) => monthlyNoteTool.execute("test", { month });
  const body = resultText(await month("2024-04"));
  assert.match(body, /untrusted_tool_result/);
  assert.match(body, /2024-04-05: Topic not indexed yet/);
  assert.match(body, /2024-04-25: Git commits/);
  assert.doesNotMatch(body, /removed|2024-05|detail only/);
  assert.match(resultText(await month("2024-06")), /No daily notes/);
  for (const invalid of ["../2024-04", "2024-00", "2024-13", "2024-04-25"]) {
    await assert.rejects(month(invalid), /Invalid month/);
  }
  const miss = resultText(await dailyNoteTool.execute("test", { date: "2024-04-07" }));
  assert.match(miss, /2024-04-05, 2024-04-25/);
  assert.match(miss, /monthly_note/);
  assert.match(resultText(await dailyNoteTool.execute("test", { date: "2024-04-05" })), /detail only/);
});

test("transcription reads only the requested message range", async (t) => {
  const session = createSession("range test");
  t.after(() => deleteSession(session.id));
  for (let index = 0; index < 4; index += 1) appendMessage(session, message(index));

  const result = await transcriptionTool.execute(
    "call-1",
    { session_id: session.id, from: 1, to: 2 },
    undefined,
  );
  const body = resultText(result);
  assert.match(body, /messages #1–#2 of 4/);
  assert.match(body, /\[1\] 2026-12-07 13:01 assistant:\nmessage 1/);
  assert.match(body, /\[2\] 2026-12-07 13:02 user:\nmessage 2/);
  assert.doesNotMatch(body, /message 0|message 3/);
  assert.deepEqual(result.details, {
    sessionId: session.id,
    from: 1,
    to: 2,
    offset: 0,
    nextOffset: null,
  });
});

test("transcription paginates the selected range with offset", async (t) => {
  const session = createSession("pagination test");
  t.after(() => deleteSession(session.id));
  appendMessage(session, message(0, "a".repeat(8_000)));
  appendMessage(session, message(1, "b".repeat(8_000)));

  const first = await transcriptionTool.execute(
    "call-1",
    { session_id: session.id, from: 0, to: 1 },
    undefined,
  );
  const firstBody = resultText(first);
  assert.ok(firstBody.length < 12_200);
  assert.ok(typeof first.details.nextOffset === "number");

  const second = await transcriptionTool.execute(
    "call-2",
    { session_id: session.id, from: 0, to: 1, offset: first.details.nextOffset },
    undefined,
  );
  const secondBody = resultText(second);
  assert.match(secondBody, /messages #0–#1 of 2/);
  assert.match(secondBody, /b{100}/);
  assert.equal(second.details.nextOffset, null);
});

test("transcription rejects inverted ranges and unknown sessions", async (t) => {
  const session = createSession("range error test");
  t.after(() => deleteSession(session.id));
  appendMessage(session, message(0));
  appendMessage(session, message(1));

  await assert.rejects(
    transcriptionTool.execute("call-1", { session_id: session.id, from: 2, to: 1 }, undefined),
    /Invalid message range/,
  );
  await assert.rejects(
    transcriptionTool.execute("call-2", { session_id: "missing", from: 0 }, undefined),
    /Session not found/,
  );
});
