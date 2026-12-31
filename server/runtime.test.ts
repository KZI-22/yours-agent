import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { buildRuntime as realBuildRuntime, createRegistry as realCreateRegistry, modelCatalog, providerCatalog } from "./runtime.js";

import { streamModel } from "./model-request.js";
import { providerRoute } from "./presets.js";
import { clampThinkingLevel, getSupportedThinkingLevels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
const buildRuntime = (env: Record<string, string | undefined>) => realBuildRuntime(env, new InMemoryCredentialStore());
const createRegistry = (env: Record<string, string | undefined>) => realCreateRegistry(env, new InMemoryCredentialStore());

const registry = createRegistry({});
const firstModel = (provider: string) => registry.getModels(provider)[0]!.id;
const nativeEnv = (provider: string) => ({ CHAT_MODE: "pi", CHAT_PROVIDER: provider, CHAT_MODEL: firstModel(provider) });

test("runtime requires a provider and infers pi when mode is absent", () => {
  assert.throws(() => buildRuntime({}), /requires CHAT_PROVIDER/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "demo" }), /Unknown CHAT_MODE/);
  const runtime = buildRuntime({ CHAT_PROVIDER: "google", CHAT_MODEL: "gemini-2.5-flash" });
  assert.equal(runtime.info.mode, "pi");
  assert.equal(runtime.model.api, "google-generative-ai");
});

test("every pi provider is registered and every chat catalog can be selected without a custom model", () => {
  const all = registry.getProviders();
  assert.ok(all.length >= 40);
  for (const provider of all) {
    if (!registry.getModels(provider.id).length) continue;
    const runtime = buildRuntime(nativeEnv(provider.id));
    const known = registry.getModels(provider.id)[0]!;
    assert.equal(runtime.model.provider, provider.id);
    assert.equal(runtime.model.api, known.api);
    assert.equal(runtime.model.contextWindow, known.contextWindow);
    assert.equal(runtime.model.maxTokens, known.maxTokens);
    assert.equal(runtime.model.reasoning, known.reasoning);
    assert.deepEqual(runtime.model.compat, known.compat);
    assert.equal(runtime.info.thinkingLevel, clampThinkingLevel(known, "off"));
    assert.deepEqual(runtime.model.thinkingLevelMap, known.thinkingLevelMap);
  }
});

test("native OpenAI uses Responses; legacy OpenAI keeps Completions", () => {
  const native = buildRuntime({ CHAT_MODE: "pi", CHAT_PROVIDER: "openai", CHAT_MODEL: "gpt-4.1" });
  assert.equal(native.model.api, "openai-responses");
  const legacy = buildRuntime({ CHAT_MODE: "openai", CHAT_MODEL: "gpt-4.1" });
  assert.equal(legacy.model.api, "openai-completions");
  assert.equal(legacy.model.baseUrl, "https://api.openai.com/v1");
  assert.equal(legacy.model.contextWindow, native.model.contextWindow);
  assert.equal(buildRuntime({ CHAT_MODE: "anthropic" }).model.api, "anthropic-messages");
});

test("CHAT_MODE can be a native provider ID, but typos/conflicts are rejected", () => {
  assert.equal(buildRuntime({ CHAT_MODE: "deepseek", CHAT_MODEL: firstModel("deepseek") }).info.providerId, "deepseek");
  assert.throws(() => buildRuntime({ CHAT_MODE: "deepssek" }), /Unknown CHAT_MODE/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "pi", CHAT_PROVIDER: "not-real", CHAT_MODEL: "x" }), /Unknown CHAT_PROVIDER/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "pi" }), /requires CHAT_PROVIDER/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "pi", CHAT_PROVIDER: "google" }), /CHAT_MODEL is required/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "pi", CHAT_PROVIDER: "google", CHAT_MODEL: "not-real" }), /Unknown chat model/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "google", CHAT_PROVIDER: "openai", CHAT_MODEL: "x" }), /different providers/);
  assert.throws(() => buildRuntime({ CHAT_MODE: "openai", CHAT_PROVIDER: "google" }), /Use CHAT_MODE=pi/);
});

