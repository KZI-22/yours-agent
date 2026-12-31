import { LIVE_APIS, providerRoute } from "./presets.js";
import { clientIdentity } from "./model-request.js";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import { CUSTOM_APIS, CUSTOM_PROVIDER_ID, normalizeBaseUrl, type CustomApi } from "./settings.js";

export type ModelSource = "live" | "catalog";

export interface ModelOption {
  api?: string;
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  /** Catalog says the model accepts images; unknown models report false. */
  vision: boolean;
  source: ModelSource;
  /** Present in pi's built-in catalog, so protocol metadata is trustworthy. */
  known: boolean;
}

export interface ModelListInput {
  provider: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  allowNoKey?: boolean;
  catalogOnly?: boolean;
}

export interface ModelListResult {
  models: ModelOption[];
  source: ModelSource;
  warning?: string;
}

export class ModelListError extends Error {}

/** Obvious non-chat models are filtered out of vendor lists to keep the picker readable. */
const NON_CHAT = /(?:^|[-_/:])(embed|embedding|embeddings|whisper|tts|moderation|rerank|transcribe|transcription|dall-e|stable-diffusion|sdxl|clip|bge)(?:$|[-_/:])/i;

const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_OUTPUT = 8_192;
const MAX_BYTES = 8 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

interface ParsedModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
}

function parseEntry(entry: unknown): ParsedModel | null {
  if (typeof entry === "string") return entry.trim() ? { id: entry.trim() } : null;
  if (!isRecord(entry)) return null;
  // Some APIs use name as the resource ID, others return it alongside a separate ID.
  const name = text(entry.name);
  const rawId = text(entry.id) ?? text(entry.model) ?? name;
  if (!rawId) return null;
  const id = rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId;
  return {
    id,
    name: text(entry.display_name) ?? text(entry.displayName) ?? text(entry.label)
      ?? (name !== rawId && name !== id ? name : undefined),
    contextWindow: positive(entry.inputTokenLimit) ?? positive(entry.context_length) ?? positive(entry.contextWindow),
    maxTokens: positive(entry.outputTokenLimit) ?? positive(entry.max_output_tokens) ?? positive(entry.maxTokens),
  };
}

export function parseModelList(body: unknown, api: string): ParsedModel[] {
  if (!isRecord(body)) return [];

  // Google Generative AI: { models: [{ name: "models/...", supportedGenerationMethods }] }
  if (api === "google-generative-ai" && Array.isArray(body.models)) {
    return body.models.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const methods = entry.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes("generateContent")) return [];
      const parsed = parseEntry(entry);
      return parsed ? [parsed] : [];
    });
  }

  // OpenAI / Anthropic / Mistral and most compatible gateways.
  if (Array.isArray(body.data)) return body.data.flatMap((entry) => {
    const parsed = parseEntry(entry);
    return parsed ? [parsed] : [];
  });

  // Ollama native tags endpoint and a few gateways.
  if (Array.isArray(body.models)) return body.models.flatMap((entry) => {
    const parsed = parseEntry(entry);
    return parsed ? [parsed] : [];
  });

  // Some relays wrap the list.
  if (isRecord(body.data) && Array.isArray(body.data.models)) return parseModelList(body.data, api);

  return [];
}

function errorMessage(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    const direct = text(body.error);
    if (direct) return direct;
    if (isRecord(body.error)) {
      const nested = text(body.error.message) ?? text(body.error.error);
      if (nested) return nested;
    }
    const message = text(body.message);
    if (message) return message;
  }
  return fallback;
}

function candidates(api: string, baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, "");
  if (api === "google-generative-ai") return [`${base}/models`];
  if (api === "anthropic-messages") {
    if (/\/v1$/.test(base)) return [`${base}/models`];
    return [`${base}/v1/models`, `${base}/models`];
  }
  if (/\/v1$/.test(base)) return [`${base}/models`];
  return [`${base}/models`, `${base}/v1/models`];
}

interface LiveAuth {
  headers: Record<string, string>;
  key?: string;
}

async function resolveAuth(models: MutableModels, provider: string, api: string, input: ModelListInput): Promise<LiveAuth> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": clientIdentity.userAgent.custom };
  let key = input.apiKey?.trim() || undefined;
  const extraHeaders: Record<string, string> = {};

  if (!key && provider !== CUSTOM_PROVIDER_ID) {
    try {
      const auth = await models.getAuth(provider);
      if (auth?.auth.apiKey) key = auth.auth.apiKey;
      if (auth?.auth.headers) Object.assign(extraHeaders, auth.auth.headers);
    } catch {
      // Missing/expired credentials are reported by the list request itself.
    }
  }

  if (key) {
    if (api === "anthropic-messages") {
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else if (api === "google-generative-ai") {
      headers["x-goog-api-key"] = key;
    } else {
      headers.Authorization = `Bearer ${key}`;
    }
  }
  Object.assign(headers, extraHeaders);
  return { headers, key };
}

async function readBody(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (raw.length > MAX_BYTES) throw new ModelListError("模型列表响应过大。");
  return raw ? JSON.parse(raw) : {};
}

