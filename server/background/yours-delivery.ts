import type { StopConsumer } from "./runtime.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AFTERTHOUGHT_ENABLED, AFTERTHOUGHT_TIMES } from "../env.js";
import { createLogger } from "../log.js";
import { commitEventReply, getSession, latestForegroundId, type Session } from "../store.js";
import { canSilence } from "./event-turn.js";
import { YOURS_CHAT_CHANNEL, type BackgroundStore, type MessageEvent, type MessageDelivery } from "./store.js";

const log = createLogger("yours-delivery");
const YIELD_TO_USER = Symbol("Yield to foreground chat");
const SHUTDOWN = Symbol("Yours is shutting down");
const MAX_ATTEMPTS = 3;

interface Options {
  active: Map<string, AbortController>;
  available: () => boolean;
  generate: (session: Session, event: MessageEvent, signal: AbortSignal) => Promise<{
    text: string; piMessages: AgentMessage[]; modelLabel: string; silent?: boolean;
  }>;
  beforeTurn?: (session: Session) => void;
  onDeleted?: (id: string) => void;
  now?: () => number;
}

/** Consumes only the addressed channel; other adapters can deliver the same event independently. */
export function createYoursDelivery(store: BackgroundStore, options: Options) {
  const now = options.now ?? Date.now;
  let stopConsumer: StopConsumer | undefined;
  let running: Promise<void> | undefined;
  let current: { id: string; controller: AbortController } | undefined;
  let stopping = false;

  function update(id: string, mutate: (item: MessageDelivery) => void) {
    store.updateDelivery(id, YOURS_CHAT_CHANNEL, mutate);
  }

  async function deliver() {
    if (stopping) return;
    const event = store.dueMessage(YOURS_CHAT_CHANNEL, now(), id => options.active.has(id));
    if (!event) return;
    const session = event.sessionId ? getSession(event.sessionId) : undefined;
    if (!session) {
      update(event.id, (row) => { row.failedAt = now(); row.error = "Target conversation no longer exists."; });
      return;
    }
    const alreadyReplied = session.messages.some((message) => message.eventReplyTo === event.id);
    const superseded = () => {
      if (!event.worker) return false;
      const task = store.delegatedTask(event.source.id);
      return !task || task.status === "cancelled" || task.runId !== event.source.runId;
    };
    if (!alreadyReplied && superseded()) {
      update(event.id, row => { row.failedAt = now(); row.error = "Worker request superseded."; });
      return;
    }
    // A queued review expires on the next foreground turn, including regeneration.
    // Still acknowledge a reply that reached disk before a crash.
    if (!alreadyReplied && event.source.kind === "afterthought" &&
        (!AFTERTHOUGHT_ENABLED || latestForegroundId(session) !== event.source.runId ||
          (event.reviewExpiresAt !== undefined && (!AFTERTHOUGHT_TIMES.length || now() >= event.reviewExpiresAt)))) {
      update(event.id, row => { row.failedAt = now(); row.error = "Review superseded, expired or disabled."; });
      return;
    }
    if (!alreadyReplied && !options.available()) return;

    const controller = new AbortController();
    options.active.set(session.id, controller);
    current = { id: session.id, controller };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    let silent = false;
    try {
      options.beforeTurn?.(session);
      if (!alreadyReplied) {
        const result = await options.generate(session, event, signal);
        signal.throwIfAborted();
        if (superseded()) return; // Answered atomically by delegate, or stale on the next pass.
        if (getSession(session.id) !== session) throw new Error("Conversation deleted");
        if (event.reviewExpiresAt !== undefined && now() >= event.reviewExpiresAt) {
          update(event.id, row => { row.failedAt = now(); row.error = "Review expired during delivery."; });
          return;
        }
        silent = result.silent === true && canSilence(event);
        if (!silent) {
          const text = result.text.trim();
          if (!text) throw new Error("No notification text");
          await commitEventReply(session, { id: `event:${event.id}`, role: "assistant", content: text,
            eventReplyTo: event.id, createdAt: now(), modelLabel: result.modelLabel }, result.piMessages);
        }
      }
      if (getSession(session.id) !== session) throw new Error("Conversation deleted");
    } catch {
      if (superseded()) return;
      if (getSession(session.id) !== session) {
        update(event.id, (row) => { row.failedAt = now(); row.error = "Target conversation no longer exists."; });
      } else if (controller.signal.aborted) {
        if (controller.signal.reason !== YIELD_TO_USER && controller.signal.reason !== SHUTDOWN) {
          update(event.id, (row) => { row.failedAt = now(); row.error = "Notification cancelled."; });
        }
      } else {
        update(event.id, (row) => {
          row.attempts = (row.attempts ?? 0) + 1;
          row.error = "Unable to deliver the chat notification.";
          if (row.attempts >= MAX_ATTEMPTS) row.failedAt = now();
          else row.nextAttemptAt = now() + 30_000 * row.attempts;
        });
        log.warn("An automatic chat notification could not be delivered.");
      }
      return;
    } finally {
      current = undefined;
      if (options.active.get(session.id) === controller) options.active.delete(session.id);
      if (!getSession(session.id)) options.onDeleted?.(session.id);
      store.runtime.notify("reviews");
    }
    // Visible replies have a transcript marker. For silence the acknowledgement
    // is the only write; if it fails, the pending event can be evaluated again.
    update(event.id, row => {
      row.deliveredAt = now();
      if (silent) row.silent = true;
      row.nextAttemptAt = undefined;
      row.error = undefined;
    });
  }

  function runOnce() {
    if (!running) running = Promise.resolve().then(deliver).finally(() => { running = undefined; });
    return running;
  }

  return {
    runOnce,
    start() {
      if (stopping) return;
      stopConsumer ??= store.runtime.consume("delivery", {
        run: runOnce, now,
        next: () => options.available() ? store.nextDeliveryAt(YOURS_CHAT_CHANNEL, id => options.active.has(id)) : Infinity,
      });
    },
    async yieldForChat(id: string) {
      if (current?.id !== id) return;
      current.controller.abort(YIELD_TO_USER);
      // The turn owns the same session lease as chat, including while saving.
      await running?.catch(() => undefined);
    },
    async stop() {
      stopping = true;
      const stopped = stopConsumer?.();
      current?.controller.abort(SHUTDOWN);
      await stopped;
      await running?.catch(() => undefined);
    },
  };
}
