import { randomUUID } from "node:crypto";
import { toolPermissions } from "../tool-permissions.js";
import type { StopConsumer } from "./runtime.js";
import { backgroundStore, BackgroundStore, type HookDefinition, type HookRun } from "./store.js";
import { runHookScript, type Detection } from "./runner.js";
import type { WorkerResult } from "./worker.js";

const MAX_ATTEMPTS = 3;
const MAX_HISTORY = 80;
const REPORT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const MAX_RECENT_TITLES = 60;
const MAX_HOOKS = 30;
const MAX_SEEN = 1024;
const RETRY_MS = 30_000;
export const MIN_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 86400;

const configKeys = ["title", "script", "prompt", "interval_seconds"] as const;
export interface HookConfig {
  title?: string;
  script?: string;
  prompt?: string;
  interval_seconds?: number;
}

type Runner = (hook: HookDefinition, signal: AbortSignal) => Promise<Detection>;
type Worker = (hook: HookDefinition, run: HookRun, recentTitles: string[], signal: AbortSignal) => Promise<WorkerResult>;

function text(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength || value.includes("\0")) {
    throw new Error(`${field} must be non-empty and at most ${maxLength} characters.`);
  }
  return value.trim();
}

function validateConfig(input: HookConfig, previous?: HookDefinition) {
  const intervalSeconds = input.interval_seconds === undefined ? previous?.intervalSeconds ?? 300 : input.interval_seconds;
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < MIN_INTERVAL_SECONDS || intervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`interval_seconds must be an integer from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}.`);
  }
  return {
    title: text(input.title === undefined ? previous?.title : input.title, "title", 140),
    script: text(input.script === undefined ? previous?.script : input.script, "script", 16000),
    prompt: text(input.prompt === undefined ? previous?.prompt : input.prompt, "prompt", 4000),
    intervalSeconds,
  };
}

function summarize(hook: HookDefinition) {
  const { state: _state, generation: _generation, seenKeys: _seenKeys, script: _script, prompt: _prompt, ...publicFields } = hook;
  return publicFields;
}

function errorMessage(error: unknown) { return (error instanceof Error ? error.message : String(error)).slice(0, 2000); }

export class HookService {
  private stopPolls?: StopConsumer;
  private stopRuns?: StopConsumer;
  private pollController?: { id: string; controller: AbortController };
  private workerController?: { id: string; controller: AbortController };
  private tests = new Map<string, AbortController>();
  constructor(readonly store: BackgroundStore, private readonly runner: Runner = runHookScript,
    private readonly now = Date.now) {}

  private get(id: string) {
    const hook = this.store.getHook(id);
    if (!hook) throw new Error("Hook not found.");
    return hook;
  }

  list() { return this.store.listHooks().map(summarize); }
  view(id: string) {
    const hook = this.get(id);
    return { ...summarize(hook), script: hook.script, prompt: hook.prompt };
  }
  runs(id: string) {
    this.get(id);
    return this.store.hookRuns(id);
  }

  add(input: HookConfig, sessionId: string) {
    if (this.store.listHooks().length >= MAX_HOOKS) throw new Error("Too many watches.");
    const hook: HookDefinition = { ...validateConfig(input), id: randomUUID(), sessionId, revision: randomUUID(),
      state: null, nextAt: 0, seenKeys: [], enabled: false };
    this.store.saveHook(hook);
    return summarize(hook);
  }

  update(id: string, input: HookConfig) {
    if (!configKeys.some((key) => input[key] !== undefined)) throw new Error("Provide at least one field to update.");
    const old = this.get(id);
    const config = validateConfig(input, old);
    const detectorChanged = config.script !== old.script;
    if (!detectorChanged && config.prompt === old.prompt && config.title === old.title && config.intervalSeconds === old.intervalSeconds) return this.view(id);
    const hook: HookDefinition = { ...old, ...config, revision: randomUUID(), enabled: false,
      generation: undefined, test: undefined, nextAt: 0,
      ...(detectorChanged ? { state: null, seenKeys: [], legacySources: undefined } : {}) };
    this.store.transaction(() => {
      this.store.saveHook(hook);
      this.store.cancelRuns(id);
    });
    this.abort(id);
    return this.view(id);
  }

  remove(id: string) {
    this.get(id);
    this.store.deleteHook(id);
    this.abort(id);
  }

  async test(id: string, parent?: AbortSignal) {
    parent?.throwIfAborted();
    const hook = this.get(id);
    if (hook.legacySources?.length) throw new Error("Update this legacy script to fetch its own data before testing. See legacySources for the old URLs.");
    if (hook.enabled) throw new Error("Pause the watch before running a trial.");
    if (this.tests.size >= 2 || this.tests.has(id)) throw new Error("A trial run is already in progress. Try again shortly.");
    // A cancelled or interrupted retest must not leave an older success usable.
    if (hook.test) this.store.saveHook({ ...hook, test: undefined });
    const controller = new AbortController();
    this.tests.set(id, controller);
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    try {
      let test: NonNullable<HookDefinition["test"]>;
      try {
        const detection = await this.runner(hook, signal);
        test = { revision: hook.revision, at: this.now(), outcome: detection.outcome, log: detection.log };
        if (detection.outcome === "wake") {
          test.preview = { data: detection.data, ...(detection.eventKey !== undefined && { event_key: detection.eventKey }) };
        }
      } catch (error) {
        signal.throwIfAborted();
        test = { revision: hook.revision, at: this.now(), outcome: "failed", error: errorMessage(error) };
      }
      signal.throwIfAborted();
      if (this.get(id).revision !== hook.revision) throw new Error("The watch changed while the test was running.");
      this.store.saveHook({ ...hook, test });
      return test;
    } finally { this.tests.delete(id); }
  }

