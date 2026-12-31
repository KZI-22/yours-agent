export type ChatRole = "user" | "assistant";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ToolCallStatus = "running" | "done" | "error";

export interface ToolCallView {
  id: string;
  name: string;
  label: string;
  args: unknown;
  argsPreview: string;
  status: ToolCallStatus;
  startedAt: number;
  durationMs?: number;
  resultPreview?: string;
  isError?: boolean;
  savedPath?: string | null;
  truncated?: boolean;
  originalLength?: number;
}

export type AttachmentKind = "image" | "text" | "pdf" | "file";

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
}

export type ChatQuote = { postId: string; title: string } | { messageId: string; title: string } | { taskId: string; title: string };


export interface BackgroundCronTask {
  kind: "cron";
  id: string;
  task: string;
  at: number;
  repeat?: "hourly" | "daily" | "weekdays" | "weekly" | "monthly";
  timeZone?: string;
  firstAt?: number;
  createdAt: number;
  status: "pending" | "running" | "reported" | "failed" | "cancelled";
  attempts: number;
  nextAttemptAt?: number;
  title?: string;
  result?: { title: string; body: string };
  error?: string;
}

export interface BackgroundHookTask {
  kind: "hook";
  id: string;
  title: string;
  status: "enabled" | "paused";
  nextAt: number;
  intervalSeconds: number;
  sessionId: string;
  prompt: string;
}

export interface DelegatedTask {
  kind: "delegate";
  id: string;
  runId: string;
  agent: string;
  title: string;
  sessionId: string;
  status: "queued" | "running" | "waiting_input" | "waiting_confirm" | "waiting_takeover" | "completed" | "failed" | "cancelled";
  blockedBy?: "user_control" | "busy";
  activity?: string;
  updatedAt: number;
}
export type BackgroundTask = BackgroundCronTask | BackgroundHookTask | DelegatedTask;
export interface BackgroundTaskPage { tasks: BackgroundTask[]; }

export interface InboxMessage {
  id: string;
  createdAt: number;
  source: { kind: string; id: string; runId: string; title: string };
  sessionId?: string;
  title: string;
  body: string;
  read: boolean;
}

export interface InboxPage { total: number; unread: number; messages: InboxMessage[] }

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  thinking?: string;
  thinkingActive?: boolean;
  tpmWait?: boolean;
  /** Emoji reaction the agent attached to this user message via the `react` tool. */
  reaction?: string;
  quote?: ChatQuote;
  attachments?: AttachmentRef[];
  /** Sent from the real-time voice conversation. */
  voice?: boolean;
  modelLabel?: string;
  eventReplyTo?: string;
  browserQueued?: boolean;
  createdAt: number;
  toolCalls?: ToolCallView[];
}

export interface PendingSteer {
  sessionId: string;
  message: ChatMessage;
  error?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  preview: string;
  messageCount: number;
  latestEventReplyId?: string;
}

export interface SessionDetail {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface RuntimeInfo {
  mode: "pi" | "custom" | "anthropic" | "openai";
  providerId: string;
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
  modelId: string;
  modelLabel: string;
  provider: string;
}

export type SettingsCustomApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface StoredModel {
  id: string;
  label?: string;
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  vision?: boolean;
}

export interface StoredSettings {
  version: 1 | 2;
  provider: string;
  api?: SettingsCustomApi;
  baseUrl?: string;
  /** The active model; always present in `models`. */
  model: string;
  modelLabel?: string;
  modelApi?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  vision?: boolean;
  /** Models enabled for this provider/key; absent on settings saved before multi-model support. */
  models?: StoredModel[];
  allowNoKey?: boolean;
  updatedAt: number;
}

export interface SettingsView {
  browserEnabled: boolean;
  source: "settings" | "env" | "unconfigured";
  error: string | null;
  runtime: RuntimeInfo | null;
  settings: StoredSettings | null;
  /** Models enabled for the current provider/key; empty when the model comes from env. */
  models: StoredModel[];
  key: {
    configured: boolean;
    stored: boolean;
    hint: string | null;
    oauth: boolean;
    source: string | null;
  };
}

export type PresetGroup =
  | "国内"
  | "国际"
  | "聚合网关"
  | "云平台"
  | "登录方式"
  | "自定义与本地";

export interface ProviderPreset {
  id: string;
  provider: string;
  name: string;
  group: PresetGroup;
  protocol: string;
  defaultApi: string;
  baseUrl?: string;
  keyUrl?: string;
  oauthOnly: boolean;
  credentialType?: "api_key" | "oauth";
  needsExtra: boolean;
  supportsLive: boolean;
  keyOptional: boolean;
  keylessDefault: boolean;
  hasKey: boolean;
  custom: boolean;
  hint?: string;
}

export interface ModelOption {
  api?: string;
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  vision?: boolean;
  source: "live" | "catalog";
  known: boolean;
  /** Client-only: an enabled model restored from settings that the current list did not return. */
  saved?: boolean;
}

export interface ModelListResponse {
  models: ModelOption[];
  source: "live" | "catalog";
  warning?: string;
}

export type McpServerState = "disabled" | "idle" | "connecting" | "ready" | "error";

export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  state: McpServerState;
  toolCount: number;
  description?: string;
  error?: string;
}

