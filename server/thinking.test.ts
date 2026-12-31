import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { adoptRuntime, runChat, configureThinking, getRuntime } from "./agent.js";
import { buildRuntime } from "./runtime.js";
import { parseThinkingLevel } from "./thinking.js";
import { runtimeEnv, settingsModels, validateSettings, withActiveModel } from "./settings.js";

const known = (id: string) => id === "deepseek";

test("thinking settings survive validation, model switching and env mapping", () => {
  const settings = validateSettings({
    provider: "deepseek", model: "deepseek-flash",
    models: [
      { id: "deepseek-flash", reasoning: true, thinkingLevel: "high" },
      { id: "deepseek-v4-pro", reasoning: true, thinkingLevel: "max" },
    ],
  }, known);
  assert.equal(settings.thinkingLevel, "high");
  assert.equal(runtimeEnv(settings, undefined, {}).CHAT_THINKING, "high");
  const next = withActiveModel(settings, "deepseek-v4-pro");
  assert.equal(next.thinkingLevel, "max");
  assert.equal(withActiveModel(next, "deepseek-flash").thinkingLevel, "high");
  assert.equal(settingsModels({ ...settings, models: undefined })[0].thinkingLevel, "high");
  assert.throws(() => parseThinkingLevel("extreme"), /思考强度/);
  assert.throws(() => validateSettings({ provider: "deepseek", model: "x", models: [{ id: "x", thinkingLevel: "bad" as never }] }, known), /思考强度/);
  assert.throws(() => validateSettings({ provider: "deepseek", model: "x", reasoning: "true" as never }, known), /布尔值/);
});

test("Ark DeepSeek binds the explicit thinking wire format for both on and off", async () => {
  for (const level of ["off", "low", "high", "max"]) {
    const runtime = buildRuntime({ CHAT_PROVIDER: "volcengine-ark", ARK_API_KEY: "local-test-key",
      CHAT_MODEL: "deepseek-v4-1-flash-261017",
      CHAT_THINKING: level }, new InMemoryCredentialStore());
    assert.equal(runtime.model.reasoning, true);
    assert.deepEqual(runtime.info.thinkingLevels, ["off", "low", "high", "max"]);
    let payload: Record<string, unknown> | undefined;
    // Intercept before HTTP creation: assert exact pi-generated payload without any paid call.
    const stream = runtime.models.streamSimple(runtime.model, { messages: [{ role: "user", content: "test", timestamp: 1 }] }, {
      ...runtime.streamOptions,
      onPayload: (body) => { payload = body as Record<string, unknown>; throw new Error("local payload inspection"); },
    });
    for await (const _event of stream) { /* drain provider's expected inspection error */ }
    assert.deepEqual(payload?.thinking, { type: level === "off" ? "disabled" : "enabled" });
    assert.equal(payload?.reasoning_effort, level === "off" ? undefined : level);
    assert.equal(payload?.max_tokens, runtime.model.maxTokens);
  }
  const binaryOnly = buildRuntime({ CHAT_PROVIDER: "volcengine-ark", CHAT_MODEL: "glm-5-3-flash-260828",
    CHAT_REASONING: "true", CHAT_THINKING: "high",
  }, new InMemoryCredentialStore());
  assert.deepEqual(binaryOnly.info.thinkingLevels, ["off", "high"]);
  assert.equal((binaryOnly.model as Model<"openai-completions">).compat?.thinkingFormat, "deepseek");
  assert.equal((binaryOnly.model as Model<"openai-completions">).compat?.supportsReasoningEffort, false);
});

test("provider thinking remains a second verbatim stream across agent/tool turns; off suppresses it", async (t) => {
  const original = getRuntime();
  t.after(() => adoptRuntime(null, original));
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* read complete request */ }
    requests++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.write(chunk({ role: "assistant", reasoning_content: "  first\n" }));
    if (requests === 1) {
      res.write(chunk({ content: "before " }));
      res.write(chunk({ tool_calls: [{ index: 0, id: "test-tool", type: "function", function: { name: "missing_local_tool", arguments: "{}" } }] }, "tool_calls"));
    } else {
      res.write(chunk({ reasoning_content: "<b>raw</b>  " }));
      res.write(chunk({ content: "answer." }, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  const runtime = buildRuntime({ CHAT_MODE: "custom", CHAT_API: "openai-completions",
    CHAT_BASE_URL: `http://127.0.0.1:${port}/v1`, CHAT_MODEL: "test", CHAT_API_KEY: "local-test-key",
    CHAT_REASONING: "true", CHAT_THINKING: "high",
  }, new InMemoryCredentialStore());
  adoptRuntime(null, runtime);
  let thinking = "";
  let text = "";
  const states: boolean[] = [];
  const result = await runChat([], "test", { onDelta: (delta) => text += delta,
    onThinkingDelta: (delta) => thinking += delta, onThinkingState: (active) => states.push(active),
  }, new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(thinking, "  first\n  first\n<b>raw</b>  ");
  assert.equal(result.thinking, thinking);
  assert.equal(text, "before answer.");
  assert.ok(states.includes(true));
  assert.equal(states.at(-1), false);
  assert.ok(result.piMessages.some((message) => message.role === "assistant" && message.content.some((block) => block.type === "thinking")));

  const view = await configureThinking("test", "off");
  assert.ok(view.runtime);
  assert.equal(view.runtime.thinkingLevel, "off");
  assert.equal(view.runtime.reasoning, true); // capability is not the on/off switch
  let hiddenThinking = "";
  const off = await runChat([], "off", { onDelta: () => {}, onThinkingDelta: (delta) => hiddenThinking += delta }, new AbortController().signal);
  assert.equal(hiddenThinking, "");
  assert.equal(off.thinking, "");
  await assert.rejects(configureThinking("stale-model", "high"), /模型已切换/);
  await assert.rejects(configureThinking("test", "extreme"), /思考强度/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(runChat([], "cancelled", { onDelta: () => {} }, aborted.signal), { name: "AbortError" });
  assert.equal(requests, 3);
});