test("provider auth resolves the native env variables, not a generic OpenAI key", async () => {
  const cases = [
    ["google", "GEMINI_API_KEY"], ["deepseek", "DEEPSEEK_API_KEY"],
    ["moonshotai", "MOONSHOT_API_KEY"], ["minimax", "MINIMAX_API_KEY"],
    ["openrouter", "OPENROUTER_API_KEY"], ["groq", "GROQ_API_KEY"],
    ["mistral", "MISTRAL_API_KEY"], ["xai", "XAI_API_KEY"],
  ];
  for (const [provider, keyName] of cases) {
    const runtime = buildRuntime({ ...nativeEnv(provider!), [keyName!]: "local-test-key", OPENAI_API_KEY: "wrong-key" });
    const auth = await runtime.models.getAuth(runtime.model);
    assert.equal(auth?.auth.apiKey, "local-test-key", provider);
  }
  const missing = buildRuntime({ ...nativeEnv("deepseek"), OPENAI_API_KEY: "wrong-key" });
  assert.equal(await missing.models.getAuth(missing.model), undefined);
});

test("pi retains AWS, Azure, Vertex and Anthropic token auth", async () => {
  const aws = buildRuntime({ ...nativeEnv("amazon-bedrock"), AWS_PROFILE: "local-test-profile" });
  assert.equal((await aws.models.getAuth(aws.model))?.source, "AWS_PROFILE");
  const azure = buildRuntime({ ...nativeEnv("azure"), AZURE_OPENAI_API_KEY: "local-test-key", AZURE_OPENAI_BASE_URL: "https://test.openai.azure.com" });
  assert.equal((await azure.models.getAuth(azure.model))?.auth.apiKey, "local-test-key");
  const vertex = buildRuntime({ ...nativeEnv("google-vertex"), GOOGLE_CLOUD_API_KEY: "local-test-key" });
  assert.equal((await vertex.models.getAuth(vertex.model))?.auth.apiKey, "local-test-key");
  const anthropic = buildRuntime({ ...nativeEnv("anthropic"), ANTHROPIC_AUTH_TOKEN: "test-token" });
  assert.equal((await anthropic.models.getAuth(anthropic.model))?.auth.headers?.Authorization, "Bearer test-token");
});

test("custom API/env indirection, unknown models and explicit local keyless endpoints", async () => {
  const env = { CHAT_MODE: "custom", CHAT_API: "openai-responses", CHAT_BASE_URL: "http://127.0.0.1:9999/v1", CHAT_MODEL: "my-unlisted-model" };
  const missing = buildRuntime(env);
  assert.equal(await missing.models.getAuth(missing.model), undefined);
  const keyed = buildRuntime({ ...env, CHAT_API_KEY_ENV: "MY_GATEWAY_KEY", MY_GATEWAY_KEY: "local-test-key" });
  assert.equal((await keyed.models.getAuth(keyed.model))?.auth.apiKey, "local-test-key");
  const local = buildRuntime({ ...env, CHAT_ALLOW_NO_KEY: "true" });
  assert.equal((await local.models.getAuth(local.model))?.source, "keyless local endpoint");
  assert.throws(() => buildRuntime({ ...env, CHAT_API: "invalid" }), /Unsupported CHAT_API/);
  assert.throws(() => buildRuntime({ ...env, CHAT_BASE_URL: "" }), /requires CHAT_BASE_URL/);
  assert.throws(() => buildRuntime({ ...env, CHAT_BASE_URL: "file:///tmp/model" }), /HTTP\(S\)/);
  assert.throws(() => buildRuntime({ ...env, CHAT_BASE_URL: "http://user:password@localhost" }), /embedded credentials/);
});

