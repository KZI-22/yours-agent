import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Runtime } from "../runtime.js";
import { wrapUntrusted } from "../tool-harness.js";
import { YOURS_CHAT_CHANNEL, type BackgroundStore, type MessageEvent } from "./store.js";
import type { StopConsumer } from "./runtime.js";

export interface WorkerReply {
  type: "question" | "confirmation" | "takeover" | "completed" | "failed";
  body: string;
  checkpoint?: string;
}
const outcomes = { question: "waiting_input", confirmation: "waiting_confirm", takeover: "waiting_takeover",
  completed: "completed", failed: "failed" } as const;
type Status = typeof outcomes[keyof typeof outcomes] | "queued" | "running" | "cancelled";
export interface DelegatedTask {
  id: string; sessionId: string; agent: string; title: string; goal: string; status: Status;
  runId: string; createdAt: number; updatedAt: number; activity?: string; targetId?: string;
}
export interface DelegatedRun {
  id: string; taskId: string; prompt: string; automatic: boolean; createdAt: number;
  startedAt?: number; endedAt?: number; reply?: WorkerReply;
}
export interface Assignment {
  task: DelegatedTask; runs: DelegatedRun[]; signal: AbortSignal;
  progress: (activity: string, targetId?: string) => void;
}
export interface WorkerDefinition {
  name: string; description: string; enabled: boolean;
  blockedBy?: () => "user_control" | "busy" | undefined;
  execute: (runtime: Runtime, assignment: Assignment) => Promise<WorkerReply>;
}

export class Delegation {
  private registry = new Map<string, WorkerDefinition>();
  private current?: { id: string; controller: AbortController };
  private stopConsumer?: StopConsumer;

  constructor(readonly store: BackgroundStore, workers: WorkerDefinition[]) {
    for (const worker of workers) {
      if (!worker.enabled) continue;
      if (this.registry.has(worker.name)) throw new Error(`Duplicate worker: ${worker.name}`);
      this.registry.set(worker.name, worker);
    }
  }

  // Control belongs to a live browser connection, not the persisted task.
  private blockedBy(task: DelegatedTask) {
    return task.status === "queued" ? this.registry.get(task.agent)?.blockedBy?.() : undefined;
  }

  taskView(task: DelegatedTask) {
    const { id, sessionId, agent, title, status, activity, updatedAt, runId } = task;
    return { kind: "delegate" as const, id, sessionId, agent, title, status, activity, updatedAt, runId,
      blockedBy: this.blockedBy(task) };
  }

