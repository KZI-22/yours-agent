import { Agent, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type TextContent,
  type Tool,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";

import {
  applyCompaction,
  compactionThreshold,
  estimateTokens,
  isCompactionSummary,
  KEEP_MAX_TURNS,
  maybeCompact,
  type CompactionResult,
} from "./context-compaction.js";
import { releaseModelSession, streamModel } from "./model-request.js";
import { chatProviderMessages, summarizeChatHistory, summarizeWithChatPrefix } from "./compaction-summary.js";
import { buildRuntime, createRegistry, modelCatalog, providerCatalog, type ExtraModel, type Runtime, type RuntimeInfo } from "./runtime.js";
import { providerPresets } from "./presets.js";
import { readAlignmentForPrompt } from "./alignment.js";
import { buildSystemPrompt } from "./prompt.js";
import { LOCAL_TOOLS_ENABLED, MCP_STARTUP_WAIT_MS, WORKSPACE_DIR } from "./env.js";
import { DEFAULT_BOARD_ID, loadBoards } from "./feed.js";
import { createFeedInterestTool, readInterestForPrompt } from "./feed-interest.js";
import { startBoardNow } from "./feed-scheduler.js";
import { createLogger, formatDuration } from "./log.js";
import { mcpManager } from "./mcp/manager.js";
import {
  releaseSessionMemory,
  refreshSessionMemory,
  sessionMemory,
  type MemoryPromptSnapshot,
} from "./memory.js";
import { applyToolResultPolicy } from "./tool-harness.js";
import { toolPermissions } from "./tool-permissions.js";
import { parseThinkingLevel } from "./thinking.js";
import { scanSkills, type SkillInfo } from "./skills.js";
import { sessionSkills, type SkillContext } from "./skill-context.js";
import { delegation } from "./background/browser-worker.js";
import type { MessageEvent } from "./background/store.js";
import type { AttachmentRef } from "./attachments.js";
import { createSendFileTool } from "./send-file.js";
import { buildAgentTools } from "./tools.js";
import { createHooksTools } from "./background/tools.js";
import { createCronTools } from "./background/cron-tools.js";
import { sessionTimeline } from "./timeline.js";
import { hooks } from "./background/hooks.js";
import { sessionWatches, watchSummary, type WatchContext } from "./background/watch-context.js";
import { canSilence, eventProviderMessages, silentTool, type YoursEventTurn } from "./background/event-turn.js";
import { stripVoiceModeNotes } from "./voice-note.js";
import {
  previewToolArgs,
  previewToolResult,
  type ToolEndEvent,
  type ToolStartEvent,
} from "./tool-events.js";
import {
  CUSTOM_PROVIDER_ID,
  credentialId,
  maskKey,
  readCredentialSync,
  customCredential,
  readSettingsSync,
  runtimeEnv,
  settingsModels,
  storedKeyProviders,
  withActiveModel,
  writeSettings,
  type StoredModel,
  type StoredSettings,
} from "./settings.js";
export type { ChatMode, RuntimeInfo } from "./runtime.js";

const log = createLogger("chat");
const yoursLog = createLogger("yours");
const compactLog = createLogger("compact");

export interface ChatResult {
  silent?: boolean;
  text: string;
  thinking: string;
  piMessages: AgentMessage[];
  stopReason: string;
}

/** A foreground addition is not part of history until Pi accepts it. */
export interface ChatSteer {
  input: UserInput;
  createdAt: number;
  onApplied: (history: AgentMessage[]) => void;
}

export interface RunChatOptions {
  steering?: ChatSteer[];
  /** Stable across turns, tool requests, regenerations and model routing. */
  sessionId?: string;
  /** Present only for server-initiated notification turns. */
  eventTurn?: YoursEventTurn;
  backgroundEvent?: MessageEvent;
}

export class ChatRunError extends Error {
  constructor(error: unknown, readonly piMessages: AgentMessage[]) {
    super(error instanceof Error ? error.message : "生成失败", { cause: error });
    this.name = "ChatRunError";
  }
}

export interface ChatCallbacks {
  onDelta: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onThinkingState?: (active: boolean) => void;
  onTpmWait?: (active: boolean) => void;
  onToolStart?: (event: ToolStartEvent) => void;
  onToolEnd?: (event: ToolEndEvent) => void;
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

function extraModel(settings: StoredSettings | null): ExtraModel | undefined {
  if (!settings || settings.provider === CUSTOM_PROVIDER_ID || !settings.modelApi) return undefined;
  return {
    id: settings.model,
    name: settings.modelLabel,
    api: settings.modelApi,
    contextWindow: settings.contextWindow,
    maxTokens: settings.maxTokens,
    reasoning: settings.reasoning,
  };
}

/** Build a runtime from a settings object without persisting it. */
export function buildRuntimeForSettings(settings: StoredSettings, apiKey?: string): Runtime {
  const key = settings.provider === CUSTOM_PROVIDER_ID && !settings.allowNoKey
    ? apiKey?.trim() || savedCustomKey(settings.baseUrl)
    : undefined;
  if (settings.provider === CUSTOM_PROVIDER_ID && !settings.allowNoKey && !key) {
    throw new Error("请为当前 Base URL 填写 API Key。");
  }
  return buildRuntime(runtimeEnv(settings, key), undefined, extraModel(settings));
}

let settings: StoredSettings | null = null;
let runtimeError: string | null = null;

export function savedCustomKey(baseUrl?: string) {
  const credential = customCredential(baseUrl, settings);
  return credential?.type === "api_key" ? credential.key : undefined;
}

// The model catalog and settings remain available before a model is selected.
let runtime: Runtime | null = null;

export function reloadSettings() {
  settings = null;
  runtime = null;
  runtimeError = null;
  try {
    settings = readSettingsSync();
    if (settings) runtime = buildRuntimeForSettings(settings);
    else if (process.env.CHAT_MODE?.trim() || process.env.CHAT_PROVIDER?.trim()) {
      runtime = buildRuntime();
    }
  } catch (error) {
    runtimeError = (error as Error).message;
    yoursLog.warn(`model configuration unavailable: ${runtimeError}`);
  }
}

reloadSettings();

/** Swap in a runtime that was already built and validated. */
export function adoptRuntime(nextSettings: StoredSettings | null, nextRuntime: Runtime | null) {
  settings = nextSettings;
  runtime = nextRuntime;
  runtimeError = null;
}

/** Activate another model from the saved list, rebuild the runtime and persist the choice. */
export async function activateModel(modelId: string): Promise<SettingsView> {
  if (!runtime && !settings) throw new Error("请先配置聊天模型。");
  if (!settings) throw new Error("当前模型来自环境变量，请先在模型设置中保存厂商和模型。");
  const next = withActiveModel(settings, modelId);
  const candidate = buildRuntimeForSettings(next);
  await writeSettings(next);
  adoptRuntime(next, candidate);
  return getSettingsView();
}

/** Inline model controls: keep credentials and enabled models, affect the next turn. */
export async function configureThinking(modelId: string, value: unknown): Promise<SettingsView> {
  if (!runtime) throw new Error("请先配置聊天模型。");
  if (modelId !== runtime.info.modelId) throw new Error("模型已切换，请重新打开菜单后设置。");
  const level = parseThinkingLevel(value);
  if (!runtime.info.canConfigureThinking && level !== "off") throw new Error("当前模型不支持思考模式。");
  if (!runtime.info.thinkingLevels.includes(level)) throw new Error("当前模型不支持这个思考强度。");
  const reasoning = runtime.model.reasoning || level !== "off";
  if (settings) {
    const next: StoredSettings = {
      ...settings, reasoning, thinkingLevel: level, updatedAt: Date.now(),
      models: settingsModels(settings).map((model) => model.id === modelId
        ? { ...model, reasoning, thinkingLevel: level } : model),
    };
    const candidate = buildRuntimeForSettings(next);
    await writeSettings(next);
    adoptRuntime(next, candidate);
  } else {
    // Env-backed models can be tuned without copying their credentials to disk.
    runtime = {
      ...runtime, model: { ...runtime.model, reasoning },
      streamOptions: { ...runtime.streamOptions, reasoning: level === "off" ? undefined : level },
      info: { ...runtime.info, reasoning, thinkingLevel: level },
    };
  }
  return getSettingsView();
}

export function getRuntimeInfo() {
  return runtime?.info ?? null;
}

export function getProviderCatalog() {
  return providerCatalog(runtime?.models ?? createRegistry());
}

export function getModelCatalog(provider?: string) {
  return modelCatalog(runtime?.models ?? createRegistry(), provider);
}

export async function getProviderPresets() {
  const models = createRegistry();
  const presets = providerPresets(models, storedKeyProviders());
  // Pi's checkAuth does not refresh OAuth or return the underlying token.
  await Promise.all(presets.map(async (preset) => {
    if (preset.custom || preset.needsExtra) return;
    const auth = await models.checkAuth(preset.provider).catch(() => undefined);
    preset.credentialType = auth?.type;
  }));
  return presets;
}

export function getRuntime() {
  return runtime;
}

/**
 * Chat-only tools are not available to background agents.
 */
function buildChatTools(sessionId?: string, sentFiles = new Set<string>()) {
  return toolPermissions.guard([
    ...delegation.tools(sessionId),
    ...buildAgentTools(),
    ...(LOCAL_TOOLS_ENABLED ? [createSendFileTool(sentFiles)] : []),
    ...createHooksTools(sessionId),
    ...createCronTools(sessionId),
    createFeedInterestTool({
      onAdded: async (topic) => {
        try {
          const boards = await loadBoards();
          const board = boards.find((item) => item.id === DEFAULT_BOARD_ID);
          if (!board) return false;
          return startBoardNow(board, { getRuntime, focusTopic: topic });
        } catch (error) {
          log.warn(`无法触发为你推荐更新：${(error as Error).message}`);
          return false;
        }
      },
    }),
  ], { kind: "chat", sessionId });
}

export async function getSettingsView(): Promise<SettingsView> {
  const provider = settings?.provider
    ?? (runtime?.info.mode === "custom" ? CUSTOM_PROVIDER_ID : runtime?.info.providerId);
  const credential = provider === CUSTOM_PROVIDER_ID
    ? settings?.baseUrl && !settings.allowNoKey && !runtimeError ? customCredential(settings.baseUrl, settings) : undefined
    : provider ? readCredentialSync(provider) : undefined;
  let configured = false;
  let source: string | null = null;
  if (provider && runtime) {
    try {
      const check = await runtime.models.checkAuth(credentialId(provider));
      configured = Boolean(check);
      source = check?.source ?? null;
    } catch {
      configured = false;
    }
  }
  if (provider === CUSTOM_PROVIDER_ID && settings?.allowNoKey) configured = true;
  const stored = credential?.type === "api_key" && Boolean(credential.key);
  return {
    browserEnabled: LOCAL_TOOLS_ENABLED,
    source: settings ? "settings" : runtime ? "env" : "unconfigured",
    error: runtimeError,
    runtime: getRuntimeInfo(),
    settings,
    models: settings ? settingsModels(settings) : [],
    key: {
      configured,
      stored,
      hint: maskKey(credential?.type === "api_key" ? credential.key : undefined),
      oauth: credential?.type === "oauth",
      source,
    },
  };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block && typeof block === "object" && (block as TextContent).type === "text") {
        return (block as TextContent).text;
      }
      return "";
    })
    .join("");
}

