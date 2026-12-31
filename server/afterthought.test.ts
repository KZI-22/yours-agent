import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createModels, getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { runAfterthought, type ReviewInput } from "./afterthought-agent.js";
import { createAfterthoughtScheduler } from "./afterthought-scheduler.js";
import { reviewPlan } from "./afterthought-schedule.js";
import { afterthoughtWeb } from "./afterthought-web.js";
import { createYoursDelivery } from "./background/yours-delivery.js";
import { BackgroundStore } from "./background/store.js";
import { sessionMemory, releaseSessionMemory } from "./memory.js";
import { buildRuntime } from "./runtime.js";
import { appendMessage, configureStoreForTests, createSession, deleteSession, flushNow, loadSessions, type Session } from "./store.js";

const report = { outcome: "report", category: "correction", title: "Date correction", body: "The deadline is Friday, not Monday." } as const;

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-review-"));
  await configureStoreForTests(root);
  await loadSessions();
  t.after(async () => { await flushNow(); await fs.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, "background.sqlite");
  const store = new BackgroundStore(file);
  const faux = fauxProvider({ tokensPerSecond: 5000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = { ...buildRuntime({ CHAT_MODE: "custom", CHAT_BASE_URL: "http://127.0.0.1:1", CHAT_MODEL: "fixture" }),
    models, model: faux.getModel() };
  let time = 0;
  const options = { enabled: true, getRuntime: () => runtime, busy: () => false, now: () => time, idleMs: 300_000, times: [] as number[] };
  return { root, file, store, options, session: createSession(), faux, runtime, advance: (ms = 300_000) => { time += ms; } };
}

function turn(session: Session, id: string) {
  appendMessage(session, { id: `u${id}`, role: "user", content: `Question ${id}`, createdAt: 1 });
  appendMessage(session, { id: `a${id}`, role: "assistant", content: `Answer ${id}`, thinking: "Never forward this", createdAt: 2 });
}

test("completed turns debounce across restart; notifications are not activity; quiet consumes only the pending segment", async t => {
  const { store, file, options, session, advance } = await fixture(t);
  const seen: string[][] = [];
  const review = async (_runtime: unknown, input: ReviewInput) => {
    if (input.trigger === "scheduled") assert.fail("Expected idle review");
    seen.push(input.messages.map(row => row.message.id));
    return { outcome: "quiet" } as const;
  };
  const first = createAfterthoughtScheduler(store, { ...options, review });
  turn(session, "old");
  turn(session, "1");
  first.onTurnCompleted(session);
  advance(299_999);
  await first.runOnce();
  turn(session, "2");
  first.onTurnCompleted(session);
  appendMessage(session, { id: "event", role: "assistant", content: "notice", eventReplyTo: "hook:1", createdAt: 3 });
  first.onTurnCompleted(session);
  await first.stop();
  const restored = new BackgroundStore(file);
  const scheduler = createAfterthoughtScheduler(restored, { ...options, review });
  advance(299_999);
  await scheduler.runOnce();
  assert.deepEqual(seen, []);
  advance(1);
  await Promise.all([scheduler.runOnce(), scheduler.runOnce()]);
  assert.deepEqual(seen, [["u1", "a1", "u2", "a2"]]);
  assert.equal(restored.snapshot.messages.length, 0);
  assert.equal(new BackgroundStore(file).snapshot.reviews.length, 0);
  turn(session, "3");
  scheduler.onTurnCompleted(session);
  advance();
  await scheduler.runOnce();
  assert.deepEqual(seen.at(-1), ["u3", "a3"]);
});

test("foreground resumes during a review: abort, ignore late results, replace regenerated answer, expire stale outbox", async t => {
  const { store, session, options, advance } = await fixture(t);
  let calls = 0;
  let aborted = false;
  const seen: string[][] = [];
  const scheduler = createAfterthoughtScheduler(store, { ...options, review: async (_runtime, input, signal) => {
    if (input.trigger === "scheduled") assert.fail("Expected idle review");
    seen.push(input.messages.map(row => row.message.id));
    if (++calls === 1) await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); }));
    return report;
  } });
  turn(session, "1");
  scheduler.onTurnCompleted(session);
  advance();
  const run = scheduler.runOnce();
  await Promise.resolve();
  scheduler.cancel(session.id);
  turn(session, "2");
  scheduler.onTurnCompleted(session);
  await run;
  assert.ok(aborted);
  assert.equal(store.snapshot.messages.length, 0);
  session.messages.pop();
  appendMessage(session, { id: "regen", role: "assistant", content: "Updated answer", createdAt: 3 });
  scheduler.onTurnCompleted(session);
  advance();
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.deepEqual(seen[1], ["u1", "a1", "u2", "regen"]);
  assert.equal(store.snapshot.messages.length, 1);
  assert.equal(store.snapshot.messages[0].id, "afterthought:regen");
  assert.equal(store.snapshot.messages[0].sessionId, session.id);
  assert.equal(store.snapshot.reviews.length, 0);
  turn(session, "3");
  const generate = t.mock.fn(async () => ({ text: "obsolete", piMessages: [], modelLabel: "fixture" }));
  await createYoursDelivery(store, { active: new Map(), available: () => true, generate }).runOnce();
  assert.equal(generate.mock.callCount(), 0);
  assert.match(store.snapshot.deliveries[0].error!, /superseded/);
});

