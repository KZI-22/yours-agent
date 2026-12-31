import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "./credentials.js";
import { buildRuntime } from "./runtime.js";
import {
  CUSTOM_PROVIDER_ID,
  customCredential,
  modelCredentialId,
  maskKey,
  readKey,
  readKeySync,
  readSettingsSync,
  runtimeEnv,
  saveKey,
  settingsEnv,
  settingsModels,
  validateSettings,
  withActiveModel,
  writeSettings,
  type StoredSettings,
} from "./settings.js";

const known = (id: string) => ["deepseek", "openai", "anthropic", "google", "moonshotai"].includes(id);

test("settings validation enforces provider, protocol, URL and limits", () => {
  const native = validateSettings({
    provider: "deepseek",
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com/",
    contextWindow: 64_000,
    maxTokens: 2_048,
  }, known);
  assert.equal(native.version, 2);
  assert.equal(native.baseUrl, "https://api.deepseek.com");

  const custom = validateSettings({
    provider: CUSTOM_PROVIDER_ID,
    api: "anthropic-messages",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "local-model",
    allowNoKey: true,
  }, known);
  assert.equal(custom.api, "anthropic-messages");
  assert.equal(custom.allowNoKey, true);

  assert.throws(() => validateSettings({ provider: "nope", model: "x" }, known), /未知厂商/);
  assert.throws(() => validateSettings({ provider: "deepseek" }, known), /模型 ID/);
  assert.throws(
    () => validateSettings({ provider: CUSTOM_PROVIDER_ID, api: "openai-completions", model: "x" }, known),
    /Base URL/,
  );
  assert.throws(
    () => validateSettings({ provider: CUSTOM_PROVIDER_ID, baseUrl: "http://localhost/v1", model: "x" }, known),
    /协议/,
  );
  assert.throws(
    () => validateSettings({ provider: "deepseek", model: "x", baseUrl: "file:///tmp/x" }, known),
    /http\(s\)/,
  );
  assert.throws(
    () => validateSettings({ provider: "deepseek", model: "x", baseUrl: "https://u:p@example.com" }, known),
    /内嵌/,
  );
  assert.throws(
    () => validateSettings({ provider: "deepseek", model: "x", contextWindow: 1000, maxTokens: 2000 }, known),
    /不能大于/,
  );
  assert.throws(() => validateSettings({ provider: "deepseek", model: "x", maxTokens: 0 }, known), /正整数/);
});

test("settings env maps onto pi and custom runtimes without leaking ambient CHAT_* values", () => {
  const native = validateSettings({
    provider: "deepseek",
    model: "deepseek-flash",
    contextWindow: 64_000,
    maxTokens: 2_048,
  }, known);
  const env = settingsEnv(native);
  assert.equal(env.CHAT_MODE, "pi");
  assert.equal(env.CHAT_PROVIDER, "deepseek");
  assert.equal(env.CHAT_CONTEXT_WINDOW, "64000");

  // A stale .env CHAT_BASE_URL must not override the explicit UI selection.
  const ambient = { CHAT_MODE: "custom", CHAT_BASE_URL: "https://wrong.example/v1", DEEPSEEK_API_KEY: "env-key" };
  const runtime = buildRuntime(runtimeEnv(native, undefined, ambient), new InMemoryCredentialStore());
  assert.equal(runtime.info.mode, "pi");
  assert.equal(runtime.model.id, "deepseek-flash");
  assert.equal(runtime.model.contextWindow, 64_000);
  assert.equal(runtime.model.baseUrl, "https://api.deepseek.com");

  const custom = validateSettings({
    provider: CUSTOM_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:9999/v1",
    model: "my-relay-model",
  }, known);
  const customRuntime = buildRuntime(runtimeEnv(custom, "relay-secret"), new InMemoryCredentialStore());
  assert.equal(customRuntime.info.mode, "custom");
  assert.equal(customRuntime.model.id, "my-relay-model");
  assert.equal(customRuntime.info.vision, false);
  assert.equal(settingsEnv(custom).CHAT_VISION, undefined);

  const vision = validateSettings({ ...custom, vision: true }, known);
  assert.equal(vision.vision, true);
  assert.equal(vision.models?.[0]?.vision, true);
  assert.equal(settingsEnv(vision).CHAT_VISION, "true");
  assert.equal(buildRuntime(runtimeEnv(vision, "relay-secret"), new InMemoryCredentialStore()).info.vision, true);
  assert.throws(() => validateSettings({ ...custom, vision: "yes" as unknown as boolean }, known), /图片输入/);
});

