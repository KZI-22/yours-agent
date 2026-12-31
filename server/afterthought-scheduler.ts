import type { StopConsumer } from "./background/runtime.js";
import { runAfterthought, type ReviewSegment } from "./afterthought-agent.js";
import { NOTICE_WINDOW_MS, recentNotices, reviewPlan, scheduledInput } from "./afterthought-schedule.js";
import { formatTimes } from "./feed-schedule.js";
import type { BackgroundStore, PendingReview } from "./background/store.js";
import { AFTERTHOUGHT_ENABLED, AFTERTHOUGHT_IDLE_MS, AFTERTHOUGHT_TIMES, AFTERTHOUGHT_WEB } from "./env.js";
import { createLogger } from "./log.js";
import type { Runtime } from "./runtime.js";
import { allSessions, getSession, latestForegroundId, type Session } from "./store.js";

const log = createLogger("afterthought");

interface Options {
  getRuntime: () => Runtime | null;
  busy: (id: string) => boolean;
  now?: () => number;
  enabled?: boolean;
  idleMs?: number;
  times?: readonly number[];
  review?: typeof runAfterthought;
}

/** Rebuild only successful foreground turns, preserving original indices for transcription. */
function segment(session: Session, pending: PendingReview): ReviewSegment {
  const ids = new Set(pending.turns.flatMap(turn => [turn.userId, turn.answerId]));
  const messages: ReviewSegment["messages"] = [];
  for (const [index, message] of session.messages.entries()) {
    if (!message.eventReplyTo && ids.has(message.id)) messages.push({ index, message });
  }
  return { sessionId: session.id, messages };
}

