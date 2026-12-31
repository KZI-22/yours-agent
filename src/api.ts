import type {
  ActivityBoard,
  ActivityPost,
  FeedStatus,
  PostReaction,
} from "./activity";
import type {
  AttachmentRef,
  BackgroundTaskPage,
  BackgroundTask,
  ChatMessage,
  ChatQuote,
  InboxPage,
  McpStatus,
  MemoryFileView,
  MemoryKind,
  MemoryResponse,
  DreamingStatus,
  ModelListResponse,
  ProviderPreset,
  RuntimeInfo,
  SessionDetail,
  SessionSummary,
  SettingsCustomApi,
  SettingsView,
  SkillsResponse,
  StoredModel,
  ThinkingLevel,
  VoiceCatalog,
  VoiceKind,
  VoiceView,
} from "./types";

export type ToolStartPayload = {
  id: string;
  name: string;
  args: unknown;
  argsPreview: string;
  startedAt: number;
};

export type ToolEndPayload = {
  id: string;
  name: string;
  status: "done" | "error";
  isError: boolean;
  durationMs?: number;
  resultPreview: string;
  attachment?: AttachmentRef;
  savedPath?: string | null;
  truncated?: boolean;
  originalLength?: number;
};

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function getConfig(): Promise<RuntimeInfo | null> {
  return fetch("/api/config").then((response) => json<RuntimeInfo | null>(response));
}

export function getMcpStatus(): Promise<McpStatus> {
  return fetch("/api/mcp").then((response) => json<McpStatus>(response));
}

/** Installed skills; the list is rescanned per request, so it is always current. */
export function getSkills(): Promise<SkillsResponse> {
  return fetch("/api/skills").then((response) => json<SkillsResponse>(response));
}

/** Both long-term memory files, read from disk on every request. */
export function getMemory(): Promise<MemoryResponse> {
  return fetch("/api/memory").then((response) => json<MemoryResponse>(response));
}

export function saveMemory(kind: MemoryKind, content: string, revision?: string): Promise<MemoryFileView> {
  return fetch(`/api/memory/${kind}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, ...(revision ? { revision } : {}) }),
  }).then((response) => json<MemoryFileView>(response));
}

export function reloadMcp(): Promise<McpStatus> {
  return fetch("/api/mcp/reload", { method: "POST" })
    .then((response) => json<McpStatus>(response));
}

export function getBackgroundTasks(): Promise<BackgroundTaskPage> {
  return fetch("/api/background/tasks").then((response) => json<BackgroundTaskPage>(response));
}

export function updateBackgroundTask(id: string, kind: BackgroundTask["kind"], input: Record<string, unknown>): Promise<BackgroundTask> {
  return fetch(`/api/background/tasks/${kind}/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }).then((response) => json<BackgroundTask>(response));
}

export function pauseBackgroundTask(id: string, kind: BackgroundTask["kind"]): Promise<BackgroundTask> {
  return fetch(`/api/background/tasks/${kind}/${encodeURIComponent(id)}/pause`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }).then((response) => json<BackgroundTask>(response));
}

