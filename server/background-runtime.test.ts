import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CronService } from "./background/cron.js";
import { HookService } from "./background/hooks.js";
import { YOURS_CHAT_CHANNEL, BackgroundStore, type MessageEvent } from "./background/store.js";
import { createYoursDelivery } from "./background/yours-delivery.js";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const store = new BackgroundStore(":memory:");
  const tick = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { store, tick };
}
const event: MessageEvent = { id: "event", createdAt: 1, sessionId: "missing", title: "Title", body: "Report",
  source: { kind: "hook", id: "watch", runId: "run", title: "Watch" } };

test("idle queues reconcile once a minute; alarms share a clock and stop cleanly", async t => {
  const { store, tick } = setup(t);
  const checks = t.mock.fn(async () => {});
  const stop = store.runtime.consume("cron", { run: checks, next: () => Infinity, now: Date.now });
  const events: number[] = [];
  store.runtime.at(Date.now() + 30_000, () => events.push(1));
  const cancel = store.runtime.at(Date.now() + 20_000, () => events.push(2));
  cancel();
  await tick();
  await tick(59_999);
  assert.deepEqual(events, [1]);
  assert.equal(checks.mock.callCount(), 1);
  await tick(1);
  assert.equal(checks.mock.callCount(), 2);
  await stop();
  store.runtime.notify("cron");
  await tick(120_000);
  assert.equal(checks.mock.callCount(), 2);
});

test("new deadlines preempt sleep, cancellation removes work, and a busy cron drains due tasks serially", async t => {
  const { store, tick } = setup(t);
  const cron = new CronService(store);
  const calls: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const add = (task: string, delay: number) => cron.add({ task, at: new Date(Date.now() + delay).toISOString() }, "chat");
  add("later", 45_000);
  cron.start(async task => {
    calls.push(task.task);
    if (task.task === "early") await hold;
    return { outcome: "report", title: "Title", body: task.task };
  });
  await tick();
  const cancelled = add("cancel", 6_000);
  add("early", 12_000);
  cron.cancel(cancelled.id);
  await tick();
  await tick(11_999);
  assert.deepEqual(calls, []);
  await tick(1);
  assert.deepEqual(calls, ["early"]);
  add("middle", 7_000);
  await tick(35_000);
  assert.deepEqual(calls, ["early"]);
  release();
  await tick();
  await tick(1);
  await tick(1);
  assert.deepEqual(calls, ["early", "middle", "later"]);
  assert.equal(store.snapshot.messages.length, 3);
  await cron.stop();
  store.close();
});

test("detectors run once per interval, wait for pending workers, and resume only after retry", async t => {
  const { store, tick } = setup(t);
  const detector = t.mock.fn(async () => ({ outcome: "wake" as const, data: 1 }));
  const hooks = new HookService(store, detector);
  const { id } = hooks.add({ title: "Watch", prompt: "Check", script: "true", interval_seconds: 60 }, "chat");
  await hooks.test(id);
  let calls = 0;
  hooks.start(async () => {
    if (++calls < 3) throw new Error("offline");
    return { outcome: "quiet" };
  });
  await tick();
  hooks.setEnabled(id, true);
  await tick(1);
  await tick(1);
  assert.equal(calls, 1);
  assert.equal(detector.mock.callCount(), 2); // trial + initial poll
  await tick(30_000);
  assert.equal(calls, 2);
  await tick(30_000);
  assert.equal(store.nextHookAt(), Infinity);
  assert.equal(detector.mock.callCount(), 2);
  await tick(30_000);
  await tick(1);
  assert.equal(calls, 3);
  assert.equal(detector.mock.callCount(), 3);
  hooks.setEnabled(id, false);
  await tick(120_000);
  assert.equal(detector.mock.callCount(), 3);
  await hooks.stop();
  store.close();
});

test("only committed events wake delivery; a busy conversation parks without spinning", async t => {
  const { store, tick } = setup(t);
  const active = new Map([["missing", new AbortController()]]);
  const delivery = createYoursDelivery(store, { active, available: () => true, generate: async () => assert.fail() });
  const checks = t.mock.method(store, "dueMessage");
  delivery.start();
  await tick();
  assert.throws(() => store.transaction(() => { store.enqueueMessage(event); throw Error("rollback"); }));
  await tick(1);
  assert.equal(checks.mock.callCount(), 1);
  store.enqueueMessage(event);
  await tick(1);
  assert.equal(checks.mock.callCount(), 2);
  await tick(10_000);
  assert.equal(checks.mock.callCount(), 2);
  assert.equal(store.nextDeliveryAt(YOURS_CHAT_CHANNEL, id => active.has(id)), Infinity);
  active.clear();
  store.runtime.notify("delivery");
  await tick(1);
  assert.equal(store.snapshot.deliveries[0].failedAt, Date.now());
  await delivery.stop();
  store.close();
});