interface ChatRequestPrefix {
  runtime: Runtime;
  watches?: WatchContext;
  skills?: SkillContext;
  taskReminder?: { turn: UserMessage; text: string };
  /** Pi messages before rendering watch reminders and loading image bytes. */
  messages: Message[];
}

// One in-memory snapshot per live transcript, without retaining hydrated images
// or keeping deleted/regenerated transcripts alive. A restart can always fall
// back to the isolated summary until the next normal request is recorded.
const chatRequestPrefixes = new WeakMap<AgentMessage[], ChatRequestPrefix>();

function prefixForSummary(
  snapshot: ChatRequestPrefix | undefined,
  current: Runtime,
  history: readonly AgentMessage[],
  keptUserTurns: number,
  systemPrompt: string,
  tools: Tool[],
): Message[] | undefined {
  if (snapshot?.runtime !== current) return;
  // Do not replay memory or tool declarations that changed since the cached request.
  if (getCurrentSystemPrompt(snapshot.messages) !== systemPrompt ||
      JSON.stringify(getCurrentTools(snapshot.messages)) !== JSON.stringify(tools.map(toToolDeclaration))) return;
  const sent = snapshot.messages.filter((message) => message.role !== "system");
  const live = eventProviderMessages(history.filter((message) => message.role !== "system"));
  if (sent.length > live.length || sent.some((message, index) => message !== live[index])) return;
  // The last model response is not in its own request. That is fine as long
  // as the first kept user message was already sent; no archived text is lost.
  const unsentTurns = live.slice(sent.length).filter(
    (message) => message.role === "user" && !isCompactionSummary(message),
  ).length;
  if (unsentTurns >= keptUserTurns) return;
  // Replay the snapshot as sent, then append only the missing portion of the
  // current history (typically the last assistant output and any tool results).
  return renderDynamicContext([...snapshot.messages, ...live.slice(sent.length)], snapshot.watches, snapshot.skills, snapshot.taskReminder);
}