export async function deleteBackgroundTask(id: string, kind: BackgroundTask["kind"]): Promise<void> {
  const response = await fetch(`/api/background/tasks/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) await json(response);
}

export function getInbox(offset = 0, summary = false): Promise<InboxPage> {
  return fetch(`/api/inbox?offset=${offset}${summary ? "&summary=1" : ""}`).then((response) => json<InboxPage>(response));
}

export async function readInboxMessage(id: string) {
  const response = await fetch(`/api/inbox/${encodeURIComponent(id)}/read`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  if (!response.ok) await json(response);
}

/* ----------------------------------- feed --------------------------------- */

export function getFeedBoards(): Promise<{ boards: ActivityBoard[] }> {
  return fetch("/api/feed/boards").then((response) => json<{ boards: ActivityBoard[] }>(response));
}

export function createFeedBoard(input: {
  name: string;
  description: string;
}): Promise<ActivityBoard> {
  return fetch("/api/feed/boards", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((response) => json<ActivityBoard>(response));
}

export function updateFeedBoard(
  id: string,
  input: { name?: string; description?: string },
): Promise<ActivityBoard> {
  return fetch(`/api/feed/boards/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((response) => json<ActivityBoard>(response));
}

export function deleteFeedBoard(id: string): Promise<void> {
  return fetch(`/api/feed/boards/${encodeURIComponent(id)}`, { method: "DELETE" }).then(
    (response) => {
      if (!response.ok && response.status !== 404) throw new Error("删除板块失败");
    },
  );
}

export function migrateFeedBoards(boards: { id: string; name: string; description: string }[]) {
  return fetch("/api/feed/boards/migrate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boards }),
  }).then((response) => json<{ added: number }>(response));
}

export function suggestBoardDescription(name: string, draft: string, signal: AbortSignal) {
  return fetch("/api/feed/boards/suggest-description", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, draft }),
    signal,
  }).then((response) => json<{ suggestion: string }>(response));
}

export function getFeedPosts(boardId: string, signal: AbortSignal): Promise<{ posts: ActivityPost[] }> {
  return fetch(`/api/feed/posts?board=${encodeURIComponent(boardId)}`, { signal }).then((response) =>
    json<{ posts: ActivityPost[] }>(response),
  );
}

export function setPostFeedback(
  postId: string,
  type: "like" | "unlike" | "dislike" | "undislike" | "discuss",
): Promise<PostReaction> {
  return fetch(`/api/feed/posts/${encodeURIComponent(postId)}/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type }),
  }).then((response) => json<PostReaction>(response));
}

export function getFeedStatus(signal: AbortSignal): Promise<FeedStatus> {
  return fetch("/api/feed/status", { signal }).then((response) => json<FeedStatus>(response));
}

export function getSettings(): Promise<SettingsView> {
  return fetch("/api/settings").then((response) => json<SettingsView>(response));
}

export function getProviderPresets(): Promise<ProviderPreset[]> {
  return fetch("/api/settings/providers").then((response) => json<ProviderPreset[]>(response));
}

export function listProviderModels(input: {
  provider: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  allowNoKey?: boolean;
  catalogOnly?: boolean;
}): Promise<ModelListResponse> {
  return fetch("/api/settings/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((response) => json<ModelListResponse>(response));
}

/* ------------------------------ attachments ------------------------------ */

/** Upload one file with progress; the name and type travel in headers. */
export function uploadFile(
  file: Blob,
  name: string,
  options: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<AttachmentRef> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/uploads");
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("X-File-Name", encodeURIComponent(name));
    request.setRequestHeader("X-File-Type", encodeURIComponent(file.type || ""));
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded / event.total);
    };
    request.onload = () => {
      let body: { error?: string } & Partial<AttachmentRef> = {};
      try {
        body = JSON.parse(request.responseText);
      } catch {
        // ignore
      }
      if (request.status >= 200 && request.status < 300) resolve(body as AttachmentRef);
      else reject(new Error(body.error || (request.status === 413 ? "文件太大了" : `上传失败 (${request.status})`)));
    };
    request.onerror = () => reject(new Error("上传失败：网络错误"));
    request.onabort = () => reject(new DOMException("aborted", "AbortError"));
    options.signal?.addEventListener("abort", () => request.abort(), { once: true });
    request.send(file);
  });
}

export function discardUpload(id: string): Promise<void> {
  return fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }).then(() => undefined);
}

export function uploadUrl(id: string): string {
  return `/api/uploads/${encodeURIComponent(id)}/content`;
}

/* --------------------------------- voice --------------------------------- */

export function getVoice(): Promise<VoiceView> {
  return fetch("/api/voice").then((response) => json<VoiceView>(response));
}

export function listVoiceCatalog(kind: VoiceKind, input: Record<string, unknown>, signal: AbortSignal): Promise<VoiceCatalog> {
  return fetch(`/api/voice/catalog/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  }).then((response) => json<VoiceCatalog>(response));
}

