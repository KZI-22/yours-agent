import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { aliyunQwenProvider } from "./aliyun-qwen.js";
import { arkAgentPlanProvider } from "./ark-agent-plan.js";
import { arkCodingPlanProvider } from "./ark-coding-plan.js";
import { ARK_DEPLOYMENT, ARK_ID } from "./ark.models.js";
import { arkProvider } from "./ark.js";
import { tencentTokenHubProvider } from "./tencent-tokenhub.js";

export function chatProviders(): Provider[] {
  return [
    ...builtinProviders(),
    aliyunQwenProvider(),
    arkProvider(),
    arkAgentPlanProvider(),
    arkCodingPlanProvider(),
    tencentTokenHubProvider(),
  ];
}

// Optional model metadata for account-specific IDs outside a static catalog.
type Template = Omit<Model<Api>, "id" | "name" | "provider" | "baseUrl">;
export const deploymentTemplates: ReadonlyMap<string, Template> = new Map([
  [ARK_ID, ARK_DEPLOYMENT],
]);