async function fetchLive(input: {
  api: string;
  baseUrl: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}): Promise<ParsedModel[]> {
  let lastError: Error | undefined;
  for (const url of candidates(input.api, input.baseUrl)) {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: input.headers,
        redirect: "error",
        signal: input.signal,
      });
    } catch (error) {
      lastError = new Error(`无法连接 ${url}：${(error as Error).message}`);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new ModelListError(`API Key 无效或没有权限（HTTP ${response.status}）。`);
    }
    let body: unknown;
    try {
      body = await readBody(response);
    } catch (error) {
      if (error instanceof ModelListError) throw error;
      lastError = new Error(`接口返回了无法解析的内容（HTTP ${response.status}）。`);
      continue;
    }
    if (!response.ok) {
      const message = errorMessage(body, `HTTP ${response.status}`);
      if (response.status === 404 || response.status === 405) {
        lastError = new ModelListError(`该端点不支持模型列表接口：${message}`);
        continue;
      }
      throw new ModelListError(`获取模型列表失败：${message}`);
    }
    const parsed = parseModelList(body, input.api);
    if (!parsed.length) {
      lastError = new ModelListError("接口没有返回任何模型，可能该端点不支持模型列表。");
      continue;
    }
    return parsed;
  }
  throw lastError ?? new ModelListError("获取模型列表失败。");
}

function option(source: ModelSource, known: Model<Api> | undefined, parsed: ParsedModel): ModelOption {
  return {
    id: parsed.id,
    api: known?.api,
    name: parsed.name ?? known?.name ?? parsed.id,
    contextWindow: known?.contextWindow ?? parsed.contextWindow ?? DEFAULT_CONTEXT,
    maxTokens: known?.maxTokens ?? parsed.maxTokens ?? DEFAULT_MAX_OUTPUT,
    reasoning: known?.reasoning ?? false,
    vision: known?.input.includes("image") ?? false,
    source,
    known: Boolean(known),
  };
}

function catalogModels(catalog: readonly Model<Api>[]): ModelOption[] {
  return catalog
    .map((model) => option("catalog", model, { id: model.id, name: model.name }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

function liveModels(models: MutableModels, provider: string, parsed: ParsedModel[]): ModelOption[] {
  const seen = new Set<string>();
  const rows: ModelOption[] = [];
  for (const entry of parsed) {
    if (!entry.id || seen.has(entry.id) || NON_CHAT.test(entry.id)) continue;
    seen.add(entry.id);
    // Model IDs are scoped to a provider. Relays supply their own metadata.
    const known = provider === CUSTOM_PROVIDER_ID ? undefined : models.getModel(provider, entry.id);
    rows.push(option("live", known, entry));
  }
  return rows.sort((a, b) => {
    if (a.known !== b.known) return a.known ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Return the models available to a credential. Vendor lists are used when the
 * protocol supports them; otherwise (or on failure) pi's built-in catalog is
 * returned so the user can still pick a model or enter one manually.
 */
export async function listModels(
  input: ModelListInput,
  models: MutableModels,
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<ModelListResult> {
  const custom = input.provider === CUSTOM_PROVIDER_ID;
  if (!custom && !models.getProvider(input.provider)) {
    throw new ModelListError(`未知厂商：${input.provider}`);
  }
  if (custom) {
    if (!input.baseUrl) throw new ModelListError("请先填写 Base URL。");
    if (input.api && !CUSTOM_APIS.includes(input.api as CustomApi)) {
      throw new ModelListError(`不支持的协议：${input.api}`);
    }
  }

  const route = providerRoute(models, input.provider, input.api);
  const api = custom ? (input.api ?? "openai-completions") : route.api;

  // A login may carry account-specific model restrictions. Never forward an
  // OAuth token through the generic vendor-list fetch or refresh it to list.
  const auth = !custom && !input.apiKey?.trim()
    ? await models.checkAuth(input.provider, { signal }) : undefined;
  if (auth?.type === "oauth" || (auth && models.getProvider(input.provider)?.filterModels)) {
    return { models: catalogModels(await models.getAvailable(input.provider, { signal })), source: "catalog" };
  }
  const fallback = custom ? [] : catalogModels(models.getModels(input.provider));
  if (input.catalogOnly) return { models: fallback, source: "catalog" };

  if (!LIVE_APIS.has(api)) {
    if (fallback.length) {
      return {
        models: fallback,
        source: "catalog",
        warning: "该厂商协议不支持按 Key 查询模型列表，以下为内置目录；也可以手动填写模型 ID。",
      };
    }
    throw new ModelListError("该协议暂不支持获取模型列表，请手动填写模型 ID。");
  }

  let baseUrl: string | undefined;
  try {
    baseUrl = normalizeBaseUrl(input.baseUrl) ?? (custom ? undefined : route.baseUrl);
  } catch (error) {
    throw new ModelListError(error instanceof Error ? error.message : "Base URL 不合法。");
  }
  if (!baseUrl) {
    if (fallback.length) {
      return {
        models: fallback,
        source: "catalog",
        warning: "该厂商没有可用的模型列表地址，以下为内置目录；也可以手动填写模型 ID。",
      };
    }
    throw new ModelListError("没有可用的 Base URL，请手动填写。");
  }

  const { headers, key } = await resolveAuth(models, input.provider, api, input);
  const allowNoKey = Boolean(input.allowNoKey);
  if (!key && !allowNoKey && !headers.Authorization && !headers["x-api-key"] && !headers["x-goog-api-key"]) {
    if (fallback.length) {
      return {
        models: fallback,
        source: "catalog",
        warning: "还没有可用的 API Key，以下为内置目录。填入 Key 后可以获取该账号的真实模型。",
      };
    }
    throw new ModelListError("请先填入 API Key。");
  }

  try {
    const parsed = await fetchLive({ api, baseUrl, headers, signal });
    return { models: liveModels(models, input.provider, parsed), source: "live" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "获取模型列表失败。";
    if (fallback.length) {
      return {
        models: fallback,
        source: "catalog",
        warning: `${message} 已回退到内置目录，也可以手动填写模型 ID。`,
      };
    }
    throw error;
  }
}
