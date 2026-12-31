import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { canCompactIdle, compactIdleChat, getRuntime } from "./agent.js";
import { discardCompaction } from "./context-compaction.js";
import { IDLE_COMPACTION_DELAY_MS, IDLE_COMPACTION_ENABLED, IDLE_COMPACTION_TOKENS } from "./env.js";
import { createLogger } from "./log.js";
import { releaseSessionMemory } from "./memory.js";
import { getSession, setPiMessages, type Session } from "./store.js";

const log = createLogger("compact");
const MAX_TIMER_MS = 2_147_483_647;
const ATTEMPT_TIMEOUT_MS = 2 * 60_000;

interface Pending {
  due: number;
  history: AgentMessage[];
}

/** One timer and at most one background model request, only for completed turns. */
export function createIdleCompactionScheduler(isChatActive: (sessionId: string) => boolean) {
  const pending = new Map<string, Pending>();
  let running: { id: string; controller: AbortController; done: Promise<void> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function matches(id: string, candidate: Pending): Session | undefined {
    const session = getSession(id);
    return session?.piMessages === candidate.history && !isChatActive(id) ? session : undefined;
  }

  async function run(id: string, candidate: Pending, controller: AbortController) {
    const pinnedRuntime = getRuntime();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]);
    try {
      if (!matches(id, candidate)) return;
      const result = await compactIdleChat(id, candidate.history, IDLE_COMPACTION_TOKENS, signal);
      if (!result) return;
      const session = matches(id, candidate);
      if (signal.aborted || !session || getRuntime() !== pinnedRuntime) {
        await discardCompaction(result);
        return;
      }
      setPiMessages(session, result.messages);
      releaseSessionMemory(id);
      log.info(`闲置压缩：${result.beforeTokens} → ${result.afterTokens} tokens，存档 ${result.archivedPath}`);
    } catch (error) {
      if (!controller.signal.aborted) log.warn(`闲置压缩跳过，保留原历史：${(error as Error).message}`);
    } finally {
      running = undefined;
      arm();
    }
  }

  function arm() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (stopped || running) return;
    let next: [string, Pending] | undefined;
    for (const entry of pending) {
      if (!next || entry[1].due < next[1].due) next = entry;
    }
    if (!next) return;
    const [id, candidate] = next;
    timer = setTimeout(() => {
      timer = undefined;
      // A machine waking from sleep and a very long timer both need to recheck.
      if (candidate.due > Date.now()) { arm(); return; }
      pending.delete(id);
      const controller = new AbortController();
      // Defer run until the running record is installed, even for an immediate skip.
      const done = Promise.resolve().then(() => run(id, candidate, controller));
      running = { id, controller, done };
    }, Math.min(MAX_TIMER_MS, Math.max(0, candidate.due - Date.now())));
    timer.unref();
  }

  return {
    onTurnCompleted(session: Session) {
      if (!IDLE_COMPACTION_ENABLED || stopped || getSession(session.id) !== session) return;
      const history = session.piMessages as AgentMessage[];
      if (canCompactIdle(history, IDLE_COMPACTION_TOKENS)) {
        pending.set(session.id, { due: Date.now() + IDLE_COMPACTION_DELAY_MS, history });
        arm();
      }
    },
    cancel(id: string) {
      if (running?.id === id) running.controller.abort();
      if (pending.delete(id)) arm();
    },
    async stop() {
      stopped = true;
      pending.clear();
      const current = running;
      current?.controller.abort();
      arm();
      await current?.done;
    },
  };
}
