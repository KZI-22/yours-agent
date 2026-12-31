import { attachBrowserStream } from "./browser-stream.js";
import { isAccessMode, toolPermissions } from "./tool-permissions.js";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { migrateProviderSettings } from "./settings-migrations.js";
import { isEndpointTpmLimit, releaseModelSession } from "./model-request.js";
import express, { type Request, type Response } from "express";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import {
  LOG_FILE,
  LOG_LEVEL,
  LOG_MAX_BYTES,
  LOG_MAX_FILES,
  MEMORY_DIR,
  LOCAL_TOOLS_ENABLED,
  PORT,
  SKILLS_ENABLED,
  UPLOADS_DIR,
  WORKSPACE_DIR,
} from "./env.js";
import { configureLogging, createLogger } from "./log.js";
import {
  activateModel,
  adoptRuntime,
  buildRuntimeForSettings,
  configureThinking,
  ChatRunError,
  getModelCatalog,
  getProviderCatalog,
  getProviderPresets,
  getRuntime,
  getRuntimeInfo,
  getSettingsView,
  reloadSettings,
  runChat,
  savedCustomKey,
  type ChatSteer,
  type RuntimeInfo,
  type UserInput,
} from "./agent.js";
import {
  AttachmentError,
  buildAttachmentPrompt,
  deleteAttachments,
  isAttachmentId,
  MAX_UPLOAD_BYTES,
  pruneUploads,
  readAttachmentMeta,
  resolveAttachments,
  saveUpload,
  toAttachmentRef,
  type AttachmentMeta,
  type AttachmentRef,
} from "./attachments.js";
import {
  clearVoiceConfig,
  getVoiceView,
  listVoiceCatalog,
  MAX_AUDIO_BYTES,
  saveVoiceConfig,
  silentWav,
  synthesize,
  transcribe,
  validateStt,
  validateTts,
  VoiceError,
  type VoiceKind,
} from "./voice.js";
import { listModels, ModelListError } from "./model-list.js";
import { VOICE_MODE_NOTE } from "./voice-note.js";
import { watchMcpConfig } from "./mcp/config.js";
import { mcpManager } from "./mcp/manager.js";
import {
  ensureMemoryFiles,
  readMemorySnapshot,
  releaseSessionMemory,
  writeMemoryFile,
} from "./memory.js";
import { ensureInterestFile } from "./feed-interest.js";
import { readAlignment, writeAlignment } from "./alignment.js";
import { startDreamScheduler } from "./dreaming-scheduler.js";
import { scanSkills } from "./skills.js";
import { deleteSessionArchives, isCompactionSummary } from "./context-compaction.js";
import { createAfterthoughtScheduler } from "./afterthought-scheduler.js";
import { createIdleCompactionScheduler } from "./idle-compaction.js";
import {
  getConsolidationStatus,
  notifyConsolidationActivity,
  startConsolidationNow,
  startConsolidationScheduler,
} from "./consolidation.js";
import { getTimelineStatus, requestTimelineUpdate, startTimelineScheduler } from "./timeline-update.js";
import {
  deleteSettings,
  CUSTOM_PROVIDER_ID,
  modelCredentialId,
  saveKey,
  validateSettings,
  writeSettings,
  type SettingsInput,
  type StoredSettings,
} from "./settings.js";
import { createRegistry, type Runtime } from "./runtime.js";
import {
  appendMessage,
  createSession,
  deleteSession,
  flushNow,
  getSession,
  listSessions,
  loadSessions,
  sessionSummary as summary,
  renameSession,
  sessionAttachmentIds,
  setPiMessages,
  touchSession,
  allSessions,
  type ChatMessage,
  type Session,
  type ToolCallRecord,
} from "./store.js";
import {
  applyToolEnd,
  toToolCallRecord,
  type ToolEndEvent,
  type ToolStartEvent,
} from "./tool-events.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  appendFeedback,
  createBoard,
  deleteBoard,
  deletePost,
  ensureFeedInitialized,
  formatQuotedPost,
  getFeedStatus,
  getPost,
  isFeedbackType,
  listPosts,
  loadBoards,
  migrateBoards,
  reactionsFrom,
  readFeedback,
  updateBoard,
  type FeedPost,
} from "./feed.js";
import { suggestBoardDescription } from "./board-description.js";
import { refreshTaste } from "./feed-taste.js";
import {
  feedRunState,
  startBoardNow,
  startFeedNow,
  startFeedScheduler,
  stopFeedNow,
} from "./feed-scheduler.js";
import { FEED_TIMES } from "./env.js";
import { hooks } from "./background/hooks.js";
import { runHookWorker } from "./background/worker.js";
import { cron } from "./background/cron.js";
import { runCronWorker } from "./background/cron-worker.js";
import { delegation } from "./background/browser-worker.js";
import { createYoursDelivery } from "./background/yours-delivery.js";
import { eventInput } from "./background/event-turn.js";
import { wrapUntrusted } from "./tool-harness.js";

configureLogging({
  level: LOG_LEVEL,
  file: LOG_FILE,
  maxBytes: LOG_MAX_BYTES,
  maxFiles: LOG_MAX_FILES,
});

const log = createLogger("yours");
const feedLog = createLogger("feed");
const memoryLog = createLogger("memory");
const skillsLog = createLogger("skills");
const storeLog = createLogger("store");
const mcpLog = createLogger("mcp");

const app = express();
const desktop = process.argv.includes("--yours-desktop");
if (desktop && !process.send) throw new Error("Desktop mode requires a parent IPC channel.");
const desktopKey = desktop ? randomBytes(32).toString("hex") : undefined;
if (desktopKey) app.use((req, res, next) => {
  if (req.get("X-Yours-Desktop") !== desktopKey) { res.sendStatus(403); return; }
  next();
});
const RAW_BODY_PATHS = new Set(["/api/uploads", "/api/voice/transcribe"]);
app.use(express.json({
  limit: "2mb",
  type: (req) => !RAW_BODY_PATHS.has((req as express.Request).path) && /\bjson\b/i.test(req.headers["content-type"] ?? ""),
}));

