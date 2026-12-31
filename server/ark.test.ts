import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { arkProvider } from "./providers/ark.js";
import { listModels } from "./model-list.js";
import { providerPresets } from "./presets.js";
import { buildRuntime, createRegistry } from "./runtime.js";
import { FileCredentialStore } from "./credentials.js";
import { migrateProviderSettings } from "./settings-migrations.js";
import { modelCredentialId, readSettingsSync, runtimeEnv, saveKey, validateSettings, withActiveModel, writeSettings } from "./settings.js";

const provider = "volcengine-ark";
const baseUrl = "https://ark.cn-beijing.volces.com/api/v3";
const model = "deepseek-v4-1-flash-261017";

test("the standalone Ark provider needs only the Pi registry for auth and payload generation", async () => {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(provider, async () => ({ type: "api_key", key: "test-only" }));
  const models = createModels({ credentials });
  models.setProvider(arkProvider());
  const selected = models.getModel(provider, model)!;
  assert.equal(selected.baseUrl, baseUrl);
  assert.equal((await models.getAuth(selected))?.auth.apiKey, "test-only");
  assert.deepEqual(selected, buildRuntime({ CHAT_PROVIDER: provider, CHAT_MODEL: model }, credentials).model);
  let payload: Record<string, unknown> | undefined;
  const request = models.streamSimple(selected, {
    messages: [{ role: "user", content: "ping", timestamp: 0 }],
  }, {
    reasoning: "high",
    onPayload: (body) => { payload = body as Record<string, unknown>; throw new Error("offline inspection"); },
    fetch: async () => { throw new Error("unexpected network access"); },
  });
  await request.result();
  assert.equal(payload?.model, model);
  assert.equal(payload?.reasoning_effort, "high");
  assert.deepEqual(payload?.thinking, { type: "enabled" });
});

test("Ark appears once in settings and uses the same catalog as the Pi runtime", async () => {
  const registry = createRegistry({}, new InMemoryCredentialStore());
  const rows = providerPresets(registry).filter((p) => p.baseUrl === baseUrl);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, provider);
  assert.equal(rows[0].group, "国内");
  assert.equal(rows[0].custom, false);
  assert.equal(rows[0].defaultApi, "openai-completions");
  const result = await listModels({ provider, catalogOnly: true }, registry);
  const entry = result.models.find((m) => m.id === model);
  assert.equal(entry?.reasoning, true);
  assert.equal(entry?.api, rows[0].defaultApi);
  assert.deepEqual(registry.getModel(provider, model)?.thinkingLevelMap,
    registry.getModel("deepseek", "deepseek-flash")?.thinkingLevelMap);
});

test("Pi resolves the saved Ark credential before ARK_API_KEY and isolates old custom keys", async () => {
  const store = new InMemoryCredentialStore();
  const env = { CHAT_PROVIDER: provider, CHAT_MODEL: model, CHAT_API_KEY: "custom-test", OPENAI_API_KEY: "openai-test" };
  const missing = buildRuntime(env, store);
  assert.equal(await missing.models.getAuth(missing.model), undefined);
  const native = buildRuntime({ ...env, ARK_API_KEY: "ark-test" }, store);
  assert.equal((await native.models.getAuth(native.model))?.auth.apiKey, "ark-test");
  await store.modify(provider, async () => ({ type: "api_key", key: "saved-test" }));
  assert.equal((await native.models.getAuth(native.model))?.auth.apiKey, "saved-test");

  const settings = validateSettings({ provider: "custom", api: "openai-completions", baseUrl, model }, () => false);
  const legacy = buildRuntime(runtimeEnv(settings, "custom-test", { ARK_API_KEY: "ark-test" }), store);
  assert.equal((await legacy.models.getAuth(legacy.model))?.auth.apiKey, "custom-test");
  assert.equal(legacy.model.compat, undefined);
  assert.equal(legacy.model.baseUrl, baseUrl);
  assert.equal(legacy.info.mode, "custom");
});