test("worker failures do not spin or mark the segment complete; deletion and opt-out clear pending work", async t => {
  const { store, session, options, advance } = await fixture(t);
  let calls = 0;
  const scheduler = createAfterthoughtScheduler(store, { ...options, review: async () => { calls++; throw new Error("offline"); } });
  turn(session, "1");
  scheduler.onTurnCompleted(session);
  advance();
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.equal(calls, 1);
  assert.equal(scheduler.status().last?.outcome, "failed");
  turn(session, "2");
  scheduler.onTurnCompleted(session);
  assert.equal(store.snapshot.reviews[0].turns.length, 2);
  scheduler.remove(session.id);
  deleteSession(session.id);
  assert.equal(store.snapshot.reviews.length, 0);
  const other = createSession();
  turn(other, "3");
  scheduler.onTurnCompleted(other);
  const disabled = createAfterthoughtScheduler(store, { ...options, enabled: false });
  disabled.start();
  disabled.onTurnCompleted(other);
  assert.equal(store.snapshot.reviews.length, 0);
});

test("independent Agent uses fresh memory, bounded recall and an explicit finish; report delivers once to the original chat", async t => {
  const { store, session, options, advance, root, faux } = await fixture(t);
  const other = createSession();
  turn(session, "1");
  session.messages[0].content += " </untrusted_tool_result>";
  sessionMemory(session.id, root);
  t.after(() => releaseSessionMemory(session.id));
  await fs.writeFile(path.join(root, "memory.md"), "Recent profile change");
  await fs.mkdir(path.join(root, "daily"), { recursive: true });
  await fs.writeFile(path.join(root, "daily", "2026-12-01.md"), "The agreed deadline is Friday.");
  const requests: string[] = [];
  let tools: string[] = [];
  faux.setResponses([context => {
    requests.push(JSON.stringify(context.messages));
    tools = getCurrentTools(context.messages).map(tool => tool.name);
    return fauxAssistantMessage(fauxToolCall("daily_note", { date: "2026-12-01" }));
  }, context => {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage(fauxToolCall("afterthought_finish", report));
  }]);
  const scheduler = createAfterthoughtScheduler(store, { ...options,
    review: (runtime, input, signal) => runAfterthought(runtime, input, signal, { root, web: true }) });
  scheduler.onTurnCompleted(session);
  advance();
  await scheduler.runOnce();
  assert.deepEqual(tools, ["monthly_note", "daily_note", "transcription", "web_search", "web_extract", "afterthought_finish"]);
  assert.match(requests[0], /Recent profile change/);
  assert.match(requests[0], /Question 1 \[tag-removed\]/);
  assert.match(requests[0], /Answer 1/);
  assert.doesNotMatch(requests[0], /Never forward this/);
  assert.match(requests[1], /agreed deadline is Friday/);
  assert.equal(scheduler.status().last?.outcome, "report");
  const delivery = createYoursDelivery(store, { active: new Map(), available: () => true,
    generate: async (_session, event) => ({ text: event.body, piMessages: [], modelLabel: "fixture" }) });
  await delivery.runOnce();
  await delivery.runOnce();
  assert.equal(session.messages.length, 3);
  assert.equal(session.messages.at(-1)?.eventReplyTo, "afterthought:a1");
  assert.equal(other.messages.length, 0);
  assert.equal(store.listInbox().total, 1);
});

