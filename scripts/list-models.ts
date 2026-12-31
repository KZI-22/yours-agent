import "../server/env.js";
import { createRegistry, modelCatalog, providerCatalog } from "../server/runtime.js";

const models = createRegistry();
const provider = process.argv[2];
if (!provider) {
  console.table(providerCatalog(models).map(({ id, name, modelCount, authMethods }) => ({
    provider: id, name, models: modelCount, auth: authMethods.map((method) => method.type).join(" / "),
  })));
  console.log("List a provider's chat models: npm run models -- <provider>");
} else if (!models.getProvider(provider)) {
  console.error(`Unknown provider: ${provider}. Run npm run models for the list.`);
  process.exitCode = 1;
} else {
  console.table(modelCatalog(models, provider).map(({ id, api, contextWindow, maxTokens, reasoning }) => ({
    model: id, api, context: contextWindow, maxOutput: maxTokens, reasoning,
  })));
}