const active = new Map<string, AbortController>();
let dreaming: Awaited<ReturnType<typeof startDreamScheduler>> | null = null;
const idleCompaction = createIdleCompactionScheduler((id) => active.has(id));
// A queue parked behind foreground chat or missing model credentials can
// resume immediately; the minute reconciliation is only a safety net.
function notifyAvailability() {
  hooks.store.runtime.notify("reviews", "delivery", "delegates");
}
const afterthought = createAfterthoughtScheduler(hooks.store, { getRuntime, busy: id => active.has(id) });
const yoursDelivery = createYoursDelivery(hooks.store, {
  active,
  available: () => Boolean(getRuntime()),
  beforeTurn: (session) => idleCompaction.cancel(session.id),
  onDeleted: releaseModelSession,
  generate: async (session, event, signal) => {
    const runtime = getRuntime();
    if (!runtime) throw new Error("No chat model is configured.");
    const result = await runChat(session.piMessages as AgentMessage[], eventInput(event), { onDelta: () => undefined }, signal, {
      sessionId: session.id,
      eventTurn: { role: "yours_event", eventId: event.id, timestamp: event.createdAt },
      backgroundEvent: event,
    });
    if (!result.silent && result.stopReason !== "stop" && result.stopReason !== "length") throw new Error("Notification did not finish.");
    return { ...result, modelLabel: runtime.info.modelLabel };
  },
});

function sse(res: Response) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  return (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

// One local instance, shared across chat windows and delegated tasks. These
// browser-origin checks do not authenticate arbitrary local processes.
app.use("/api/permissions", (req, res, next) => {
  if (req.get("Sec-Fetch-Site") !== "same-origin" || !["localhost", "127.0.0.1", "[::1]"].includes(req.hostname)
    || (req.method !== "GET" && !req.is("application/json"))) {
    res.sendStatus(403);
    return;
  }
  next();
});

app.get("/api/permissions", (_req, res) => {
  const send = sse(res);
  const publish = () => {
    const requests = toolPermissions.requests;
    const request = requests[0];
    send("message", {
      mode: toolPermissions.mode, count: requests.length,
      waiting: requests.filter(r => r.kind === "chat").map(({ sessionId, callId }) => ({ sessionId, callId })),
      request: request && { ...request, title: request.title || (request.sessionId && getSession(request.sessionId)?.title) },
    });
  };
  const unsubscribe = toolPermissions.subscribe(publish);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 20000);
  res.once("close", () => { clearInterval(heartbeat); unsubscribe(); });
  publish();
});

app.put("/api/permissions", (req, res) => {
  const mode = req.body?.mode;
  if (!isAccessMode(mode) || (mode === "full" && req.body.confirmFull !== true)) {
    res.sendStatus(400);
    return;
  }
  toolPermissions.setMode(mode);
  hooks.store.runtime.notify("detectors");
  res.sendStatus(204);
});

app.post("/api/permissions/:id", (req, res) => {
  const { allow, wholeTurn = false } = req.body ?? {};
  if (typeof allow !== "boolean" || typeof wholeTurn !== "boolean" || (wholeTurn && !allow)) {
    res.sendStatus(400);
    return;
  }
  res.sendStatus(toolPermissions.decide(req.params.id, allow, wholeTurn) ? 204 : 409);
});

/** Collect tool lifecycle records and mirror them onto the SSE stream. */
function toolEventHandlers(
  toolCalls: ToolCallRecord[],
  replyFiles: AttachmentRef[],
  sendEvent: (event: string, data: unknown) => void,
  isClosed: () => boolean,
  onReaction: (emoji: string) => void,
  onBrowserQueued: () => void,
) {
  return {
    onToolStart: (event: ToolStartEvent) => {
      // Reactions belong to the user message, not the tool-call log.
      if (event.name === "react") return;
      toolCalls.push(toToolCallRecord(event));
      if (!isClosed()) sendEvent("tool_start", event);
    },
    onToolEnd: (event: ToolEndEvent) => {
      if (event.name === "react") {
        if (!event.isError && event.reaction) onReaction(event.reaction);
        return;
      }
      if (event.browserQueued) {
        // Keep the receipt in Pi history, not as a second assistant bubble.
        const index = toolCalls.findIndex(call => call.id === event.id);
        if (index >= 0) toolCalls.splice(index, 1);
        onBrowserQueued();
      } else {
        if (event.attachment) replyFiles.push(event.attachment);
        applyToolEnd(toolCalls.find((call) => call.id === event.id), event);
      }
      if (!isClosed()) {
        sendEvent("tool_end", { ...event, status: event.isError ? "error" : "done" });
      }
    },
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/mcp", (_req, res) => {
  res.json(mcpManager.status());
});

/** Installed skills, rescanned on request; the directory is live-editable. */
app.get("/api/skills", (_req, res) => {
  const scan = scanSkills();
  res.json({
    enabled: SKILLS_ENABLED,
    directory: scan.root,
    count: scan.skills.length,
    skills: scan.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      files: skill.files,
      updatedAt: skill.updatedAt,
    })),
    errors: scan.errors,
  });
});

function backgroundTaskList() {
  const scheduled = [
    ...cron.list().map((task) => ({ kind: "cron" as const, ...task })),
    ...hooks.list().map((task) => ({
      kind: "hook" as const,
      id: task.id,
      title: task.title,
      status: task.enabled ? "enabled" : "paused",
      nextAt: task.nextAt,
      intervalSeconds: task.intervalSeconds,
      sessionId: task.sessionId,
      prompt: hooks.view(task.id).prompt,
    })),
  ].sort((a, b) => (a.kind === "cron" ? a.at : a.nextAt) - (b.kind === "cron" ? b.at : b.nextAt));
  const workers = delegation.store.delegatedTasks().map(task => delegation.taskView(task));
  return [...workers.filter(t => t.status === "running" || t.status === "queued" || t.status.startsWith("waiting_")),
    ...scheduled, ...workers.filter(t => ["completed", "cancelled", "failed"].includes(t.status))];
}

app.get("/api/background/tasks", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ tasks: backgroundTaskList() });
});

app.patch("/api/background/tasks/:kind/:id", (req, res) => {
  try {
    if (req.params.kind === "cron") {
      res.json({ kind: "cron", ...cron.update(req.params.id, req.body ?? {}) });
      return;
    }
    if (req.params.kind === "hook") {
      const body = req.body ?? {};
      const allowed = ["title", "prompt", "script", "interval_seconds"];
      if (Object.keys(body).some((key) => !allowed.includes(key))) throw new Error("Unsupported hook fields.");
      res.json({ kind: "hook", ...hooks.update(req.params.id, body) });
      return;
    }
    res.status(404).json({ error: "Unknown background task kind." });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update task." });
  }
});

app.post("/api/background/tasks/:kind/:id/pause", (req, res) => {
  try {
    if (req.params.kind === "delegate") return res.json(delegation.taskView(delegation.cancel(req.params.id)));
    if (req.params.kind === "cron") return res.json({ kind: "cron", ...cron.cancel(req.params.id) });
    if (req.params.kind === "hook") return res.json({ kind: "hook", ...hooks.setEnabled(req.params.id, false) });
    return res.status(404).json({ error: "Unknown background task kind." });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : "Unable to pause task." });
  }
});