export function createAfterthoughtScheduler(store: BackgroundStore, options: Options) {
  const { getRuntime, busy, now = Date.now, enabled = AFTERTHOUGHT_ENABLED,
    idleMs = AFTERTHOUGHT_IDLE_MS, times = AFTERTHOUGHT_TIMES, review = runAfterthought } = options;
  let stopConsumer: StopConsumer | undefined;
  let running: Promise<void> | undefined;
  let current: { id?: string; controller: AbortController } | undefined;
  let stopped = false;
  let last: { trigger: "idle" | "scheduled"; at: number; outcome: "quiet" | "report" | "failed" } | undefined;

  // A persistence failure must never break the chat stream or leave a hot retry loop.
  function save<T>(change: () => T) {
    try { return store.transaction(change); }
    catch {
      stopped = true;
      void stopConsumer?.();
      current?.controller.abort();
      log.warn("Could not save review state. Reviews paused until restart.");
    }
  }

  function cancel(id: string) {
    if (current && (!current.id || current.id === id)) current.controller.abort();
  }

  function remove(id: string) {
    cancel(id);
    save(() => store.deleteReview(id));
  }

  function onTurnCompleted(session: Session) {
    if (!enabled || stopped || getSession(session.id) !== session) return;
    const answer = session.messages.at(-1);
    const user = session.messages.at(-2);
    if (user?.role !== "user" || answer?.role !== "assistant" || answer.eventReplyTo || !answer.content.trim()) return;
    cancel(session.id);
    save(() => {
      const pending = store.getReview(session.id) ?? { sessionId: session.id, turns: [] };
      // A regenerated answer replaces its predecessor, never the earlier pairs.
      pending.turns = pending.turns.filter(turn => turn.userId !== user.id);
      pending.turns.push({ userId: user.id, answerId: answer.id });
      pending.dueAt = now() + idleMs;
      store.saveReview(pending);
    });
  }

  function plan() {
    return reviewPlan(now(), enabled && !stopped ? times : [], store.lastReviewSlot);
  }

  function nextCheck() {
    if (stopped || !getRuntime()) return Infinity;
    const { due, nextAt } = plan();
    if (due && !allSessions().some(session => busy(session.id))) return now();
    return Math.min(store.nextReviewAt(busy), nextAt ?? Infinity);
  }

  async function checkSchedule() {
    const { due } = plan();
    if (!due) return;
    const runtime = getRuntime();
    if (!runtime) return;
    const sessions = allSessions();
    if (sessions.some(session => busy(session.id))) return;
    // Claim before calling the model. A crash, cancellation or failure must not
    // re-run the same calendar slot or spend tokens on a burst of late checks.
    if (!save(() => store.claimReviewSlot(due.slot))) return;
    const start = now();
    const input = scheduledInput(due.slot, start, sessions, store.messagesSince(start - NOTICE_WINDOW_MS));
    if (!input.conversations.length) return;
    const controller = new AbortController();
    current = { controller };
    try {
      const result = await review(runtime, input, controller.signal);
      const at = now();
      if (controller.signal.aborted || runtime !== getRuntime() || at >= due.expiresAt) return;
      last = { trigger: "scheduled", at, outcome: "quiet" };
      if (result.outcome === "quiet") return;
      const selected = input.conversations.find(row => row.sessionId === result.sessionId);
      if (!selected) return;
      const session = getSession(selected.sessionId);
      const answerId = selected.messages.at(-1)!.message.id;
      if (!session || latestForegroundId(session) !== answerId || busy(session.id)) return;
      if (input.notices.some(item => item.body === result.body)) return;
      save(() => store.enqueueMessage({
        id: `afterthought:scheduled:${due.slot}`, sessionId: session.id, createdAt: at,
        reviewExpiresAt: due.expiresAt,
        source: { kind: "afterthought", id: session.id, runId: answerId, title: result.category },
        title: result.title, body: result.body,
      }));
      if (!stopped) last = { trigger: "scheduled", at, outcome: "report" };
    } catch {
      if (!controller.signal.aborted) {
        last = { trigger: "scheduled", at: now(), outcome: "failed" };
        log.warn("Scheduled review failed; waiting for the next slot.");
      }
    } finally { current = undefined; }
  }

  async function check() {
    if (stopped || !enabled) return;
    const pending = store.dueReview(now(), busy);
    if (!pending) return checkSchedule();
    const id = pending.sessionId;
    const session = getSession(id);
    const answerId = pending.turns.at(-1)?.answerId;
    if (!session || !answerId) return remove(id);
    const isCurrent = () => getSession(id) === session && latestForegroundId(session) === answerId;
    const pause = () => save(() => {
      const row = store.getReview(id);
      if (row) store.saveReview({ ...row, dueAt: undefined });
    });
    // A stopped/failed turn does not arm a review. Keep preceding pairs until the next success.
    if (!isCurrent()) return pause();
    const runtime = getRuntime();
    if (!runtime) return;
    const controller = new AbortController();
    current = { id, controller };
    try {
      const start = now();
      const notices = recentNotices(store.messagesSince(start - NOTICE_WINDOW_MS), start, new Set([id]));
      const result = await review(runtime, { ...segment(session, pending), notices }, controller.signal);
      if (controller.signal.aborted || !isCurrent()) return;
      if (runtime !== getRuntime()) return pause();
      const at = now();
      const duplicate = result.outcome === "report" && notices.some(item => item.body === result.body);
      save(() => {
        store.deleteReview(id);
        if (result.outcome === "report" && !duplicate) store.enqueueMessage({
          id: `afterthought:${answerId}`, createdAt: at, sessionId: id,
          source: { kind: "afterthought", id, runId: answerId, title: result.category },
          title: result.title, body: result.body,
        });
      });
      if (!stopped) {
        last = { trigger: "idle", at, outcome: duplicate ? "quiet" : result.outcome };
        log.info(`Review complete: ${last.outcome}.`);
      }
    } catch {
      if (!controller.signal.aborted) {
        pause();
        last = { trigger: "idle", at: now(), outcome: "failed" };
        log.warn("Review failed; retaining the segment until the next completed turn.");
      }
    } finally { current = undefined; }
  }

  function runOnce() {
    return running ??= Promise.resolve().then(check).finally(() => { running = undefined; });
  }
  return {
    onTurnCompleted, cancel, remove, runOnce,
    status: () => ({ enabled: enabled && !stopped, web: AFTERTHOUGHT_WEB, idleMs, running: Boolean(current),
      pending: store.reviewCount, last,
      schedule: { times: times.map(time => formatTimes([time])), lastSlot: store.lastReviewSlot, ...plan() } }),
    start() {
      if (!enabled) {
        save(() => store.clearReviews());
        return;
      }
      if (!stopped) stopConsumer ??= store.runtime.consume("reviews", { run: runOnce, now, next: nextCheck });
    },
    async stop() {
      stopped = true;
      const done = stopConsumer?.();
      current?.controller.abort();
      await done;
      await running;
    },
  };
}
