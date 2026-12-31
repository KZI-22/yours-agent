import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CronTask, HookDefinition, HookRun, MessageDelivery, MessageEvent, PendingReview } from "./store.js";

export const YOURS_CHAT_CHANNEL = "yours-chat";

// One record per entity. Generated columns keep indexed queue fields in sync
// with the typed record, including optional fields cleared on retry. seq is
// insertion order, independent of wall-clock changes and subsequent updates.
const schema = `
  CREATE TABLE hooks (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
    id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
    enabled INTEGER AS (record ->> 'enabled') NOT NULL CHECK (enabled IN (0, 1)),
    next_at INTEGER AS (record ->> 'nextAt') NOT NULL
  ) STRICT;
  CREATE INDEX hooks_due ON hooks(next_at) WHERE enabled = 1;

  CREATE TABLE hook_runs (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
    id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
    hook_id TEXT AS (record ->> 'hookId') NOT NULL REFERENCES hooks(id) ON DELETE CASCADE,
    status TEXT AS (record ->> 'status') NOT NULL CHECK (status IN ('no_change','duplicate','pending','quiet','reported','failed','cancelled')),
    attempts INTEGER AS (record ->> 'attempts') NOT NULL CHECK (attempts >= 0),
    next_attempt_at INTEGER AS (record ->> 'nextAttemptAt')
  ) STRICT;
  CREATE INDEX hook_history ON hook_runs(hook_id, seq);
  CREATE INDEX runs_due ON hook_runs(coalesce(next_attempt_at, 0)) WHERE status = 'pending';

  CREATE TABLE cron_tasks (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
    id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
    session_id TEXT AS (record ->> 'sessionId') NOT NULL,
    at INTEGER AS (record ->> 'at') NOT NULL,
    status TEXT AS (record ->> 'status') NOT NULL CHECK (status IN ('pending','running','reported','failed','cancelled')),
    attempts INTEGER AS (record ->> 'attempts') NOT NULL CHECK (attempts >= 0),
    next_attempt_at INTEGER AS (record ->> 'nextAttemptAt'),
    due_at INTEGER AS (CASE status WHEN 'pending' THEN at WHEN 'failed' THEN next_attempt_at END)
  ) STRICT;
  CREATE INDEX cron_due ON cron_tasks(due_at) WHERE due_at IS NOT NULL;

  CREATE TABLE reviews (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL CHECK (json_type(record,'$.turns') IS 'array'),
    session_id TEXT AS (record ->> 'sessionId') NOT NULL UNIQUE,
    due_at INTEGER AS (record ->> 'dueAt')
  ) STRICT;
  CREATE INDEX reviews_due ON reviews(due_at) WHERE due_at IS NOT NULL;
  CREATE TABLE schedule (id INTEGER PRIMARY KEY CHECK (id = 1), last_review_slot TEXT NOT NULL) STRICT;

  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
    id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
    session_id TEXT AS (record ->> 'sessionId'),
    created_at INTEGER AS (record ->> 'createdAt') NOT NULL
  ) STRICT;
  CREATE INDEX messages_recent ON messages(created_at);
  CREATE TABLE deliveries (
    seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
    message_id TEXT AS (record ->> 'messageId') NOT NULL REFERENCES messages(id),
    channel TEXT AS (record ->> 'channel') NOT NULL,
    attempts INTEGER AS (coalesce(record ->> 'attempts', 0)) CHECK (attempts >= 0),
    next_attempt_at INTEGER AS (record ->> 'nextAttemptAt'),
    delivered_at INTEGER AS (record ->> 'deliveredAt'),
    failed_at INTEGER AS (record ->> 'failedAt'),
    read_at INTEGER AS (record ->> 'readAt'),
    status TEXT AS (CASE WHEN delivered_at IS NOT NULL THEN 'delivered' WHEN failed_at IS NOT NULL THEN 'failed'
      WHEN next_attempt_at IS NOT NULL THEN 'retry' ELSE 'pending' END),
    UNIQUE (message_id, channel)
  ) STRICT;
  CREATE INDEX deliveries_due ON deliveries(channel, coalesce(next_attempt_at, 0))
    WHERE delivered_at IS NULL AND failed_at IS NULL;
  CREATE INDEX inbox ON deliveries(channel, read_at) WHERE delivered_at IS NOT NULL;
`;

