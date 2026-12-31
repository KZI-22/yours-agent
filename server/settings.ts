import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { SETTINGS_FILE } from "./env.js";
import { credentialFile, FileCredentialStore } from "./credentials.js";
import type { Credential } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseThinkingLevel } from "./thinking.js";

export type CustomApi = "anthropic-messages" | "openai-completions" | "openai-responses";
export const CUSTOM_APIS: CustomApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];

/** The settings-level provider id for a user-supplied gateway. */
export const CUSTOM_PROVIDER_ID = "custom";
/** Provider id used inside pi for a user-supplied gateway. */
export const CUSTOM_RUNTIME_PROVIDER_ID = "yours-custom";

/** A model enabled for the current provider/key, with optional per-model limits. */
export interface StoredModel {
  id: string;
  label?: string;
  /** Wire API used when this model is not in pi's catalog. */
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Image input override; absent means the catalog decides (text-only for unknown models). */
  vision?: boolean;
}

export interface StoredSettings {
  version: 1 | 2;
  /** A pi provider id, or "custom" for a user-supplied gateway. */
  provider: string;
  /** Wire protocol; required when provider is "custom". */
  api?: CustomApi;
  /** Endpoint override for a native provider, or the required endpoint for "custom". */
  baseUrl?: string;
  /** The active model; always present in `models`. */
  model: string;
  modelLabel?: string;
  /** Wire API used when the selected model is not in pi's catalog. */
  modelApi?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  vision?: boolean;
  /** Models enabled for this provider/key. Absent in settings written before multi-model support. */
  models?: StoredModel[];
  /** Allow a custom endpoint without an API key (local Ollama/vLLM/LM Studio). */
  allowNoKey?: boolean;
  updatedAt: number;
}

export type SettingsInput = Partial<Omit<StoredSettings, "version" | "provider" | "model" | "updatedAt">> & {
  provider?: unknown;
  model?: unknown;
  apiKey?: unknown;
};

type Env = Record<string, string | undefined>;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function normalizeBaseUrl(raw: unknown): string | undefined {
  const value = nonEmpty(raw);
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Base URL 必须是完整的 http(s) 地址。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Base URL 必须使用 http(s)，且不能在地址里内嵌账号密码。");
  }
  return value.replace(/\/+$/, "");
}

function positiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${label} 必须是正整数。`);
  return number;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return optionalFlag(value, "推理能力");
}

function optionalFlag(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${label}必须是布尔值。`);
  return value;
}

const MAX_CONTEXT = 10_000_000;
// Output can never exceed the context, so it needs no tighter cap than the context.
const MAX_OUTPUT = MAX_CONTEXT;

function normalizeModelEntries(raw: unknown): StoredModel[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error("模型列表格式不正确。");
  if (raw.length === 0) throw new Error("请至少选择一个模型。");
  const seen = new Set<string>();
  const models: StoredModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") throw new Error("模型列表格式不正确。");
    const entry = item as Record<string, unknown>;
    const id = nonEmpty(entry.id);
    if (!id) throw new Error("模型列表中的模型 ID 不能为空。");
    if (seen.has(id)) continue;
    seen.add(id);
    const contextWindow = positiveInteger(entry.contextWindow, "上下文窗口");
    if (contextWindow && contextWindow > MAX_CONTEXT) {
      throw new Error(`模型 ${id} 的上下文窗口数值过大。`);
    }
    const requestedMax = positiveInteger(entry.maxTokens, "最大输出 tokens");
    if (requestedMax && requestedMax > MAX_OUTPUT) {
      throw new Error(`模型 ${id} 的最大输出 tokens 数值过大。`);
    }
    // Vendor catalogs occasionally report max output above the context; clamp instead of
    // rejecting the whole save, since the runtime cannot use such a pair anyway.
    const maxTokens =
      requestedMax && contextWindow ? Math.min(requestedMax, contextWindow) : requestedMax;
    const label = nonEmpty(entry.label);
    const api = nonEmpty(entry.api);
    models.push({
      id,
      ...(label ? { label } : {}),
      ...(api ? { api } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(entry.reasoning !== undefined ? { reasoning: optionalBoolean(entry.reasoning) } : {}),
      ...(entry.thinkingLevel !== undefined ? { thinkingLevel: parseThinkingLevel(entry.thinkingLevel) } : {}),
      ...(entry.vision !== undefined ? { vision: optionalFlag(entry.vision, "图片输入") } : {}),
    });
  }
  return models;
}

