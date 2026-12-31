import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { adoptRuntime, getRuntime, runChat } from "./agent.js";
import { YoursBrowser } from "./browser.js";
import { browserWorker, delegation } from "./background/browser-worker.js";
import { Delegation, type WorkerDefinition } from "./background/delegation.js";
import { eventInput } from "./background/event-turn.js";
import { BackgroundStore } from "./background/store.js";
import { buildRuntime } from "./runtime.js";

function fixture(t: TestContext) {
  const previous = getRuntime();
  const faux = fauxProvider({ tokensPerSecond: 5000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = { ...buildRuntime({ CHAT_MODE: "custom", CHAT_BASE_URL: "http://127.0.0.1:1", CHAT_MODEL: "fixture" }),
    models, model: faux.getModel() };
  adoptRuntime(null, runtime);
  t.after(() => adoptRuntime(null, previous));
  return { runtime, faux };
}
const toolCall = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const input = { action: "start", agent: "browser", prompt: "Find flights. Do not book." } as const;

test("chat delegates without browsing; the worker gets only its skill and tools and questions have one scoped reply", async t => {
  const { runtime, faux } = fixture(t);
  const sessionId = "delegation-fixture";
  const signal = new AbortController().signal;
  const deltas: string[] = [];
  const callbacks = { onDelta(text: string) { deltas.push(text); } };
  faux.setResponses([context => {
    const names = getCurrentTools(context.messages).map(tool => tool.name);
    assert.ok(names.includes("delegate") && !names.includes("browser"));
    return toolCall("delegate", input);
  }, context => {
    const result = context.messages.at(-1)!;
    assert.equal(result.role, "toolResult");
    assert.match(JSON.stringify(result.content), /Do not claim success/);
    return fauxAssistantMessage("I'll check flights from Beijing.");
  }, context => {
    assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name).sort(), ["browser", "browser_ask", "browser_finish"]);
    assert.match(JSON.stringify(context.messages), /Use only the `browser` tool/);
    return toolCall("browser_ask", { type: "question", body: "Departure city?", checkpoint: "No booking made." });
  }]);
  const first = await runChat([], "Find flights from Beijing.", callbacks, signal, { sessionId });
  assert.equal(first.text, "I'll check flights from Beijing.");
  assert.equal(deltas.join(""), first.text);
  deltas.length = 0;
  assert.equal(first.piMessages.at(-2)?.role, "toolResult");
  const [task] = delegation.store.delegatedTasks(sessionId);
  assert.equal(task.status, "queued");
  await delegation.runOnce(runtime, () => true);
  const event = delegation.store.snapshot.messages.at(-1)!;
  assert.equal(event.worker?.type, "question");
  assert.equal(event.source.id, task.id);
  const reply = { action: "reply", agent: input.agent, task_id: task.id, prompt: "Depart Beijing." } as const;
  await assert.rejects(delegation.tools("other")[0].execute("wrong", reply), /Unknown task/);
  const scoped = delegation.tools(sessionId, event)[0];
  assert.deepEqual(JSON.parse(JSON.stringify(scoped.parameters)).properties.action.enum, ["reply"]);
  await assert.rejects(scoped.execute("bad", input), /original pending/);
  await assert.rejects(scoped.execute("cancel", { action: "cancel", agent: input.agent, task_id: task.id }), /original pending/);
  faux.setResponses([context => {
    assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name), ["delegate"]);
    assert.match(JSON.stringify(context.messages.at(-1)), /Departure city/);
    return toolCall("delegate", reply);
  }, context => {
    assert.match(JSON.stringify(context.messages), /No booking made/);
    assert.match(JSON.stringify(context.messages), /Depart Beijing/);
    return toolCall("browser_ask", { type: "question", body: "Departure date?", checkpoint: "Depart Beijing." });
  }]);
  await runChat(first.piMessages, eventInput(event), callbacks, signal, { sessionId, backgroundEvent: event,
    eventTurn: { role: "yours_event", eventId: event.id, timestamp: event.createdAt } });
  assert.deepEqual(deltas, []);
  assert.ok(delegation.store.getMessage(event.id));
  await delegation.runOnce(runtime, () => true);
  assert.deepEqual(delegation.tools(sessionId, delegation.store.snapshot.messages.at(-1)), []);
  await assert.rejects(scoped.execute("stale", reply), /original pending/);
  faux.setResponses([context => {
    assert.match(JSON.stringify(context.messages.at(-1)), /Departure date/);
    return toolCall("delegate", { ...reply, prompt: "January 15." });
  }, context => {
    assert.match(JSON.stringify(context.messages.at(-1)), /Do not claim success/);
    return fauxAssistantMessage("I'll check January 15.");
  }, toolCall("browser_finish", { type: "completed", body: "No matches." })]);
  const next = await runChat(first.piMessages, "January 15.", callbacks, signal, { sessionId });
  assert.equal(next.text, "I'll check January 15.");
  assert.equal(deltas.join(""), next.text);
  deltas.length = 0;
  assert.doesNotMatch(JSON.stringify(next.piMessages), /active_delegates/);
  await delegation.runOnce(runtime, () => true);
  assert.equal(delegation.store.delegatedTask(task.id)?.status, "completed");
  assert.equal(delegation.store.delegatedRuns(task.id).length, 3);
  const completed = delegation.store.snapshot.messages.at(-1)!;
  assert.equal(completed.body, "No matches.");
  faux.setResponses([context => {
    assert.deepEqual(getCurrentTools(context.messages), []);
    assert.match(JSON.stringify(context.messages.at(-1)), /No matches/);
    return fauxAssistantMessage("No flights matched.");
  }]);
  const final = await runChat(next.piMessages, eventInput(completed), callbacks, signal, { sessionId, backgroundEvent: completed,
    eventTurn: { role: "yours_event", eventId: completed.id, timestamp: completed.createdAt } });
  assert.equal(final.text, "No flights matched.");
  assert.equal(deltas.join(""), final.text);
  await assert.rejects(delegation.tools(sessionId)[0].execute("duplicate", reply), /not awaiting/);
});

