import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createRegistry } from "./runtime.js";
import { listModels, parseModelList } from "./model-list.js";

const registry = createRegistry({}, new InMemoryCredentialStore());

test("model list parsers handle OpenAI, Anthropic, Google and Ollama shapes", () => {
  const openai = parseModelList({ data: [{ id: "gpt-4.1" }, { id: "o3" }] }, "openai-completions");
  assert.deepEqual(openai.map((model) => model.id), ["gpt-4.1", "o3"]);

  const anthropic = parseModelList(
    { data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }] },
    "anthropic-messages",
  );
  assert.equal(anthropic[0]?.name, "Claude Sonnet 4.6");

  const google = parseModelList({
    models: [
      { name: "models/gemini-2.5-flash", inputTokenLimit: 1_000_000, outputTokenLimit: 8_192, supportedGenerationMethods: ["generateContent"] },
      { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
    ],
  }, "google-generative-ai");
  assert.deepEqual(google.map((model) => model.id), ["gemini-2.5-flash"]);
  assert.equal(google[0]?.contextWindow, 1_000_000);
  assert.equal(google[0]?.name, undefined);

  const ollama = parseModelList({ models: [{ name: "llama3.2:latest" }] }, "openai-completions");
  assert.deepEqual(ollama.map((model) => model.id), ["llama3.2:latest"]);
});

test("vendor display names stay separate from resource IDs", () => {
  const parsed = parseModelList({ data: { models: [
    { id: "a", name: " Vendor A " },
    { model: "b", name: "Vendor B" },
    { name: "models/c", displayName: "Vendor C" },
    { id: "d", name: "d", label: "Vendor D" },
    { id: "e", name: "e" },
    { id: "f", name: "  " },
  ] } }, "openai-completions");
  assert.deepEqual(parsed.map(({ id, name }) => [id, name]), [
    ["a", "Vendor A"], ["b", "Vendor B"], ["c", "Vendor C"],
    ["d", "Vendor D"], ["e", undefined], ["f", undefined],
  ]);
});

test("live names override catalog names without replacing pi protocol or limits", async (t) => {
  const provider = "opencode-go";
  const id = "deepseek-v4.1-flash";
  const known = registry.getModel(provider, id)!;
  const server = createServer((_req, res) => {
    res.end(JSON.stringify({ data: [
      { id, name: "DeepSeek V4.1 Flash 1214", context_length: 123, max_output_tokens: 45 },
      { id: "vendor-only" },
    ] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const result = await listModels({
    provider, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test-key",
  }, registry);
  assert.equal(result.source, "live");
  assert.deepEqual(result.models.find((model) => model.id === id), {
    id, name: "DeepSeek V4.1 Flash 1214", api: known.api,
    contextWindow: known.contextWindow, maxTokens: known.maxTokens,
    reasoning: known.reasoning, vision: known.input.includes("image"),
    known: true, source: "live",
  });
  assert.equal(result.models.find((model) => model.id === "vendor-only")?.name, "vendor-only");
});

test("custom relay listing uses its own limits even for IDs shared with registered providers", async (t) => {
  let headers: IncomingHttpHeaders = {};
  const server = createServer((req, res) => {
    headers = req.headers;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "gpt-4.1", name: "Relay GPT", context_length: 64000, max_output_tokens: 2048 },
        { id: "relay-only-model" },
        { id: "deepseek-v4-1-flash-261017" },
        { id: "text-embedding-3-small" },
      ],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const result = await listModels({
    provider: "custom",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "relay-secret",
  }, registry);

  assert.equal(result.source, "live");
  assert.equal(headers.authorization, "Bearer relay-secret");
  assert.deepEqual(result.models.map((model) => model.id), ["deepseek-v4-1-flash-261017", "gpt-4.1", "relay-only-model"]);
  assert.equal(result.models.find((m) => m.id === "deepseek-v4-1-flash-261017")?.known, false);
  const gpt = result.models.find((model) => model.id === "gpt-4.1")!;
  assert.equal(gpt.known, false);
  assert.equal(gpt.name, "Relay GPT");
  assert.equal(gpt.contextWindow, 64_000);
  assert.equal(gpt.maxTokens, 2048);
  assert.equal(gpt.api, undefined);
  const unknown = result.models.find((model) => model.id === "relay-only-model")!;
  assert.equal(unknown.known, false);
  assert.equal(unknown.contextWindow, 128_000);
});

test("native Anthropic listing uses x-api-key and Anthropic version headers", async (t) => {
  let headers: IncomingHttpHeaders = {};
  let url = "";
  const server = createServer((req, res) => {
    headers = req.headers;
    url = req.url ?? "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const result = await listModels({
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: "anthropic-secret",
  }, registry);

  assert.equal(result.source, "live");
  assert.equal(url, "/v1/models");
  assert.equal(headers["x-api-key"], "anthropic-secret");
  assert.equal(headers["anthropic-version"], "2023-06-01");
  assert.equal(result.models[0]?.id, "claude-sonnet-4-6");
});

test("native Google listing filters by generateContent and keeps token limits", async (t) => {
  let headers: IncomingHttpHeaders = {};
  const server = createServer((req, res) => {
    headers = req.headers;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      models: [
        { name: "models/gemini-2.5-flash", inputTokenLimit: 1_000_000, outputTokenLimit: 8_192, supportedGenerationMethods: ["generateContent"] },
        { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
      ],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const result = await listModels({
    provider: "google",
    api: "google-generative-ai",
    baseUrl: `http://127.0.0.1:${port}/v1beta`,
    apiKey: "google-secret",
  }, registry);

  assert.equal(result.source, "live");
  assert.equal(headers["x-goog-api-key"], "google-secret");
  assert.deepEqual(result.models.map((model) => model.id), ["gemini-2.5-flash"]);
  assert.equal(result.models[0]?.name, registry.getModel("google", "gemini-2.5-flash")?.name);
});

test("invalid keys fall back to the built-in catalog instead of breaking the dialog", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => { server.closeAllConnections(); server.close(); });

  const result = await listModels({
    provider: "deepseek",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "bad-key",
  }, registry);

  assert.equal(result.source, "catalog");
  assert.match(result.warning ?? "", /Key 无效/);
  assert.ok(result.models.length > 0);
  assert.ok(result.models.every((model) => model.source === "catalog"));
});

test("catalogOnly never performs a network request", async () => {
  const result = await listModels({ provider: "deepseek", catalogOnly: true }, registry);
  assert.equal(result.source, "catalog");
  assert.ok(result.models.length > 0);
});

test("unsafe base URLs are rejected before any request is made", async () => {
  await assert.rejects(
    listModels({ provider: "custom", api: "openai-completions", baseUrl: "file:///etc/passwd" }, registry),
    /http\(s\)/,
  );
  await assert.rejects(
    listModels({ provider: "custom", api: "openai-completions", baseUrl: "https://u:p@localhost/v1" }, registry),
    /内嵌/,
  );
});

test("OAuth catalog respects Pi account filters without refreshing or sending a token", async () => {
  const store = new InMemoryCredentialStore();
  const models = createRegistry({}, store);
  const provider = "github-copilot";
  const allowed = models.getModels(provider)[0].id;
  await store.modify(provider, async () => ({
    type: "oauth", access: "fake", refresh: "fake", expires: 0, availableModelIds: [allowed],
  }));
  const result = await listModels({ provider }, models);
  assert.equal(result.source, "catalog");
  assert.deepEqual(result.models.map((row) => row.id), [allowed]);
  assert.equal((await store.read(provider))?.type, "oauth");
});
