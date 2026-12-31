import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { YOURS_CHAT_CHANNEL, BackgroundStore, type CronTask, type MessageEvent } from "./background/store.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-sqlite-"));
  const file = path.join(root, "background.sqlite");
  const store = new BackgroundStore(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { store, file, legacy: path.join(root, "background.json") };
}

const task: CronTask = { id: "job", sessionId: "chat", task: "Inspect", createdAt: 1, at: 2, attempts: 1,
  status: "failed", nextAttemptAt: 30_002, error: "offline" };
const message: MessageEvent = { id: "note", createdAt: 3, sessionId: "chat", title: "Alert", body: "Report",
  source: { kind: "hook", id: "watch", runId: "run", title: "Watch" } };
const state = { version: 3, hooks: [], runs: [], cronTasks: [task], messages: [message],
  deliveries: [{ messageId: message.id, channel: YOURS_CHAT_CHANNEL, deliveredAt: 4 }, { messageId: message.id, channel: YOURS_CHAT_CHANNEL }],
  lastReviewSlot: "2026-12-29 12:30", reviews: [{ sessionId: "chat", turns: [{ userId: "u", answerId: "a" }], dueAt: 5 }] };

test("v3 import keeps pending work, read state and a single acknowledged channel; SQLite owns later changes", t => {
  const { store, file, legacy } = fixture(t);
  fs.writeFileSync(legacy, JSON.stringify(state));
  assert.deepEqual(store.getCron(task.id), task);
  assert.deepEqual(store.getReview("chat"), state.reviews[0]);
  assert.equal(store.claimReviewSlot(state.lastReviewSlot), false);
  assert.equal(store.listInbox().unread, 1);
  store.enqueueMessage(message);
  assert.deepEqual([...store.snapshot.deliveries], [{ messageId: message.id, channel: YOURS_CHAT_CHANNEL, deliveredAt: 4 }]);
  assert.equal(store.readMessage(message.id, 6), true);
  assert.equal(store.readMessage(message.id, 7), true);
  store.deleteReview("chat");
  store.close();
  assert.equal(fs.readFileSync(legacy, "utf8"), JSON.stringify(state));
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(store.reviewCount, 0);
  assert.equal(store.listInbox().unread, 0);
  assert.equal(store.snapshot.deliveries[0].readAt, 6);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual({ ...db.prepare("SELECT status, attempts, due_at FROM cron_tasks WHERE id='job'").get() },
      { status: "failed", attempts: 1, due_at: 30_002 });
  } finally { db.close(); }
});

test("malformed input and broken references roll back schema and import; a corrected source can be retried", t => {
  const { store, file, legacy } = fixture(t);
  fs.writeFileSync(legacy, "{");
  assert.throws(() => store.snapshot, SyntaxError);
  fs.writeFileSync(legacy, JSON.stringify({ ...state, messages: [] }));
  assert.throws(() => store.snapshot, /FOREIGN KEY/);
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()!.n, 0);
  } finally { db.close(); }
  fs.writeFileSync(legacy, JSON.stringify(state));
  assert.equal(store.listInbox().total, 1);
});

test("task completion and outbox roll back together even when a later write fails", t => {
  const { store } = fixture(t);
  store.saveCron(task);
  assert.throws(() => store.transaction(() => {
    store.saveCron({ ...task, status: "reported", nextAttemptAt: undefined });
    store.enqueueMessage(message);
    store.saveRun({ id: "orphan", hookId: "gone", at: 1, revision: "v1", status: "pending", attempts: 0 });
  }), /FOREIGN KEY/);
  assert.deepEqual(store.getCron(task.id), task);
  store.close();
  assert.deepEqual(store.snapshot.messages, []);
  assert.deepEqual(store.snapshot.deliveries, []);
  assert.deepEqual(store.getCron(task.id), task);
});

test("delivery retry deadlines survive restart and inbox pages include only acknowledged chat events", t => {
  const { store } = fixture(t);
  store.enqueueMessage(message, [YOURS_CHAT_CHANNEL, YOURS_CHAT_CHANNEL, "other"]);
  store.updateDelivery(message.id, YOURS_CHAT_CHANNEL, row => { row.attempts = 1; row.nextAttemptAt = 120; });
  store.close();
  store.enqueueMessage({ ...message, body: "duplicate" });
  assert.equal(store.dueMessage(YOURS_CHAT_CHANNEL, 119, () => false), undefined);
  assert.deepEqual(store.dueMessage(YOURS_CHAT_CHANNEL, 120, () => false), message);
  store.enqueueMessage({ ...message, id: "two", sessionId: "other-chat" });
  assert.equal(store.dueMessage(YOURS_CHAT_CHANNEL, 120, id => id === "chat")?.id, "two");
  assert.equal(store.getMessage(message.id), undefined);
  assert.equal(store.readMessage(message.id, 120), false);
  for (const id of ["two", message.id]) store.updateDelivery(id, YOURS_CHAT_CHANNEL, row => { row.deliveredAt = 121; });
  assert.deepEqual(store.listInbox(0, 0), { total: 2, unread: 2, messages: [] });
  assert.deepEqual(store.listInbox(1, 1).messages, [{ ...message, read: false }]);
  assert.deepEqual(store.dueMessage("other", 122, () => false), message);
});

