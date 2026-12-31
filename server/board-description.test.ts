import assert from "node:assert/strict";
import { test } from "node:test";
import { suggestBoardDescription } from "./board-description.js";
import type { Runtime } from "./runtime.js";

type Complete = Runtime["models"]["completeSimple"];
function runtimeWith(complete: Complete): Runtime {
  return { models: { completeSimple: complete } } as Runtime;
}

function reply(text: string, stopReason = "stop"): Awaited<ReturnType<Complete>> {
  return { content: [{ type: "text", text }], stopReason } as Awaited<ReturnType<Complete>>;
}

const signal = new AbortController().signal;

test("requests an isolated completion from the configured model", async () => {
  const input = { name: "Java", draft: "关注 JDK 的正式发布" };
  const runtime = runtimeWith(async (_model, context, options) => {
    assert.equal(context.messages.length, 1);
    assert.deepEqual(JSON.parse(context.messages[0].content as string), input);
    assert.equal(options?.signal, signal);
    assert.equal(options?.disableContinuation, true);
    assert.ok(!context.tools?.length);
    return reply("，尤其是 JVM 变更。");
  });
  assert.equal(await suggestBoardDescription(runtime, input, signal), "，尤其是 JVM 变更。");
});

test("ignores a repeated draft, incomplete response, or oversized continuation", async () => {
  for (const response of [reply("Existing draft, rewritten"), reply("extra", "length"), reply("x".repeat(501))]) {
    assert.equal(await suggestBoardDescription(runtimeWith(async () => response), {
      name: "Topic", draft: "Existing draft",
    }, signal), "");
  }
});

test("falls back for a new board without inventing a continuation on failure", async () => {
  const runtime = runtimeWith(async () => { throw new Error("unavailable"); });
  assert.match(await suggestBoardDescription(runtime, { name: "Java", draft: "" }, signal), /Java/);
  assert.equal(await suggestBoardDescription(runtime, { name: "Java", draft: "已有描述" }, signal), "");
});
