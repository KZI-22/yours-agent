import { randomUUID } from "node:crypto";
import type { StopConsumer } from "./runtime.js";
import { backgroundStore, BackgroundStore, type CronTask } from "./store.js";
import type { CronWorkerResult } from "./cron-worker.js";
import { cronSchedule, type CronRepeat } from "./cron-schedule.js";

const MAX_TASKS = 100;
const MAX_ATTEMPTS = 3;
const RETRY_MS = 30_000;
const MAX_TASK_CHARS = 16_000;

function errorMessage(error: unknown) { return (error instanceof Error ? error.message : String(error)).slice(0, 2000); }
function publicTask(task: CronTask) {
  const { sessionId: _sessionId, ...rest } = task;
  return rest;
}

export interface CronInput { at: string; task: string; title?: string; repeat?: CronRepeat; timeZone?: string }
type Worker = (task: CronTask, signal: AbortSignal) => Promise<CronWorkerResult>;

export class CronService {
  private stopConsumer?: StopConsumer;
  private controller?: AbortController;
  private controllerTaskId?: string;
  constructor(readonly store: BackgroundStore, private readonly now = Date.now) {}

  list() { return this.store.listCron().map(publicTask); }
  runs(id: string) {
    this.view(id);
    return this.store.cronRuns(id);
  }
  view(id: string) {
    const task = this.store.getCron(id);
    if (!task) throw new Error("Cron task not found.");
    return publicTask(task);
  }
  add(input: CronInput, sessionId: string) {
    if (this.store.activeCronCount() >= MAX_TASKS) {
      throw new Error("Too many scheduled tasks.");
    }
    const schedule = cronSchedule(input.at, input.repeat, input.timeZone);
    if (!Number.isFinite(schedule.at) || schedule.at <= this.now() + 5_000) throw new Error("at must be at least 5 seconds in the future.");
    const task = input.task?.trim();
    if (!task || task.length > MAX_TASK_CHARS || task.includes("\0")) throw new Error(`task must be 1-${MAX_TASK_CHARS} characters.`);
    const title = input.title?.trim();
    if (title !== undefined && (!title || title.length > 140 || title.includes("\0"))) throw new Error("title must be 1-140 characters when provided.");
    const row: CronTask = { id: randomUUID(), sessionId, task, ...schedule, createdAt: this.now(), status: "pending", attempts: 0, ...(title ? { title } : {}) };
    this.store.saveCron(row);
    return publicTask(row);
  }
  update(id: string, input: Partial<CronInput>) {
    const current = this.store.getCron(id);
    if (!current) throw new Error("Cron task not found.");
    if (current.status === "running" || current.status === "reported") throw new Error("A running or completed task cannot be edited.");
    const taskInput = input.task ?? current.task;
    const titleInput = input.title === undefined ? current.title : input.title;
    if (typeof taskInput !== "string") throw new Error("task must be a string.");
    const task = taskInput.trim();
    if (!task || task.length > MAX_TASK_CHARS || task.includes("\0")) throw new Error(`task must be 1-${MAX_TASK_CHARS} characters.`);
    const title = typeof titleInput === "string" ? titleInput.trim() || undefined : titleInput;
    if (title !== undefined && (title.length > 140 || title.includes("\0"))) throw new Error("title must be at most 140 characters when provided.");
    if (input.at === undefined) {
      if (input.repeat !== undefined || input.timeZone !== undefined) throw new Error("Provide at when changing a schedule.");
      this.store.saveCron({ ...current, task, title });
    } else {
      const schedule = cronSchedule(input.at, input.repeat ?? current.repeat, input.timeZone ?? current.timeZone);
      if (!Number.isFinite(schedule.at) || schedule.at <= this.now() + 5_000) throw new Error("at must be at least 5 seconds in the future.");
      this.store.transaction(() => {
        if (current.nextAttemptAt !== undefined) this.store.saveCronProgress({ ...current, status: "cancelled", nextAttemptAt: undefined }, this.now());
        this.store.saveCron({ ...current, ...schedule, task, title, status: "pending", attempts: 0,
          runId: undefined, nextAttemptAt: undefined, error: undefined, result: undefined });
      });
    }
    return this.view(id);
  }

  remove(id: string) {
    const task = this.store.getCron(id);
    if (!task) throw new Error("Cron task not found.");
    if (task.status === "running") throw new Error("A running task cannot be deleted.");
    this.store.deleteCron(id);
    return { removed: true, id };
  }

  cancel(id: string) {
    const task = this.store.getCron(id);
    if (!task) throw new Error("Cron task not found.");
    if (task.status === "reported" || task.status === "cancelled" ||
        (task.status === "failed" && task.nextAttemptAt === undefined)) return publicTask(task);
    this.store.transaction(() => this.store.saveCronProgress({ ...task, status: "cancelled", nextAttemptAt: undefined }, this.now()));
    if (this.controllerTaskId === id) this.controller?.abort();
    return this.view(id);
  }

  start(worker: Worker) {
    if (this.stopConsumer) return;
    this.store.recoverCron(MAX_ATTEMPTS, this.now());
    this.stopConsumer = this.store.runtime.consume("cron", {
      run: () => this.workOnce(worker), now: this.now, next: () => this.store.nextCronAt(MAX_ATTEMPTS),
    });
  }
  async stop() {
    const stopped = this.stopConsumer?.();
    this.controller?.abort();
    await stopped;
    this.stopConsumer = undefined;
  }
  private async workOnce(worker: Worker) {
    const task = this.store.claimCron(this.now(), MAX_ATTEMPTS);
    if (!task) return;
    const controller = new AbortController();
    this.controller = controller;
    this.controllerTaskId = task.id;
    let result: CronWorkerResult | undefined;
    let failure: string | undefined;
    try { result = await worker(task, controller.signal); }
    catch (error) { failure = errorMessage(error); }
    finally {
      this.controller = undefined;
      this.controllerTaskId = undefined;
    }
    this.store.transaction(() => {
      const row = this.store.getCron(task.id);
      if (!row || row.status !== "running" || row.runId !== task.runId || row.attempts !== task.attempts) return;
      if (result?.outcome === "report") {
        row.status = "reported";
        row.result = { title: result.title, body: result.body };
        this.store.enqueueMessage({
          id: `cron:${row.runId}`, createdAt: this.now(), sessionId: row.sessionId,
          source: { kind: "cron", id: row.id, runId: row.runId!, title: row.title ?? "Scheduled task" },
          title: result.title, body: result.body,
        });
      } else if (!failure) {
        row.status = "failed";
        row.error = "The cron worker did not return a report.";
      } else if (row.attempts >= MAX_ATTEMPTS) {
        row.status = "failed";
        row.error = failure;
      } else {
        row.status = "failed";
        row.nextAttemptAt = this.now() + RETRY_MS * row.attempts;
        row.error = failure;
      }
      this.store.saveCronProgress(row, this.now());
    });
  }
}

export const cron = new CronService(backgroundStore);