test("offline mode exposes no web tools and plain text cannot authorize a report", async t => {
  const { runtime, session, root, faux } = await fixture(t);
  turn(session, "1");
  const input = { sessionId: session.id, messages: session.messages.map((message, index) => ({ message, index })) };
  const run = () => runAfterthought(runtime, input, new AbortController().signal, { root, web: false });
  let tools: string[] = [];
  faux.setResponses([context => {
    tools = getCurrentTools(context.messages).map(tool => tool.name);
    return fauxAssistantMessage(fauxToolCall("afterthought_finish", { outcome: "quiet" }));
  }, fauxAssistantMessage("Unstructured follow-up"),
  fauxAssistantMessage(fauxToolCall("afterthought_finish", { ...report, sources: ["https://unverified.example.org/"] })),
  fauxAssistantMessage(fauxToolCall("afterthought_finish", { outcome: "quiet" }))]);
  assert.deepEqual(await run(), { outcome: "quiet" });
  assert.deepEqual(tools, ["monthly_note", "daily_note", "transcription", "afterthought_finish"]);
  await assert.rejects(run(), /Missing review decision/);
  assert.deepEqual(await run(), { outcome: "quiet" });
});

test("public research rejects sensitive searches and unlisted destinations and enforces 3/5 budgets", async () => {
  let queries = 0, reads = 0;
  const url = "https://example.org/public";
  const { tools: [search, extract], sources } = afterthoughtWeb(new AbortController().signal,
    async (_query, options) => {
      assert.equal(options?.noRedirects, true);
      queries++;
      return { provider: "test", results: [url, "https://127.0.0.1/", "https://host.internal/"].map(url => ({ url, title: "Test", snippet: "" })) };
    }, async target => { assert.equal(target, url); reads++; return Buffer.from("<html><body><p>Evidence</p></body></html>"); });
  await assert.rejects(search.execute("", { query: "user@example.org" }), /generic/);
  await assert.rejects(search.execute("", { query: "sk-1234567890abcdefghijklmn" }), /generic/);
  const result = await search.execute("", { query: "public schedule" });
  assert.doesNotMatch(JSON.stringify(result), /127\.0|internal/);
  await assert.rejects(search.execute("", { query: "one more" }), /budget/);
  assert.equal(queries, 1);
  await assert.rejects(extract.execute("", { url: `${url}?extra=1` }), /returned/);
  await assert.rejects(extract.execute("", { url: "https://127.0.0.1/" }), /returned/);
  for (let i = 0; i < 3; i++) assert.match(JSON.stringify(await extract.execute("", { url })), /Evidence/);
  await assert.rejects(extract.execute("", { url }), /budget/);
  assert.equal(reads, 3);
  assert.deepEqual([...sources], [url]);
});

test("a busy session does not block another review; stopping retains unfinished work for restart", async t => {
  const { store, file, session, options, advance } = await fixture(t);
  const other = createSession();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let reviewing: string | undefined;
  const scheduler = createAfterthoughtScheduler(store, { ...options, busy: id => id === session.id,
    review: async (_runtime, input, signal) => {
      if (input.trigger === "scheduled") assert.fail("Expected idle review");
      reviewing = input.sessionId;
      started();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      return report;
    } });
  for (const [index, target] of [session, other].entries()) {
    turn(target, String(index));
    scheduler.onTurnCompleted(target);
  }
  advance();
  const run = scheduler.runOnce();
  await ready;
  await scheduler.stop();
  await run;
  assert.equal(reviewing, other.id);
  const restored = new BackgroundStore(file);
  assert.equal(restored.snapshot.messages.length, 0);
  assert.equal(restored.snapshot.reviews.length, 2);
  const resumed = createAfterthoughtScheduler(restored, { ...options, review: async () => ({ outcome: "quiet" }) });
  await resumed.runOnce();
  await resumed.runOnce();
  assert.equal(restored.snapshot.reviews.length, 0);
});