test("deleting a watch cascades to its runs only, not its reports", t => {
  const { store } = fixture(t);
  store.saveHook({ id: "watch", sessionId: "chat", title: "Watch", revision: "v1", enabled: false, state: null,
    nextAt: 0, seenKeys: [], script: "true", prompt: "Check", intervalSeconds: 60 });
  store.saveRun({ id: "run", hookId: "watch", revision: "v1", status: "reported", attempts: 1, at: 2 });
  store.enqueueMessage(message);
  store.deleteHook("watch");
  assert.deepEqual(store.snapshot.runs, []);
  assert.deepEqual(store.snapshot.messages, [message]);
});

test("v1 SQLite upgrades without replaying background.json; worker checkpoints import once per root", async t => {
  const { WorkerLedger } = await import("./background/worker-ledger.js");
  const { store, file, legacy } = fixture(t);
  store.saveCron(task);
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE delegated_runs; DROP TABLE delegated_tasks; DROP TABLE feed_sources; DROP TABLE feed_posts; DROP TABLE feed_roots; DROP TABLE cron_runs; DROP TABLE worker_ledgers; PRAGMA user_version=1"); }
  finally { db.close(); }
  fs.writeFileSync(legacy, "not a live store");
  const root = path.dirname(file);
  const old = path.join(root, "ledger.json");
  const ledger = new WorkerLedger("feed", "ledger.json", () => ({ lastRunAt: 0 }), JSON.parse, store);
  fs.writeFileSync(old, "{");
  await assert.rejects(ledger.read(root), /Invalid feed ledger/);
  fs.writeFileSync(old, JSON.stringify({ lastRunAt: 10 }));
  assert.equal((await ledger.read(root)).lastRunAt, 10);
  ledger.write(root, { lastRunAt: 42 });
  store.close();
  assert.equal(store.getCron(task.id)?.status, task.status);
  assert.equal((await ledger.read(root)).lastRunAt, 42);
  assert.equal((await ledger.read(path.join(root, "new-root"))).lastRunAt, 0);
  assert.equal(JSON.parse(fs.readFileSync(old, "utf8")).lastRunAt, 10);
});

test("v2 SQLite adds cron history without changing one-shot tasks or worker progress", t => {
  const { store, file } = fixture(t);
  store.saveCron(task);
  store.saveWorkerLedger("feed", "root", { lastRunAt: 42 });
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE delegated_runs; DROP TABLE delegated_tasks; DROP TABLE feed_sources; DROP TABLE feed_posts; DROP TABLE feed_roots; DROP TABLE cron_runs; PRAGMA user_version=2"); }
  finally { db.close(); }
  assert.deepEqual(store.getCron(task.id), task);
  assert.equal(store.workerLedger("feed", "root"), '{"lastRunAt":42}');
  assert.deepEqual(store.cronRuns(task.id), []);
});


test("v3 SQLite adds scoped feed posts and persists the import marker after deleting every post", t => {
  const { store, file } = fixture(t);
  store.saveWorkerLedger("feed", "root", { lastRunAt: 42 });
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE delegated_runs; DROP TABLE delegated_tasks; DROP TABLE feed_sources; DROP TABLE feed_posts; DROP TABLE feed_roots; PRAGMA user_version=3"); }
  finally { db.close(); }
  const post = { id: "p", boardId: "b", title: "News", body: "Article", summary: "Summary", why: "Reason",
    topics: ["news"], sources: [{ title: "Source", url: "https://example.org" }], createdAt: 12 };
  store.importFeedPosts("root", [post]);
  store.close();
  assert.equal(store.workerLedger("feed", "root"), '{"lastRunAt":42}');
  assert.deepEqual(store.getFeedPost("root", "p"), post);
  assert.deepEqual(store.citedFeedUrls("root", [post.sources[0].url]), [post.sources[0].url]);
  store.deleteFeedPost("root", "p");
  store.close();
  store.importFeedPosts("root", [post]);
  assert.equal(store.countFeedPosts("root"), 0);
  assert.deepEqual(store.citedFeedUrls("root", [post.sources[0].url]), []);
});

test("v4 adds delegation without replaying existing feed imports", t => {
  const { store, file } = fixture(t);
  store.importFeedPosts("imported", []);
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE delegated_runs; DROP TABLE delegated_tasks; PRAGMA user_version=4"); }
  finally { db.close(); }
  assert.deepEqual(store.pendingDelegates(), []);
  assert.equal(store.hasFeedRoot("imported"), true);
});