test("delegate requires action-specific fields and treats CANCEL as ordinary reply text", async t => {
  const { runtime } = fixture(t);
  const store = new BackgroundStore(":memory:");
  t.after(() => store.close());
  const service = new Delegation(store, [{ name: input.agent, description: "Browser fixture", enabled: true,
    execute: async () => ({ type: "question", body: "What text should I search for?" }) }]);
  const tool = service.tools("one")[0];
  const schema = JSON.parse(JSON.stringify(tool.parameters));
  assert.deepEqual(schema.properties.action.enum, ["start", "reply", "cancel"]);
  assert.deepEqual(schema.required.sort(), ["action", "agent"]);
  await assert.rejects(tool.execute("empty", { action: "start", agent: input.agent }), /prompt/);
  await assert.rejects(tool.execute("reply", { ...input, action: "reply" }), /task_id/);
  await assert.rejects(tool.execute("cancel", { action: "cancel", agent: input.agent }), /task_id/);
  assert.deepEqual(store.delegatedTasks(), []);
  const receipt = await tool.execute("start", input);
  assert.equal(receipt.terminate, false);
  assert.equal(receipt.details.status, "queued");
  assert.equal(receipt.details.completed, false);
  assert.match(receipt.details.instruction ?? "", /result will arrive separately/);
  const task_id = receipt.details.task_id;
  await service.runOnce(runtime, () => true);
  const cancel = { action: "cancel", agent: input.agent, task_id } as const;
  await assert.rejects(tool.execute("duplicate", { ...input, task_id }), /Omit task_id/);
  await assert.rejects(tool.execute("empty", { ...cancel, action: "reply", prompt: " " }), /prompt/);
  await assert.rejects(tool.execute("extra", { ...cancel, prompt: "CANCEL" }), /Omit prompt/);
  await assert.rejects(service.tools("other")[0].execute("wrong", cancel), /Unknown task/);
  assert.equal(store.delegatedTask(task_id)?.status, "waiting_input");
  await tool.execute("reply", { ...cancel, action: "reply", prompt: "CANCEL" });
  assert.equal(store.delegatedTask(task_id)?.status, "queued");
  assert.equal(store.delegatedRuns(task_id).at(-1)?.prompt, "CANCEL");
  const cancelled = await tool.execute("cancel", cancel);
  assert.equal(cancelled.details.status, "cancelled");
  assert.equal(cancelled.details.instruction, undefined);
  assert.equal(cancelled.terminate, false);
  assert.equal(store.delegatedRuns(task_id).length, 2);
});

