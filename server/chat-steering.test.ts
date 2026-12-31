import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { adoptRuntime, getRuntime, runChat, type ChatSteer } from "./agent.js";
import { buildRuntime } from "./runtime.js";

function setup(t: TestContext) {
  const previous = getRuntime();
  t.after(() => adoptRuntime(null, previous));
  const faux = fauxProvider({ tokensPerSecond: 5000 });
  const models = createModels();
  models.setProvider(faux.provider);
  adoptRuntime(null, { ...buildRuntime({ CHAT_MODE: "custom", CHAT_BASE_URL: "http://127.0.0.1:1", CHAT_MODEL: "fixture" }),
    models, model: faux.getModel() });
  return faux;
}

test("steering drains in order after an entire tool batch, before the next provider request", async t => {
  const model = setup(t);
  const order: string[] = [];
  const steering: ChatSteer[] = [];
  const snapshots: string[][] = [];
  const add = (input: string) => steering.push({ input, createdAt: Date.now(), onApplied(history) {
    order.push(input);
    snapshots.push(history.map(message => message.role));
  } });
  model.setResponses([
    fauxAssistantMessage([fauxText("Checking"), fauxToolCall("react", { emoji: "👍" }),
      fauxToolCall("react", { emoji: "invalid" })], { stopReason: "toolUse" }),
    context => {
      order.push("request");
      const messages = context.messages.filter(m => m.role !== "system");
      assert.deepEqual(messages.map(m => m.role), ["user", "assistant", "toolResult", "toolResult", "user", "user"]);
      assert.match(JSON.stringify(messages.at(-2)), /shorter/);
      assert.match(JSON.stringify(messages.at(-1)), /in Spanish/);
      return fauxAssistantMessage("Done");
    },
  ]);
  const result = await runChat([], "Help", {
    onDelta() { if (!order.length) { order.push("delta"); add("shorter"); } },
    onToolEnd(event) { order.push(event.isError ? "error" : "ok"); if (!event.isError) add("in Spanish"); },
  }, new AbortController().signal, { steering });
  assert.deepEqual(order, ["delta", "ok", "error", "shorter", "in Spanish", "request"]);
  const roles = ["user", "assistant", "toolResult", "toolResult"];
  assert.deepEqual(snapshots, [[...roles, "user"], [...roles, "user", "user"]]);
  assert.deepEqual(result.piMessages.map(m => m.role), [...roles, "user", "user", "assistant"]);
  assert.equal(result.text, "Done");
  assert.equal(model.state.callCount, 2);
});

test("a queued addition continues a text-only response without joining the initial request", async t => {
  const model = setup(t);
  let applied = 0;
  const steering: ChatSteer[] = [{ input: "Also include dates", createdAt: 12, onApplied() { applied++; } }];
  model.setResponses([
    context => {
      assert.doesNotMatch(JSON.stringify(context.messages.at(-1)), /Also include dates/);
      return fauxAssistantMessage("First response");
    },
    context => {
      assert.equal(applied, 1);
      assert.match(JSON.stringify(context.messages.at(-1)), /Also include dates/);
      return fauxAssistantMessage("Dates included");
    },
  ]);
  const result = await runChat([], "Start", { onDelta() {} }, new AbortController().signal, { steering });
  assert.equal(result.text, "Dates included");
  assert.deepEqual(result.piMessages.map(m => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(steering.length, 0);
});

test("stopping before a boundary leaves pending additions out of the transcript", async t => {
  const model = setup(t);
  const controller = new AbortController();
  const steering: ChatSteer[] = [{ input: "Not applied", createdAt: 12, onApplied() { assert.fail(); } }];
  model.setResponses([fauxAssistantMessage([fauxToolCall("react", { emoji: "👍" })], { stopReason: "toolUse" })]);
  const result = await runChat([], "Start", { onDelta() {}, onToolEnd() { controller.abort(); } }, controller.signal, { steering });
  assert.doesNotMatch(JSON.stringify(result.piMessages), /Not applied/);
  assert.equal(steering.length, 1);
});

test("a notification turn never consumes foreground additions", async t => {
  const model = setup(t);
  const steering: ChatSteer[] = [{ input: "Do not inject", createdAt: 12, onApplied() { assert.fail(); } }];
  model.setResponses([fauxAssistantMessage("Notification")]);
  const result = await runChat([], "Report", { onDelta() {} }, new AbortController().signal, {
    eventTurn: { role: "yours_event", eventId: "test-report", timestamp: 10 }, steering,
  });
  assert.equal(steering.length, 1);
  assert.deepEqual(result.piMessages.map(m => m.role), ["yours_event", "assistant"]);
  assert.equal(model.state.callCount, 1);
});