app.delete("/api/background/tasks/:kind/:id", (req, res) => {
  try {
    if (req.params.kind === "delegate") {
      delegation.cancel(req.params.id);
      delegation.store.removeDelegate(req.params.id);
      return res.sendStatus(204);
    }
    if (req.params.kind === "cron") {
      cron.remove(req.params.id);
      return res.sendStatus(204);
    }
    if (req.params.kind === "hook") {
      hooks.remove(req.params.id);
      return res.sendStatus(204);
    }
    return res.status(404).json({ error: "Unknown background task kind." });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : "Unable to delete task." });
  }
});

app.get("/api/inbox", (req, res) => {
  res.set("Cache-Control", "no-store");
  const offset = Number(req.query.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) { res.status(400).json({ error: "无效的偏移量" }); return; }
  res.json(hooks.store.listInbox(offset, req.query.summary === "1" ? 0 : 50));
});

app.post("/api/inbox/:id/read", (req, res) => {
  if (req.get("Sec-Fetch-Site") !== "same-origin" || !req.is("application/json")) { res.sendStatus(403); return; }
  if (!hooks.store.readMessage(req.params.id, Date.now())) { res.sendStatus(404); return; }
  res.sendStatus(204);
});

/** Long-term memory files, read live so hand edits show up immediately. */
app.get("/api/memory", async (_req, res) => {
  try {
    res.json({
      directory: MEMORY_DIR,
      files: [...(["memory", "soul", "relationships"] as const).map((kind) => readMemorySnapshot(kind)), readAlignment()],
      timeline: await getTimelineStatus(),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取记忆文件" });
  }
});

/** Save a hand-edited memory file. Raw Markdown is accepted; the agent's tool keeps its own format. */
app.put("/api/memory/:kind", async (req, res) => {
  const kind = req.params.kind;
  if (kind === "alignment") {
    if (typeof req.body?.revision !== "string") { res.status(400).json({ error: "缺少 revision" }); return; }
    try { res.json(await writeAlignment(req.body.content, req.body.revision)); }
    catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "无法保存相处指南" }); }
    return;
  }
  if (kind !== "memory" && kind !== "soul" && kind !== "relationships") {
    res.status(400).json({ error: "未知的记忆文件" });
    return;
  }
  if (typeof req.body?.content !== "string") {
    res.status(400).json({ error: "缺少 content" });
    return;
  }
  try {
    res.json(await writeMemoryFile(kind, req.body.content));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "无法保存记忆文件" });
  }
});

/** Background consolidation progress and last-run status. */
app.get("/api/memory/consolidation", async (_req, res) => {
  try {
    res.json(await getConsolidationStatus());
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取整理状态" });
  }
});

/** Start a pass now instead of waiting for the scheduler. */
app.post("/api/memory/consolidation/run", async (_req, res) => {
  try {
    const started = startConsolidationNow({ getRuntime });
    res.status(started ? 202 : 409).json({
      started,
      status: await getConsolidationStatus(),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法启动记忆整理" });
  }
});

app.get("/api/afterthought", (_req, res) => res.json(afterthought.status()));

app.get("/api/dreaming", (_req, res) => res.json(dreaming?.status() ?? { enabled: false, running: false, available: false }));
app.post("/api/dreaming/run", (_req, res) => {
  if (!dreaming) { res.status(503).json({ error: "Dreaming is not ready" }); return; }
  const started = dreaming.run();
  res.status(started ? 202 : 409).json({ started, status: dreaming.status() });
});

app.post("/api/mcp/reload", async (_req, res) => {  try {
    await mcpManager.reload();
    res.json(mcpManager.status());
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "重新加载 MCP 配置失败" });
  }
});

/* ----------------------------------- feed --------------------------------- */

/** Activity boards, stored on the backend from now on. */
app.get("/api/feed/boards", async (_req, res) => {
  try {
    res.json({ boards: await loadBoards() });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取动态板块" });
  }
});

app.post("/api/feed/boards", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
  if (!name || !description) {
    res.status(400).json({ error: "请填写板块名称和描述。" });
    return;
  }
  if (name.length > 40 || description.length > 500) {
    res.status(400).json({ error: "板块名称最多 40 字，描述最多 500 字。" });
    return;
  }
  try {
    const board = await createBoard({ name, description });
    // A new board gets its first pass right away; the global slots are not
    // affected and continue to drive every board as usual.
    startBoardNow(board, { getRuntime });
    res.status(201).json(board);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法创建板块" });
  }
});

