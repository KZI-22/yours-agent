// Adapted from LLM Space (MIT). See docs/licenses/llm-space.txt.
import { createProvider, envApiKeyAuth, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

import { ARK_AGENT_PLAN_ID, ARK_AGENT_PLAN_BASE_URL, ARK_AGENT_PLAN_MODELS } from "./ark-plan.models.js";

export function arkAgentPlanProvider(): Provider<"openai-completions"> {
  return createProvider({
    id: ARK_AGENT_PLAN_ID,
    name: "VolcEngine Ark - Agent Plan",
    baseUrl: ARK_AGENT_PLAN_BASE_URL,
    auth: {
      apiKey: envApiKeyAuth("ARK_AGENT_PLAN_API_KEY", [
        "ARK_AGENT_PLAN_API_KEY",
        "ARK_API_KEY",
      ]),
    },
    models: Object.values(ARK_AGENT_PLAN_MODELS),
    api: openAICompletionsApi(),
  });
}
