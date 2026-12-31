// Adapted from LLM Space (MIT). See docs/licenses/llm-space.txt.
import { arkCatalog, SHARED_DOUBAO, type ArkEntry } from "./ark.models.js";

export const ARK_CODING_PLAN_ID = "ark-coding-plan";
export const ARK_CODING_PLAN_BASE_URL = "https://ark.cn-beijing.volces.com/api/coding/v3";
export const ARK_AGENT_PLAN_ID = "ark-agent-plan";
export const ARK_AGENT_PLAN_BASE_URL = "https://ark.cn-beijing.volces.com/api/plan/v3";

const deepSeek: Omit<ArkEntry, "name"> = {
  input: ["text"],
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: "max" },
};

const shared: Record<string, ArkEntry> = {
  ...SHARED_DOUBAO,
  "deepseek-v4-pro": { ...deepSeek, name: "DeepSeek V4 Pro" },
  "deepseek-v4-flash": { ...deepSeek, name: "DeepSeek V4 Flash", compat: { supportsDeveloperRole: false } },
  "glm-5.2": { name: "GLM-5.2", input: ["text"], contextWindow: 1_000_000, maxTokens: 128_000 },
  "minimax-m3": { name: "Minimax M3", contextWindow: 512_000, maxTokens: 128_000 },
};

export const ARK_CODING_PLAN_MODELS = arkCatalog(ARK_CODING_PLAN_ID, ARK_CODING_PLAN_BASE_URL, {
  ...shared,
  "kimi-k2.7-code": { name: "Kimi K2.7 Code", maxTokens: 131_072 },
});

export const ARK_AGENT_PLAN_MODELS = arkCatalog(ARK_AGENT_PLAN_ID, ARK_AGENT_PLAN_BASE_URL, {
  ...shared,
  "kimi-k3": { name: "Kimi K3", maxTokens: 131_072 },
});