// Stateless completion: no feed run, session, memory, or board write.
app.post("/api/feed/boards/suggest-description", async (req, res) => {
  const { name, draft } = req.body ?? {};
  if (typeof name !== "string" || !name.trim() || name.length > 40 ||
      typeof draft !== "string" || draft.length > 500) {
    res.status(400).json({ error: "板块名称最多 40 字，描述最多 500 字。" });
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
  const suggestion = await suggestBoardDescription(getRuntime(), { name: name.trim(), draft }, signal);
  if (!controller.signal.aborted) res.json({ suggestion });
});

app.patch("/api/feed/boards/:id", async (req, res) => {
  const input: { name?: string; description?: string } = {};
  if (typeof req.body?.name === "string") input.name = req.body.name.trim();
  if (typeof req.body?.description === "string") input.description = req.body.description.trim();
  if (!input.name && !input.description) {
    res.status(400).json({ error: "没有可更新的内容。" });
    return;
  }
  try {
    const board = await updateBoard(req.params.id, input);
    if (!board) {
      res.status(404).json({ error: "板块不存在" });
      return;
    }
    res.json(board);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法更新板块" });
  }
});

app.delete("/api/feed/boards/:id", async (req, res) => {
  try {
    res.status(await deleteBoard(req.params.id) ? 204 : 404).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法删除板块" });
  }
});

/** One-time import of boards that used to live in the browser's localStorage. */
app.post("/api/feed/boards/migrate", async (req, res) => {
  const boards = Array.isArray(req.body?.boards) ? req.body.boards : [];
  try {
    res.json(await migrateBoards(boards));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法迁移动态板块" });
  }
});

/** Posts for one board (newest first), each with the user's current reaction. */
app.get("/api/feed/posts", async (req, res) => {
  const board = typeof req.query.board === "string" ? req.query.board : undefined;
  try {
    const [posts, reactions] = await Promise.all([listPosts(board), readFeedback().then(reactionsFrom)]);
    res.json({
      posts: posts.map((post) => ({
        ...post,
        reaction: reactions.get(post.id) ?? { liked: false, disliked: false, discussed: false },
      })),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取动态" });
  }
});

/** Like / dislike / discuss one post. Toggles are expressed as separate events. */
app.post("/api/feed/posts/:id/feedback", async (req, res) => {
  const type = req.body?.type;
  if (!isFeedbackType(type)) {
    res.status(400).json({ error: "未知的互动类型" });
    return;
  }
  try {
    if (!await getPost(req.params.id)) {
      res.status(404).json({ error: "动态不存在" });
      return;
    }
    await appendFeedback({ postId: req.params.id, type, at: Date.now() });
    const events = await readFeedback();
    // Keep taste.md current between daily runs; a failure here must not fail the
    // interaction, which is already recorded.
    try {
      await refreshTaste({ events });
    } catch (caught) {
      feedLog.warn(`更新 taste.md 失败：${(caught as Error).message}`);
    }
    res.json(reactionsFrom(events).get(req.params.id) ?? { liked: false, disliked: false, discussed: false });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法记录互动" });
  }
});

app.delete("/api/feed/posts/:id", async (req, res) => {
  try {
    res.status(await deletePost(req.params.id) ? 204 : 404).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法删除动态" });
  }
});

app.get("/api/feed/status", async (_req, res) => {
  try {
    const state = feedRunState();
    res.json({ ...(await getFeedStatus(state.running)), lastSummary: state.lastSummary });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取动态状态" });
  }
});

/** Run the feed agent now, instead of waiting for the daily schedule. */
app.post("/api/feed/run", async (_req, res) => {
  try {
    const started = startFeedNow({ getRuntime });
    const state = feedRunState();
    res.status(started ? 202 : 409).json({
      started,
      ...(await getFeedStatus(state.running)),
      lastSummary: state.lastSummary,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法启动动态更新" });
  }
});

/** Stop the run in progress. */
app.post("/api/feed/stop", (_req, res) => {
  res.json({ stopped: stopFeedNow() });
});

app.get("/api/config", (_req, res) => {
  res.json(getRuntimeInfo());
});

app.get("/api/providers", (_req, res) => {
  res.json(getProviderCatalog());
});

app.get("/api/models", (req, res) => {
  const provider = req.query.provider;
  if (provider !== undefined && (typeof provider !== "string" || !getProviderCatalog().some((item) => item.id === provider))) {
    res.status(400).json({ error: "未知 provider；请先查看 /api/providers" });
    return;
  }
  res.json(getModelCatalog(provider as string | undefined));
});

app.get("/api/settings", async (_req, res) => {
  try {
    res.json(await getSettingsView());
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "无法读取模型设置" });
  }
});

app.get("/api/settings/providers", async (_req, res) => {
  res.json(await getProviderPresets());
});

app.post("/api/settings/models", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = typeof body.provider === "string" ? body.provider : "";
  if (!provider) {
    res.status(400).json({ error: "请选择厂商。" });
    return;
  }
  try {
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : undefined;
    const provided = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const storedKey = provider === CUSTOM_PROVIDER_ID && baseUrl && !provided && !body.allowNoKey
      ? savedCustomKey(baseUrl) : undefined;
    const result = await listModels({
      provider,
      api: typeof body.api === "string" ? body.api : undefined,
      baseUrl,
      apiKey: provided || storedKey,
      allowNoKey: body.allowNoKey === true,
      catalogOnly: body.catalogOnly === true,
    }, createRegistry());
    res.json(result);
  } catch (error) {
    const status = error instanceof ModelListError ? 400 : 502;
    res.status(status).json({ error: error instanceof Error ? error.message : "获取模型列表失败" });
  }
});

app.put("/api/settings/model", async (req, res) => {
  const body = (req.body ?? {}) as { model?: unknown };
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    res.status(400).json({ error: "请选择模型。" });
    return;
  }
  try {
    res.json(await activateModel(model));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "无法切换模型" });
  }
});

app.put("/api/settings/thinking", async (req, res) => {
  try {
    const model = typeof req.body?.model === "string" ? req.body.model : "";
    res.json(await configureThinking(model, req.body?.thinkingLevel));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "无法设置思考模式" });
  }
});

app.put("/api/settings", async (req, res) => {
  const input = (req.body ?? {}) as SettingsInput;
  const registry = createRegistry();
  let next: StoredSettings;
  try {
    next = validateSettings(input, (id) => Boolean(registry.getProvider(id)));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "模型设置不合法" });
    return;
  }
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let candidate: Runtime;
  try {
    candidate = buildRuntimeForSettings(next, apiKey || undefined);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "无法使用这套模型设置" });
    return;
  }
  try {
    const key = apiKey || (next.provider === CUSTOM_PROVIDER_ID && !next.allowNoKey
      ? savedCustomKey(next.baseUrl) : undefined);
    if (key) await saveKey(modelCredentialId(next.provider, next.baseUrl), key);
    await writeSettings(next);
    adoptRuntime(next, candidate);
    notifyAvailability();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "保存模型设置失败" });
    return;
  }
  res.json(await getSettingsView());
});

app.delete("/api/settings", async (_req, res) => {
  try {
    await deleteSettings();
    reloadSettings();
    notifyAvailability();
    res.json(await getSettingsView());
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "无法恢复环境变量配置" });
  }
});

/* ------------------------------ attachments ------------------------------ */

const rawBody = (limit: number) => express.raw({ type: () => true, limit });

function errorStatus(error: unknown, fallback = 500): number {
  if (error instanceof AttachmentError || error instanceof VoiceError) return error.status;
  if ((error as { type?: string }).type === "entity.too.large") return 413;
  return fallback;
}

function headerText(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Raw bytes in the body; the real name and type travel in headers so JSON files are not parsed. */
app.post("/api/uploads", rawBody(MAX_UPLOAD_BYTES), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: "没有收到文件内容。" });
    return;
  }
  try {
    const meta = await saveUpload({
      name: headerText(req.headers["x-file-name"]) || "file",
      mimeType: headerText(req.headers["x-file-type"]),
      data: req.body,
    });
    res.status(201).json(toAttachmentRef(meta));
  } catch (error) {
    res.status(errorStatus(error)).json({ error: error instanceof Error ? error.message : "上传失败" });
  }
});

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