function renderDynamicContext(messages: Message[], watches?: WatchContext, skills?: SkillContext, task?: ChatRequestPrefix["taskReminder"]): Message[] {
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const notes = [watches?.reminderFor(message), skills?.reminderFor(message), task?.turn === message && task.text].filter(
      (note): note is string => Boolean(note),
    );
    if (notes.length === 0) return message;
    const prefix = `${notes.join("\n")}\n`;
    const content = typeof message.content === "string"
      ? prefix + message.content
      : [{ type: "text" as const, text: prefix }, ...message.content];
    return { ...message, content };
  });
}

/** Pi state → persisted transcript, applying any in-loop compaction first. */
function persistedPiMessages(
  messages: AgentMessage[],
  compaction: CompactionResult | null,
): AgentMessage[] {
  const source = compaction ? applyCompaction(messages, compaction) : messages;
  // The current voice turn's note is needed by the model during this run, but
  // storing it would make later typed turns look like voice transcriptions.
  return stripVoiceModeNotes(source.filter((message) => message.role !== "system"));
}

/** A user turn: plain text, or text plus image blocks. */
export type UserInput = string | (TextContent | ImageContent)[];

function userMessage(input: UserInput, timestamp = Date.now()): UserMessage {
  return { role: "user", timestamp, content: typeof input === "string" ? [{ type: "text", text: input }] : input };
}

