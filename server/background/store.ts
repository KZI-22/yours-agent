import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { YOURS_CHAT_CHANNEL, openDatabase, transaction } from "./database.js";
import { BackgroundRuntime, type Queue } from "./runtime.js";
import { cronSlot, type CronRepeat } from "./cron-schedule.js";
import type { FeedPost } from "../feed.js";
import { DATA_DIR } from "../env.js";
import type { DelegatedRun, DelegatedTask, WorkerReply } from "./delegation.js";

export interface HookDefinition {
  id: string;
  title: string;
  script: string;
  prompt: string;
  legacySources?: string[];
  intervalSeconds: number;
  sessionId: string;
  revision: string;
  enabled: boolean;
  generation?: string;
  test?: { revision: string; at: number; outcome: "wake" | "no_change" | "failed"; preview?: unknown; error?: string; log?: string };
  state: unknown;
  nextAt: number;
  seenKeys: string[];
}

export interface CronTask {
  id: string;
  sessionId: string;
  task: string;
  repeat?: CronRepeat;
  timeZone?: string;
  firstAt?: number;
  runId?: string;
  at: number;
  createdAt: number;
  status: "pending" | "running" | "reported" | "failed" | "cancelled";
  attempts: number;
  nextAttemptAt?: number;
  title?: string;
  result?: { title: string; body: string };
  error?: string;
}

export type CronRun = Pick<CronTask, "id" | "at" | "status" | "attempts" | "nextAttemptAt" | "result" | "error"> & {
  taskId: string;
};

export interface HookRun {
  id: string;
  hookId: string;
  revision: string;
  at: number;
  status: "no_change" | "duplicate" | "pending" | "quiet" | "reported" | "failed" | "cancelled";
  nextAttemptAt?: number;
  attempts: number;
  data?: unknown;
  error?: string;
  log?: string;
}

// The message and its delivery are different records. An adapter retry does not
// create a new message or run the producer again.
export interface MessageEvent {
  id: string;
  createdAt: number;
  /** Only time-sensitive scheduled reviews expire while awaiting delivery. */
  reviewExpiresAt?: number;
  source: { kind: string; id: string; runId: string; title: string };
  worker?: { agent: string; type: WorkerReply["type"]; allowReply: boolean };
  sessionId?: string;
  title: string;
  body: string;
}

export { YOURS_CHAT_CHANNEL };

export interface MessageDelivery {
  messageId: string;
  channel: string;
  deliveredAt?: number;
  silent?: boolean;
  readAt?: number;
  attempts?: number;
  nextAttemptAt?: number;
  failedAt?: number;
  error?: string;
}

// A silent event is acknowledged but never visible or quotable in the inbox.
const visibleDelivery = "d.delivered_at IS NOT NULL AND (d.record ->> 'silent') IS NOT 1";

/** Pending completed pairs only. No copied history or private reasoning in the queue. */
export interface PendingReview {
  sessionId: string;
  turns: { userId: string; answerId: string }[];
  dueAt?: number;
}

function decode<T>(row: Record<string, SQLOutputValue>): T {
  return JSON.parse(row.record as string);
}

/** One scheduler per instance. Reads return detached records; only explicit
 * writes persist. Never keep a transaction open while waiting for a worker. */
export class BackgroundStore {
  readonly runtime = new BackgroundRuntime();
  private pending?: Set<Queue>;
  private connection?: DatabaseSync;
  constructor(private readonly file: string) {}

  private get db() { return this.connection ??= openDatabase(this.file); }
  close() { this.connection?.close(); this.connection = undefined; }
  transaction<T>(apply: () => T) {
    if (this.pending) throw new Error("Nested background transaction");
    const changed = this.pending = new Set<Queue>();
    let result: T;
    try { result = transaction(this.db, apply); }
    finally { this.pending = undefined; }
    // Never dispatch a detector or a delivery for a rolled-back write.
    if (changed.size) this.runtime.notify(...changed);
    return result;
  }