app.get("/api/uploads/:id/content", (req, res) => {
  const meta = isAttachmentId(req.params.id) ? readAttachmentMeta(req.params.id) : null;
  if (!meta) {
    res.status(404).json({ error: "附件不存在" });
    return;
  }
  // Only raster images render inline; anything else downloads, so an uploaded
  // HTML or SVG file can never run script on this origin.
  const inline = INLINE_TYPES.has(meta.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
  );
  res.type(inline ? meta.mimeType : "application/octet-stream");
  // Keep .data outside the requested filename: Express ignores dot paths by default.
  res.sendFile(meta.name, { root: path.join(UPLOADS_DIR, meta.id) }, (error) => {
    if (error && !res.headersSent) res.status(404).end();
  });
});

/** Discard an upload removed from the composer before it was sent. */
app.delete("/api/uploads/:id", async (req, res) => {
  const id = req.params.id;
  if (!isAttachmentId(id)) {
    res.status(404).end();
    return;
  }
  if (allSessions().some((session) => sessionAttachmentIds(session).includes(id))) {
    res.status(409).json({ error: "附件已在会话中使用" });
    return;
  }
  await deleteAttachments([id]);
  res.status(204).end();
});

/* --------------------------------- voice --------------------------------- */

function voiceKind(raw: string): VoiceKind | null {
  return raw === "stt" || raw === "tts" ? raw : null;
}

function sendVoiceError(res: Response, error: unknown, fallback: string) {
  res.status(errorStatus(error, 500)).json({ error: error instanceof Error ? error.message : fallback });
}

app.get("/api/voice", (_req, res) => {
  res.json(getVoiceView());
});

app.post("/api/voice/catalog/:kind", async (req, res) => {
  const kind = voiceKind(req.params.kind);
  if (!kind) return res.status(404).json({ error: "未知的语音能力" });
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const catalog = await listVoiceCatalog(kind, req.body ?? {}, controller.signal);
    res.set("Cache-Control", "no-store").json(catalog);
  } catch (error) {
    if (!controller.signal.aborted) sendVoiceError(res, error, "获取语音列表失败");
  }
});

app.put("/api/voice/:kind", async (req, res) => {
  const kind = voiceKind(req.params.kind);
  if (!kind) {
    res.status(404).json({ error: "未知的语音能力" });
    return;
  }
  try {
    res.json(await saveVoiceConfig(kind, (req.body ?? {}) as Record<string, unknown>));
  } catch (error) {
    sendVoiceError(res, error, "保存语音设置失败");
  }
});

app.delete("/api/voice/:kind", async (req, res) => {
  const kind = voiceKind(req.params.kind);
  if (!kind) {
    res.status(404).json({ error: "未知的语音能力" });
    return;
  }
  try {
    res.json(await clearVoiceConfig(kind));
  } catch (error) {
    sendVoiceError(res, error, "停用失败");
  }
});

/** Try an unsaved configuration: STT gets a second of silence, TTS returns a sample to play. */
app.post("/api/voice/test/:kind", async (req, res) => {
  const kind = voiceKind(req.params.kind);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
  const credentials = body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
    ? body.credentials as Record<string, string>
    : undefined;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    if (kind === "stt") {
      const text = await transcribe(silentWav(), "audio/wav", { config: validateStt(body), apiKey, credentials, signal: controller.signal });
      res.json({ ok: true, text });
    } else if (kind === "tts") {
      const sample = typeof body.text === "string" && body.text.trim() ? body.text : "你好，我是 Yours。现在可以和我语音聊天了。";
      const { audio, mimeType } = await synthesize(sample, { config: validateTts(body), apiKey, credentials, signal: controller.signal });
      res.type(mimeType).send(audio);
    } else {
      res.status(404).json({ error: "未知的语音能力" });
    }
  } catch (error) {
    if (!controller.signal.aborted) sendVoiceError(res, error, "测试失败");
  }
});

app.post("/api/voice/transcribe", rawBody(MAX_AUDIO_BYTES), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: "没有收到录音。" });
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const text = await transcribe(req.body, headerText(req.headers["x-audio-type"]) || "audio/wav", { signal: controller.signal });
    res.json({ text });
  } catch (error) {
    if (!controller.signal.aborted) sendVoiceError(res, error, "语音识别失败");
  }
});

app.post("/api/voice/speech", async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const { audio, mimeType } = await synthesize(text, { signal: controller.signal });
    res.setHeader("Cache-Control", "no-store");
    res.type(mimeType).send(audio);
  } catch (error) {
    if (!controller.signal.aborted) sendVoiceError(res, error, "语音合成失败");
  }
});

app.get("/api/sessions", (_req, res) => {
  res.set("Cache-Control", "no-store").json(listSessions());
});

app.post("/api/sessions", (_req, res) => {
  const session = createSession();
  res.status(201).json(summary(session));
});

app.get("/api/sessions/:id", (req, res) => {
  const session = getSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: "会话不存在" });
    return;
  }
  res.set("Cache-Control", "no-store").json({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messages: session.messages,
  });
});

app.patch("/api/sessions/:id", (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title : "";
  const session = renameSession(req.params.id, title);
  if (!session) {
    res.status(404).json({ error: "会话不存在" });
    return;
  }
  res.json(summary(session));
});

app.delete("/api/sessions/:id", (req, res) => {
  idleCompaction.cancel(req.params.id);
  afterthought.remove(req.params.id);
  const inFlight = active.get(req.params.id);
  inFlight?.abort();
  active.delete(req.params.id);
  notifyAvailability();
  const attachments = getSession(req.params.id) ? sessionAttachmentIds(getSession(req.params.id)!) : [];
  const ok = deleteSession(req.params.id);
  if (ok) {
    for (const task of delegation.store.delegatedTasks(req.params.id)) delegation.cancel(task.id);
    void deleteAttachments(attachments).catch((error) => {
      storeLog.warn(`删除会话附件失败：${(error as Error).message}`);
    });
    releaseSessionMemory(req.params.id);
    if (!inFlight) releaseModelSession(req.params.id);
    void deleteSessionArchives(req.params.id).catch((error) => {
      storeLog.warn(`删除会话存档失败：${(error as Error).message}`);
    });
  }
  res.status(ok ? 204 : 404).end();
});

app.post("/api/sessions/:id/stop", (req, res) => {
  const controller = active.get(req.params.id);
  if (controller) controller.abort();
  res.json({ ok: Boolean(controller) });
});

// Only the owning foreground SSE run can accept additions. Notification
// delivery also uses `active`, but never registers a steering destination.
const foreground = new Map<string, {
  runId: string;
  info: RuntimeInfo;
  controller: AbortController;
  enqueue: (id: string, message: ChatMessage, input: UserInput) => boolean;
}>();