export function saveVoice(kind: VoiceKind, input: Record<string, unknown>): Promise<VoiceView> {
  return fetch(`/api/voice/${kind}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((response) => json<VoiceView>(response));
}

export function clearVoice(kind: VoiceKind): Promise<VoiceView> {
  return fetch(`/api/voice/${kind}`, { method: "DELETE" }).then((response) => json<VoiceView>(response));
}

async function audioOrError(response: Response): Promise<ArrayBuffer> {
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return response.arrayBuffer();
}

/** Check an unsaved configuration. STT resolves to the transcript, TTS to sample audio. */
export async function testVoice(kind: VoiceKind, input: Record<string, unknown>): Promise<{ text?: string; audio?: ArrayBuffer }> {
  const response = await fetch(`/api/voice/test/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (kind === "stt") return json<{ text: string }>(response);
  return { audio: await audioOrError(response) };
}

export async function transcribeAudio(audio: Blob, signal?: AbortSignal): Promise<string> {
  const response = await fetch("/api/voice/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Audio-Type": audio.type || "audio/wav" },
    body: audio,
    signal,
  });
  return (await json<{ text: string }>(response)).text;
}

export async function synthesizeSpeech(text: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch("/api/voice/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal,
  });
  return audioOrError(response);
}

export interface SaveSettingsInput {
  provider: string;
  api?: SettingsCustomApi;
  baseUrl?: string;
  model: string;
  modelLabel?: string;
  modelApi?: string;
  contextWindow?: number;
  maxTokens?: number;
  models?: StoredModel[];
  allowNoKey?: boolean;
  apiKey?: string;
  vision?: boolean;
}

export function saveSettings(input: SaveSettingsInput): Promise<SettingsView> {
  return fetch("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).then((response) => json<SettingsView>(response));
}

/** Switch the active model among the saved ones; the server rebuilds the runtime. */
export function activateModel(model: string): Promise<SettingsView> {
  return fetch("/api/settings/model", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  }).then((response) => json<SettingsView>(response));
}

export function configureThinking(model: string, thinkingLevel: ThinkingLevel): Promise<SettingsView> {
  return fetch("/api/settings/thinking", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, thinkingLevel }),
  }).then((response) => json<SettingsView>(response));
}

export function listSessions(): Promise<SessionSummary[]> {
  return fetch("/api/sessions").then((response) => json<SessionSummary[]>(response));
}

export function createSession(): Promise<SessionSummary> {
  return fetch("/api/sessions", { method: "POST" }).then((response) =>
    json<SessionSummary>(response),
  );
}

export function getSession(id: string): Promise<SessionDetail> {
  return fetch(`/api/sessions/${encodeURIComponent(id)}`).then((response) =>
    json<SessionDetail>(response),
  );
}

