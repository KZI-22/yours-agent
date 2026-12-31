// Doubao catalog adapted from LLM Space (MIT). See docs/licenses/llm-space.txt.
import type { Model } from "@earendil-works/pi-ai";

export const ARK_ID = "volcengine-ark";
export const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

// Opaque account deployments (ep-…) have no verified effort levels. Keep
// thinking opt-in and retain the previous configurable token budgets.
export const ARK_DEPLOYMENT = {
  api: "openai-completions",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  thinkingLevelMap: { minimal: null, low: null, medium: null, xhigh: null, max: null },
  compat: {
    thinkingFormat: "deepseek",
    requiresReasoningContentOnAssistantMessages: true,
    supportsStore: false,
    supportsReasoningEffort: false,
    maxTokensField: "max_tokens",
  },
} satisfies Omit<Model<"openai-completions">, "provider" | "baseUrl" | "name" | "id">;

type ArkModel = Model<"openai-completions">;
export type ArkEntry = Pick<ArkModel, "name" | "maxTokens"> &
  Partial<Pick<ArkModel, "input" | "contextWindow" | "compat" | "thinkingLevelMap">>;

// Bind shared models to the selected product's route in one place.
export function arkCatalog(provider: string, baseUrl: string, entries: Record<string, ArkEntry>): Record<string, ArkModel> {
  return Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, {
    id, provider, baseUrl,
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262_144,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
    ...entry,
  } satisfies ArkModel]));
}

export const SHARED_DOUBAO = {
  "doubao-seed-evolving": { name: "Doubao-Seed-Evolving", maxTokens: 262_144 },
  "doubao-seed-2.0-code": { name: "Doubao-Seed-2.0-code", maxTokens: 131_072 },
  "doubao-seed-2.0-pro": { name: "Doubao-Seed-2.0-pro", maxTokens: 131_072 },
};

export const ARK_MODELS = {
  "deepseek-v4-1-flash-261017": {
    ...ARK_DEPLOYMENT,
    id: "deepseek-v4-1-flash-261017",
    name: "DeepSeek V4.1 Flash",
    provider: ARK_ID,
    baseUrl: ARK_BASE_URL,
    reasoning: true,
    thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
    compat: { ...ARK_DEPLOYMENT.compat, supportsReasoningEffort: true },
  },
  ...arkCatalog(ARK_ID, ARK_BASE_URL, {
    "doubao-seed-2-1-pro-260628": { name: "Doubao-Seed-2.1-pro", maxTokens: 262_144 },
    "doubao-seed-2-1-turbo-260628": { name: "Doubao-Seed-2.1-turbo", maxTokens: 262_144 },
    ...SHARED_DOUBAO,
  }),
} satisfies Record<string, Model<"openai-completions">>;