export interface McpStatus {
  enabled: boolean;
  configPath: string;
  configured: boolean;
  error: string | null;
  toolCount: number;
  servers: McpServerStatus[];
}

export interface SkillSummary {
  name: string;
  description: string;
  /** Bundled files relative to the skill directory; `SKILL.md` is excluded. */
  files: string[];
  updatedAt: number;
}

export interface SkillsResponse {
  enabled: boolean;
  directory: string;
  count: number;
  skills: SkillSummary[];
  errors: string[];
}

export type MemoryKind = "memory" | "relationships" | "soul" | "alignment";

export interface MemoryFileView {
  kind: MemoryKind;
  path: string;
  content: string;
  bytes: number;
  updatedAt: number;
  revision?: string;
  maxChars?: number;
}

export interface MemoryResponse {
  directory: string;
  files: MemoryFileView[];
  timeline?: {
    running: boolean;
    lastRunAt: number | null;
    lastError: string | null;
    chars: number;
    content: string;
  };
}

export interface DreamingStatus {
  enabled: boolean; running: boolean; available: boolean;
  lastRunAt: number | null; lastSuccessAt: number | null; lastResult: string | null;
  lastError: string | null; nextRunAt: number | null;
}

export type VoiceKind = "stt" | "tts";

export interface VoiceOption {
  id: string;
  label: string;
  models?: string[];
}

export interface VoiceAuthField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  helpUrl?: string;
  optional?: boolean;
}

export interface VoiceFieldStatus extends VoiceAuthField {
  configured: boolean;
  hint: string | null;
}

export type VoiceProtocol =
  | "openai"
  | "volc-asr"
  | "volc-tts"
  | "aliyun-asr"
  | "aliyun-tts"
  | "tencent-asr"
  | "tencent-tts"
  | "baidu-asr"
  | "baidu-tts"
  | "iflytek-asr"
  | "iflytek-tts"
  | "minimax-tts"
  | "system";

export interface VoiceCatalog {
  models: string[];
  voices: VoiceOption[];
  warning?: string;
}

export interface VoicePreset {
  catalog?: Partial<Record<VoiceKind, "models" | "voices" | "both">>;
  id: string;
  name: string;
  kinds: VoiceKind[];
  baseUrl?: string;
  baseUrls?: Partial<Record<VoiceKind, string>>;
  keyUrl?: string;
  keyEnv?: string;
  keyProvider?: string;
  keylessDefault?: boolean;
  keyless?: boolean;
  custom?: boolean;
  protocols?: Partial<Record<VoiceKind, VoiceProtocol>>;
  auth?: VoiceAuthField[];
  hint?: string;
  stt?: { models: string[]; languages?: boolean; resourceId?: boolean };
  tts?: { models: string[]; voices: VoiceOption[]; speed?: boolean };
  key: {
    configured: boolean;
    source: "stored" | "provider" | "env" | null;
    hint: string | null;
    label: string | null;
    fields: VoiceFieldStatus[];
  };
}

export interface SttSettings {
  preset: string;
  baseUrl?: string;
  model: string;
  language?: string;
  /** Volcengine resource id; absent uses the preset default. */
  resourceId?: string;
  allowNoKey?: boolean;
}

export interface TtsSettings {
  preset: string;
  baseUrl?: string;
  model: string;
  voice: string;
  speed?: number;
  allowNoKey?: boolean;
}

export interface VoiceCapabilities {
  stt: boolean;
  tts: boolean;
}

export interface VoiceView {
  settings: { version: 1; stt?: SttSettings; tts?: TtsSettings; updatedAt: number } | null;
  capabilities: VoiceCapabilities;
  presets: VoicePreset[];
}