/** Enabled models, including a synthetic entry for settings written before multi-model support. */
export function settingsModels(settings: StoredSettings): StoredModel[] {
  if (settings.models?.length) return settings.models;
  return [
    {
      id: settings.model,
      ...(settings.modelLabel ? { label: settings.modelLabel } : {}),
      ...(settings.modelApi ? { api: settings.modelApi } : {}),
      ...(settings.contextWindow ? { contextWindow: settings.contextWindow } : {}),
      ...(settings.maxTokens ? { maxTokens: settings.maxTokens } : {}),
      reasoning: settings.reasoning,
      thinkingLevel: settings.thinkingLevel,
      ...(settings.vision !== undefined ? { vision: settings.vision } : {}),
    },
  ];
}

/** Return settings with another saved model activated, mirroring its per-model limits. */
export function withActiveModel(settings: StoredSettings, modelId: string): StoredSettings {
  const id = modelId.trim();
  const entry = settingsModels(settings).find((model) => model.id === id);
  if (!entry) throw new Error(`模型 ${id || "(空)"} 不在已保存的模型列表中。`);
  return {
    ...settings,
    model: entry.id,
    modelLabel: entry.label,
    modelApi: entry.api,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    reasoning: entry.reasoning,
    thinkingLevel: entry.thinkingLevel ?? "off",
    vision: entry.vision,
    updatedAt: Date.now(),
  };
}