test("a live-listed native model missing from the catalog is injected without losing auth", async () => {
  const settings = validateSettings({
    provider: "deepseek",
    model: "deepseek-brand-new",
    modelApi: "openai-completions",
    contextWindow: 128_000,
    maxTokens: 4_096,
  }, known);
  const runtime = buildRuntime(
    runtimeEnv(settings, undefined, { DEEPSEEK_API_KEY: "native-key" }),
    new InMemoryCredentialStore(),
    { id: "deepseek-brand-new", api: "openai-completions", contextWindow: 128_000, maxTokens: 4_096 },
  );
  assert.equal(runtime.model.id, "deepseek-brand-new");
  assert.equal(runtime.model.provider, "deepseek");
  assert.equal(runtime.model.api, "openai-completions");
  assert.equal(runtime.model.contextWindow, 128_000);
  assert.equal((await runtime.models.getAuth(runtime.model))?.auth.apiKey, "native-key");
});

test("stored keys are private, readable without lock, and masked", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yours-settings-"));
  const authFile = path.join(dir, "auth.json");
  const store = new FileCredentialStore(authFile);

  await saveKey("deepseek", "sk-test-123456", store);
  assert.equal(await readKey("deepseek", store), "sk-test-123456");
  assert.equal(readKeySync("deepseek", authFile), "sk-test-123456");
  assert.equal(maskKey("sk-test-123456"), "••••3456");

  await saveKey(CUSTOM_PROVIDER_ID, "relay-key", store);
  assert.equal(await readKey(CUSTOM_PROVIDER_ID, store), "relay-key");

  const mode = (await fs.stat(authFile)).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("settings round-trip through a private file and reject malformed JSON", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yours-settings-"));
  const file = path.join(dir, "settings.json");
  assert.equal(readSettingsSync(file), null);

  const settings = validateSettings({ provider: "deepseek", model: "deepseek-flash" }, known);
  await writeSettings(settings, file);
  assert.equal(readSettingsSync(file)?.model, "deepseek-flash");
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  await fs.writeFile(file, "{not json", "utf8");
  assert.throws(() => readSettingsSync(file), /JSON/);
});

test("multiple models are saved per provider/key and can be activated", () => {
  const settings = validateSettings(
    {
      provider: "deepseek",
      model: "deepseek-flash",
      modelLabel: "DeepSeek Flash",
      models: [
        {
          id: "deepseek-flash",
          label: "DeepSeek Flash",
          contextWindow: 64_000,
          maxTokens: 8_192,
        },
        { id: "deepseek-reasoner", label: "DeepSeek Reasoner", contextWindow: 128_000 },
      ],
    },
    known,
  );
  assert.deepEqual(
    settings.models?.map((model) => model.id),
    ["deepseek-flash", "deepseek-reasoner"],
  );
  // The active model inherits its entry's limits when no top-level override is given.
  assert.equal(settings.contextWindow, 64_000);
  assert.equal(settings.maxTokens, 8_192);

  const switched = withActiveModel(settings, "deepseek-reasoner");
  assert.equal(switched.model, "deepseek-reasoner");
  assert.equal(switched.modelLabel, "DeepSeek Reasoner");
  assert.equal(switched.contextWindow, 128_000);
  assert.equal(switched.maxTokens, undefined);
  assert.equal(switched.models?.length, 2);
  assert.throws(() => withActiveModel(settings, "missing"), /不在已保存/);

  // Settings written before multi-model support still expose the active model.
  const legacy = { ...settings, models: undefined } as StoredSettings;
  assert.deepEqual(
    settingsModels(legacy).map((model) => model.id),
    ["deepseek-flash"],
  );

  // A manually entered active model joins the enabled list instead of being dropped.
  const appended = validateSettings(
    { provider: "deepseek", model: "manual-model", models: [{ id: "deepseek-flash" }] },
    known,
  );
  assert.deepEqual(
    appended.models?.map((model) => model.id),
    ["manual-model", "deepseek-flash"],
  );

  assert.throws(
    () => validateSettings({ provider: "deepseek", model: "x", models: [] }, known),
    /至少选择一个/,
  );
  assert.throws(
    () => validateSettings({ provider: "deepseek", model: "x", models: [{ id: "" }] }, known),
    /不能为空/,
  );
});

