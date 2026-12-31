import { createProvider, type Api, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { CUSTOM_RUNTIME_PROVIDER_ID, type CustomApi } from "../settings.js";

const adapters = {
  "anthropic-messages": anthropicMessagesApi,
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
};

// Legacy .env modes keep their transport and credential names. A generic
// gateway never selects a provider or model template by hostname or ID.
const modes = {
  custom: { name: "Custom endpoint", api: "openai-completions", key: "CHAT_API_KEY" },
  openai: {
    name: "OpenAI compatible", api: "openai-completions", key: "OPENAI_API_KEY",
    urlEnv: "OPENAI_BASE_URL", url: "https://api.openai.com/v1", model: "gpt-4.1",
  },
  anthropic: {
    name: "Anthropic compatible", api: "anthropic-messages", key: "ANTHROPIC_API_KEY",
    urlEnv: "ANTHROPIC_BASE_URL", url: "https://api.anthropic.com", model: "claude-sonnet-4-6",
    bearer: "ANTHROPIC_AUTH_TOKEN",
  },
} as const;

export type GatewayMode = keyof typeof modes;
export function isGatewayMode(value: string): value is GatewayMode {
  return Object.hasOwn(modes, value);
}

export function gatewayModel(
  mode: GatewayMode, models: MutableModels, read: (key: string) => string | undefined,
  endpoint: (raw?: string) => string | undefined, allowNoKey: boolean,
): Model<Api> {
  const config = modes[mode];
  const rawApi = read("CHAT_API") ?? config.api;
  if (!Object.hasOwn(adapters, rawApi)) throw new Error(`Unsupported CHAT_API. Use ${Object.keys(adapters).join(", ")}.`);
  const api = rawApi as CustomApi;
  const baseUrl = endpoint(read("CHAT_BASE_URL") ?? ("urlEnv" in config ? read(config.urlEnv) ?? config.url : undefined));
  if (!baseUrl) throw new Error("CHAT_MODE=custom requires CHAT_BASE_URL.");
  const id = read("CHAT_MODEL") ?? ("model" in config ? config.model : undefined);
  if (!id) throw new Error("CHAT_MODE=custom requires CHAT_MODEL.");
  const authEnv = read("CHAT_API_KEY_ENV") ?? config.key;
  const known = mode === "custom" ? undefined : models.getModel(mode, id);
  const model: Model<Api> = {
    ...(known ?? {
      name: id, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000, maxTokens: 8_192, reasoning: false,
    }),
    id, api, provider: CUSTOM_RUNTIME_PROVIDER_ID, baseUrl,
  };
  models.setProvider(createProvider({
    id: model.provider, name: config.name, baseUrl,
    auth: { apiKey: {
      name: authEnv,
      resolve: async ({ ctx }) => {
        const key = await ctx.env(authEnv);
        if (key) return { auth: { apiKey: key }, source: authEnv };
        if ("bearer" in config) {
          const token = await ctx.env(config.bearer);
          if (token) return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: config.bearer };
        }
        return allowNoKey ? { auth: { apiKey: "yours-local" }, source: "keyless local endpoint" } : undefined;
      },
    } },
    models: [model], api: adapters[api](),
  }));
  return model;
}
