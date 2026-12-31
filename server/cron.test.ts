import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CronService } from "./background/cron.js";
import { createCronTools } from "./background/cron-tools.js";
import { cronWorkerTools } from "./background/cron-worker.js";
import { BackgroundStore } from "./background/store.js";

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-cron-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "background.sqlite");
  const store = new BackgroundStore(file);
  t.after(() => store.close());
  return { file, store };
}

test("cron persists a future task and reports it once", async (t) => {
  const { file, store } = await fixture(t);
  let now = 1_000_000;
  const service = new CronService(store, () => now);
  const task = service.add({ at: new Date(now + 60_000).toISOString(), task: "Do the thing", title: "Thing" }, "session-1");
  assert.equal(service.list()[0].status, "pending");
  let calls = 0;
  const worker = async () => { calls += 1; return { outcome: "report" as const, title: "Done", body: "Finished." }; };
  await (service as any).workOnce(worker);
  assert.equal(calls, 0);
  now += 60_000;
  await (service as any).workOnce(worker);
  assert.equal(calls, 1);
  assert.equal(store.snapshot.cronTasks[0].status, "reported");
  assert.equal(store.snapshot.messages[0].id, `cron:${task.id}`);
  assert.equal(service.runs(task.id)[0].id, task.id);
  assert.equal(new BackgroundStore(file).snapshot.cronTasks[0].status, "reported");
});

const report = { outcome: "report", title: "News", body: "Today's news" } as const;

test("recurring tools coalesce missed slots and send separate reports to the original chat", async t => {
  const { store } = await fixture(t);
  let now = Date.parse("2027-01-01T00:00Z");
  const service = new CronService(store, () => now);
  const [schedule, inspect, cancel] = createCronTools("original", service);
  await schedule.execute("add", { task: "News", at: "2027-01-01T08:00Z", repeat: "daily" });
  const [{ id, at }] = service.list();
  store.close();
  now = Date.parse("2027-01-06T12:35Z");
  const worker = t.mock.fn(async () => report);
  service.start(worker);
  await service.stop();
  assert.equal(service.view(id).firstAt, at);
  assert.equal(service.view(id).at, Date.parse("2027-01-07T08:00Z"));
  assert.equal(service.runs(id)[0].at, Date.parse("2027-01-06T08:00Z"));
  assert.equal(service.update(id, { title: "Morning" }).firstAt, at);
  service.start(worker);
  await service.stop();
  assert.equal(worker.mock.callCount(), 1);
  now = service.view(id).at;
  service.start(worker);
  await service.stop();
  const runs = service.runs(id);
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0].id, runs[1].id);
  assert.equal(service.view(id).status, "pending");
  assert.deepEqual(store.snapshot.messages.map(m => [m.id, m.source.id, m.source.runId, m.sessionId]),
    [...runs].reverse().map(r => [`cron:${r.id}`, id, r.id, "original"]));
  const history = await inspect.execute("runs", { action: "runs", id });
  assert.ok(JSON.stringify(history.content).includes(runs[0].id));
  await cancel.execute("cancel", { id });
  assert.equal(store.nextCronAt(3), Infinity);
  assert.equal(service.update(id, { title: "Renamed" }).status, "cancelled");
  service.remove(id);
  assert.equal(store.cronRuns(id).length, 0);
  assert.equal(store.snapshot.deliveries.length, 2);
});

test("retries reuse the occurrence across restarts; exhaustion does not cancel the series", async t => {
  const { store } = await fixture(t);
  let now = 0;
  const service = new CronService(store, () => now);
  const { id } = service.add({ at: new Date(10_000).toISOString(), repeat: "hourly", task: "News" }, "chat");
  const ids: string[] = [];
  for (now of [10_000, 40_000, 100_000]) {
    service.start(async task => { ids.push(task.runId!); throw new Error("offline"); });
    await service.stop();
    store.close();
  }
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1);
  assert.equal(service.runs(id)[0].attempts, 3);
  assert.equal(service.runs(id)[0].status, "failed");
  assert.equal(service.view(id).attempts, 0);
  assert.equal(service.view(id).at, 3_610_000);
  now = 3_610_000;
  service.start(async () => report);
  await service.stop();
  assert.equal(service.runs(id)[0].status, "reported");
  assert.equal(service.runs(id)[0].attempts, 1);
  assert.notEqual(service.runs(id)[0].id, ids[0]);
});

