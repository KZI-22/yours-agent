import type { MutableModels } from "@earendil-works/pi-ai";
import { ARK_ID } from "./providers/ark.models.js";
import { CUSTOM_PROVIDER_ID, modelCredentialId, type CustomApi } from "./settings.js";

export type PresetGroup = "国内" | "国际" | "聚合网关" | "云平台" | "登录方式" | "自定义与本地";

export interface ProviderPreset {
  /** Selection id; native provider id, "custom", or "custom:<slug>". */
  id: string;
  /** Value persisted as settings.provider. */
  provider: string;
  name: string;
  group: PresetGroup;
  /** Primary wire protocol; for custom presets this is the editable default. */
  protocol: string;
  /** API to use for a model that is not in pi's catalog. */
  defaultApi: string;
  baseUrl?: string;
  keyUrl?: string;
  /** Provider only accepts OAuth/login, not a plain API key. */
  oauthOnly: boolean;
  credentialType?: "api_key" | "oauth";
  /** Provider needs extra account configuration (AWS/GCP/Azure/Cloudflare). */
  needsExtra: boolean;
  /** Whether a model list can be fetched from the vendor with this protocol. */
  supportsLive: boolean;
  /** A key is optional (local servers). */
  keyOptional: boolean;
  /** Default state of the "local keyless service" checkbox. */
  keylessDefault: boolean;
  /** A key is already stored locally for this provider. */
  hasKey: boolean;
  /** User-supplied gateway (protocol and URL are editable). */
  custom: boolean;
  hint?: string;
}

const CN_PROVIDERS = new Set([
  "deepseek", "moonshotai", "moonshotai-cn", "kimi-coding", "minimax", "minimax-cn",
  "zai", "zai-coding-cn", "qwen-token-plan", "qwen-token-plan-cn",
  "qwen-token-plan-individual", "qwen-token-plan-individual-cn",
  "xiaomi", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp",
  "ant-ling", ARK_ID, "ark-coding-plan", "ark-agent-plan", "aliyun-qwen", "tencent-tokenhub",
]);

const AGGREGATORS = new Set([
  "openrouter", "vercel-ai-gateway", "opencode", "opencode-go", "huggingface",
  "together", "fireworks", "baseten", "nvidia", "cerebras", "groq", "mistral", "meta",
]);

const NEEDS_EXTRA = new Set([
  "azure", "amazon-bedrock", "google-vertex", "cloudflare-workers-ai", "cloudflare-ai-gateway",
]);

const OAUTH_ONLY = new Set(["openai-codex", "github-copilot", "radius"]);

const PROVIDER_HINT: Record<string, string> = {
  [ARK_ID]: "可选择模型或手动填写接入点 ID（ep-…）。",
  "ark-coding-plan": "使用方舟 Coding Plan 套餐的 API Key。",
  "ark-agent-plan": "使用方舟 Agent Plan 套餐的 API Key。",
  "tencent-tokenhub": "使用 TokenHub 的 API Key，与腾讯混元独立端点分开配置。",
  azure: "需要 Azure 资源地址与部署名，请在 .env 中配置",
  "amazon-bedrock": "需要 AWS 凭据，请在 .env 中配置 AWS_PROFILE 或访问密钥",
  "google-vertex": "需要 Google Cloud 凭据与项目，请在 .env 中配置",
  "cloudflare-workers-ai": "需要 Cloudflare Account ID，请在 .env 中配置",
  "cloudflare-ai-gateway": "需要 Cloudflare Account ID 与 Gateway ID，请在 .env 中配置",
};

const OAUTH_ONLY_HINT: Record<string, string> = {
  "openai-codex": "使用 ChatGPT 订阅登录：npm run auth -- login openai-codex",
  "github-copilot": "使用 GitHub 登录：npm run auth -- login github-copilot",
  radius: "该厂商协议暂不支持在界面配置",
};

