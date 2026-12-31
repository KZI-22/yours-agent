import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  clampThinkingLevel,
  createModels,
  getSupportedThinkingLevels,
  defaultProviderAuthContext,
  type Api,
  type CredentialStore,
  type Model,
  type MutableModels,
  type Provider,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";


import { chatProviders } from "./providers/index.js";
import { configuredModel, type ExtraModel } from "./providers/configured.js";
import { gatewayModel, isGatewayMode, type GatewayMode } from "./providers/gateway.js";
import { clientIdentity } from "./model-request.js";
import { credentialFile, FileCredentialStore } from "./credentials.js";
import { THINKING_LEVELS } from "./thinking.js";

export type { ExtraModel } from "./providers/configured.js";

type Env = Record<string, string | undefined>;
export type ChatMode = "pi" | GatewayMode;

export interface RuntimeInfo {
  mode: ChatMode;
  providerId: string;
  provider: string;
  modelId: string;
  modelLabel: string;
  api: string;
  baseUrl?: string;
  hasEndpointOverride?: boolean;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  thinkingLevel: ThinkingLevel;
  thinkingLevels: ThinkingLevel[];
  canConfigureThinking: boolean;
  /** The model accepts image input. */
  vision: boolean;
}

export interface Runtime {
  models: MutableModels;
  model: Model<Api>;
  streamOptions: SimpleStreamOptions;
  info: RuntimeInfo;
}

function value(env: Env, key: string): string | undefined {
  return env[key]?.trim() || undefined;
}

function positiveInteger(env: Env, key: string): number | undefined {
  const raw = value(env, key);
  if (raw === undefined) return undefined;
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${key} must be a positive integer.`);
  return number;
}

function booleanValue(env: Env, key: string, fallback: boolean): boolean {
  const raw = value(env, key)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${key} must be true or false.`);
}

function endpoint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Model base URL must be an absolute HTTP(S) URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Model base URL must use HTTP(S), without embedded credentials.");
  }
  return raw.replace(/\/+$/, "");
}

/** Use pi's registry, model metadata and provider-owned auth; no parallel provider catalog. */
export function createRegistry(env: Env = process.env, credentials: CredentialStore = new FileCredentialStore(credentialFile(env))): MutableModels {
  const defaults = defaultProviderAuthContext();
  const models = createModels({
    credentials,
    authContext: { ...defaults, env: async (name) => value(env, name) },
    identity: clientIdentity,
  });
  for (const provider of chatProviders()) models.setProvider(provider);
  return models;
}

/** Overrides the endpoint only; native auth, headers and mixed-API dispatch stay with pi. */
function withEndpoint(provider: Provider, baseUrl: string): Provider {
  return {
    ...provider,
    baseUrl,
    getModels: () => provider.getModels().map((model) => ({ ...model, baseUrl })),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map((model) => ({ ...model, baseUrl })),
    stream: (model, context, options) => provider.stream({ ...model, baseUrl }, context, options),
    streamSimple: (model, context, options) => provider.streamSimple({ ...model, baseUrl }, context, options),
  };
}

export function providerCatalog(models: MutableModels) {
  return models.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    modelCount: models.getModels(provider.id).length,
    authMethods: [
      ...(provider.auth.apiKey ? [{ type: "api_key", name: provider.auth.apiKey.name }] : []),
      ...(provider.auth.oauth ? [{ type: "oauth", name: provider.auth.oauth.name }] : []),
    ],
  }));
}

/** Whitelist public metadata: never return keys, auth headers or endpoint credentials. */
export function modelCatalog(models: MutableModels, provider?: string) {
  return models.getModels(provider).map((model) => ({
    id: model.id,
    name: model.name,
    provider: model.provider,
    api: model.api,
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    cost: model.cost,
  }));
}

