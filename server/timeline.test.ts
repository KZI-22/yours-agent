import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createTimelineWriteTool,
  hashNote,
  periodForDate,
  planTimeline,
  readMonthlyEntries,
  readTimelineEntries,
  readTimelineForPrompt,
  renderTimeline,
  weekKey,
} from "./timeline.js";
import { runTimelineUpdate } from "./timeline-update.js";
import type { TimelineAgentInput } from "./timeline-agent.js";
import type { Runtime } from "./runtime.js";

test("timeline periods use daily, weekly and monthly tiers", () => {
  assert.equal(weekKey("2026-12-25"), "2026-12-21~2026-12-27");
  assert.equal(periodForDate("2026-12-25", "2026-12-25"), "2026-12-25");
  assert.equal(periodForDate("2026-12-01", "2026-12-25"), "2026-11-30~2026-12-06");
  assert.equal(periodForDate("2026-08-01", "2026-12-25"), "2026-07");
});

test("timeline writes are atomic, bounded and remove merged lines", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-timeline-"));
  const target = {
    period: "2026-12-25" as const,
    kind: "day" as const,
    existing: null,
    merge: [{ period: "2026-12-24", text: "older" }],
    notes: ["2026-12-25"],
    dates: ["2026-12-25"],
  };
  await fs.writeFile(path.join(root, "timeline.md"), renderTimeline(new Map([["2026-12-24", "older"]])));
  const tool = createTimelineWriteTool({ root, targets: [target] });
  await tool.execute("test", { entries: [{ period: "2026-12-25", text: "new topic" }] });
  const entries = readTimelineEntries(root);
  assert.equal(entries.get("2026-12-25"), "new topic");
  assert.equal(entries.has("2026-12-24"), false);
});

test("timeline planning notices changed notes and records stable hashes", () => {
  const text = "# 2026-12-25\n\n## Pass 1\nhello";
  const hash = hashNote(text);
  const targets = planTimeline({
    today: "2026-12-25",
    noteHashes: { "2026-12-25": hash },
    recorded: {},
    entries: new Map(),
  });
  assert.deepEqual(targets.map((target) => target.period), ["2026-12-25"]);
  assert.deepEqual(targets[0].notes, ["2026-12-25"]);
});

const runtime = { info: { contextWindow: 128_000 } } as Runtime;

async function writer(input: TimelineAgentInput) {
  const written: string[] = [];
  const tool = createTimelineWriteTool({ ...input, onWrite: periods => written.push(...periods) });
  await tool.execute("test", { entries: input.targets.map(({ period, kind }) => ({
    period, text: kind === "day" ? `topic ${input.notes[period]}` : `summary ${period}`,
  })) });
  return { written, toolCalls: 1 };
}

test("day topics survive roll-up, edits and backfill without expanding the prompt", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-month-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "daily"));
  const date = "2026-08-01";
  const file = path.join(root, "daily", `${date}.md`);
  const update = (now: number) => runTimelineUpdate({ runtime, root, now, runAgent: writer });
  const recent = new Date(2026, 7, 2).getTime();
  const later = new Date(2026, 11, 25).getTime();
  await fs.writeFile(file, "first");
  assert.deepEqual((await update(recent)).written, [date]);
  assert.equal(readMonthlyEntries("2026-08", root).get(date), "topic first");
  await fs.writeFile(file, "second");
  await update(recent);
  assert.deepEqual([...readMonthlyEntries("2026-08", root)], [[date, "topic second"]]);
  await fs.rm(path.join(root, "monthly/2026-08.md"));
  assert.deepEqual((await update(later)).written, ["2026-07"]);
  assert.equal(readMonthlyEntries("2026-08", root).get(date), "topic second");
  assert.equal(readMonthlyEntries("2026-07", root).size, 0);
  const prompt = readTimelineForPrompt(root);
  assert.doesNotMatch(prompt, /topic second/);
  await fs.rm(path.join(root, "monthly/2026-08.md"));
  assert.deepEqual((await update(later)).written, [date]);
  assert.equal(readTimelineForPrompt(root), prompt);
  await fs.writeFile(file, "third");
  assert.deepEqual((await update(later)).written, [date, "2026-07"]);
  assert.deepEqual([...readMonthlyEntries("2026-08", root)], [[date, "topic third"]]);
  assert.equal((await update(later)).ran, false);
});
