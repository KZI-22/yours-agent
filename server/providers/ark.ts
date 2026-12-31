import { createProvider, envApiKeyAuth, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { ARK_BASE_URL, ARK_ID, ARK_MODELS } from "./ark.models.js";

export function arkProvider(): Provider<"openai-completions"> {
  return createProvider({
    id: ARK_ID,
    name: "火山方舟（豆包）",
    baseUrl: ARK_BASE_URL,
    auth: { apiKey: envApiKeyAuth("Ark API key", ["ARK_API_KEY"]) },
    models: Object.values(ARK_MODELS),
    api: openAICompletionsApi(),
  });
}