function appendUser(session: Session, message: ChatMessage) {
  appendMessage(session, message);
  if (message.quote && "postId" in message.quote) {
    void appendFeedback({ postId: message.quote.postId, type: "discuss", at: Date.now() })
      .then(() => refreshTaste()).catch(() => undefined);
  }
}

async function handleChat(req: Request, res: Response, mode: "send" | "regenerate" | "steer" = "send") {
  const body = (req.body ?? {}) as {
    sessionId?: string; message?: string; regenerate?: boolean; quote?: { postId?: string; messageId?: string; taskId?: string };
    attachments?: unknown; voice?: unknown; runId?: string; requestId?: string;
  };
  const steering = mode === "steer";
  const regenerate = mode === "regenerate" || (!steering && body.regenerate === true);
  const incoming = !regenerate && typeof body.message === "string" ? body.message.trim() : "";
  let attachments: AttachmentMeta[] = [];
  if (!regenerate) {
    try {
      attachments = resolveAttachments(body.attachments);
    } catch (error) {
      res.status(errorStatus(error, 400)).json({ error: (error as Error).message });
      return;
    }
  }
  if (!incoming && !regenerate && attachments.length === 0) {
    res.status(400).json({ error: "消息不能为空" });
    return;
  }
  if (incoming.length > 20_000) {
    res.status(413).json({ error: "消息过长" });
    return;
  }

  const existing = body.sessionId ? getSession(body.sessionId) : undefined;
  const lastUser = regenerate ? existing?.messages.slice().reverse().find(message => message.role === "user") : undefined;
  if (regenerate && !lastUser) {
    res.status(400).json({ error: "没有可以重新生成的消息" });
    return;
  }
  const userText = regenerate ? lastUser!.content : incoming;
  if (regenerate) {
    // Files deleted since the original turn are dropped rather than failing the retry.
    attachments = (lastUser!.attachments ?? [])
      .map((ref) => readAttachmentMeta(ref.id))
      .filter((meta): meta is AttachmentMeta => Boolean(meta));
  }
  const voice = regenerate ? Boolean(lastUser!.voice) : body.voice === true;
  // A quote is a reference, never a new background turn or an instruction.
  const reference = regenerate ? lastUser?.quote : body.quote;
  const quote = reference && typeof reference === "object" ? reference : undefined;
  const quotePostId = quote && "postId" in quote && typeof quote.postId === "string" ? quote.postId : undefined;
  const quoteMessageId = !quotePostId && quote && "messageId" in quote && typeof quote.messageId === "string" ? quote.messageId : undefined;
  const quotePost = quotePostId ? await getPost(quotePostId) : undefined;
  const quoteMessage = quoteMessageId ? hooks.store.getMessage(quoteMessageId) : undefined;
  const quoteTaskId = !quotePostId && !quoteMessageId && quote && "taskId" in quote && typeof quote.taskId === "string" ? quote.taskId : undefined;
  type TaskQuote =
    | { kind: "cron"; title?: string; task: string; at: number; repeat?: string; timeZone?: string; firstAt?: number }
    | { kind: "hook"; title?: string; prompt: string; intervalSeconds: number };
  const quoteTask: TaskQuote | undefined = quoteTaskId ? (() => {
    const separator = quoteTaskId.indexOf(":");
    const kind = separator > 0 ? quoteTaskId.slice(0, separator) : "";
    const id = separator > 0 ? quoteTaskId.slice(separator + 1) : quoteTaskId;
    try {
      if (kind === "cron") {
        const task = cron.view(id);
        return { kind: "cron", ...task };
      }
      if (kind === "hook") {
        const task = hooks.view(id);
        return { kind: "hook", title: task.title, prompt: task.prompt, intervalSeconds: task.intervalSeconds };
      }
    } catch { /* A deleted task is simply not quoted. */ }
    return undefined;
  })() : undefined;
  const target = steering && existing ? foreground.get(existing.id) : undefined;
  if (steering && (!target || target.runId !== body.runId || target.controller.signal.aborted)) {
    res.status(409).json({ error: "本次生成已结束，请重新发送补充消息。" });
    return;
  }
  const info = target?.info ?? getRuntimeInfo();
  if (!info) {
    res.status(409).json({ error: "请先在模型设置中选择并保存聊天模型。" });
    return;
  }
  let input: UserInput;
  try {
    const attached = buildAttachmentPrompt(attachments, {
      vision: info.vision,
      localTools: LOCAL_TOOLS_ENABLED,
      workspace: WORKSPACE_DIR,
    });
    const modelText = [
      quotePost ? formatQuotedPost(quotePost) : "",
      quoteMessage ? wrapUntrusted("yours_inbox", JSON.stringify({ title: quoteMessage.title, body: quoteMessage.body })) : "",
      quoteTask ? wrapUntrusted("yours_task", JSON.stringify({
        kind: quoteTask.kind, title: quoteTask.title,
        goal: quoteTask.kind === "cron" ? quoteTask.task : quoteTask.prompt,
        schedule: quoteTask.kind === "cron" ? new Date(quoteTask.at).toISOString() : `every ${quoteTask.intervalSeconds} seconds`,
        ...(quoteTask.kind === "cron" && quoteTask.repeat ? { repeat: quoteTask.repeat, timeZone: quoteTask.timeZone,
          firstAt: new Date(quoteTask.firstAt!).toISOString() } : {}),
      })) : "",
      attached.text,
      voice ? VOICE_MODE_NOTE : "",
      userText || "(The user sent only the attachments above, without a message.)",
    ].filter(Boolean).join("\n\n");
    input = attached.images.length
      ? [{ type: "text", text: modelText }, ...attached.images]
      : modelText;
  } catch (error) {
    res.status(errorStatus(error, 400)).json({ error: (error as Error).message });
    return;
  }
  const record: ChatMessage = {
    id: crypto.randomUUID(), role: "user", content: userText, createdAt: Date.now(),
    quote: quotePost ? { postId: quotePost.id, title: quotePost.title }
      : quoteMessage ? { messageId: quoteMessage.id, title: quoteMessage.title }
      : quoteTask ? { taskId: quoteTaskId!, title: quoteTask.title ?? "后台任务" } : undefined,
    ...(attachments.length ? { attachments: attachments.map(toAttachmentRef) } : {}),
    ...(voice ? { voice: true } : {}),
  };
  if (target) {
    const id = body.requestId;
    if (typeof id !== "string" || !id || id.length > 128) {
      res.status(400).json({ error: "缺少有效的补充消息 ID。" });
      return;
    }
    if (!target.enqueue(id, record, input)) {
      res.status(429).json({ error: "等待加入的消息太多，请稍后重试。" });
      return;
    }
    res.status(202).json({ requestId: id });
    return;
  }
  const session = existing ?? createSession();
  await yoursDelivery.yieldForChat(session.id);
  if (res.destroyed) return;
  if (getSession(session.id) !== session) {
    res.status(404).json({ error: "会话不存在" });
    return;
  }
  if (active.has(session.id)) {
    res.status(409).json({ error: "这个会话正在生成中" });
    return;
  }
  idleCompaction.cancel(session.id);

  if (regenerate) {
    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || last.eventReplyTo || last.browserQueued) {
      res.status(409).json({ error: "当前没有可以重新生成的回复。" });
      return;
    }
    while (session.messages.at(-1)?.role === "assistant") session.messages.pop();
    // Drop the entire previous agent/tool turn, not just its final answer; prompt()
    // will add this user message once again to the raw transcript.
    const history = session.piMessages as AgentMessage[];
    let lastUserIndex = history.length - 1;
    while (lastUserIndex >= 0) {
      const message = history[lastUserIndex];
      if (message.role === "user" && !isCompactionSummary(message)) break;
      lastUserIndex--;
    }
    if (lastUserIndex >= 0) session.piMessages = session.piMessages.slice(0, lastUserIndex);
  }

  afterthought.cancel(session.id);
  const sendEvent = sse(res);
  const controller = new AbortController();
  active.set(session.id, controller);
  dreaming?.activity();
  let closed = false;
  const toolCalls: ToolCallRecord[] = [];
  const replyFiles: AttachmentRef[] = [];
  res.on("close", () => {
    closed = true;
    controller.abort();
  });
  // Reactions follow the most recently applied user message, never the queue.
  let userRecord = lastUser ?? record;
  const setReaction = (reaction?: string) => {
    // The append-only store detects changes to persisted messages by identity.
    const index = session.messages.indexOf(userRecord);
    if (index === -1) return;
    userRecord = { ...userRecord, reaction };
    session.messages[index] = userRecord;
    touchSession(session);
  };
  if (!regenerate) appendUser(session, userRecord);
  else if (userRecord.reaction) setReaction();
  const runId = crypto.randomUUID();
  const steeringQueue: ChatSteer[] = [];
  const accepted = new Set<string>();
  sendEvent("meta", { runId, session: summary(session), mode: info.mode, model: info.modelLabel, thinkingLevel: info.thinkingLevel });

  let streamed = "";
  let thinking = "";
  let browserQueued = false;
  let completed = false;
  const assistantMessage = (createdAt = Date.now()): ChatMessage => ({
    id: crypto.randomUUID(), role: "assistant", content: streamed, createdAt,
    browserQueued: browserQueued || undefined,
    thinking: thinking || undefined, modelLabel: info.modelLabel,
    toolCalls: toolCalls.length ? [...toolCalls] : undefined,
    attachments: replyFiles.length ? [...replyFiles] : undefined,
  });
  const finishTools = (reason: string) => {
    for (const call of toolCalls) if (call.status === "running") {
      call.status = "error";
      call.isError = true;
      call.resultPreview = reason;
    }
  };
  foreground.set(session.id, {
    runId, info, controller,
    enqueue(requestId, user, input) {
      if (accepted.has(requestId)) return true;
      if (steeringQueue.length >= 10) return false;
      accepted.add(requestId);
      steeringQueue.push({ input, createdAt: user.createdAt, onApplied(history) {
        // Seal the current bubble before showing the user addition. The next
        // deltas belong below it, not in the tool batch that just finished.
        const partial = assistantMessage(user.createdAt);
        const previous = partial.content || partial.thinking || partial.toolCalls || partial.attachments ? partial : undefined;
        if (previous) appendMessage(session, previous);
        streamed = "";
        thinking = "";
        browserQueued = false;
        toolCalls.length = 0;
        replyFiles.length = 0;
        userRecord = user;
        appendUser(session, user);
        setPiMessages(session, history);
        if (!closed) sendEvent("steered", { requestId, previous, user, session: summary(session) });
      } });
      return true;
    },
  });
  try {
    const result = await runChat(session.piMessages as AgentMessage[], input, {
      onDelta: (delta) => {
        streamed += delta;
        if (!closed) sendEvent("delta", { text: delta });
      },
      onThinkingDelta: (delta) => {
        thinking += delta;
        if (!closed) sendEvent("thinking_delta", { text: delta });
      },
      onThinkingState: (active) => {
        if (!closed) sendEvent("thinking_state", { active });
      },
      onTpmWait: (active) => {
        if (!closed) sendEvent("tpm_wait", { active });
      },
      ...toolEventHandlers(toolCalls, replyFiles, sendEvent, () => closed, (emoji) => {
        setReaction(emoji);
        if (!closed) sendEvent("reaction", { emoji });
      }, () => {
        browserQueued = true;
        if (!toolCalls.length && !replyFiles.length) streamed = thinking = "";
      }),
    }, controller.signal, { sessionId: session.id, steering: steeringQueue });
    streamed ||= result.text;
    if (!browserQueued) thinking ||= result.thinking;
    const stopped = controller.signal.aborted || result.stopReason === "aborted";
    if (stopped) finishTools("已停止");
    const message = assistantMessage();
    if (message.content || message.thinking || message.toolCalls || message.attachments) appendMessage(session, message);
    setPiMessages(session, result.piMessages);
    completed = !stopped && !browserQueued && (result.stopReason === "stop" || result.stopReason === "length");
    if (!closed) sendEvent("done", { message, session: summary(session), stopped });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "生成失败";
    const reason = isEndpointTpmLimit(detail)
      ? "模型接入点每分钟的 Token 用量已达上限（429）。请稍后再试；如果频繁出现，可以新建旁聊缩短上下文，或检查模型接入点的 TPM 配额。"
      : detail;
    if (error instanceof ChatRunError) setPiMessages(session, error.piMessages);
    const stopped = controller.signal.aborted;
    finishTools(stopped ? "已停止" : "生成中断");
    const message = assistantMessage();
    if (!stopped) message.content += `${message.content ? "\n\n" : ""}> 生成中断：${reason}`;
    if (message.content || message.thinking || message.toolCalls || message.attachments) appendMessage(session, message);
    if (!closed) {
      // A terminal message also preserves the second stream on errors/regeneration.
      sendEvent("done", { message, session: summary(session), stopped, error: stopped ? undefined : reason });
    }
  } finally {
    foreground.delete(session.id);
    active.delete(session.id);
    notifyAvailability();
    if (!getSession(session.id)) releaseModelSession(session.id);
    if (completed) idleCompaction.onTurnCompleted(session);
    if (!closed) res.end();
    if (completed) afterthought.onTurnCompleted(session);
    // A stored turn arms the consolidation timer or completes a session's tenth turn.
    void notifyConsolidationActivity();
  }
}