const DISPLAY_NAMES: Record<string, string> = {
  "aliyun-qwen": "阿里云百炼（通义千问）",
  "ark-coding-plan": "火山方舟 Coding Plan",
  "ark-agent-plan": "火山方舟 Agent Plan",
  "tencent-tokenhub": "腾讯 TokenHub",
  deepseek: "深度求索 DeepSeek",
  moonshotai: "月之暗面 Moonshot（Kimi）",
  "moonshotai-cn": "月之暗面 Moonshot（国内）",
  "kimi-coding": "Kimi 编程",
  minimax: "MiniMax",
  "minimax-cn": "MiniMax（国内）",
  zai: "智谱 GLM",
  "zai-coding-cn": "智谱 GLM 编程（国内）",
  "qwen-token-plan": "通义千问 Token 套餐（团队）",
  "qwen-token-plan-cn": "通义千问 Token 套餐（团队·国内）",
  "qwen-token-plan-individual": "通义千问 Token 套餐（个人）",
  "qwen-token-plan-individual-cn": "通义千问 Token 套餐（个人·国内）",
  xiaomi: "小米 MiMo",
  "xiaomi-token-plan-cn": "小米 MiMo Token 套餐（国内）",
  "xiaomi-token-plan-ams": "小米 MiMo Token 套餐（AMS）",
  "xiaomi-token-plan-sgp": "小米 MiMo Token 套餐（SGP）",
  "ant-ling": "蚂蚁灵 Ant Ling",
  openai: "OpenAI",
  anthropic: "Anthropic Claude",
  google: "Google Gemini",
  xai: "xAI Grok",
  openrouter: "OpenRouter",
  "vercel-ai-gateway": "Vercel AI Gateway",
  opencode: "OpenCode Zen",
  "opencode-go": "OpenCode Go",
  huggingface: "Hugging Face",
  together: "Together AI",
  fireworks: "Fireworks AI",
  baseten: "Baseten",
  nvidia: "NVIDIA NIM",
  cerebras: "Cerebras",
  groq: "Groq",
  mistral: "Mistral AI",
  meta: "Meta AI",
  azure: "Azure OpenAI",
  "amazon-bedrock": "Amazon Bedrock",
  "google-vertex": "Google Vertex AI",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "openai-codex": "OpenAI Codex（订阅）",
  "github-copilot": "GitHub Copilot",
  radius: "Radius",
};

const KEY_URLS: Record<string, string> = {
  [ARK_ID]: "https://console.volcengine.com/ark",
  "ark-coding-plan": "https://console.volcengine.com/ark",
  "ark-agent-plan": "https://console.volcengine.com/ark",
  "aliyun-qwen": "https://bailian.console.aliyun.com/?apiKey=1",
  "tencent-tokenhub": "https://cloud.tencent.com/product/tokenhub",
  deepseek: "https://platform.deepseek.com/api_keys",
  moonshotai: "https://platform.moonshot.ai/console/api-keys",
  "moonshotai-cn": "https://platform.moonshot.cn/console/api-keys",
  minimax: "https://platform.minimax.io",
  "minimax-cn": "https://platform.minimaxi.com/user-center/basic-information/interface-key",
  zai: "https://open.bigmodel.cn/usercenter/apikeys",
  "zai-coding-cn": "https://open.bigmodel.cn/usercenter/apikeys",
  openai: "https://platform.openai.com/api-keys",
  anthropic: "https://console.anthropic.com/settings/keys",
  google: "https://aistudio.google.com/apikey",
  xai: "https://console.x.ai",
  openrouter: "https://openrouter.ai/keys",
  groq: "https://console.groq.com/keys",
  mistral: "https://console.mistral.ai/api-keys",
  together: "https://api.together.xyz/settings/api-keys",
  fireworks: "https://fireworks.ai/account/api-keys",
  cerebras: "https://cloud.cerebras.ai",
  nvidia: "https://build.nvidia.com",
  huggingface: "https://huggingface.co/settings/tokens",
  "vercel-ai-gateway": "https://vercel.com/account/tokens",
  opencode: "https://opencode.ai/auth",
  "opencode-go": "https://opencode.ai/auth",
  "qwen-token-plan": "https://bailian.console.aliyun.com",
  "qwen-token-plan-cn": "https://bailian.console.aliyun.com",
  "qwen-token-plan-individual": "https://bailian.console.aliyun.com",
  "qwen-token-plan-individual-cn": "https://bailian.console.aliyun.com",
  xiaomi: "https://platform.xiaomimimo.com",
};

const GROUP_ORDER: PresetGroup[] = ["国内", "国际", "聚合网关", "云平台", "登录方式", "自定义与本地"];
const PRIORITY = [
  "deepseek", "moonshotai", "zai", "qwen-token-plan-individual-cn", "minimax", "xiaomi",
  "openai", "anthropic", "google", "xai", "openrouter",
  "groq", "mistral", "together", "fireworks", "cerebras", "nvidia", "huggingface",
];

export const LIVE_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mistral-conversations",
]);

const DEFAULT_API_PREFERENCE = [
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
  "mistral-conversations",
];

function defaultApi(apis: string[]): string {
  for (const api of DEFAULT_API_PREFERENCE) if (apis.includes(api)) return api;
  return apis[0] ?? "openai-completions";
}