test("reasoning and context/output limits are configurable and validated", () => {
  const env = { ...nativeEnv("deepseek"), CHAT_REASONING: "true", CHAT_THINKING: "high", CHAT_CONTEXT_WINDOW: "64000", CHAT_MAX_TOKENS: "2048" };
  const runtime = buildRuntime(env);
  assert.equal(runtime.model.contextWindow, 64000);
  assert.equal(runtime.streamOptions.maxTokens, 2048);
  assert.equal(runtime.streamOptions.reasoning, "high");
  assert.equal(buildRuntime({ ...env, CHAT_THINKING: "max" }).info.thinkingLevel, "max");
  assert.throws(() => buildRuntime({ ...env, CHAT_THINKING: "invalid" }), /CHAT_THINKING/);
  assert.throws(() => buildRuntime({ ...env, CHAT_REASONING: "false" }), /does not support reasoning/);
  assert.throws(() => buildRuntime({ ...env, CHAT_MAX_TOKENS: "0" }), /positive integer/);
  assert.throws(() => buildRuntime({ ...env, CHAT_MAX_TOKENS: "2.5" }), /positive integer/);
  assert.throws(() => buildRuntime({ ...env, CHAT_MAX_TOKENS: "64001" }), /must not exceed/);
  assert.throws(() => buildRuntime({ ...env, CHAT_REASONING: "yes" }), /true or false/);
});

test("image input follows the catalog and can be overridden per model", () => {
  const google = { CHAT_MODE: "pi", CHAT_PROVIDER: "google", CHAT_MODEL: "gemini-2.5-flash" };
  assert.equal(buildRuntime(google).info.vision, true);
  assert.equal(buildRuntime({ ...google, CHAT_VISION: "false" }).info.vision, false);
  const custom = { CHAT_MODE: "custom", CHAT_API: "openai-completions", CHAT_BASE_URL: "http://127.0.0.1:9999/v1", CHAT_MODEL: "relay" };
  assert.equal(buildRuntime(custom).info.vision, false);
  const visionCustom = buildRuntime({ ...custom, CHAT_VISION: "true" });
  assert.equal(visionCustom.info.vision, true);
  assert.deepEqual(visionCustom.model.input, ["text", "image"]);
  assert.throws(() => buildRuntime({ ...custom, CHAT_VISION: "maybe" }), /true or false/);
});

test("public catalogs and runtime info do not expose credentials", () => {
  const runtime = buildRuntime({ ...nativeEnv("deepseek"), DEEPSEEK_API_KEY: "do-not-leak-me" });
  const serialized = JSON.stringify([runtime.info, providerCatalog(runtime.models), modelCatalog(runtime.models)]);
  assert.ok(!serialized.includes("do-not-leak-me"));
  for (const model of modelCatalog(runtime.models)) assert.ok(!("headers" in model));
  assert.equal(providerCatalog(runtime.models).length, registry.getProviders().length);
});

test("missing native credentials surface as a pi stream error", async () => {
  const runtime = buildRuntime(nativeEnv("deepseek"));
  const agent = new Agent({
    initialState: { model: runtime.model },
    streamFn: (model, context, options) => runtime.models.streamSimple(model, context, options),
  });
  await agent.prompt("ping");
  const message = agent.state.messages.at(-1) as { stopReason?: string; errorMessage?: string };
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /not configured/);
});

const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;