interface LegacyState {
  version: number;
  hooks: (HookDefinition & { sources?: string[]; trialRequested?: boolean; approvalRequested?: boolean })[];
  runs: HookRun[];
  cronTasks?: CronTask[];
  reviews?: PendingReview[];
  lastReviewSlot?: string;
  messages: MessageEvent[];
  deliveries: MessageDelivery[];
}

function importLegacy(db: DatabaseSync, file: string) {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const saved: LegacyState = JSON.parse(text);
  if (![1, 2, 3].includes(saved.version) || ![saved.hooks, saved.runs, saved.messages, saved.deliveries].every(Array.isArray) ||
      (saved.cronTasks !== undefined && !Array.isArray(saved.cronTasks)) ||
      (saved.reviews !== undefined && !Array.isArray(saved.reviews)) ||
      (saved.lastReviewSlot !== undefined && typeof saved.lastReviewSlot !== "string")) {
    throw new Error("Unsupported background store format");
  }
  for (const hook of saved.hooks) {
    delete hook.trialRequested;
    delete hook.approvalRequested;
    if (hook.test?.revision !== hook.revision) delete hook.test;
    if (saved.version === 1) {
      // Consent to run an isolated detector is not consent to run it on the host.
      if (hook.sources?.length) hook.legacySources = hook.sources;
      delete hook.sources;
      delete hook.generation;
      delete hook.test;
      hook.revision = randomUUID();
      hook.enabled = false;
      hook.nextAt = 0;
    }
  }
  if (saved.version === 1) for (const run of saved.runs) {
    if (run.status === "pending") run.status = "cancelled";
    run.attempts ??= 0;
  }
  // Never replace an acknowledgement with pending work for the same channel.
  const deliveries = new Map<string, MessageDelivery>();
  for (const row of saved.deliveries) {
    const key = JSON.stringify([row.messageId, row.channel]);
    const previous = deliveries.get(key);
    if (!previous || row.deliveredAt !== undefined || (previous.deliveredAt === undefined && row.failedAt !== undefined)) {
      if (previous?.readAt !== undefined) row.readAt ??= previous.readAt;
      deliveries.set(key, row);
    }
  }
  for (const [table, rows] of Object.entries({ hooks: saved.hooks, hook_runs: saved.runs, cron_tasks: saved.cronTasks ?? [],
    reviews: saved.reviews ?? [], messages: saved.messages, deliveries: [...deliveries.values()] })) {
    const insert = db.prepare(`INSERT INTO ${table}(record) VALUES (?)`);
    for (const row of rows) insert.run(JSON.stringify(row));
  }
  if (saved.lastReviewSlot !== undefined) db.prepare("INSERT INTO schedule VALUES (1, ?)").run(saved.lastReviewSlot);
}

