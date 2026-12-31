import timers from "node:timers/promises";
import {
  cleanupSessionResources, isContextOverflow, isRetryableAssistantError, lazyStream,
  retryAssistantCall, retryDelayMs, type Api, type AssistantMessageEvent,
  type Context, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import manifest from "../package.json" with { type: "json" };
import { createLogger } from "./log.js";
import type { Runtime } from "./runtime.js";

const log = createLogger("model");
// Pi 1.7 coding-agent defaults. Let each SDK keep its own HTTP retry count.
const retry = { enabled: true, maxRetries: 3, baseDelayMs: 2_000 };
export const clientIdentity = { attribution: null, userAgent: { custom: `Yours/${manifest.version}` } } as const;

function requestOptions(options: SimpleStreamOptions): SimpleStreamOptions {
  return {
    ...options,
    identity: clientIdentity,
    transport: options.transport ?? "auto",
    timeoutMs: options.timeoutMs ?? 300_000,
    maxRetryDelayMs: options.maxRetryDelayMs ?? 60_000,
  };
}

// Passing undefined to Pi clears *all* sessions. Reserve that for process exit.
export function releaseModelSession(id: string) {
  if (!id) return;
  try { cleanupSessionResources(id); }
  catch { log.warn("模型会话资源清理失败"); }
}

/** Independent tasks never inherit a chat's continuation or leave sockets open. */
export async function completeTask(runtime: Runtime, context: Context, options: SimpleStreamOptions) {
  const sessionId = crypto.randomUUID();
  const request = requestOptions({
    cacheRetention: "none", ...options, sessionId, disableContinuation: true,
  });
  try {
    return await retryAssistantCall(
      () => runtime.models.completeSimple(runtime.model, context, request),
      request.maxRetries === 0 ? undefined : retry,
      request.signal,
    );
  } finally {
    releaseModelSession(sessionId);
  }
}

export function isEndpointTpmLimit(message?: string) {
  return !!message && /\bRateLimitExceeded\.EndpointTPMExceeded\b/i.test(message);
}

/** Retry only a single provider call, before emitting any content or tool events.
 * Replaying a partially delivered stream would duplicate the append-only SSE stream in Yours. */
export function streamModel(
  runtime: Runtime, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {},
  onTpmWait?: (active: boolean) => void,
) {
  const request = requestOptions({ ...runtime.streamOptions, ...options });
  const { signal } = request;
  async function* events(): AsyncGenerator<AssistantMessageEvent> {
    let waitedForTpm = false;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let start: AssistantMessageEvent | undefined;
      let emitted = false;
      let retrying: "tpm" | "transient" | undefined;
      const stream = runtime.models.streamSimple(model, context, request);
      for await (const event of stream) {
        if (event.type === "start") { start = event; continue; }
        if (event.type === "error" && !emitted && !signal?.aborted && request.maxRetries !== 0 &&
            !waitedForTpm && attempt < retry.maxRetries && !isContextOverflow(event.error, model.contextWindow) &&
            isRetryableAssistantError(event.error)) {
          // Interactive chat can show a cancellable wait. Keep background jobs on
          // their existing retry budgets rather than silently delaying them.
          retrying = onTpmWait && isEndpointTpmLimit(event.error.errorMessage) ? "tpm" : "transient";
          break;
        }
        if (start) { yield start; start = undefined; }
        emitted = true;
        yield event;
      }
      if (!retrying) return;
      if (retrying === "tpm") {
        waitedForTpm = true;
        log.warn("模型接入点 TPM 超限，等待 60 秒后重试一次");
        onTpmWait?.(true);
        try { await timers.setTimeout(60_000, undefined, { signal }); }
        finally { onTpmWait?.(false); }
      } else {
        log.warn(`模型请求暂时失败，重试 ${attempt + 1}/${retry.maxRetries}`);
        await timers.setTimeout(retryDelayMs(retry, attempt + 1), undefined, { signal });
      }
    }
  }
  return lazyStream(model, async () => events(), undefined, signal);
}