export function validateSettings(input: SettingsInput, isKnownProvider: (id: string) => boolean): StoredSettings {
  const provider = nonEmpty(input.provider);
  if (!provider) throw new Error("请选择厂商。");
  if (provider !== CUSTOM_PROVIDER_ID && !isKnownProvider(provider)) {
    throw new Error(`未知厂商：${provider}`);
  }

  const model = nonEmpty(input.model);
  if (!model) throw new Error("请选择或填写模型 ID。");

  const custom = provider === CUSTOM_PROVIDER_ID;
  const api = nonEmpty(input.api) as CustomApi | undefined;
  if (custom) {
    if (!api || !CUSTOM_APIS.includes(api)) {
      throw new Error(`自定义中转站需要选择协议：${CUSTOM_APIS.join(", ")}`);
    }
  }
  if (api && !CUSTOM_APIS.includes(api)) throw new Error(`不支持的协议：${api}`);

  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (custom && !baseUrl) throw new Error("自定义中转站需要填写 Base URL。");

  const contextWindow = positiveInteger(input.contextWindow, "上下文窗口");
  if (contextWindow && contextWindow > MAX_CONTEXT) {
    throw new Error(`模型 ${model} 的上下文窗口数值过大。`);
  }
  const maxTokens = positiveInteger(input.maxTokens, "最大输出 tokens");
  if (maxTokens && maxTokens > MAX_OUTPUT) {
    throw new Error(`模型 ${model} 的最大输出 tokens 数值过大。`);
  }

  const explicitLabel = nonEmpty(input.modelLabel);
  const explicitApi = nonEmpty(input.modelApi);
  const activeModel: StoredModel = {
    id: model,
    ...(explicitLabel ? { label: explicitLabel } : {}),
    ...(explicitApi ? { api: explicitApi } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(input.reasoning !== undefined ? { reasoning: optionalBoolean(input.reasoning) } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: parseThinkingLevel(input.thinkingLevel) } : {}),
    ...(input.vision !== undefined ? { vision: optionalFlag(input.vision, "图片输入") } : {}),
  };
  const models = normalizeModelEntries(input.models) ?? [];
  // The active model is always part of the enabled list; top-level fields win for it.
  const activeIndex = models.findIndex((entry) => entry.id === model);
  const index = activeIndex === -1 ? 0 : activeIndex;
  if (activeIndex === -1) models.unshift(activeModel);
  else models[activeIndex] = { ...models[activeIndex], ...activeModel };

  // Check the pair that will actually reach the runtime, including limits inherited
  // from the model entry. A default output limit larger than an explicit context is
  // clamped; an explicitly requested output limit larger than the context is an error.
  let active = models[index];
  const effectiveContext = contextWindow ?? active.contextWindow;
  let effectiveMax = maxTokens ?? active.maxTokens;
  if (effectiveContext && effectiveMax && effectiveMax > effectiveContext) {
    if (maxTokens !== undefined) {
      throw new Error(
        `模型 ${active.id} 的最大输出 tokens（${effectiveMax}）不能大于上下文窗口（${effectiveContext}）。`,
      );
    }
    effectiveMax = effectiveContext;
    active = { ...active, maxTokens: effectiveMax };
    models[index] = active;
  }

  return {
    version: 2,
    provider,
    ...(api ? { api } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    model,
    modelLabel: explicitLabel ?? active.label,
    modelApi: explicitApi ?? active.api,
    contextWindow: effectiveContext,
    maxTokens: effectiveMax,
    reasoning: active.reasoning,
    thinkingLevel: active.thinkingLevel ?? "off",
    ...(active.vision !== undefined ? { vision: active.vision } : {}),
    models,
    allowNoKey: custom && !nonEmpty(input.apiKey) && Boolean(input.allowNoKey),
    updatedAt: Date.now(),
  };
}

/** Map stored settings onto the environment contract accepted by buildRuntime(). */
export function settingsEnv(settings: StoredSettings, apiKey?: string): Env {
  const env: Env = {};
  if (settings.provider === CUSTOM_PROVIDER_ID) {
    env.CHAT_MODE = "custom";
    env.CHAT_API = settings.api;
    env.CHAT_BASE_URL = settings.baseUrl;
    env.CHAT_ALLOW_NO_KEY = settings.allowNoKey ? "true" : "false";
    // Always bind the key to the injected variable so a stale CHAT_API_KEY_ENV cannot win.
    env.CHAT_API_KEY_ENV = "CHAT_API_KEY";
    if (apiKey) env.CHAT_API_KEY = apiKey;
  } else {
    env.CHAT_MODE = "pi";
    env.CHAT_PROVIDER = settings.provider;
    if (settings.baseUrl) env.CHAT_BASE_URL = settings.baseUrl;
  }
  env.CHAT_MODEL = settings.model;
  if (settings.modelLabel) env.CHAT_MODEL_LABEL = settings.modelLabel;
  if (settings.contextWindow) env.CHAT_CONTEXT_WINDOW = String(settings.contextWindow);
  if (settings.maxTokens) env.CHAT_MAX_TOKENS = String(settings.maxTokens);
  if (settings.reasoning !== undefined) env.CHAT_REASONING = String(settings.reasoning);
  env.CHAT_THINKING = settings.thinkingLevel ?? "off";
  if (settings.vision !== undefined) env.CHAT_VISION = String(settings.vision);
  return env;
}

/** Merge settings over the ambient environment used for native auth fallbacks. */
export function runtimeEnv(settings: StoredSettings, apiKey?: string, base: Env = process.env): Env {
  // Drop ambient CHAT_* configuration so a stale .env cannot override the
  // explicit UI selection. Provider credentials (DEEPSEEK_API_KEY, ...) stay.
  const env: Env = {};
  for (const [key, value] of Object.entries(base)) {
    // CHAT_AUTH_FILE still selects the credential store; other CHAT_* values
    // would let a stale .env override the explicit UI selection.
    if (!key.startsWith("CHAT_") || key === "CHAT_AUTH_FILE") env[key] = value;
  }
  return { ...env, ...settingsEnv(settings, apiKey) };
}

/** Native credentials are keyed by Pi provider. Each custom base URL is its own account. */
export function modelCredentialId(provider: string, baseUrl?: string): string {
  if (provider !== CUSTOM_PROVIDER_ID) return provider;
  const endpoint = normalizeBaseUrl(baseUrl);
  if (!endpoint) throw new Error("自定义中转站需要填写 Base URL。");
  return CUSTOM_RUNTIME_PROVIDER_ID + ":" + createHash("sha256").update(endpoint).digest("hex");
}

export function customCredential(
  baseUrl: string | undefined, active: StoredSettings | null, file = credentialFileSync(),
): Credential | undefined {
  const saved = readCredentialSync(modelCredentialId(CUSTOM_PROVIDER_ID, baseUrl), file);
  if (saved) return saved;
  // Older versions kept one unscoped key. Only the previously saved endpoint
  // may claim it, and a keyless local server must never inherit it.
  if (active?.provider === CUSTOM_PROVIDER_ID && !active.allowNoKey &&
      normalizeBaseUrl(active.baseUrl) === normalizeBaseUrl(baseUrl)) {
    return readCredentialSync(CUSTOM_PROVIDER_ID, file);
  }
  return undefined;
}

export function credentialId(provider: string): string {
  return provider === CUSTOM_PROVIDER_ID ? CUSTOM_RUNTIME_PROVIDER_ID : provider;
}

export function readSettingsSync(file = SETTINGS_FILE): StoredSettings | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("settings.json 不是合法的 JSON，请删除后重新配置。");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("settings.json 格式不正确，请删除后重新配置。");
  }
  return data as StoredSettings;
}