/** Synchronous only. No model, script or network work under the writer lock. */
export function transaction<T>(db: DatabaseSync, apply: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = apply();
    if (result instanceof Promise) throw new Error("Background transactions must be synchronous");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(file: string) {
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // SQLite derives sidecar permissions from the database on creation.
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    transaction(db, () => {
      const version = db.prepare("PRAGMA user_version").get()!.user_version;
      if (version === 5) return;
      if (typeof version !== "number" || version < 0 || version > 4) throw new Error(`Unsupported background database version: ${version}`);
      if (version === 0) {
        db.exec(schema);
        if (file !== ":memory:") importLegacy(db, path.join(path.dirname(file), `${path.parse(file).name}.json`));
      }
      // Each worker imports its own legacy progress on first use, after it
      // knows the configured content root and can validate its cursor format.
      if (version < 2) db.exec(`
        CREATE TABLE worker_ledgers (
          worker TEXT NOT NULL, scope TEXT NOT NULL,
          record TEXT NOT NULL CHECK (json_type(record) = 'object'),
          last_run_at INTEGER AS (record ->> 'lastRunAt'),
          last_error TEXT AS (record ->> 'lastError'),
          next_slot INTEGER AS (record ->> 'nextSlot'),
          PRIMARY KEY (worker, scope)
        ) STRICT;
      `);
      if (version < 3) db.exec(`
        CREATE TABLE cron_runs (
          seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
          id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
          task_id TEXT AS (record ->> 'taskId') NOT NULL REFERENCES cron_tasks(id) ON DELETE CASCADE,
          at INTEGER AS (record ->> 'at') NOT NULL,
          status TEXT AS (record ->> 'status') NOT NULL CHECK (status IN ('pending','running','reported','failed','cancelled')),
          attempts INTEGER AS (record ->> 'attempts') NOT NULL CHECK (attempts >= 0)
        ) STRICT;
        CREATE INDEX cron_history ON cron_runs(task_id, seq);
      `);
      // Each feed root is marked imported even when its last post is deleted.
      if (version < 4) db.exec(`
        CREATE TABLE feed_roots (scope TEXT PRIMARY KEY) STRICT;
        CREATE TABLE feed_posts (
          seq INTEGER PRIMARY KEY, scope TEXT NOT NULL REFERENCES feed_roots(scope),
          record TEXT NOT NULL,
          id TEXT AS (record ->> 'id') NOT NULL,
          board_id TEXT AS (record ->> 'boardId') NOT NULL,
          created_at INTEGER AS (record ->> 'createdAt') NOT NULL,
          UNIQUE (scope, id)
        ) STRICT;
        CREATE INDEX feed_by_board ON feed_posts(scope, board_id, created_at DESC, seq DESC);
        CREATE INDEX feed_recent ON feed_posts(scope, created_at DESC, seq DESC);
        CREATE TABLE feed_sources (
          post_seq INTEGER NOT NULL REFERENCES feed_posts(seq) ON DELETE CASCADE,
          scope TEXT NOT NULL, url TEXT NOT NULL
        ) STRICT;
        CREATE INDEX feed_by_url ON feed_sources(scope, url);
        CREATE INDEX feed_by_post ON feed_sources(post_seq);
        CREATE TRIGGER index_feed_sources AFTER INSERT ON feed_posts BEGIN
          INSERT INTO feed_sources(post_seq, scope, url)
          SELECT NEW.seq, NEW.scope, value ->> 'url' FROM json_each(NEW.record, '$.sources');
        END;
      `);
      db.exec(`
        CREATE TABLE delegated_tasks (
          seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
          id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
          session_id TEXT AS (record ->> 'sessionId') NOT NULL,
          status TEXT AS (record ->> 'status') NOT NULL CHECK (status IN
            ('queued','running','waiting_input','waiting_confirm','waiting_takeover','completed','failed','cancelled')),
          updated_at INTEGER AS (record ->> 'updatedAt') NOT NULL
        ) STRICT;
        CREATE INDEX delegated_session ON delegated_tasks(session_id, updated_at);
        CREATE INDEX delegated_queue ON delegated_tasks(status, updated_at);
        CREATE TABLE delegated_runs (
          seq INTEGER PRIMARY KEY, record TEXT NOT NULL,
          id TEXT AS (record ->> 'id') NOT NULL UNIQUE,
          task_id TEXT AS (record ->> 'taskId') NOT NULL REFERENCES delegated_tasks(id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX delegated_history ON delegated_runs(task_id, seq);
        PRAGMA user_version=5;
      `);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