test("registered agents, persistent queue, interruption recovery and cancellation fence late writes", async t => {
  const { runtime } = fixture(t);
  const dir = mkdtempSync(path.join(os.tmpdir(), "yours-delegation-"));
  const store = new BackgroundStore(path.join(dir, "test.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let attempts = 0;
  const worker: WorkerDefinition = { name: "browser", description: "Browser fixture", enabled: true,
    execute: async (_, { signal }) => {
      attempts++;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { type: "completed", body: "Late report" };
    } };
  const service = new Delegation(store, [worker, { ...worker, name: "off", enabled: false }]);
  const tool = service.tools("one")[0];
  assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)).properties.agent.enum, ["browser"]);
  await assert.rejects(tool.execute("disabled", { ...input, agent: "off" }));
  const id = (await tool.execute("initial", input)).details.task_id;
  store.close();
  const started = service.runOnce(runtime, () => true);
  assert.equal(store.delegatedTask(id)?.status, "running");
  await service.stop();
  await started;
  store.close();
  const restarted = new Delegation(store, [worker]);
  await restarted.runOnce(runtime, () => true);
  assert.equal(attempts, 1);
  assert.equal(store.delegatedTask(id)?.status, "waiting_confirm");
  assert.deepEqual(restarted.tools("one", store.snapshot.messages[0]), []);
  await restarted.tools("one")[0].execute("resume", { action: "reply", agent: input.agent, task_id: id, prompt: "Inspect only." });
  const running = restarted.runOnce(runtime, () => true);
  await restarted.tools("one")[0].execute("stop", { action: "cancel", agent: input.agent, task_id: id });
  await running;
  assert.equal(store.delegatedTask(id)?.status, "cancelled");
  assert.equal(store.snapshot.messages.length, 1);
});

test("a queued browser task reports live user control and runs once after release", async t => {
  const { runtime, faux } = fixture(t);
  const store = new BackgroundStore(":memory:");
  t.after(() => store.close());
  const instance = new YoursBrowser(async () => ({ snapshot: "Page" }));
  const service = new Delegation(store, [browserWorker(instance)]);
  const tool = service.tools("one")[0];
  const operator = Symbol();
  await instance.take(operator, () => true);
  const { details } = await tool.execute("start", input);
  assert.equal(details.status, "queued");
  assert.equal(details.blockedBy, "user_control");
  assert.match(details.instruction ?? "", /return control.*automatically/);
  assert.match(service.context("one"), /user_control/);
  const task = store.delegatedTask(details.task_id)!;
  assert.equal("blockedBy" in task, false);
  instance.release(Symbol());
  await service.runOnce(runtime, () => true);
  assert.equal(service.taskView(task).blockedBy, "user_control");
  assert.equal(store.delegatedRuns(task.id)[0].startedAt, undefined);
  assert.equal(store.snapshot.messages.length, 0);

  faux.setResponses([toolCall("browser_finish", { type: "completed", body: "Done." })]);
  instance.release(operator);
  assert.equal(service.taskView(task).blockedBy, undefined);
  assert.doesNotMatch(service.context("one"), /user_control/);
  await service.runOnce(runtime, () => true);
  await service.runOnce(runtime, () => true);
  assert.equal(store.delegatedTask(task.id)?.status, "completed");
  assert.equal(store.snapshot.messages.length, 1);

  const turn = instance.createTurn();
  await turn.tools[0].execute("read", { action: "snapshot" });
  const busy = await tool.execute("second", input);
  assert.equal(busy.details.blockedBy, "busy");
  assert.doesNotMatch(busy.details.instruction ?? "", /return control/);
  await turn.finish();
});

test("human takeover interrupts an active browser worker and prevents auto-reply", async t => {
  const { runtime, faux } = fixture(t);
  const store = new BackgroundStore(":memory:");
  t.after(() => store.close());
  let started!: () => void;
  const called = new Promise<void>(resolve => { started = resolve; });
  const instance = new YoursBrowser(async () => { started(); return { snapshot: "Page" }; });
  const service = new Delegation(store, [browserWorker(instance)]);
  faux.setResponses([toolCall("browser", { action: "snapshot" }), toolCall("browser_finish", { type: "completed", body: "Late" })]);
  const id = (await service.tools("one")[0].execute("initial", input)).details.task_id;
  const running = service.runOnce(runtime, () => true);
  await called;
  const operator = Symbol();
  await instance.take(operator, () => true);
  await running;
  assert.equal(store.delegatedTask(id)?.status, "waiting_takeover");
  assert.equal(service.taskView(store.delegatedTask(id)!).blockedBy, undefined);
  assert.deepEqual(service.tools("one", store.snapshot.messages[0]), []);
  instance.release(operator);
  await service.runOnce(runtime, () => true);
  assert.equal(store.delegatedTask(id)?.status, "waiting_takeover");
});