app.post("/api/chat", (req, res) => handleChat(req, res));
app.post("/api/regenerate", (req, res) => handleChat(req, res, "regenerate"));
app.post("/api/chat/steer", (req, res) => handleChat(req, res, "steer"));

const dist = path.join(desktop ? path.dirname(import.meta.dirname) : process.cwd(), "dist");
app.use(express.static(dist));
app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api")) {
    res.sendFile(path.join(dist, "index.html"), (error) => {
      if (error) next();
    });
    return;
  }
  next();
});

try {
  if (await migrateProviderSettings()) reloadSettings();
} catch {
  log.warn("旧版模型配置迁移失败，保留已加载的配置。");
}
await loadSessions();

// Uploads that never made it into a message (removed chips, closed tabs) are
// dropped after a day; anything a stored message references is kept.
void pruneUploads(new Set(allSessions().flatMap(sessionAttachmentIds)), 24 * 60 * 60_000)
  .then((removed) => {
    if (removed) storeLog.info(`清理了 ${removed} 个未使用的上传文件`);
  })
  .catch((error) => storeLog.warn(`清理上传文件失败：${(error as Error).message}`));

// Long-term memory is injected into every system prompt; create the files once
// so the first turn already has them and users can find them on disk.
try {
  const files = ensureMemoryFiles();
  readAlignment();
  const size = (file: string) => fs.statSync(file).size;
  memoryLog.info(
    `${files.memory}（${size(files.memory)}B）· ${files.relationships}（${size(files.relationships)}B）· ${files.soul}（${size(files.soul)}B）`,
  );
} catch (error) {
  memoryLog.warn(`初始化记忆文件失败：${(error as Error).message}`);
}