function chatPromptBuilder(tools: Tool[], interest: string | undefined, skills: readonly SkillInfo[]) {
  const localToolsEnabled = tools.some((tool) => ["read", "write", "edit", "bash"].includes(tool.name));
  const mcpToolsEnabled = tools.some((tool) => tool.name.startsWith("mcp_"));
  const skillsEnabled = tools.some((tool) => tool.name === "skill_view");
  // Pin only for this turn, including any in-turn prompt rebuild after compaction.
  const alignment = readAlignmentForPrompt();
  return (memory: MemoryPromptSnapshot, watches?: WatchContext, timeline?: string) => buildSystemPrompt({
    toolsEnabled: tools.some(tool => tool.name !== "delegate" && tool.name !== "silent"),
    localToolsEnabled,
    mcpToolsEnabled,
    skillsEnabled,
    skills,
    workspace: WORKSPACE_DIR,
    memory,
    alignment,
    interest,
    existingWatches: watches?.baseline,
    conversationTimeline: timeline,
  });
}

export function canCompactIdle(history: AgentMessage[], threshold: number): boolean {
  return runtime !== null && runtime.streamOptions.cacheRetention !== "none" &&
    chatRequestPrefixes.get(history)?.runtime === runtime && estimateTokens(history) > threshold;
}