/** Protocol and URL must come from the same route on mixed-API providers. */
export function providerRoute(models: MutableModels, provider: string, requested?: string) {
  const catalog = models.getModels(provider);
  const apis = [...new Set(catalog.map((model) => model.api))];
  const api = requested && apis.includes(requested) ? requested : defaultApi(apis);
  const baseUrl = catalog.find((model) => model.api === api && model.baseUrl)?.baseUrl
    ?? models.getProvider(provider)?.baseUrl;
  return { api, baseUrl };
}

export function providerPresets(models: MutableModels, storedKeys: Set<string> = new Set()): ProviderPreset[] {
  const rows: ProviderPreset[] = [];
  for (const provider of models.getProviders()) {
    if (provider.id.startsWith("yours-")) continue;
    const catalog = models.getModels(provider.id);
    if (!catalog.length) continue;
    const apis = [...new Set(catalog.map((model) => model.api))];
    const { api, baseUrl } = providerRoute(models, provider.id);
    const needsExtra = NEEDS_EXTRA.has(provider.id);
    const oauthOnly = OAUTH_ONLY.has(provider.id);
    const supportsLive = !needsExtra && !oauthOnly && apis.some((api) => LIVE_APIS.has(api));
    const group: PresetGroup = needsExtra
      ? "云平台"
      : oauthOnly
        ? "登录方式"
        : CN_PROVIDERS.has(provider.id)
          ? "国内"
          : AGGREGATORS.has(provider.id)
            ? "聚合网关"
            : "国际";
    rows.push({
      id: provider.id,
      provider: provider.id,
      name: DISPLAY_NAMES[provider.id] ?? provider.name,
      group,
      protocol: api,
      defaultApi: api,
      baseUrl,
      keyUrl: KEY_URLS[provider.id],
      oauthOnly,
      needsExtra,
      supportsLive,
      keyOptional: false,
      keylessDefault: false,
      hasKey: storedKeys.has(provider.id),
      custom: false,
      hint: PROVIDER_HINT[provider.id] ?? OAUTH_ONLY_HINT[provider.id],
    });
  }

  rows.sort((a, b) => {
    const group = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
    if (group !== 0) return group;
    const ai = PRIORITY.indexOf(a.id);
    const bi = PRIORITY.indexOf(b.id);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });

  return [...rows, ...customPresets().map((item) => ({
    ...item, hasKey: !!item.baseUrl && storedKeys.has(modelCredentialId(item.provider, item.baseUrl)),
  }))];
}

interface CustomPresetInput {
  slug: string;
  name: string;
  baseUrl?: string;
  api?: CustomApi;
  keyUrl?: string;
  keyOptional?: boolean;
  keyless?: boolean;
  hint?: string;
}

function customPreset(input: CustomPresetInput): ProviderPreset {
  const api = input.api ?? "openai-completions";
  return {
    id: input.slug === "custom" ? CUSTOM_PROVIDER_ID : `custom:${input.slug}`,
    provider: CUSTOM_PROVIDER_ID,
    name: input.name,
    group: "自定义与本地",
    protocol: api,
    defaultApi: api,
    baseUrl: input.baseUrl,
    keyUrl: input.keyUrl,
    oauthOnly: false,
    needsExtra: false,
    supportsLive: true,
    keyOptional: input.keyOptional ?? false,
    keylessDefault: input.keyless ?? false,
    hasKey: false,
    custom: true,
    hint: input.hint,
  };
}

function customPresets(): ProviderPreset[] {
  return [
    customPreset({
      slug: "custom",
      name: "自定义中转站 / 任意端点",
      hint: "自行填写 Base URL 与协议，可填写无需 Key 的本地服务",
      keyOptional: true,
    }),
    customPreset({
      slug: "siliconflow",
      name: "硅基流动 SiliconFlow",
      baseUrl: "https://api.siliconflow.cn/v1",
      keyUrl: "https://cloud.siliconflow.cn/account/ak",
    }),
    customPreset({
      slug: "qianfan",
      name: "百度千帆（文心）",
      baseUrl: "https://qianfan.baidubce.com/v2",
      keyUrl: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
    }),
    customPreset({
      slug: "hunyuan",
      name: "腾讯混元",
      baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
      keyUrl: "https://console.cloud.tencent.com/hunyuan/api-key",
    }),
    customPreset({
      slug: "ollama",
      name: "Ollama（本地）",
      baseUrl: "http://127.0.0.1:11434/v1",
      keyOptional: true,
      keyless: true,
    }),
    customPreset({
      slug: "lmstudio",
      name: "LM Studio（本地）",
      baseUrl: "http://127.0.0.1:1234/v1",
      keyOptional: true,
      keyless: true,
    }),
    customPreset({
      slug: "vllm",
      name: "vLLM（本地）",
      baseUrl: "http://127.0.0.1:8000/v1",
      keyOptional: true,
      keyless: true,
    }),
  ];
}
