import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InMemoryCredentialStore, normalizeContext, registerSessionResourceCleanup,
  type SimpleStreamOptions, type Message,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { chatProviderMessages, summarizeChatHistory } from "./compaction-summary.js";
import { completeTask, isEndpointTpmLimit, streamModel } from "./model-request.js";
import { buildRuntime } from "./runtime.js";

const context = normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 0 }] });
function runtime() {
  const rt = buildRuntime({ CHAT_PROVIDER: "openai", CHAT_MODEL: "gpt-4.1" }, new InMemoryCredentialStore());
  const mock = fauxProvider({ tokensPerSecond: 500 });
  rt.models.setProvider(mock.provider);
  return { ...rt, model: mock.getModel(), mock };
}
const error = (message: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage: message });

test("retry reuses the routing ID and forwards defaults without duplicate starts", async () => {
  const rt = runtime();
  const requests: SimpleStreamOptions[] = [];
  rt.mock.setResponses([
    (_, opts) => { requests.push(opts!); return error("connection reset by peer"); },
    (_, opts) => { requests.push(opts!); return fauxAssistantMessage("ok"); },
  ]);
  const stream = streamModel(rt, rt.model, context, { sessionId: "chat" });
  const types = [];
  for await (const event of stream) types.push(event.type);
  assert.equal((await stream.result()).stopReason, "stop");
  assert.equal(types.filter((type) => type === "start").length, 1);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.sessionId, "chat");
    assert.equal(request.timeoutMs, 300_000);
    assert.equal(request.maxRetryDelayMs, 60_000);
  }
});

test("client errors, exhausted quota, partial responses and cancellation never replay", async () => {
  for (const reply of [error("400 MissingSessionID"), error("insufficient_quota"),
    fauxAssistantMessage("visible", { stopReason: "error", errorMessage: "connection reset by peer" })]) {
    const rt = runtime();
    rt.mock.setResponses([reply, fauxAssistantMessage("unexpected retry")]);
    const result = await streamModel(rt, rt.model, context, { sessionId: "a" }).result();
    assert.equal(result.stopReason, "error");
    assert.equal(result.errorMessage, reply.errorMessage);
  }
  const rt = runtime();
  const abort = new AbortController();
  rt.mock.setResponses([error("ECONNRESET"), fauxAssistantMessage("unexpected retry")]);
  const pending = streamModel(rt, rt.model, context, { sessionId: "b", signal: abort.signal });
  setTimeout(() => abort.abort(), 50);
  assert.equal((await pending.result()).stopReason, "aborted");
});

const tpmError = '429: {"code":"RateLimitExceeded.EndpointTPMExceeded"}';

test("interactive TPM limits wait one minute and retry only once", { timeout: 3000 }, async t => {
  assert.ok(isEndpointTpmLimit(tpmError));
  assert.ok(!isEndpointTpmLimit("429: RateLimitExceeded.EndpointRPMExceeded"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rt = runtime();
  const waits: boolean[] = [];
  let calls = 0;
  const limited = () => { calls++; return error(tpmError); };
  rt.mock.setResponses([limited, limited, fauxAssistantMessage("unexpected replay")]);
  const pending = streamModel(rt, rt.model, context, {}, active => waits.push(active)).result();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(waits, [true]);
  t.mock.timers.tick(59_999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal((await pending).errorMessage, tpmError);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [true, false]);
});

test("the TPM wait is cancellable and never replays partial or retry-disabled requests", async () => {
  const rt = runtime();
  const abort = new AbortController();
  const waits: boolean[] = [];
  rt.mock.setResponses([error(tpmError), fauxAssistantMessage("unexpected replay")]);
  const result = await streamModel(rt, rt.model, context, { signal: abort.signal }, active => {
    waits.push(active);
    if (active) abort.abort();
  }).result();
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(waits, [true, false]);
  for (const partial of [true, false]) {
    const reply = partial ? fauxAssistantMessage("visible", { stopReason: "error", errorMessage: tpmError }) : error(tpmError);
    rt.mock.setResponses([reply, fauxAssistantMessage("unexpected replay")]);
    const response = await streamModel(rt, rt.model, context, partial ? {} : { maxRetries: 0 }, () => assert.fail()).result();
    assert.equal(response.errorMessage, tpmError);
  }
});

test("isolated calls release their own session on success and failure", async (t) => {
  const rt = runtime();
  const released: (string | undefined)[] = [];
  const ids: (string | undefined)[] = [];
  t.after(registerSessionResourceCleanup((id) => { released.push(id); }));
  const opts: SimpleStreamOptions[] = [];
  rt.mock.setResponses([
    (_, o) => { ids.push(o?.sessionId); opts.push(o!); return fauxAssistantMessage("ok"); },
    (_, o) => { ids.push(o?.sessionId); return fauxAssistantMessage("partial", { stopReason: "length" }); },
  ]);
  await completeTask(rt, context, { sessionId: "chat" });
  await assert.rejects(summarizeChatHistory(rt, { text: "old", keptUserTurns: 1 }, undefined), /length/);
  assert.ok(ids.every((id) => id && id !== "chat"));
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(released, ids);
  assert.equal(opts[0].cacheRetention, "none");
  assert.equal(opts[0].disableContinuation, true);
});

test("switching to a text model omits images without mutating prior messages", () => {
  const rt = runtime();
  const image = { type: "image", data: "attachment-ref", mimeType: "image/png" } as const;
  const messages: Message[] = [
    { role: "user", content: [image], timestamp: 1 },
    { role: "toolResult", content: [image], toolCallId: "1", toolName: "read", isError: false, timestamp: 2 },
  ];
  const original = structuredClone(messages);
  const sent = chatProviderMessages({ ...rt, model: { ...rt.model, input: ["text"] } }, messages);
  assert.ok(!JSON.stringify(sent).includes(image.data));
  assert.deepEqual(messages, original);
});