/** Background maintenance is best-effort: only try an eligible prefix once. */
export async function compactIdleChat(
  sessionId: string,
  history: AgentMessage[],
  threshold: number,
  signal: AbortSignal,
): Promise<CompactionResult | null> {
  const current = runtime;
  if (!current || !canCompactIdle(history, threshold)) return null;
  const snapshot = chatRequestPrefixes.get(history);
  const tools = buildChatTools(sessionId);
  const memory = sessionMemory(sessionId);
  const timeline = sessionTimeline(memory);
  const skillContext = sessionSkills(memory, scanSkills().skills);
  const watches = sessionWatches(memory, watchSummary(hooks.list()));
  const systemPrompt = chatPromptBuilder(tools, readInterestForPrompt(), skillContext.baselineSkills)(memory, watches, timeline);
  return maybeCompact({
    messages: history,
    contextWindow: current.info.contextWindow,
    thresholdTokens: threshold,
    sessionId,
    signal,
    modelLabel: current.info.modelLabel,
    reason: "idle",
    summarize: async (request, summarizeSignal) => {
      const prefix = prefixForSummary(snapshot, current, history, request.keptUserTurns, systemPrompt, tools);
      const summary = await summarizeWithChatPrefix(current, request, prefix, summarizeSignal);
      summarizeSignal?.throwIfAborted();
      if (!summary || runtime !== current) throw new Error("闲置摘要不可用");
      return summary;
    },
  });
}