  setEnabled(id: string, enabled: boolean) {
    if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean.");
    const hook = this.get(id);
    if (enabled) {
      if (hook.enabled) return summarize(hook);
      if (this.tests.has(id) || hook.legacySources?.length || !hook.test || hook.test.revision !== hook.revision ||
          (hook.test.outcome !== "wake" && hook.test.outcome !== "no_change")) {
        throw new Error("A successful test of this revision is required first. Call hooks_test.");
      }
      const item = { ...hook, enabled: true, generation: randomUUID(), nextAt: this.now() };
      this.store.saveHook(item);
      return summarize(item);
    }
    if (!hook.enabled) {
      this.tests.get(id)?.abort();
      return summarize(hook);
    }
    const item = { ...hook, enabled: false, generation: undefined };
    this.store.transaction(() => {
      this.store.saveHook(item);
      this.store.cancelRuns(id);
    });
    this.abort(id);
    return summarize(item);
  }

  private abort(id: string) {
    if (this.pollController?.id === id) this.pollController.controller.abort();
    if (this.workerController?.id === id) this.workerController.controller.abort();
    this.tests.get(id)?.abort();
  }

  start(worker: Worker) {
    if (this.stopPolls) return;
    this.stopPolls = this.store.runtime.consume("detectors", {
      run: () => toolPermissions.mode === "safe" ? Promise.resolve() : this.pollOnce(), now: this.now,
      next: () => toolPermissions.mode === "safe" ? Infinity : this.store.nextHookAt(),
    });
    this.stopRuns = this.store.runtime.consume("runs", {
      run: () => this.workOnce(worker), now: this.now, next: () => this.store.nextRunAt(),
    });
  }

  async stop() {
    const stopped = [this.stopPolls?.(), this.stopRuns?.()];
    this.pollController?.controller.abort();
    this.workerController?.controller.abort();
    for (const test of this.tests.values()) test.abort();
    await Promise.all(stopped);
    this.stopPolls = this.stopRuns = undefined;
  }

  async pollOnce() {
    const at = this.now();
    const hook = this.store.dueHook(at);
    if (!hook) return;
    const controller = new AbortController();
    this.pollController = { id: hook.id, controller };
    let detection: Detection | undefined;
    let failure: string | undefined;
    try { detection = await this.runner(hook, controller.signal); }
    catch (error) { failure = errorMessage(error); }
    finally { this.pollController = undefined; }
    if (controller.signal.aborted || !this.current(hook)) return;
    this.store.transaction(() => {
      const row = this.get(hook.id);
      const run: HookRun = { id: randomUUID(), hookId: hook.id, revision: hook.revision, at, attempts: 0, status: "no_change" };
      row.nextAt = this.now() + row.intervalSeconds * 1000;
      if (detection) {
        if (detection.state !== undefined) row.state = detection.state;
        run.log = detection.log;
        if (detection.outcome === "wake") {
          // run.id identifies this occurrence across retries. Only explicit source keys deduplicate across polls.
          const key = detection.eventKey;
          if (key !== undefined && row.seenKeys.includes(key)) run.status = "duplicate";
          else {
            if (key !== undefined) row.seenKeys = [...row.seenKeys, key].slice(-MAX_SEEN);
            run.status = "pending";
            run.data = detection.data;
          }
        }
      } else { run.status = "failed"; run.error = failure; }
      this.store.saveHook(row);
      this.store.pruneRuns(hook.id, MAX_HISTORY - 1);
      this.store.saveRun(run);
    });
  }

  private current(hook: HookDefinition) {
    const live = this.store.getHook(hook.id);
    return !!live?.enabled && live.revision === hook.revision && live.generation === hook.generation;
  }

  async workOnce(worker: Worker) {
    const run = this.store.dueRun(this.now());
    if (!run) return;
    const hook = this.get(run.hookId);
    if (run.attempts >= MAX_ATTEMPTS) {
      this.store.saveRun({ ...run, status: "failed", nextAttemptAt: undefined,
        error: "The worker stopped before completing its final attempt." });
      return;
    }
    const attempt = run.attempts + 1;
    const row: HookRun = { ...run, attempts: attempt, nextAttemptAt: undefined };
    this.store.saveRun(row);
    const controller = new AbortController();
    this.workerController = { id: hook.id, controller };
    let result: WorkerResult | undefined;
    let failure: string | undefined;
    try {
      const titles = this.store.recentHookTitles(hook.id, this.now() - REPORT_WINDOW_MS, MAX_RECENT_TITLES);
      result = await worker(hook, run, titles, controller.signal);
    } catch (error) { failure = errorMessage(error); }
    finally { this.workerController = undefined; }
    if (controller.signal.aborted || !this.current(hook)) return;
    this.store.transaction(() => {
      row.error = failure;
      if (result?.outcome === "report") {
        row.status = "reported";
        this.store.enqueueMessage({ id: `hook:${run.id}`, createdAt: this.now(), sessionId: hook.sessionId,
          source: { kind: "hook", id: hook.id, runId: run.id, title: hook.title }, title: result.title, body: result.body });
      } else if (result?.outcome === "quiet") row.status = "quiet";
      else if (attempt >= MAX_ATTEMPTS) row.status = "failed";
      else row.nextAttemptAt = this.now() + RETRY_MS * attempt;
      this.store.saveRun(row);
    });
  }
}

export const hooks = new HookService(backgroundStore);
