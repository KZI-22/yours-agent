import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { listModels } from "./model-list.js";
import { providerPresets } from "./presets.js";
import { chatProviders } from "./providers/index.js";
import { createRegistry } from "./runtime.js";

const channels = [
  ["volcengine-ark", "https://ark.cn-beijing.volces.com/api/v3", 6],
  ["ark-coding-plan", "https://ark.cn-beijing.volces.com/api/coding/v3", 8],
  ["ark-agent-plan", "https://ark.cn-beijing.volces.com/api/plan/v3", 8],
  ["aliyun-qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1", 8],
  ["tencent-tokenhub", "https://tokenhub.tencentmaas.com/v1", 38],
] as const;

test("LLM Space catalogs resolve to one native Pi route per channel", async () => {
  const registry = createRegistry({}, new InMemoryCredentialStore());
  const presets = providerPresets(registry);
  const ids = chatProviders().map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [provider, baseUrl, count] of channels) {
    const rows = presets.filter((p) => p.baseUrl === baseUrl);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, provider);
    assert.equal(rows[0].group, "国内");
    assert.equal(rows[0].custom, false);
    const { models } = await listModels({ provider, catalogOnly: true }, registry);
    assert.equal(new Set(models.map((m) => m.id)).size, count);
    for (const row of models) {
      const model = registry.getModel(provider, row.id)!;
      assert.equal(model.api, "openai-completions");
      assert.equal(model.provider, provider);
      assert.equal(model.baseUrl, baseUrl);
    }
  }
  assert.ok(registry.getModel("ark-coding-plan", "kimi-k2.7-code"));
  assert.ok(!registry.getModel("ark-agent-plan", "kimi-k2.7-code"));
  assert.ok(registry.getModel("ark-agent-plan", "kimi-k3"));
  assert.ok(!registry.getModel("ark-coding-plan", "kimi-k3"));
});

test("same-name Ark models use their own plan credentials and URLs", async () => {
  const store = new InMemoryCredentialStore();
  const registry = createRegistry({
    ARK_API_KEY: "ordinary", ARK_CODING_PLAN_API_KEY: "coding", ARK_AGENT_PLAN_API_KEY: "agent",
  }, store);
  for (const [provider, key] of Object.entries({
    "volcengine-ark": "ordinary", "ark-coding-plan": "coding", "ark-agent-plan": "agent",
  })) {
    const model = registry.getModel(provider, "doubao-seed-evolving")!;
    assert.equal((await registry.getAuth(model))?.auth.apiKey, key);
    await store.modify(provider, async () => ({ type: "api_key", key: "saved-" + key }));
    assert.equal((await registry.getAuth(model))?.auth.apiKey, "saved-" + key);
  }
});

test("environment aliases work without sharing saved keys across channels", async () => {
  const store = new InMemoryCredentialStore();
  await store.modify("volcengine-ark", async () => ({ type: "api_key", key: "saved" }));
  const registry = createRegistry({ ARK_API_KEY: "fallback", TOKEN_HUB_API_KEY: "alias" }, store);
  for (const id of ["ark-coding-plan", "ark-agent-plan"]) {
    assert.equal((await registry.getAuth(id))?.auth.apiKey, "fallback");
    assert.equal(await createRegistry({}, store).getAuth(id), undefined);
  }
  assert.equal((await registry.getAuth("tencent-tokenhub"))?.auth.apiKey, "alias");
  assert.equal(await registry.getAuth("aliyun-qwen"), undefined);
});