export async function writeSettings(settings: StoredSettings, file = SETTINGS_FILE): Promise<void> {
  const directory = path.dirname(file);
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fsp.rename(temporary, file);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

export async function deleteSettings(file = SETTINGS_FILE): Promise<void> {
  await fsp.rm(file, { force: true });
}

function credentialFileSync(): string {
  return credentialFile();
}

function parseCredentials(raw: string): Record<string, Credential> | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return data as Record<string, Credential>;
}

/** Read a stored credential without touching refresh locking (read-only). */
export function readCredentialSync(provider: string, file = credentialFileSync()): Credential | undefined {
  try {
    const data = parseCredentials(fs.readFileSync(file, "utf8"));
    return data?.[credentialId(provider)];
  } catch {
    return undefined;
  }
}

export function readKeySync(provider: string, file = credentialFileSync()): string | undefined {
  const credential = readCredentialSync(provider, file);
  return credential?.type === "api_key" && credential.key ? credential.key : undefined;
}

/** Provider ids that already have a non-empty stored API key (single file read). */
export function storedKeyProviders(file = credentialFileSync()): Set<string> {
  try {
    const data = parseCredentials(fs.readFileSync(file, "utf8"));
    if (!data) return new Set();
    return new Set(
      Object.entries(data)
        .filter(([, credential]) => credential?.type === "api_key" && Boolean(credential.key))
        .map(([id]) => id),
    );
  } catch {
    return new Set();
  }
}

export async function readCredential(
  provider: string,
  store: FileCredentialStore = new FileCredentialStore(credentialFileSync()),
): Promise<Credential | undefined> {
  return store.read(credentialId(provider));
}

export async function readKey(
  provider: string,
  store: FileCredentialStore = new FileCredentialStore(credentialFileSync()),
): Promise<string | undefined> {
  const credential = await readCredential(provider, store);
  return credential?.type === "api_key" && credential.key ? credential.key : undefined;
}

export async function saveKey(
  provider: string,
  key: string,
  store: FileCredentialStore = new FileCredentialStore(credentialFileSync()),
): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) return;
  await store.modify(credentialId(provider), async (current) => ({
    ...(current?.type === "api_key" ? current : {}),
    type: "api_key",
    key: trimmed,
  }));
}

export async function deleteKey(
  provider: string,
  store: FileCredentialStore = new FileCredentialStore(credentialFileSync()),
): Promise<void> {
  await store.delete(credentialId(provider));
}

export function maskKey(key: string | undefined): string | null {
  if (!key) return null;
  const visible = key.length <= 4 ? "" : key.slice(-4);
  return `••••${visible}`;
}