  private changed(...queues: Queue[]) {
    if (this.pending) for (const queue of queues) this.pending.add(queue);
    else this.runtime.notify(...queues);
  }

  workerLedger(worker: string, scope: string) {
    return this.db.prepare("SELECT record FROM worker_ledgers WHERE worker = ? AND scope = ?")
      .get(worker, scope)?.record as string | undefined;
  }
  delegatedTask(id: string) {
    return this.one<DelegatedTask>("SELECT record FROM delegated_tasks WHERE id=?", id);
  }
  delegatedTasks(sessionId?: string) {
    return sessionId === undefined
      ? this.all<DelegatedTask>("SELECT record FROM delegated_tasks ORDER BY updated_at DESC, seq DESC")
      : this.all<DelegatedTask>(`SELECT record FROM delegated_tasks WHERE session_id=?
          AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at DESC, seq DESC`, sessionId);
  }
  pendingDelegates() {
    return this.all<DelegatedTask>(`SELECT record FROM delegated_tasks WHERE status IN ('queued','running') ORDER BY updated_at, seq`);
  }
  delegatedRuns(id: string) {
    return this.all<DelegatedRun>("SELECT record FROM delegated_runs WHERE task_id=? ORDER BY seq DESC LIMIT 12", id).reverse();
  }
  saveDelegate(task: DelegatedTask, run?: DelegatedRun) {
    this.db.prepare("INSERT INTO delegated_tasks(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record")
      .run(JSON.stringify(task));
    if (run) this.db.prepare("INSERT INTO delegated_runs(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record")
      .run(JSON.stringify(run));
    this.changed("delegates");
  }
  removeDelegate(id: string) {
    this.db.prepare("DELETE FROM delegated_tasks WHERE id=?").run(id);
  }
  saveWorkerLedger(worker: string, scope: string, value: object) {
    this.db.prepare(`INSERT INTO worker_ledgers(worker, scope, record) VALUES (?, ?, ?)
      ON CONFLICT(worker, scope) DO UPDATE SET record = excluded.record`).run(worker, scope, JSON.stringify(value));
  }

  hasFeedRoot(scope: string) {
    return !!this.db.prepare("SELECT 1 FROM feed_roots WHERE scope = ?").get(scope);
  }
  importFeedPosts(scope: string, posts: readonly FeedPost[]) {
    this.transaction(() => {
      const created = this.db.prepare("INSERT INTO feed_roots(scope) VALUES (?) ON CONFLICT DO NOTHING").run(scope);
      if (!created.changes) return;
      const insert = this.db.prepare("INSERT INTO feed_posts(scope, record) VALUES (?, ?)");
      for (const post of posts) insert.run(scope, JSON.stringify(post));
    });
  }
  insertFeedPost(scope: string, post: FeedPost) {
    this.db.prepare("INSERT INTO feed_posts(scope, record) VALUES (?, ?)").run(scope, JSON.stringify(post));
  }
  getFeedPost(scope: string, id: string) {
    return this.one<FeedPost>("SELECT record FROM feed_posts WHERE scope = ? AND id = ?", scope, id);
  }
  listFeedPosts(scope: string, boardId?: string) {
    return boardId
      ? this.all<FeedPost>(`SELECT record FROM feed_posts WHERE scope = ? AND board_id = ?
          ORDER BY created_at DESC, seq DESC`, scope, boardId)
      : this.all<FeedPost>(`SELECT record FROM feed_posts WHERE scope = ? ORDER BY created_at DESC, seq DESC`, scope);
  }
  recentFeedTitles(scope: string, boardId: string, since: number, limit: number, otherBoards = false) {
    return this.db.prepare(`SELECT created_at, record ->> 'title' AS title FROM feed_posts
      WHERE scope = ? AND board_id ${otherBoards ? "<>" : "="} ? AND created_at >= ?
      ORDER BY created_at DESC, seq DESC LIMIT ?`).all(scope, boardId, since, limit)
      .map(row => ({ createdAt: Number(row.created_at), title: String(row.title) }));
  }
  feedPostsById(scope: string, ids: readonly string[]) {
    return this.all<FeedPost>(`SELECT record FROM feed_posts WHERE scope = ? AND id IN
      (SELECT value FROM json_each(?)) ORDER BY seq`, scope, JSON.stringify(ids));
  }
  countFeedPosts(scope: string, boardId?: string, since = 0) {
    const row = boardId === undefined
      ? this.db.prepare("SELECT count(*) AS n FROM feed_posts WHERE scope = ?").get(scope)
      : this.db.prepare("SELECT count(*) AS n FROM feed_posts WHERE scope = ? AND board_id = ? AND created_at >= ?")
        .get(scope, boardId, since);
    return Number(row!.n);
  }
  citedFeedUrls(scope: string, urls: readonly string[]) {
    return this.db.prepare(`SELECT DISTINCT url FROM feed_sources WHERE scope = ? AND url IN
      (SELECT value FROM json_each(?))`).all(scope, JSON.stringify(urls)).map(row => String(row.url));
  }
  deleteFeedPost(scope: string, id: string) {
    return this.db.prepare("DELETE FROM feed_posts WHERE scope = ? AND id = ?").run(scope, id).changes > 0;
  }
  deleteBoardPosts(scope: string, boardId: string) {
    this.db.prepare("DELETE FROM feed_posts WHERE scope = ? AND board_id = ?").run(scope, boardId);
  }