export function renameSession(id: string, title: string): Promise<SessionSummary> {
  return fetch(`/api/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  }).then((response) => json<SessionSummary>(response));
}

export function deleteSession(id: string): Promise<void> {
  return fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).then(
    (response) => {
      if (!response.ok && response.status !== 404) {
        throw new Error("删除会话失败");
      }
    },
  );
}

export function stopSession(id: string): Promise<void> {
  return fetch(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" }).then(
    () => undefined,
  );
}

export interface ChatMeta {
  runId: string;
  session: SessionSummary;
  mode: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

export interface ChatDone {
  message: ChatMessage;
  session: SessionSummary;
  stopped?: boolean;
  error?: string;
}

export interface ChatSteered {
  requestId: string;
  previous?: ChatMessage;
  user: ChatMessage;
  session: SessionSummary;
}

export interface StreamHandlers {
  onSteered?: (payload: ChatSteered) => void;
  onMeta?: (payload: ChatMeta) => void;
  onDelta?: (text: string) => void;
  onThinkingDelta?: (text: string) => void;
  onThinkingState?: (active: boolean) => void;
  onTpmWait?: (active: boolean) => void;
  onToolStart?: (payload: ToolStartPayload) => void;
  onToolEnd?: (payload: ToolEndPayload) => void;
  /** Emoji tapped onto the current user message, or null when it is cleared. */
  onReaction?: (emoji: string | null) => void;
  onDone?: (payload: ChatDone) => void;
  onError?: (message: string) => void;
}

async function consumeStream(response: Response, handlers: StreamHandlers, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // ignore
    }
    if (!signal.aborted) handlers.onError?.(message);
    return;
  }
  if (!response.body) {
    handlers.onError?.("浏览器不支持流式响应");
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block: string) => {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    let payload: unknown;
    try {
      payload = JSON.parse(data.join("\n"));
    } catch {
      return;
    }
    if (event === "meta") handlers.onMeta?.(payload as ChatMeta);
    else if (event === "steered") handlers.onSteered?.(payload as ChatSteered);
    else if (event === "delta") handlers.onDelta?.((payload as { text: string }).text);
    else if (event === "thinking_delta") handlers.onThinkingDelta?.((payload as { text: string }).text);
    else if (event === "thinking_state") handlers.onThinkingState?.((payload as { active: boolean }).active);
    else if (event === "tpm_wait") handlers.onTpmWait?.((payload as { active: boolean }).active);
    else if (event === "tool_start") handlers.onToolStart?.(payload as ToolStartPayload);
    else if (event === "tool_end") handlers.onToolEnd?.(payload as ToolEndPayload);
    else if (event === "reaction") handlers.onReaction?.((payload as { emoji?: string | null }).emoji ?? null);
    else if (event === "done") handlers.onDone?.(payload as ChatDone);
    else if (event === "error") handlers.onError?.((payload as { message: string }).message);
  };

  while (true) {
    try {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        dispatch(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    } catch (error) {
      if (!signal.aborted && (error as Error).name !== "AbortError") {
        handlers.onError?.((error as Error).message || "流式连接中断");
      }
      return;
    }
  }
  if (buffer.trim()) dispatch(buffer);
}

interface ChatInput {
  sessionId: string;
  message: string;
  quote?: ChatQuote;
  attachmentIds?: string[];
  voice?: boolean;
}

function chatBody({ sessionId, message, quote, attachmentIds, voice }: ChatInput) {
  return {
    sessionId, message,
    ...(quote ? { quote: "postId" in quote ? { postId: quote.postId } : "messageId" in quote ? { messageId: quote.messageId } : { taskId: quote.taskId } } : {}),
    ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
    ...(voice ? { voice: true } : {}),
  };
}

export async function steerChat(input: ChatInput, runId: string, requestId: string, signal: AbortSignal) {
  const response = await fetch("/api/chat/steer", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ ...chatBody(input), runId, requestId }),
  });
  return json<{ requestId: string }>(response);
}

export async function streamChat(input: ChatInput & {
  regenerate?: boolean;
  signal: AbortSignal;
  handlers: StreamHandlers;
}): Promise<void> {
  const endpoint = input.regenerate ? "/api/regenerate" : "/api/chat";
  const body = input.regenerate ? { sessionId: input.sessionId } : chatBody(input);

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: input.signal,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") return;
    input.handlers.onError?.((error as Error).message || "网络错误");
    return;
  }
  await consumeStream(response, input.handlers, input.signal);
}

export function getDreamingStatus(): Promise<DreamingStatus> {
  return fetch("/api/dreaming").then((response) => json<DreamingStatus>(response));
}

export function runDreaming(): Promise<{ started: boolean; status: DreamingStatus }> {
  return fetch("/api/dreaming/run", { method: "POST" }).then((response) => json(response));
}