// interest_user.md sits next to memory.md and is read by both Yours and the
// default feed board. Create it once so the first run never sees a missing file.
try {
  const file = ensureInterestFile();
  memoryLog.info(`${file}（${fs.statSync(file).size}B）`);
} catch (error) {
  memoryLog.warn(`初始化 interest_user.md 失败：${(error as Error).message}`);
}

// Background consolidation runs alongside chat: it waits for completed turns
// only, never for the UI to be idle, and arms no timer while nothing is pending.
// The first check is delayed briefly so a restart can finish loading sessions
// and MCP without competing for startup work.
const stopConsolidation = startConsolidationScheduler({ getRuntime, onPass: () => requestTimelineUpdate() });
const stopTimeline = startTimelineScheduler({ getRuntime });
dreaming = await startDreamScheduler({ getRuntime, isBusy: () => active.size > 0 });

// Activity boards are backend-owned now; seed the default board once and wake
// the publishing agent at each configured local slot.
try {
  await ensureFeedInitialized();
} catch (error) {
  feedLog.warn(`初始化动态板块失败：${(error as Error).message}`);
}
const stopFeed = startFeedScheduler({ getRuntime, times: FEED_TIMES });

// Skills are rescanned per chat turn; log the current state once at startup.
if (SKILLS_ENABLED) {
  const scan = scanSkills();
  skillsLog.info(
    `${scan.root}：${scan.skills.length} 个技能` +
      (scan.errors.length ? `，${scan.errors.length} 个问题` : ""),
  );
  for (const error of scan.errors) skillsLog.warn(error);
}

// Connect MCP servers in the background; the first chat waits a bounded time
// for the initial tool list (see runChat). The status API reports progress.
void mcpManager.initialize();
const stopMcpWatch = watchMcpConfig(() => {
  void mcpManager.reload().then(() => {
    const status = mcpManager.status();
    mcpLog.info(
      `配置已重新加载：${status.servers.length} 个服务，${status.toolCount} 个工具` +
        (status.error ? `，错误：${status.error}` : ""),
    );
  });
});

const server = createServer(app);
server.once("listening", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server port");
  const url = `http://127.0.0.1:${address.port}`;
  if (desktop) process.send!({ url, key: desktopKey });
  hooks.start((hook, run, recentTitles, signal) => {
    const runtime = getRuntime();
    if (!runtime) return Promise.reject(new Error("No chat model is configured."));
    return runHookWorker(runtime, hook, run, recentTitles, signal);
  });
  cron.start((task, signal) => {
    const runtime = getRuntime();
    if (!runtime) return Promise.reject(new Error("No chat model is configured."));
    return runCronWorker(runtime, task, signal);
  });
  afterthought.start();
  delegation.start(getRuntime, id => !!getSession(id));
  yoursDelivery.start();
  const info = getRuntimeInfo();
  if (!info) {
    log.info(`${url}  未配置聊天模型`);
    return;
  }
  log.info(
    `${url}  mode=${info.mode}  provider=${info.providerId}  api=${info.api}  model=${info.modelLabel}`,
  );
});

if (desktop) {
  process.once("disconnect", shutdown);
  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE" || !PORT) throw error;
    server.listen(0, "127.0.0.1");
  });
}
if (LOCAL_TOOLS_ENABLED) attachBrowserStream(server, undefined, desktopKey);
server.listen(PORT, "127.0.0.1");

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutting down");
  const idleStopped = idleCompaction.stop();
  const reviewStopped = afterthought.stop();
  const hooksStopped = hooks.stop();
  const cronStopped = cron.stop();
  const delegatesStopped = delegation.stop();
  const deliveryStopped = yoursDelivery.stop();
  const consolidationStopped = stopConsolidation();
  const feedStopped = stopFeed();
  stopTimeline();
  const dreamingStopped = dreaming?.stop();
  server.close();
  stopMcpWatch();
  await mcpManager.close();
  await idleStopped;
  await reviewStopped;
  await hooksStopped;
  await cronStopped;
  await delegatesStopped;
  await deliveryStopped;
  await Promise.all([consolidationStopped, feedStopped, dreamingStopped]);
  await flushNow();
  hooks.store.close();
  try { cleanupSessionResources(); } catch { log.warn("模型会话资源清理失败"); }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Log the stack before the process goes down; without this a crash only
// reaches stderr, and a redirected dev log may miss it.
process.on("uncaughtException", (error) => {
  log.error(`uncaught exception: ${error.stack ?? error.message}`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  const detail = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
  log.error(`unhandled rejection: ${detail}`);
  process.exit(1);
});
