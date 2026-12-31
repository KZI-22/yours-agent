import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeReaction, reactTool } from "./reaction.js";
import { BASE_TOOLS } from "./tools.js";

test("normalizeReaction accepts a single Unicode emoji", () => {
  assert.deepEqual(normalizeReaction("👍"), { emoji: "👍", custom: false });
  assert.deepEqual(normalizeReaction(" 🎉 "), { emoji: "🎉", custom: false });
  assert.deepEqual(normalizeReaction("❤️"), { emoji: "❤️", custom: false });
});

test("normalizeReaction treats flags, skin tones and ZWJ sequences as one emoji", () => {
  for (const emoji of ["🇨🇳", "👍🏽", "👨‍👩‍👧"]) {
    assert.deepEqual(normalizeReaction(emoji), { emoji, custom: false }, emoji);
  }
});

test("normalizeReaction maps supported custom identifiers to their glyph", () => {
  assert.deepEqual(normalizeReaction("hatch:heart_v1"), { emoji: "❤️", custom: true });
});

test("normalizeReaction rejects empty, textual and multi-emoji values", () => {
  assert.throws(() => normalizeReaction(""), /empty/);
  assert.throws(() => normalizeReaction("   "), /empty/);
  assert.throws(() => normalizeReaction("hello"), /exactly one emoji/);
  assert.throws(() => normalizeReaction("a"), /not an emoji/);
  assert.throws(() => normalizeReaction("👍🎉"), /exactly one emoji/);
  assert.throws(() => normalizeReaction("hatch:unknown"), /exactly one emoji/);
});

test("react tool returns the glyph as structured details", async () => {
  const result = await reactTool.execute("call-1", { emoji: "hatch:heart_v1" });
  assert.deepEqual(result.details, { emoji: "❤️", custom: true });
  assert.match(result.content[0].type === "text" ? result.content[0].text : "", /❤️/);
  await assert.rejects(() => reactTool.execute("call-2", { emoji: "not an emoji" }));
});

test("react is a base tool, independent of workspace tools", () => {
  assert.ok(BASE_TOOLS.some((tool) => tool.name === "react"));
});
