import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  addInterest,
  createFeedInterestTool,
  ensureInterestFile,
  INTEREST_FILE_NAME,
  interestFilePath,
  parseInterests,
  readInterestFile,
  readInterestForPrompt,
  removeInterest,
} from "./feed-interest.js";
import { buildSystemPrompt } from "./prompt.js";

function rootDir(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-interest-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("ensureInterestFile creates interest_user.md next to memory.md", (t) => {
  const root = rootDir(t);
  const file = ensureInterestFile(root);
  assert.equal(file, path.join(root, INTEREST_FILE_NAME));
  assert.ok(fs.existsSync(file));
  const before = fs.readFileSync(file, "utf8");
  ensureInterestFile(root);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("parseInterests accepts the canonical format and plain hand edits", () => {
  const entries = parseInterests([
    "# Feed interests",
    "<!-- a comment",
    "that spans lines -->",
    "## Wants",
    "- [2026-01-02] AI coding agents",
    "- release notes for Postgres",
    "plain line",
  ].join("\n"));
  assert.deepEqual(entries, [
    { date: "2026-01-02", text: "AI coding agents" },
    { text: "release notes for Postgres" },
    { text: "plain line" },
  ]);
});

test("addInterest stamps a date, deduplicates, and removes entries", async (t) => {
  const root = rootDir(t);
  const first = await addInterest("AI coding agents", {
    root,
    now: new Date(2026, 0, 2),
  });
  assert.equal(first.added, true);
  assert.deepEqual(first.entry, { date: "2026-01-02", text: "AI coding agents" });

  const duplicate = await addInterest("  AI coding   agents ", {
    root,
    now: new Date(2026, 0, 3),
  });
  assert.equal(duplicate.added, false);
  assert.equal(duplicate.entries.length, 1);

  const second = await addInterest("local-first software", { root });
  assert.equal(second.entries.length, 2);
  const { entries } = readInterestFile(root);
  assert.deepEqual(entries.map((entry) => entry.text), ["AI coding agents", "local-first software"]);

  const removed = await removeInterest("local-first", { root });
  assert.equal(removed.removed?.text, "local-first software");
  assert.deepEqual(readInterestForPrompt(root), "- [2026-01-02] AI coding agents");
});

test("addInterest rejects empty, overly long and credential-like entries", async (t) => {
  const root = rootDir(t);
  await assert.rejects(() => addInterest("   ", { root }), /cannot be empty/);
  await assert.rejects(() => addInterest("x".repeat(201), { root }), /under 200 characters/);
  await assert.rejects(
    () => addInterest("api_key: sk-abcdefghijklmnopqrstuvwx", { root }),
    /credential/,
  );
});

test("the feed_interest tool writes once and only triggers on a new entry", async (t) => {
  const root = rootDir(t);
  const triggered: string[] = [];
  const tool = createFeedInterestTool({
    root,
    onAdded: (topic) => {
      triggered.push(topic);
      return true;
    },
  });
  const signal = new AbortController().signal;

  const added = await tool.execute("call-1", { action: "add", text: "AI coding agents" }, signal);
  assert.match((added.content[0] as { text: string }).text, /Recorded "AI coding agents"/);
  assert.deepEqual(triggered, ["AI coding agents"]);
  assert.equal((added.details as { triggered: boolean }).triggered, true);

  const duplicate = await tool.execute("call-2", { action: "add", text: "AI coding agents" }, signal);
  assert.match((duplicate.content[0] as { text: string }).text, /Already in the feed interests/);
  assert.deepEqual(triggered, ["AI coding agents"]);
  assert.equal((duplicate.details as { triggered: boolean }).triggered, false);

  const removed = await tool.execute("call-3", { action: "remove", text: "AI coding" }, signal);
  assert.match((removed.content[0] as { text: string }).text, /Removed "AI coding agents"/);
  assert.deepEqual(triggered, ["AI coding agents"]);
  assert.equal(readInterestForPrompt(root), "");
});

test("a failed or unavailable trigger still records the request", async (t) => {
  const root = rootDir(t);
  const tool = createFeedInterestTool({
    root,
    onAdded: () => {
      throw new Error("scheduler unavailable");
    },
  });
  const result = await tool.execute(
    "call-1",
    { action: "add", text: "Rust release notes" },
    new AbortController().signal,
  );
  assert.match((result.content[0] as { text: string }).text, /not running right now/);
  assert.match(readInterestForPrompt(root), /Rust release notes/);
});

test("The Yours prompt explains feed interests and injects the current entries", () => {
  const prompt = buildSystemPrompt({
    toolsEnabled: true,
    interest: "- [2026-01-02] AI coding agents",
  });
  assert.match(prompt, /## Feed interests/);
  assert.match(prompt, /feed_interest/);
  assert.match(prompt, /<feed_interests>\n- \[2026-01-02\] AI coding agents\n<\/feed_interests>/);

  const empty = buildSystemPrompt({ toolsEnabled: true });
  assert.match(empty, /<feed_interests>\n\(empty\)\n<\/feed_interests>/);
});