test("large output limits and inherited limits do not block valid saves", () => {
  const moonshot = (id: string) => id === "moonshotai";

  // Kimi K3 reports 1,048,576 output tokens, above the old 1,000,000 cap.
  const kimi = validateSettings(
    {
      provider: "moonshotai",
      model: "kimi-k3.1-pro",
      models: [
        {
          id: "kimi-k3.1-pro",
          label: "Kimi K3.1 Pro",
          contextWindow: 1_048_576,
          maxTokens: 1_048_576,
        },
      ],
    },
    moonshot,
  );
  assert.equal(kimi.contextWindow, 1_048_576);
  assert.equal(kimi.maxTokens, 1_048_576);

  // Lowering the active model's context clamps the output limit inherited from its entry.
  const clamped = validateSettings(
    {
      provider: "moonshotai",
      model: "kimi-k2.6",
      contextWindow: 128_000,
      models: [{ id: "kimi-k2.6", contextWindow: 262_144, maxTokens: 262_144 }],
    },
    moonshot,
  );
  assert.equal(clamped.contextWindow, 128_000);
  assert.equal(clamped.maxTokens, 128_000);
  assert.equal(clamped.models?.[0].maxTokens, 128_000);

  // Vendor metadata where output exceeds context is clamped per entry.
  const vendor = validateSettings(
    {
      provider: "deepseek",
      model: "weird",
      models: [{ id: "weird", contextWindow: 100_000, maxTokens: 200_000 }],
    },
    known,
  );
  assert.equal(vendor.models?.[0].maxTokens, 100_000);

  // An explicitly requested output limit above the context is still rejected, with the model id.
  assert.throws(
    () =>
      validateSettings(
        { provider: "deepseek", model: "deepseek-flash", contextWindow: 1_000, maxTokens: 2_000 },
        known,
      ),
    /deepseek-flash.*不能大于/,
  );
});

test("saved custom keys are endpoint-scoped, including fallback for old settings", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yours-endpoint-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new FileCredentialStore(path.join(dir, "auth.json"));
  const a = "https://example.com/v1", b = "https://example.com/relay";
  const active = validateSettings({ provider: "custom", baseUrl: a, api: "openai-completions", model: "one" }, known);
  await saveKey("custom", "legacy", store);
  assert.deepEqual(customCredential(a + "/", active, store.file), { type: "api_key", key: "legacy" });
  assert.equal(customCredential(a, { ...active, allowNoKey: true }, store.file), undefined);
  assert.equal(customCredential(b, active, store.file), undefined);
  await saveKey(modelCredentialId("custom", b), "scoped", store);
  assert.deepEqual(customCredential(b, null, store.file), { type: "api_key", key: "scoped" });
  assert.equal(customCredential(a, null, store.file), undefined);
  assert.equal(maskKey("1234"), "••••");
});
