import type { Api, Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { deploymentTemplates } from "./index.js";

/** A user-supplied ID or a model from an account's live list. */
export interface ExtraModel {
  id: string;
  name?: string;
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export function configuredModel(
  models: MutableModels, provider: Provider, id: string, extra?: ExtraModel,
): { model: Model<Api>; canDeclareReasoning: boolean } {
  const found = models.getModel(provider.id, id);
  if (found) return { model: found, canDeclareReasoning: false };

  const template = deploymentTemplates.get(provider.id);
  const details = extra?.id === id ? extra : undefined;
  if (!details && !template) {
    throw new Error(`Unknown chat model "${provider.id}/${id}". Run npm run models -- ${provider.id} to list model IDs.`);
  }
  const api = details?.api ?? template?.api;
  const catalog = provider.getModels();
  const route = api ? catalog.find((model) => model.api === api) : catalog[0];
  if (!route) throw new Error(`Provider "${provider.id}" has no model for API "${api}".`);
  const model: Model<Api> = {
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...template,
    id, name: details?.name ?? id, provider: provider.id,
    baseUrl: route.baseUrl, api: route.api,
    contextWindow: details?.contextWindow ?? template?.contextWindow ?? 128_000,
    maxTokens: details?.maxTokens ?? template?.maxTokens ?? 8_192,
    reasoning: details?.reasoning ?? template?.reasoning ?? false,
  };
  const all = provider.getAllModels?.() ?? catalog;
  models.setProvider({
    ...provider,
    getModels: () => [...catalog, model],
    getAllModels: () => [...all, model],
  });
  return { model, canDeclareReasoning: Boolean(template) };
}