export async function runChat(
  history: AgentMessage[],
  input: UserInput,
  callbacks: ChatCallbacks,
  signal: AbortSignal,
  options: RunChatOptions = {},
): Promise<ChatResult> {
  signal.throwIfAborted();
  // Pin the runtime for the whole turn: saving new settings mid-stream must not
  // swap the model underneath an in-flight agent loop.
  const current = runtime;
  if (!current) throw new Error("请先配置聊天模型。");
  // A bounded wait keeps the first tool snapshot stable: a server that connects
  // after the first message would otherwise grow the tool list and invalidate
  // the provider's prompt-cache prefix mid-conversation.
  if (!options.eventTurn) await mcpManager.waitReady(MCP_STARTUP_WAIT_MS);
  signal.throwIfAborted();
  const event = options.backgroundEvent;
  const eventTools = event && event.id === options.eventTurn?.eventId && event.sessionId === options.sessionId
    ? canSilence(event) ? [silentTool] : delegation.tools(options.sessionId, event)
    : [];
  const sentFiles = new Set<string>();
  const tools = options.eventTurn ? eventTools : buildChatTools(options.sessionId, sentFiles);
  const taskContext = !options.eventTurn && options.sessionId ? delegation.context(options.sessionId) : "";
  // Pinned for the whole session: memory written during the conversation is
  // already in the transcript, and re-injecting it would change the system
  // prompt, invalidating the provider's cached prefix for no benefit.
  let memory = sessionMemory(options.sessionId);
  let timeline = sessionTimeline(memory);
  // Feed interests are small and change only on explicit requests, so they are
  // read fresh each turn instead of being pinned like memory.
  const interest = readInterestForPrompt();
  const skillsEnabled = tools.some((tool) => tool.name === "skill_view");
  const currentSkills = options.eventTurn || !skillsEnabled ? [] : scanSkills().skills;
  let skillContext = options.eventTurn ? undefined : sessionSkills(memory, currentSkills);
  let buildPrompt = chatPromptBuilder(tools, interest, skillContext?.baselineSkills ?? []);
  let userTurn = userMessage(input);
  const taskReminder = taskContext ? { turn: userTurn, text: taskContext } : undefined;
  const currentWatches = options.eventTurn ? "" : watchSummary(hooks.list());
  let watches = options.eventTurn ? undefined : sessionWatches(memory, currentWatches);
  let systemPrompt = buildPrompt(memory, watches, timeline);
  const sessionId = options.sessionId || crypto.randomUUID();

  // Compact before the turn starts so the archive and summary are persisted
  // with the transcript, instead of being recomputed on every request.
  // Voice-mode notes are per turn: drop any that a legacy session still has in
  // its history before the prompt, compaction or summary sees them.
  let messages = stripVoiceModeNotes(history);
  const reminder = watches?.prepare(messages, userTurn, currentWatches) ?? "";
  const skillReminder = skillContext?.prepare(messages, userTurn, currentSkills) ?? "";
  const previousPrefix = chatRequestPrefixes.get(history);
  let latestPrefix: ChatRequestPrefix | undefined;
  try {
    const overheadTokens =
      estimateTextTokens(systemPrompt) +
      estimateTextTokens(
        JSON.stringify(
          tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        ),
      );
    const compacted = await maybeCompact({
      messages,
      contextWindow: current.info.contextWindow,
      sessionId,
      summarize: (request, summarizeSignal) => {
        const prefix = prefixForSummary(previousPrefix, current, messages, request.keptUserTurns, systemPrompt, tools);
        return summarizeChatHistory(current, request, prefix, summarizeSignal);
      },
      signal,
      overheadTokens,
      reserveTokens: estimateTextTokens(reminder + skillReminder + taskContext + textFromContent(input)) +
        (Array.isArray(input) ? input.filter((block) => block.type === "image").length * 1_200 : 0),
      modelLabel: current.info.modelLabel,
      reason: "turn",
      // The prompt adds this turn after compaction; reserve one slot for it
      // so the model sees at most three turns in total.
      keepTurns: KEEP_MAX_TURNS - 1,
    });
    if (compacted) {
      messages = compacted.messages;
      // Compaction already replaced the transcript prefix, so the prompt
      // cache is gone either way; this is the one point where memory
      // written earlier in the session can be injected without extra cost.
      memory = refreshSessionMemory(options.sessionId);
      timeline = sessionTimeline(memory);
      const refreshedSkills = options.eventTurn || !skillsEnabled ? [] : scanSkills().skills;
      skillContext = options.eventTurn ? undefined : sessionSkills(memory, refreshedSkills);
      buildPrompt = chatPromptBuilder(tools, interest, skillContext?.baselineSkills ?? []);
      watches = options.eventTurn ? undefined : sessionWatches(memory, watchSummary(hooks.list()));
      systemPrompt = buildPrompt(memory, watches, timeline);
      compactLog.info(
        `回合前压缩：${compacted.beforeTokens} → ${compacted.afterTokens} tokens，` +
          `摘要 ${compacted.summarizedMessages} 条消息，存档 ${compacted.archivedPath}`,
      );
    }
  } catch (error) {
    if (signal.aborted) throw error;
    compactLog.warn(`回合前压缩跳过：${(error as Error).message}`);
  }

  // Transcript images are attachment references; load the bytes per request so
  // sessions, archives and compaction never carry them.
  const streamFn: StreamFn = (model, context, options) => {
    latestPrefix = { runtime: current, messages: context.messages, watches, skills: skillContext, taskReminder };
    const renderedWithContext = renderDynamicContext(context.messages, watches, skillContext, taskReminder);
    return streamModel(
      current, model,
      { ...context, messages: chatProviderMessages(current, renderedWithContext) },
      options, callbacks.onTpmWait,
    );
  };
  const agent = new Agent({
    initialState: {
      systemPrompt,
      model: current.model,
      thinkingLevel: current.info.thinkingLevel,
      messages,
      tools,
    },
    streamFn,
    convertToLlm: (incoming) => eventProviderMessages(incoming, options.eventTurn && {
      id: options.eventTurn.eventId, text: textFromContent(input),
    }),
    steeringMode: "all",
    // Keep the browser receipt separate from unrelated tool results.
    beforeToolCall: async ({ toolCall, assistantMessage }) => {
      if (toolCall.name === "delegate" && toolCall.arguments.agent === "browser" && toolCall.arguments.action !== "cancel"
          && assistantMessage.content.filter(block => block.type === "toolCall").length > 1) {
        return { block: true, reason: "Browser task not queued. Call delegate alone in a separate tool batch without prose." };
      }
    },
    afterToolCall: applyToolResultPolicy,
    sessionId,
  });

  // In-loop safety net: tool results can push a single turn past the threshold
  // between two provider requests. Reuse one compaction per run unless the
  // compacted context is still over budget.
  let loopCompaction: CompactionResult | null = null;
  let loopAttempts = 0;
  agent.transformContext = async (incoming, transformSignal) => {
    const threshold = compactionThreshold(current.info.contextWindow);
    if (estimateTokens(incoming) <= threshold) return incoming;

    const applied = loopCompaction
      ? applyCompaction(incoming, loopCompaction)
      : incoming;
    if (estimateTokens(applied) <= threshold || loopAttempts >= 2) return applied;

    loopAttempts += 1;
    try {
      const compacted = await maybeCompact({
        messages: incoming,
        contextWindow: current.info.contextWindow,
        sessionId,
        summarize: (request, summarizeSignal) => {
          const prefix = prefixForSummary(latestPrefix ?? previousPrefix, current, incoming, request.keptUserTurns, systemPrompt, tools);
          return summarizeChatHistory(current, request, prefix, summarizeSignal);
        },
        signal: transformSignal ?? signal,
        modelLabel: current.info.modelLabel,
        reason: "loop",
        force: true,
      });
      if (compacted) {
        loopCompaction = compacted;
        // The turn carrying the last update may have just been archived.
        if (watches) watches.prepare(compacted.messages, userTurn, watchSummary(hooks.list()));
        if (skillContext) skillContext.prepare(compacted.messages, userTurn, scanSkills().skills);
        // The system prompt for this turn is already fixed, so the refreshed
        // snapshot cannot be used here. Drop the pin instead: the next turn
        // re-reads memory, which no longer costs a cache hit after compaction.
        releaseSessionMemory(options.sessionId);
        compactLog.info(
          `工具循环内压缩：${compacted.beforeTokens} → ${compacted.afterTokens} tokens，` +
            `摘要 ${compacted.summarizedMessages} 条消息，存档 ${compacted.archivedPath}`,
        );
        return compacted.messages;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      compactLog.warn(`工具循环内压缩跳过：${(error as Error).message}`);
    }
    return applied;
  };

  let finalText = "";
  let silent = false;
  let thinking = "";
  let stopReason = "stop";
  let settled = false;
  let resolveDone!: (value: ChatResult) => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<ChatResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => undefined);

  const applying = new Map<UserMessage, ChatSteer>();
  const unsubscribe = agent.subscribe((event) => {
    // Pi polls steering after turn_end, once *all* tools in this batch have
    // results. Do not let its startup poll consume input sent during setup.
    if (event.type === "turn_end" && event.message.role === "assistant" && !options.eventTurn && options.steering?.length &&
        !signal.aborted && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
      for (const item of options.steering.splice(0)) {
        const message = userMessage(item.input, item.createdAt);
        applying.set(message, item);
        agent.steer(message);
      }
      return;
    }
    if (event.type === "message_end" && event.message.role === "user") {
      const item = applying.get(event.message);
      if (!item) return;
      applying.delete(event.message);
      userTurn = event.message;
      sentFiles.clear();
      finalText = "";
      thinking = "";
      item.onApplied(persistedPiMessages(agent.state.messages, loopCompaction));
      return;
    }

    if (event.type === "tool_execution_start") {
      log.debug(`tool ${event.toolName} started`);
      callbacks.onToolStart?.({
        id: event.toolCallId,
        name: event.toolName,
        args: event.args,
        argsPreview: previewToolArgs(event.toolName, event.args),
        startedAt: Date.now(),
      });
      return;
    }

    if (event.type === "tool_execution_end") {
      if (options.eventTurn && event.toolName === "silent" && !event.isError) silent = true;
      const took = event.durationMs !== undefined ? formatDuration(event.durationMs) : "?";
      if (event.isError) log.warn(`tool ${event.toolName} failed after ${took}`);
      else log.debug(`tool ${event.toolName} done in ${took}`);
      const details = (event.result as { details?: unknown } | undefined)?.details as
        | {
            savedPath?: string | null;
            truncated?: boolean;
            originalLength?: number;
            emoji?: string;
            attachment?: AttachmentRef;
            agent?: string;
            status?: string;
          }
        | undefined;
      callbacks.onToolEnd?.({
        id: event.toolCallId,
        name: event.toolName,
        isError: event.isError,
        durationMs: event.durationMs,
        resultPreview: event.isError ? "" : previewToolResult(event.toolName, event.result),
        browserQueued: event.toolName === "delegate" && !event.isError && details?.agent === "browser" && details.status === "queued" || undefined,
        savedPath: details?.savedPath ?? null,
        truncated: details?.truncated,
        originalLength: details?.originalLength,
        attachment: event.toolName === "send_file" && !event.isError ? details?.attachment : undefined,
        reaction: event.toolName === "react" && !event.isError ? details?.emoji : undefined,
      });
      return;
    }

    if (event.type === "message_update") {
      if (event.assistantMessageEvent.type === "text_delta") {
        callbacks.onDelta(event.assistantMessageEvent.delta);
      }
      if (current.info.thinkingLevel !== "off" && event.assistantMessageEvent.type === "thinking_start") callbacks.onThinkingState?.(true);
      if (current.info.thinkingLevel !== "off" && event.assistantMessageEvent.type === "thinking_delta") {
        // Forward only the provider's text, not signatures or synthesized tool narration.
        thinking += event.assistantMessageEvent.delta;
        callbacks.onThinkingDelta?.(event.assistantMessageEvent.delta);
      }
      if (current.info.thinkingLevel !== "off" && event.assistantMessageEvent.type === "thinking_end") callbacks.onThinkingState?.(false);
      return;
    }

    if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
      const message = event.message as AssistantMessage;
      finalText = textFromContent(message.content);
      stopReason = message.stopReason;
      const took = Date.now() - message.timestamp;
      const { input, output, cacheRead, cacheWrite, totalTokens } = message.usage;
      const usage = `in=${input} out=${output} cacheRead=${cacheRead} cacheWrite=${cacheWrite} total=${totalTokens}`;
      if (message.stopReason === "error") {
        log.warn(
          `model error after ${formatDuration(took)}: ` +
            `${message.errorMessage || "unknown error"} (${usage})`,
        );
      } else {
        log.info(`model response in ${formatDuration(took)} stop=${message.stopReason} (${usage})`);
      }
      if (message.stopReason === "error") {
        const error = new Error(message.errorMessage || "模型返回了一个错误");
        if (!settled) {
          settled = true;
          rejectDone(error);
        }
      }
      return;
    }

    if (event.type === "agent_end" && !settled) {
      settled = true;
      // pi's agent_end.messages contains only the new turn, not the history.
      const messages = persistedPiMessages(agent.state.messages, loopCompaction);
      if (!options.eventTurn && latestPrefix && (stopReason === "stop" || stopReason === "length")) {
        chatRequestPrefixes.set(messages, latestPrefix);
      }
      callbacks.onThinkingState?.(false);
      resolveDone({ text: finalText, thinking, piMessages: messages, stopReason, ...(silent && { silent }) });
    }
  });

  const onAbort = () => agent.abort();
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (options.eventTurn) await agent.prompt(options.eventTurn);
    else await agent.prompt(userTurn);
    return await done;
  } catch (error) {
    // Keep the failed user/assistant/tool turn as well, so regeneration can
    // remove that turn rather than accidentally truncating the previous one.
    throw new ChatRunError(error, persistedPiMessages(agent.state.messages, loopCompaction));
  } finally {
    signal.removeEventListener("abort", onAbort);
    unsubscribe();
    if (!options.sessionId) releaseModelSession(sessionId);
  }
}