test("Ark deployment IDs retain per-model overrides and do not mutate the built-in catalog", () => {
  const store = new InMemoryCredentialStore();
  const env = { CHAT_PROVIDER: provider, CHAT_MODEL: "ep-account" };
  const deployment = buildRuntime(env, store);
  assert.deepEqual(deployment.info.thinkingLevels, ["off", "high"]);
  assert.equal(deployment.info.canConfigureThinking, true);
  assert.equal(deployment.info.thinkingLevel, "off");
  assert.equal(deployment.models.getModel(provider, env.CHAT_MODEL)?.baseUrl, baseUrl);
  const live = buildRuntime({ ...env, CHAT_THINKING: "high" }, store, {
    id: env.CHAT_MODEL, api: "openai-completions", reasoning: true, contextWindow: 64_000, maxTokens: 4_096,
  });
  assert.equal(live.info.thinkingLevel, "high");
  assert.equal(live.model.contextWindow, 64_000);
  assert.equal(live.model.maxTokens, 4_096);
  assert.equal(createRegistry({}, store).getModel(provider, env.CHAT_MODEL), undefined);
});

test("custom mode never activates Ark, even with the same URL, protocol and model", () => {
  for (const [url, api] of [
    [baseUrl.replace("volces.com", "volces.com.example"), "openai-completions"],
    [baseUrl, "openai-completions"],
    [baseUrl, "openai-responses"],
    [baseUrl, "anthropic-messages"],
  ]) {
    const rt = buildRuntime({ CHAT_MODE: "custom", CHAT_BASE_URL: url, CHAT_API: api, CHAT_MODEL: model },
      new InMemoryCredentialStore());
    assert.equal(rt.model.compat, undefined);
    assert.equal(rt.model.reasoning, false);
  }
});

test("only the old exact Ark preset migrates and keeps its account, entries and limits", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yours-ark-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new FileCredentialStore(path.join(dir, "auth.json"));
  const file = path.join(dir, "settings.json");
  const saved = validateSettings({
    provider: "custom", api: "openai-completions", baseUrl, model, thinkingLevel: "low",
    models: [{ id: model, vision: true }, { id: "ep-old", contextWindow: 64000, maxTokens: 1024 }],
  }, () => false);
  const old = { ...saved, version: 1 as const };
  await saveKey("custom", "legacy-test", store);
  for (const config of [saved, { ...old, allowNoKey: true }, { ...old, api: "openai-responses" as const },
    { ...old, baseUrl: baseUrl + "/proxy" }, { ...old, baseUrl: baseUrl.replace("/api/v3", "/api/coding/v3") }]) {
    await writeSettings(config, file);
    assert.equal(await migrateProviderSettings(file, store), false);
    assert.deepEqual(readSettingsSync(file), JSON.parse(JSON.stringify(config)));
    assert.equal(await store.read(provider), undefined);
  }
  await writeSettings(old, file);
  await saveKey(provider, "separate-test", store);
  assert.equal(await migrateProviderSettings(file, store), false);
  assert.equal(readSettingsSync(file)?.provider, "custom");
  assert.deepEqual(await store.read(provider), { type: "api_key", key: "separate-test" });
  await store.delete(provider);
  await saveKey(modelCredentialId("custom", baseUrl), "scoped-test", store);
  assert.equal(await migrateProviderSettings(file, store), true);
  assert.equal(await migrateProviderSettings(file, store), false);
  const next = readSettingsSync(file)!;
  assert.equal(next.provider, provider);
  assert.equal(next.version, 2);
  assert.equal(next.baseUrl, undefined);
  assert.equal(next.model, model);
  assert.equal(next.vision, true);
  assert.equal(next.thinkingLevel, "low");
  assert.ok(!JSON.stringify(next).includes("scoped-test"));
  assert.equal(withActiveModel(next, "ep-old").maxTokens, 1024);
  const rt = buildRuntime(runtimeEnv(next, undefined, {}), store);
  assert.equal((await rt.models.getAuth(rt.model))?.auth.apiKey, "scoped-test");
  assert.equal(rt.info.mode, "pi");
  assert.equal(rt.model.provider, provider);
});