  private deadline(sql: string, ...args: SQLInputValue[]) {
    return Number(this.db.prepare(sql).get(...args)?.deadline ?? Infinity);
  }

  nextCronAt(maxAttempts: number) {
    return this.deadline(`SELECT due_at AS deadline FROM cron_tasks WHERE due_at IS NOT NULL
      AND attempts < ? ORDER BY due_at LIMIT 1`, maxAttempts);
  }
  nextHookAt() {
    return this.deadline(`SELECT next_at AS deadline FROM hooks WHERE enabled = 1 AND NOT EXISTS
      (SELECT 1 FROM hook_runs WHERE hook_id = hooks.id AND status = 'pending') ORDER BY next_at LIMIT 1`);
  }
  nextRunAt() {
    return this.deadline(`SELECT coalesce(next_attempt_at, 0) AS deadline FROM hook_runs
      WHERE status = 'pending' ORDER BY deadline LIMIT 1`);
  }
  nextReviewAt(busy: (id: string) => boolean) {
    for (const row of this.db.prepare(`SELECT session_id, due_at FROM reviews
        WHERE due_at IS NOT NULL ORDER BY due_at`).iterate()) {
      if (!busy(String(row.session_id))) return Number(row.due_at);
    }
    return Infinity;
  }
  nextDeliveryAt(channel: string, busy: (id: string) => boolean) {
    const rows = this.db.prepare(`SELECT m.session_id, coalesce(d.next_attempt_at, 0) AS deadline
      FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.channel = ? AND d.delivered_at IS NULL AND d.failed_at IS NULL ORDER BY deadline`).iterate(channel);
    for (const row of rows) {
      if (!row.session_id || !busy(String(row.session_id))) return Number(row.deadline);
    }
    return Infinity;
  }

  private one<T>(sql: string, ...args: SQLInputValue[]) {
    const row = this.db.prepare(sql).get(...args);
    return row && decode<T>(row);
  }