  tools(sessionId?: string, event?: MessageEvent) {
    if (!sessionId || !this.registry.size) return [];
    const workers = [...this.registry.values()].filter(w => !event || (event.worker?.allowReply &&
      event.worker.type === "question" && event.sessionId === sessionId && event.worker.agent === w.name));
    if (!workers.length) return [];
    const parameters = obj({
      action: oneOf(event ? ["reply"] : ["start", "reply", "cancel"]),
      agent: oneOf(workers.map(w => w.name), { description: workers.map(w => `${w.name}: ${w.description}`).join("\n") }),
      task_id: opt(str({ minLength: 1, description: event ? "The original task ID." : "Required for reply and cancel. Omit for start." })),
      prompt: opt(str({ minLength: 1, maxLength: 4000, description: event ? "Only the missing non-sensitive facts."
        : "Required for start (terse goal, constraints and expected output) and reply (requested input). Omit for cancel. No greetings, dialogue, credentials or unrelated private context." })),
    });
    const tool: AgentTool<typeof parameters> = {
      name: "delegate", label: "Delegate", parameters, executionMode: "sequential",
      description: event ? "Answer only the pending factual question for this exact task. Never grant authorization or change the goal."
        : "Use start to queue work, reply to resume a waiting task with the user's answer, or cancel to stop an active task on explicit user request. Send browser start or reply as a standalone tool call without prose. After a queued receipt, briefly acknowledge the request. The worker reports the outcome separately. Do not wait or poll.",
      execute: async (_call, { action, agent, task_id, prompt }, signal) => {
        signal?.throwIfAborted();
        if (!workers.some(w => w.name === agent)) throw new Error("Unknown worker.");
        if (event && action !== "reply") throw new Error("Only the original pending question can be answered.");
        const text = prompt?.trim() ?? "";
        if (action !== "cancel" && (!text || text.length > 4000)) throw new Error("A non-empty prompt of up to 4000 characters is required.");
        let task: DelegatedTask;
        if (action === "start") {
          if (task_id !== undefined) throw new Error("Omit task_id for start.");
          task = this.enqueue(sessionId, agent, text);
        } else if (action === "reply" || action === "cancel") {
          if (!task_id) throw new Error("A task_id is required for reply and cancel.");
          const previous = this.store.delegatedTask(task_id);
          if (!previous || previous.sessionId !== sessionId || previous.agent !== agent)
            throw new Error("Unknown task in this conversation.");
          if (event && (previous.id !== event.source.id || previous.runId !== event.source.runId || previous.status !== "waiting_input"))
            throw new Error("Only the original pending question can be answered.");
          if (action === "cancel" && prompt !== undefined) throw new Error("Omit prompt for cancel.");
          task = action === "cancel" ? this.cancel(previous.id) : this.enqueue(sessionId, agent, text, previous, event);
        } else throw new Error("Expected action start, reply or cancel.");
        const blockedBy = this.blockedBy(task);
        const details = {
          agent, task_id: task.id, status: task.status, blockedBy,
          ...(!event && agent === "browser" && task.status === "queued" && {
            completed: false,
            instruction: blockedBy === "user_control"
              ? "In one short sentence, explain that the user controls the browser and ask them to return control to Yours in the controlling panel when ready. The queued task will start automatically; no further message is needed. Do not claim progress or call more tools."
              : "Briefly acknowledge the request in one natural sentence about what you will do. Only the request was accepted. Do not claim success, describe a page or infer login state. The result will arrive separately. End your reply without calling more tools.",
          }),
        };
        // Automatic answers to worker questions must not produce user-facing acknowledgements.
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, terminate: Boolean(event) };
      },
    };
    return [tool];
  }

  context(sessionId: string) {
    const active = this.store.delegatedTasks(sessionId).slice(0, 12).map(task => ({
      agent: task.agent, task_id: task.id, status: task.status, blockedBy: this.blockedBy(task), goal: task.goal.slice(0, 240),
      pending: task.status.startsWith("waiting_") ? this.store.delegatedRuns(task.id).at(-1)?.reply?.body.slice(0, 500) : undefined,
    }));
    return active.length ? wrapUntrusted("active_delegates", JSON.stringify(active)) : "";
  }

  private enqueue(sessionId: string, agent: string, prompt: string, previous?: DelegatedTask, event?: MessageEvent) {
    if (previous && !previous.status.startsWith("waiting_")) throw new Error(`Task is ${previous.status}, not awaiting a reply.`);
    const now = Date.now();
    const task: DelegatedTask = {
      ...(previous ?? { id: randomUUID(), sessionId, agent, goal: prompt, title: prompt.replace(/\s+/g, " ").slice(0, 100), createdAt: now }),
      runId: randomUUID(), status: "queued", updatedAt: now, activity: undefined,
    };
    this.store.transaction(() => {
      this.store.saveDelegate(task, { id: task.runId, taskId: task.id, prompt, automatic: !!event, createdAt: now });
      if (event) this.store.updateDelivery(event.id, YOURS_CHAT_CHANNEL, row => {
        row.deliveredAt = row.readAt = now;
        row.error = undefined;
        row.nextAttemptAt = undefined;
      });
    });
    return task;
  }

  cancel(id: string) {
    const task = this.store.delegatedTask(id);
    if (!task) throw new Error("Unknown task.");
    if (!["completed", "failed", "cancelled"].includes(task.status)) {
      const run = this.store.delegatedRuns(id).at(-1)!;
      task.status = "cancelled";
      task.updatedAt = Date.now();
      task.activity = undefined;
      run.endedAt ??= task.updatedAt;
      this.store.transaction(() => this.store.saveDelegate(task, run));
      if (this.current?.id === id) this.current.controller.abort();
    }
    return task;
  }

  private finish(task: DelegatedTask, run: DelegatedRun, reply: WorkerReply) {
    this.store.transaction(() => {
      const saved = this.store.delegatedTask(task.id);
      if (saved?.status !== "running" || saved.runId !== run.id) return;
      const now = Date.now();
      this.store.saveDelegate({ ...saved, status: outcomes[reply.type], updatedAt: now, activity: undefined },
        { ...run, reply, endedAt: now });
      this.store.enqueueMessage({ id: `delegate:${run.id}`, sessionId: task.sessionId, createdAt: now,
        source: { kind: "delegate", id: task.id, runId: run.id, title: task.title },
        worker: { agent: task.agent, type: reply.type, allowReply: reply.type === "question" && !run.automatic },
        title: task.title, body: reply.body });
    });
  }

  private next() {
    return this.store.pendingDelegates().find(task => {
      const worker = this.registry.get(task.agent);
      return task.status === "running" || (worker && !worker.blockedBy?.());
    });
  }

  async runOnce(runtime: Runtime | null, exists: (id: string) => boolean) {
    if (this.current) return;
    const task = this.next();
    if (!task) return;
    if (!exists(task.sessionId)) { this.cancel(task.id); return; }
    const runs = this.store.delegatedRuns(task.id);
    const run = runs.at(-1)!;
    // Interrupted work may already have changed a site. Never replay it on startup.
    if (task.status === "running") {
      this.finish(task, run, { type: "confirmation", body: "Execution was interrupted. Check the current state and ask before resuming; the last action may have succeeded." });
      return;
    }
    if (!runtime) return;
    task.status = "running";
    task.updatedAt = run.startedAt = Date.now();
    this.store.transaction(() => this.store.saveDelegate(task, run));
    const controller = new AbortController();
    this.current = { id: task.id, controller };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
    const progress = (activity: string, targetId?: string) => {
      signal.throwIfAborted();
      task.activity = activity;
      if (targetId) task.targetId = targetId;
      this.store.saveDelegate(task);
    };
    try {
      let reply: WorkerReply;
      try {
        reply = await this.registry.get(task.agent)!.execute(runtime, { task, runs, signal, progress });
        signal.throwIfAborted();
      } catch {
        reply = { type: "failed", body: signal.aborted ? "The task timed out. Check for partial changes before retrying."
          : "The worker could not complete the task. Check for partial changes before retrying." };
      }
      if (!controller.signal.aborted) this.finish(task, run, reply);
    } finally { this.current = undefined; }
  }

  start(getRuntime: () => Runtime | null, exists: (id: string) => boolean) {
    this.stopConsumer ??= this.store.runtime.consume("delegates", {
      now: Date.now, run: () => this.runOnce(getRuntime(), exists),
      next: () => getRuntime() && this.next() ? 0 : Infinity,
    });
  }
  async stop() {
    const stopped = this.stopConsumer?.();
    this.current?.controller.abort();
    await stopped;
  }
}