// Real SDKs + real pi Agent loop; only the network endpoint is local and scripted.
test("native and custom providers stream through the real pi Agent loop", { timeout: 30000 }, async (t) => {
  const requests: { url: string; headers: IncomingHttpHeaders; body: Record<string, any> }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (req.url!.includes("/chat/completions")) {
      res.write(sse({ id: "test", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] }));
      res.write(sse({ id: "test", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      res.end("data: [DONE]\n\n");
    } else if (req.url!.includes("/responses")) {
      const item = { type: "message", id: "msg_test", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello", annotations: [] }] };
      for (const event of [
        { type: "response.created", response: { id: "resp_test" } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "resp_test", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]) res.write(sse(event, event.type));
      res.end();
    } else if (req.url!.includes("/messages")) {
      for (const event of [
        { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "test", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]) res.write(sse(event, event.type));
      res.end();
    } else if (req.url!.includes("streamGenerateContent")) {
      res.end(sse({ candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }));
    } else { res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const cases = [
    ...[
      ["aliyun-qwen", "qwen3.8-max", "DASHSCOPE_API_KEY"],
      ["tencent-tokenhub", "deepseek/deepseek-v4-pro", "TOKENHUB_API_KEY"],
      ["ark-coding-plan", "doubao-seed-evolving", "ARK_CODING_PLAN_API_KEY"],
      ["ark-agent-plan", "doubao-seed-evolving", "ARK_AGENT_PLAN_API_KEY"],
    ].map(([provider, model, key]) => ({
      name: provider, env: { CHAT_PROVIDER: provider, CHAT_MODEL: model, CHAT_THINKING: "high", [key]: "local-test-key" },
      path: "/chat/completions", keyHeader: "authorization",
    })),
    { name: "Ark deployment", env: { CHAT_PROVIDER: "volcengine-ark", CHAT_MODEL: "ep-local",
      ARK_API_KEY: "local-test-key", CHAT_REASONING: "true", CHAT_THINKING: "high" }, path: "/chat/completions", keyHeader: "authorization" },
    { name: "DeepSeek native Completions", env: { ...nativeEnv("deepseek"), DEEPSEEK_API_KEY: "local-test-key" }, path: "/chat/completions", keyHeader: "authorization" },
    { name: "OpenAI native Responses", env: { CHAT_MODE: "pi", CHAT_PROVIDER: "openai", CHAT_MODEL: "gpt-4.1", OPENAI_API_KEY: "local-test-key" }, path: "/responses", keyHeader: "authorization" },
    { name: "Anthropic native Messages", env: { CHAT_MODE: "pi", CHAT_PROVIDER: "anthropic", CHAT_MODEL: "claude-sonnet-4-6", ANTHROPIC_API_KEY: "local-test-key" }, path: "/messages", keyHeader: "x-api-key" },
    { name: "Legacy Anthropic bearer auth", env: { CHAT_MODE: "anthropic", CHAT_MODEL: "claude-sonnet-4-6", ANTHROPIC_AUTH_TOKEN: "local-test-key" }, path: "/messages", keyHeader: "authorization" },
    { name: "Google native Gemini", env: { CHAT_MODE: "pi", CHAT_PROVIDER: "google", CHAT_MODEL: "gemini-2.5-flash", GEMINI_API_KEY: "local-test-key" }, path: "streamGenerateContent", keyHeader: "x-goog-api-key" },
    ...(["opencode-go", "opencode", "openrouter", "fireworks"] as const).map((provider) => ({
      name: provider, env: { CHAT_MODE: "pi", CHAT_PROVIDER: provider,
        CHAT_MODEL: registry.getModels(provider).find((entry) => entry.api === "openai-completions")!.id,
        OPENCODE_API_KEY: "local-test-key", OPENROUTER_API_KEY: "local-test-key", FIREWORKS_API_KEY: "local-test-key" },
      path: "/chat/completions", keyHeader: "authorization",
    })),
    ...(["openai-completions", "openai-responses", "anthropic-messages"] as const).map((api) => ({
      name: `Custom ${api}`, env: { CHAT_MODE: "custom", CHAT_API: api, CHAT_MODEL: "my-model", CHAT_API_KEY: "local-test-key" },
      path: api === "openai-completions" ? "/chat/completions" : api === "openai-responses" ? "/responses" : "/messages",
      keyHeader: api === "anthropic-messages" ? "x-api-key" : "authorization",
    })),
  ];
  for (const entry of cases) await t.test(entry.name, async () => {
    const runtime = buildRuntime({ ...entry.env, CHAT_BASE_URL: baseUrl, CHAT_MAX_TOKENS: "1024" });
    const agent = new Agent({
      initialState: { systemPrompt: "Test", model: runtime.model, thinkingLevel: runtime.info.thinkingLevel },
      streamFn: (model, context, options) => streamModel(runtime, model, context, options),
      sessionId: "chat-id",
    });
    let text = "";
    agent.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") text += event.assistantMessageEvent.delta;
    });
    await agent.prompt("ping");
    assert.equal(text, "hello", JSON.stringify(agent.state.messages.at(-1)));
    const request = requests.at(-1)!;
    const provider = runtime.model.provider;
    if (provider === "aliyun-qwen") {
      assert.equal(request.body.enable_thinking, true);
      assert.equal(request.body.reasoning_effort, "xhigh");
    }
    if (provider === "tencent-tokenhub") {
      assert.equal(request.body.max_tokens, 1024);
      assert.equal(request.body.reasoning_effort, undefined);
    }
    assert.equal(request.headers["x-opencode-session"], provider.startsWith("opencode") ? "chat-id" : undefined);
    if (provider === "volcengine-ark") {
      assert.deepEqual(request.body.thinking, { type: "enabled" });
      assert.equal(request.body.reasoning_effort, undefined);
      assert.equal(request.body.max_tokens, 1024);
      assert.equal(request.body.store, undefined);
    }
    if (provider === "openrouter") assert.equal(request.headers["x-session-id"], "chat-id");
    if (provider === "fireworks") assert.equal(request.headers["x-session-affinity"], "chat-id");
    if (provider === "openai") assert.equal(request.body.prompt_cache_key, "chat-id");
    assert.ok(request.url.includes(entry.path), request.url);
    assert.equal(request.body.model ?? runtime.model.id, runtime.model.id);
    assert.ok(String(request.headers[entry.keyHeader]).includes("local-test-key"));
    assert.equal(request.body.max_tokens ?? request.body.max_completion_tokens ?? request.body.max_output_tokens ?? request.body.generationConfig?.maxOutputTokens, 1024);
  });
});

test("unknown models use the chosen API's endpoint on mixed-protocol providers", () => {
  for (const provider of registry.getProviders()) {
    const models = provider.getModels();
    const apis = new Set(models.map((model) => model.api));
    if (apis.size <= 1) continue;
    for (const api of apis) {
      const rt = realBuildRuntime({ CHAT_MODE: "pi", CHAT_PROVIDER: provider.id, CHAT_MODEL: "unlisted" },
        new InMemoryCredentialStore(), { id: "unlisted", api });
      assert.equal(rt.model.api, api);
      assert.equal(rt.model.baseUrl, models.find((m) => m.api === api)?.baseUrl);
      assert.equal(rt.model.thinkingLevelMap, undefined);
    }
  }
});

test("an unsupported thinking level follows Pi's capability map", () => {
  const rt = buildRuntime({ ...nativeEnv("deepseek"), CHAT_THINKING: "medium" });
  assert.equal(rt.info.thinkingLevel, clampThinkingLevel(rt.model, "medium"));
  assert.equal(rt.streamOptions.reasoning, rt.info.thinkingLevel);
});

test("Pi catalog, mixed API routes and thinking choices stay consistent across every model", () => {
  for (const provider of registry.getProviders()) {
    const models = provider.getModels();
    if (!models.length) continue;
    const route = providerRoute(registry, provider.id);
    assert.ok(models.some((m) => m.api === route.api && (m.baseUrl || undefined) === (route.baseUrl || undefined)), provider.id);
    for (const model of models) {
      const env = { CHAT_MODE: "pi", CHAT_PROVIDER: provider.id, CHAT_MODEL: model.id };
      const rt = buildRuntime(env);
      assert.equal(rt.model.api, model.api);
      assert.equal(rt.model.baseUrl, model.baseUrl);
      assert.deepEqual(rt.model.compat, model.compat);
      assert.deepEqual(rt.info.thinkingLevels, getSupportedThinkingLevels(model));
      assert.equal(rt.info.thinkingLevel, clampThinkingLevel(model, "off"));
    }
  }
});