export function buildRuntime(env: Env = process.env, credentials?: CredentialStore, extra?: ExtraModel): Runtime {
  const models = createRegistry(env, credentials);
  const providerId = value(env, "CHAT_PROVIDER");
  const rawMode = (value(env, "CHAT_MODE") ?? "pi").toLowerCase();
  let mode: ChatMode;
  let selectedProvider = providerId;
  if (rawMode === "pi" || isGatewayMode(rawMode)) {
    mode = rawMode;
  } else if (models.getProvider(rawMode)) {
    mode = "pi";
    if (providerId && providerId !== rawMode) throw new Error("CHAT_MODE and CHAT_PROVIDER select different providers.");
    selectedProvider = rawMode;
  } else {
    throw new Error(`Unknown CHAT_MODE "${rawMode}". Use pi, custom, or a pi provider ID; run npm run models.`);
  }

  let model: Model<Api>;
  let canDeclareReasoning = mode === "custom";
  if (mode === "pi") {
    if (!selectedProvider) throw new Error("CHAT_MODE=pi requires CHAT_PROVIDER. Run npm run models for provider IDs.");
    const provider = models.getProvider(selectedProvider);
    if (!provider) throw new Error(`Unknown CHAT_PROVIDER "${selectedProvider}". Run npm run models for provider IDs.`);
    const baseUrl = endpoint(value(env, "CHAT_BASE_URL"));
    if (baseUrl) models.setProvider(withEndpoint(provider, baseUrl));
    const effective = models.getProvider(selectedProvider)!;
    const modelId = value(env, "CHAT_MODEL");
    if (!modelId) throw new Error(`CHAT_MODEL is required. Run npm run models -- ${selectedProvider} to list model IDs.`);
    ({ model, canDeclareReasoning } = configuredModel(models, effective, modelId, extra));
  } else {
    if (selectedProvider && selectedProvider !== mode && mode !== "custom") {
      throw new Error("Use CHAT_MODE=pi with CHAT_PROVIDER for native providers, or CHAT_MODE=custom for a gateway.");
    }
    model = gatewayModel(mode, models, (key) => value(env, key), endpoint, booleanValue(env, "CHAT_ALLOW_NO_KEY", false));
  }

  const vision = booleanValue(env, "CHAT_VISION", model.input.includes("image"));
  model = {
    ...model,
    contextWindow: positiveInteger(env, "CHAT_CONTEXT_WINDOW") ?? model.contextWindow,
    maxTokens: positiveInteger(env, "CHAT_MAX_TOKENS") ?? model.maxTokens,
    reasoning: booleanValue(env, "CHAT_REASONING", model.reasoning),
    // Custom and unlisted models default to text-only; the user can declare vision.
    input: vision ? ["text", "image"] : ["text"],
  };
  if (model.maxTokens > model.contextWindow) throw new Error("CHAT_MAX_TOKENS must not exceed the model context window.");
  const thinking = value(env, "CHAT_THINKING") ?? "off";
  if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) throw new Error(`CHAT_THINKING must be one of: ${THINKING_LEVELS.join(", ")}.`);
  const thinkingLevel = clampThinkingLevel(model, thinking as ThinkingLevel);
  if (thinking !== "off" && value(env, "CHAT_REASONING")?.toLowerCase() === "false") throw new Error("This model does not support reasoning. Choose a reasoning model or set CHAT_THINKING=off.");
  return {
    models, model,
    streamOptions: { maxTokens: model.maxTokens, ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }) },
    info: {
      mode, providerId: model.provider,
      provider: models.getProvider(model.provider)!.name,
      modelId: model.id,
      modelLabel: value(env, "CHAT_MODEL_LABEL") ?? model.name,
      api: model.api, baseUrl: model.baseUrl,
      hasEndpointOverride: Boolean(value(env, "CHAT_BASE_URL")),
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      reasoning: model.reasoning, thinkingLevel,
      vision: model.input.includes("image"),
      thinkingLevels: getSupportedThinkingLevels(canDeclareReasoning ? { ...model, reasoning: true } : model),
      canConfigureThinking: model.reasoning || canDeclareReasoning,
    },
  };
}