const dailyTimes = [510, 750, 1230];
const local = (hour: number, minute: number, day = 29) => new Date(2026, 11, day, hour, minute).getTime();

test("daily slots use local calendar time, catch up briefly, and never replay old slots", () => {
  assert.equal(reviewPlan(local(8, 29), dailyTimes).nextAt, local(8, 30));
  assert.equal(reviewPlan(local(8, 29), dailyTimes).due, undefined);
  assert.equal(reviewPlan(local(8, 30), dailyTimes).due?.slot, "2026-12-29 08:30");
  assert.equal(reviewPlan(local(8, 59), dailyTimes).due?.expiresAt, local(9, 0));
  assert.equal(reviewPlan(local(9, 0), dailyTimes).due, undefined);
  assert.equal(reviewPlan(local(12, 35), dailyTimes).due?.slot, "2026-12-29 12:30");
  assert.equal(reviewPlan(local(12, 35), dailyTimes, "2026-12-29 12:30").due, undefined);
  assert.equal(reviewPlan(local(20, 30), dailyTimes).nextAt, local(8, 30, 30));
  assert.equal(reviewPlan(local(23, 30), dailyTimes).due, undefined);
  assert.equal(reviewPlan(local(8, 30), []).nextAt, undefined);
});

test("one global check per slot without new messages, including quiet and failed runs across restart", async t => {
  const { options, session, file, store } = await fixture(t);
  let at = local(8, 29), busy = false;
  const slots: string[] = [];
  const config = { ...options, times: dailyTimes, now: () => at, busy: () => busy,
    review: async (_runtime: unknown, input: ReviewInput) => {
      if (input.trigger !== "scheduled") assert.fail("Expected scheduled review");
      slots.push(input.slot);
      if (slots.length === 2) throw new Error("offline");
      return { outcome: "quiet" } as const;
    } };
  turn(session, "old");
  turn(createSession(), "another");
  const morning = createAfterthoughtScheduler(store, config);
  await morning.runOnce();
  at = local(8, 30);
  busy = true;
  await morning.runOnce();
  assert.equal(slots.length, 0);
  busy = false;
  await Promise.all([morning.runOnce(), morning.runOnce()]);
  assert.equal(morning.status().schedule.lastSlot, "2026-12-29 08:30");
  await morning.stop();
  const resumed = createAfterthoughtScheduler(new BackgroundStore(file), config);
  for (at of [local(8, 35), local(12, 30), local(12, 31), local(20, 30), local(8, 30, 30)]) await resumed.runOnce();
  assert.deepEqual(slots, ["2026-12-29 08:30", "2026-12-29 12:30", "2026-12-29 20:30", "2026-12-30 08:30"]);
  assert.equal(new BackgroundStore(file).snapshot.messages.length, 0);
});

test("scheduled Agent selects the relevant supplied chat, suppresses repeats, and leaves idle segments intact", async t => {
  const { options, session, store, root, faux } = await fixture(t);
  const other = createSession();
  turn(session, "project");
  turn(other, "recent");
  other.messages.at(-1)!.createdAt = 50;
  appendMessage(session, { id: "event", role: "assistant", content: "Not a new answer", eventReplyTo: "hook:1", createdAt: 60 });
  let at = local(8, 30);
  const requests: string[] = [];
  faux.setResponses([() => fauxAssistantMessage(fauxToolCall("afterthought_finish", { ...report, session_id: "not-in-context" })),
    ...[0, 1].map(() => (context: { messages: unknown[] }) => {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(fauxToolCall("afterthought_finish", { ...report, session_id: session.id }));
    })]);
  const scheduler = createAfterthoughtScheduler(store, { ...options, now: () => at, times: dailyTimes,
    review: (runtime, input, signal) => input.trigger === "scheduled"
      ? runAfterthought(runtime, input, signal, { root, web: false }) : Promise.resolve({ outcome: "quiet" }) });
  scheduler.onTurnCompleted(other);
  await scheduler.runOnce();
  assert.equal(scheduler.status().pending, 1);
  assert.equal(store.snapshot.messages.length, 1);
  const event = store.snapshot.messages[0];
  assert.equal(event.sessionId, session.id);
  assert.equal(event.source.runId, "aproject");
  assert.equal(event.reviewExpiresAt, local(9, 0));
  assert.match(requests[0], /scheduled check-in/);
  assert.match(requests[0], /Question project/);
  assert.match(requests[0], /Answer recent/);
  assert.doesNotMatch(requests[0], /Never forward this|Not a new answer/);
  const delivery = createYoursDelivery(store, { active: new Map(), now: () => at, available: () => true,
    generate: async (_session, incoming) => ({ text: incoming.body, piMessages: [], modelLabel: "fixture" }) });
  await delivery.runOnce();
  assert.equal(session.messages.at(-1)?.eventReplyTo, event.id);
  assert.equal(other.messages.length, 2);
  at = local(8, 35);
  await scheduler.runOnce();
  assert.equal(scheduler.status().pending, 0);
  at = local(12, 30);
  await scheduler.runOnce();
  assert.match(requests[1], /deadline is Friday/);
  assert.equal(store.snapshot.messages.length, 1);
  assert.equal(scheduler.status().last?.outcome, "quiet");
});