  private all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args).map(decode<T>);
  }

  // Full state is for diagnostics/tests only; queue ticks never load archives.
  get snapshot() {
    return {
      hooks: this.listHooks(), runs: this.all<HookRun>("SELECT record FROM hook_runs ORDER BY seq"),
      cronTasks: this.listCron(), reviews: this.all<PendingReview>("SELECT record FROM reviews ORDER BY seq"),
      lastReviewSlot: this.lastReviewSlot,
      messages: this.all<MessageEvent>("SELECT record FROM messages ORDER BY seq"),
      deliveries: this.all<MessageDelivery>("SELECT record FROM deliveries ORDER BY seq"),
    };
  }

  listHooks() { return this.all<HookDefinition>("SELECT record FROM hooks ORDER BY seq"); }
  getHook(id: string) { return this.one<HookDefinition>("SELECT record FROM hooks WHERE id = ?", id); }
  saveHook(hook: HookDefinition) {
    this.db.prepare("INSERT INTO hooks(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record").run(JSON.stringify(hook));
    this.changed("detectors");
  }
  deleteHook(id: string) {
    this.db.prepare("DELETE FROM hooks WHERE id = ?").run(id);
    this.changed("detectors", "runs");
  }
  dueHook(now: number) {
    return this.one<HookDefinition>(`SELECT record FROM hooks WHERE enabled = 1 AND next_at <= ? AND NOT EXISTS
      (SELECT 1 FROM hook_runs WHERE hook_id = hooks.id AND status = 'pending') ORDER BY next_at, seq LIMIT 1`, now);
  }
  hookRuns(id: string) {
    return this.all<HookRun>("SELECT record FROM hook_runs WHERE hook_id = ? ORDER BY seq DESC LIMIT 30", id);
  }
  cancelRuns(id: string) {
    this.db.prepare(`UPDATE hook_runs SET record=json_set(record, '$.status', 'cancelled')
      WHERE hook_id = ? AND status = 'pending'`).run(id);
    this.changed("runs", "detectors");
  }
  pruneRuns(id: string, keep: number) {
    this.db.prepare(`DELETE FROM hook_runs WHERE seq IN (SELECT seq FROM hook_runs
      WHERE hook_id = ? AND status <> 'pending' ORDER BY seq DESC LIMIT -1 OFFSET ?)`).run(id, keep);
  }
  dueRun(now: number) {
    return this.one<HookRun>(`SELECT record FROM hook_runs WHERE status = 'pending' AND coalesce(next_attempt_at, 0) <= ?
      ORDER BY seq LIMIT 1`, now);
  }
  saveRun(run: HookRun) {
    this.db.prepare("INSERT INTO hook_runs(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record").run(JSON.stringify(run));
    this.changed("runs", "detectors");
  }

  listCron() { return this.all<CronTask>("SELECT record FROM cron_tasks ORDER BY at, seq"); }
  getCron(id: string) { return this.one<CronTask>("SELECT record FROM cron_tasks WHERE id = ?", id); }
  activeCronCount() {
    return Number(this.db.prepare("SELECT count(*) AS n FROM cron_tasks WHERE due_at IS NOT NULL OR status='running'").get()!.n);
  }
  saveCron(task: CronTask) {
    this.db.prepare("INSERT INTO cron_tasks(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record").run(JSON.stringify(task));
    this.changed("cron");
  }
  deleteCron(id: string) {
    this.db.prepare("DELETE FROM cron_tasks WHERE id = ?").run(id);
    this.changed("cron");
  }
  cronRuns(id: string) {
    return this.all<CronRun>("SELECT record FROM cron_runs WHERE task_id = ? ORDER BY seq DESC LIMIT 30", id);
  }

  // Claim, retry, cancellation and completion all update the same occurrence.
  // The caller's transaction also covers any outbox write and schedule advance.
  saveCronProgress(task: CronTask, now: number) {
    const { runId, id, at, status, attempts, nextAttemptAt, result, error } = task;
    if (runId) {
      const run: CronRun = { id: runId, taskId: id, at, status, attempts, nextAttemptAt, result, error };
      this.db.prepare(`INSERT INTO cron_runs(record) VALUES (?) ON CONFLICT(id) DO UPDATE SET record=excluded.record`)
        .run(JSON.stringify(run));
    }
    if (task.repeat && (status === "reported" || (status === "failed" && nextAttemptAt === undefined))) {
      const next = cronSlot(task.firstAt!, task.repeat, task.timeZone!, Math.max(now, at), "next");
      this.saveCron({ ...task, at: next, status: "pending", attempts: 0, runId: undefined, result: undefined, error: undefined });
    } else this.saveCron(task);
  }
  recoverCron(maxAttempts: number, now: number) {
    // Only the scheduler owner recovers work, never a second reader opening the DB.
    this.transaction(() => {
      for (const task of this.all<CronTask>(`SELECT record FROM cron_tasks WHERE status='running'
          OR (due_at IS NOT NULL AND attempts >= ?)`, maxAttempts)) {
        task.status = task.attempts >= maxAttempts ? "failed" : "pending";
        delete task.nextAttemptAt;
        if (task.status === "failed") task.error = "The worker stopped before completing its final attempt.";
        task.runId ??= task.id;
        this.saveCronProgress(task, now);
      }
    });
  }
  claimCron(now: number, maxAttempts: number) {
    return this.transaction(() => {
      const task = this.one<CronTask>(`SELECT record FROM cron_tasks WHERE due_at <= ? AND attempts < ?
        ORDER BY at, seq LIMIT 1`, now, maxAttempts);
      if (!task) return;
      if (task.repeat && !task.runId) {
        task.at = cronSlot(task.firstAt!, task.repeat, task.timeZone!, now, "due");
        task.runId = randomUUID();
        this.db.prepare(`DELETE FROM cron_runs WHERE seq IN (SELECT seq FROM cron_runs
          WHERE task_id = ? ORDER BY seq DESC LIMIT -1 OFFSET 79)`).run(task.id);
      }
      task.runId ??= task.id;
      task.status = "running";
      task.attempts++;
      delete task.nextAttemptAt;
      delete task.error;
      this.saveCronProgress(task, now);
      return task;
    });
  }

  get reviewCount() { return Number(this.db.prepare("SELECT count(*) AS n FROM reviews").get()!.n); }
  getReview(id: string) { return this.one<PendingReview>("SELECT record FROM reviews WHERE session_id = ?", id); }
  dueReview(now: number, busy: (id: string) => boolean) {
    for (const row of this.db.prepare("SELECT record, session_id FROM reviews WHERE due_at <= ? ORDER BY due_at, seq").iterate(now)) {
      if (!busy(String(row.session_id))) return decode<PendingReview>(row);
    }
  }
  saveReview(review: PendingReview) {
    this.db.prepare("INSERT INTO reviews(record) VALUES (?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record").run(JSON.stringify(review));
    this.changed("reviews");
  }
  deleteReview(id: string) {
    this.db.prepare("DELETE FROM reviews WHERE session_id = ?").run(id);
    this.changed("reviews");
  }
  clearReviews() {
    this.db.exec("DELETE FROM reviews");
    this.changed("reviews");
  }
  get lastReviewSlot() {
    return this.db.prepare("SELECT last_review_slot FROM schedule").get()?.last_review_slot as string | undefined;
  }
  claimReviewSlot(slot: string) {
    return this.db.prepare(`INSERT INTO schedule VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_review_slot=excluded.last_review_slot
      WHERE last_review_slot < excluded.last_review_slot`).run(slot).changes === 1;
  }

  messagesSince(since: number) {
    return this.all<MessageEvent>("SELECT record FROM messages WHERE created_at >= ? ORDER BY seq", since);
  }
  recentHookTitles(hookId: string, since: number, limit: number) {
    // Include queued reports while chat is busy, but let a later trigger revisit a failed delivery.
    return this.db.prepare(`SELECT m.record ->> 'title' AS title FROM messages m JOIN deliveries d ON d.message_id = m.id
      WHERE m.created_at >= ? AND m.record ->> '$.source.kind' = 'hook' AND m.record ->> '$.source.id' = ?
        AND d.channel = ? AND d.failed_at IS NULL
      ORDER BY m.created_at DESC, m.seq DESC LIMIT ?`).all(since, hookId, YOURS_CHAT_CHANNEL, limit)
      .map(row => String(row.title));
  }
  enqueueMessage(message: MessageEvent, channels = [YOURS_CHAT_CHANNEL]) {
    const insert = () => {
      this.db.prepare("INSERT INTO messages(record) VALUES (?) ON CONFLICT(id) DO NOTHING").run(JSON.stringify(message));
      const queue = this.db.prepare("INSERT INTO deliveries(record) VALUES (?) ON CONFLICT(message_id, channel) DO NOTHING");
      for (const channel of channels) {
        const { changes } = queue.run(JSON.stringify({ messageId: message.id, channel }));
        if (changes && channel === YOURS_CHAT_CHANNEL) this.changed("delivery");
      }
    };
    // Join the producer's transaction when it also advances a task or a review.
    if (this.db.isTransaction) insert();
    else this.transaction(insert);
  }
  dueMessage(channel: string, now: number, busy: (id: string) => boolean) {
    const rows = this.db.prepare(`SELECT m.session_id, m.record FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.channel = ? AND d.delivered_at IS NULL AND d.failed_at IS NULL AND coalesce(d.next_attempt_at, 0) <= ?
      ORDER BY d.seq`).iterate(channel, now);
    for (const row of rows) {
      if (!row.session_id || !busy(String(row.session_id))) return decode<MessageEvent>(row);
    }
  }
  updateDelivery(id: string, channel: string, mutate: (row: MessageDelivery) => void) {
    const update = () => {
      const item = this.one<MessageDelivery>("SELECT record FROM deliveries WHERE message_id = ? AND channel = ?", id, channel);
      if (!item) return;
      mutate(item);
      this.db.prepare("UPDATE deliveries SET record = ? WHERE message_id = ? AND channel = ?").run(JSON.stringify(item), id, channel);
      if (channel === YOURS_CHAT_CHANNEL) this.changed("delivery");
    };
    if (this.db.isTransaction) update();
    else this.transaction(update);
  }
  listInbox(offset = 0, limit = 50) {
    const counts = this.db.prepare(`SELECT count(*) AS total, count(*) - count(read_at) AS unread
      FROM deliveries d WHERE channel = ? AND ${visibleDelivery}`).get(YOURS_CHAT_CHANNEL)!;
    const messages = this.db.prepare(`SELECT m.record, d.read_at FROM messages m JOIN deliveries d ON d.message_id = m.id
      WHERE d.channel = ? AND ${visibleDelivery} ORDER BY m.seq DESC LIMIT ? OFFSET ?`)
      .all(YOURS_CHAT_CHANNEL, limit, offset).map(row => ({ ...decode<MessageEvent>(row), read: row.read_at !== null }));
    return { total: Number(counts.total), unread: Number(counts.unread), messages };
  }
  getMessage(id: string) {
    return this.one<MessageEvent>(`SELECT m.record FROM messages m JOIN deliveries d ON d.message_id = m.id
      WHERE m.id = ? AND d.channel = ? AND ${visibleDelivery}`, id, YOURS_CHAT_CHANNEL);
  }
  readMessage(id: string, now: number) {
    return this.db.prepare(`UPDATE deliveries AS d SET record=json_set(record, '$.readAt', coalesce(read_at, ?))
      WHERE message_id = ? AND channel = ? AND ${visibleDelivery}`).run(now, id, YOURS_CHAT_CHANNEL).changes === 1;
  }
}

// Importing chat tools must not migrate the user's data in tests or CLI scripts.
export const backgroundStore = new BackgroundStore(process.env.NODE_TEST_CONTEXT ? ":memory:" : path.join(DATA_DIR, "background.sqlite"));