test("interrupted last attempts advance and cancelling a running series discards a late result", async t => {
  const { store } = await fixture(t);
  let now = 0;
  const service = new CronService(store, () => now);
  const { id } = service.add({ at: new Date(10_000).toISOString(), repeat: "daily", task: "News" }, "chat");
  now = 10_000;
  for (let i = 0; i < 3; i++) {
    store.claimCron(now, 3);
    store.close();
    store.recoverCron(3, now);
  }
  assert.equal(service.runs(id).length, 1);
  assert.equal(service.runs(id)[0].status, "failed");
  assert.equal(service.view(id).at, now + 86_400_000);
  now = service.view(id).at;
  service.start(async () => report);
  assert.equal(service.view(id).status, "running");
  service.cancel(id);
  await service.stop();
  assert.equal(service.runs(id)[0].status, "cancelled");
  assert.equal(store.nextCronAt(3), Infinity);
  assert.equal(store.snapshot.messages.length, 0);
});

test("cron worker drops chat-scoped tools", () => {
  const names = cronWorkerTools().map((tool) => tool.name);
  for (const excluded of ["memory", "monthly_note", "daily_note", "transcription", "react"]) {
    assert.ok(!names.includes(excluded), `${excluded} should not be available to cron workers`);
  }
  assert.ok(names.includes("web_search"));
});

test("cron retries failures and can cancel a pending task", async (t) => {
  const { store } = await fixture(t);
  let now = 2_000_000;
  const service = new CronService(store, () => now);
  const task = service.add({ at: new Date(now + 10_000).toISOString(), task: "Retry" }, "session-1");
  assert.equal(service.cancel(task.id).status, "cancelled");
  assert.equal(service.view(task.id).status, "cancelled");
});

test("only scheduler startup recovers interrupted attempts; the exhausted head cannot block a later task", async t => {
  const { store, file } = await fixture(t);
  const base = { sessionId: "chat", task: "Check", createdAt: 0, status: "running" as const };
  store.saveCron({ ...base, id: "first", at: 1, attempts: 3 });
  store.saveCron({ ...base, id: "second", at: 2, attempts: 1 });
  store.close();
  const restored = new BackgroundStore(file);
  assert.equal(restored.getCron("second")?.status, "running");
  const service = new CronService(restored, () => 3);
  const calls: string[] = [];
  service.start(async task => {
    calls.push(task.id);
    return { outcome: "report", title: "Done", body: "Recovered" };
  });
  await service.stop();
  assert.deepEqual(calls, ["second"]);
  assert.equal(service.view("first").status, "failed");
  assert.equal(service.view("first").nextAttemptAt, undefined);
  assert.equal(service.view("second").attempts, 2);
  assert.equal(service.view("second").status, "reported");
  assert.equal(restored.snapshot.messages.length, 1);
  restored.close();
});

test("cron backoff persists across restart and stops after three failed attempts", async t => {
  const { store } = await fixture(t);
  let now = 10_000;
  const service = new CronService(store, () => now);
  const job = service.add({ at: new Date(20_000).toISOString(), task: "Retry" }, "chat");
  const worker = t.mock.fn(async () => { throw new Error("offline"); });
  for (const at of [20_000, 49_999, 50_000, 109_999, 110_000, 999_999]) {
    now = at;
    service.start(worker);
    await service.stop();
    assert.equal(service.view(job.id).attempts, at < 50_000 ? 1 : at < 110_000 ? 2 : 3);
    store.close();
  }
  assert.equal(worker.mock.callCount(), 3);
  assert.equal(service.view(job.id).status, "failed");
  assert.equal(service.view(job.id).nextAttemptAt, undefined);
  assert.equal(store.snapshot.messages.length, 0);
  store.close();
});