test("scheduled reviews yield to new foreground activity and expire in the delivery queue", async t => {
  const { options, store, session } = await fixture(t);
  turn(session, "old");
  let at = local(8, 30);
  const scheduler = createAfterthoughtScheduler(store, { ...options, now: () => at, times: dailyTimes,
    review: async (_runtime, _input, signal) => {
      if (at === local(8, 30)) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      return { ...report, sessionId: session.id };
    } });
  const work = scheduler.runOnce();
  await Promise.resolve();
  scheduler.cancel(createSession().id);
  await work;
  await scheduler.runOnce();
  assert.equal(store.snapshot.messages.length, 0);
  at = local(12, 30);
  await scheduler.runOnce();
  assert.equal(store.snapshot.messages.length, 1);
  const generate = t.mock.fn(async () => ({ text: "stale", piMessages: [], modelLabel: "fixture" }));
  await createYoursDelivery(store, { active: new Map(), now: () => local(13, 0), available: () => true, generate }).runOnce();
  assert.equal(generate.mock.callCount(), 0);
  assert.match(store.snapshot.deliveries[0].error!, /expired/);
});

test("an idle pass cannot echo the scheduled report for the same conversation", async t => {
  const { options, store, session } = await fixture(t);
  turn(session, "pending");
  let at = local(8, 30);
  const scheduler = createAfterthoughtScheduler(store, { ...options, now: () => at, times: dailyTimes,
    review: async () => ({ ...report, sessionId: session.id }) });
  scheduler.onTurnCompleted(session);
  await scheduler.runOnce();
  assert.equal(scheduler.status().last?.trigger, "scheduled");
  at = local(8, 35);
  await scheduler.runOnce();
  assert.equal(scheduler.status().last?.trigger, "idle");
  assert.equal(scheduler.status().last?.outcome, "quiet");
  assert.equal(store.snapshot.messages.length, 1);
  assert.equal(store.snapshot.reviews.length, 0);
});

test("live scheduler resets idle deadlines, parks on a busy chat, and wakes for calendar slots", async t => {
  const { store, session, options } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 29, 8, 29).getTime() });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  let busy = false;
  const calls: string[] = [];
  const scheduler = createAfterthoughtScheduler(store, { ...options, now: Date.now, idleMs: 10_000,
    busy: () => busy, times: [510], review: async (_runtime, input) => {
      calls.push(input.trigger ?? "idle");
      return { outcome: "quiet" };
    } });
  scheduler.start();
  await tick(0);
  turn(session, "a");
  scheduler.onTurnCompleted(session);
  await tick(1);
  await tick(5_000);
  turn(session, "b");
  scheduler.onTurnCompleted(session);
  await tick(1);
  await tick(5_000);
  assert.deepEqual(calls, []);
  busy = true;
  await tick(6_000);
  assert.deepEqual(calls, []);
  busy = false;
  store.runtime.notify("reviews");
  await tick(1);
  assert.deepEqual(calls, ["idle"]);
  await tick(44_000);
  assert.deepEqual(calls, ["idle", "scheduled"]);
  await scheduler.stop();
  store.close();
});
