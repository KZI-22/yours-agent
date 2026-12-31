import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearLegacyBoards, DEFAULT_ACTIVITY_BOARD_ID, FEED_MIGRATED_KEY, readLegacyBoards,
  type ActivityBoard, type ActivityPost, type FeedStatus,
} from "./activity";
import { ActivityEditor, ActivityView } from "./components/Activity";
import { ChatView } from "./components/ChatView";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { BackgroundTasks } from "./components/BackgroundTasks";
import { activeDelegate } from "./delegates";
import { McpDialog } from "./components/McpDialog";
import { MemoryDialog } from "./components/MemoryDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { Sidebar, type WorkspaceSection } from "./components/Sidebar";
import { SkillsDialog } from "./components/SkillsDialog";
import { Toast } from "./components/Toast";
import { VoiceMode } from "./components/VoiceMode";
import { useDraftAttachments } from "./attachments";
import * as api from "./api";
import type { BackgroundTask, BackgroundTaskPage, ChatMessage, ChatQuote, PendingSteer, RuntimeInfo, SessionSummary, StoredModel, ThinkingLevel, VoiceCapabilities } from "./types";
import type { StreamHandlers } from "./api";

const MAIN_SESSION_KEY = "yours-main-session-id";

function makeId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function upsertSession(list: SessionSummary[], session: SessionSummary) {
  const next = list.filter((item) => item.id !== session.id);
  next.unshift(session);
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

function hasVisibleContent(message: ChatMessage) {
  return message.content.trim().length > 0 || Boolean(message.thinking)
    || Boolean(message.attachments?.length) || Boolean(message.toolCalls?.length);
}

const TOOL_LABELS: Record<string, string> = {
  browser: "操作浏览器",
  delegate: "委派任务",
  send_file: "发送附件",
  web_search: "搜索网页",
  web_extract: "读取网页",
  tool_search: "搜索 MCP 工具",
  skill_view: "查看技能",
  memory: "长期记忆",
  react: "贴表情",
  rail_tickets: "查询火车票",
  hooks_manage: "编辑监听",
  hooks_test: "试跑监听",
  hooks_set_enabled: "更改监听状态",
  hooks_inspect: "查看监听",
};

function toolLabel(name: string) {
  return TOOL_LABELS[name] ?? name;
}

/** Mark in-flight tools as stopped when a turn ends without their lifecycle event. */
function finalizeTools(message: ChatMessage): ChatMessage {
  if (!message.toolCalls?.length) return message;
  return {
    ...message,
    toolCalls: message.toolCalls.map((call) =>
      call.status === "running"
        ? { ...call, status: "error", isError: true, resultPreview: call.resultPreview || "已停止" }
        : call,
    ),
  };
}

/** One generation running in a session, possibly while another session is open. */
interface ActiveStream {
  controller: AbortController;
  placeholder: ChatMessage;
  /** POST additions in send order, starting only after the server names this run. */
  submissions: Promise<string | undefined>;
  boundaries: number;
  /** `done` already handed over the final message; the transport is winding down. */
  settled: boolean;
}

function initialTheme(): "light" | "dark" {
  const stored = localStorage.getItem("yours-theme");
  if (stored === "dark" || stored === "light") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export default function App() {
  const [browserEnabled, setBrowserEnabled] = useState(false);
  const [config, setConfig] = useState<RuntimeInfo | null>();
  const [models, setModels] = useState<StoredModel[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [mainId, setMainId] = useState<string | null>(null);
  const [navigationBusy, setNavigationBusy] = useState(true);
  const [boards, setBoards] = useState<ActivityBoard[]>([]);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const [posts, setPosts] = useState<ActivityPost[]>([]);
  const [feedStatus, setFeedStatus] = useState<FeedStatus | null>(null);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedLoadError, setFeedLoadError] = useState(false);
  const [pendingQuote, setPendingQuote] = useState<ChatQuote | null>(null);
  const [boardEditor, setBoardEditor] = useState<{ board: ActivityBoard | null } | null>(null);
  const [pendingBoardDelete, setPendingBoardDelete] = useState<ActivityBoard | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pendingSteers, setPendingSteers] = useState<PendingSteer[]>([]);
  const [draft, setDraft] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);
  const [section, setSection] = useState<WorkspaceSection>("chat");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [tasks, setTasks] = useState<BackgroundTaskPage | null>(null);
  const [tasksError, setTasksError] = useState(false);
  const tasksRequest = useRef(0);
  const [pendingDelete, setPendingDelete] = useState<SessionSummary | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"model" | "voice">("model");
  const [voice, setVoice] = useState<VoiceCapabilities>({ stt: false, tts: false });
  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);

  const streamsRef = useRef(new Map<string, ActiveStream>());
  const finishedRef = useRef(new Map<string, ChatMessage>());
  const latestEventReplies = useRef(new Map<string, string>());
  const displayedEventReply = useRef<string | undefined>(undefined);
  const chatViewVersion = useRef(0);
  const activeIdRef = useRef<string | null>(null);
  const navigationRef = useRef(false);
  const sectionRef = useRef<WorkspaceSection>(section);
  sectionRef.current = section;
  const [streamingIds, setStreamingIds] = useState<Set<string>>(() => new Set());
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());

  const showToast = useCallback((message: string) => setToast(message), []);
  const attachments = useDraftAttachments(showToast);
  const clearAttachments = attachments.clear;

  const refreshTasks = useCallback(async () => {
    const request = ++tasksRequest.current;
    try {
      const current = await api.getBackgroundTasks();
      if (request === tasksRequest.current) {
        setTasks(current);
        setTasksError(false);
      }
    } catch { if (request === tasksRequest.current) setTasksError(true); }
  }, []);

  const workers = tasks?.tasks.filter(activeDelegate) ?? [];
  const pollingWorkers = workers.some(t => t.status === "running" || t.status === "queued");
  const browserTasks = workers.filter(t => t.agent === "browser" && t.sessionId === activeId);
  const browserTask = browserTasks.find(t => t.status === "running")
    ?? browserTasks.find(t => t.blockedBy === "user_control") ?? browserTasks[0];
  const browserReleased = useCallback(() => {
    // The socket acknowledgement is newer than the last task poll.
    setTasks(page => page && { tasks: page.tasks.map(task =>
      task.kind === "delegate" && task.agent === "browser" && task.blockedBy === "user_control"
        ? { ...task, blockedBy: undefined } : task) });
    void refreshTasks();
  }, [refreshTasks]);
  const cancelWorker = async (id: string) => {
    try { await api.pauseBackgroundTask(id, "delegate"); await refreshTasks(); }
    catch (error) { showToast((error as Error).message); }
  };
  useEffect(() => {
    void refreshTasks();
    const refreshVisible = () => { if (document.visibilityState === "visible") void refreshTasks(); };
    const timer = window.setInterval(refreshVisible, pollingWorkers ? 1500 : 8000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      ++tasksRequest.current;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [refreshTasks, pollingWorkers]);


  const openSettings = useCallback((tab: "model" | "voice" = "model") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  /** Set or clear the reaction on the user message that opened the current turn. */
  const applyReaction = useCallback((emoji: string | null) => {
    setMessages((previous) => {
      let index = -1;
      for (let i = previous.length - 1; i >= 0; i -= 1) {
        if (previous[i].role === "user") {
          index = i;
          break;
        }
      }
      if (index === -1) return previous;
      return previous.map((message, i) =>
        i === index ? { ...message, reaction: emoji ?? undefined } : message,
      );
    });
  }, []);

  const applyTheme = useCallback((next: "light" | "dark") => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem("yours-theme", next);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", next === "dark" ? "#131315" : "#ffffff");
  }, []);

  const markStreaming = useCallback((id: string, active: boolean) => {
    if (!active) setPendingSteers(items => items.map(item =>
      item.sessionId === id && !item.error ? { ...item, error: "本轮已结束，消息未加入" } : item));
    setStreamingIds((previous) => {
      const next = new Set(previous);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const markUnread = useCallback((id: string, unread: boolean) => {
    setUnreadIds((previous) => {
      if (previous.has(id) === unread) return previous;
      const next = new Set(previous);
      if (unread) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // Notifications are generated on the server, independently of the chat SSE.
  // Reconcile committed replies without clearing the composer or replacing a live stream.
  useEffect(() => {
    if (!mainId) return;
    let cancelled = false;
    let polling = false;
    const refresh = async () => {
      if (cancelled || polling || document.visibilityState !== "visible" || navigationRef.current) return;
      polling = true;
      try {
        const list = await api.listSessions();
        if (cancelled || navigationRef.current) return;
        const id = activeIdRef.current;
        const changed = list.filter(({ id, latestEventReplyId }) => {
          if (!latestEventReplyId || latestEventReplies.current.get(id) === latestEventReplyId) return false;
          latestEventReplies.current.set(id, latestEventReplyId);
          return true;
        });
        for (const session of changed) {
          if (id !== session.id || sectionRef.current !== "chat" || document.visibilityState !== "visible") {
            markUnread(session.id, true);
          }
        }
        if (changed.length) setSessions((previous) => changed.reduce((next, session) => {
          const local = next.find((item) => item.id === session.id);
          return !local || local.updatedAt <= session.updatedAt ? upsertSession(next, session) : next;
        }, previous));
        const latest = list.find((session) => session.id === id)?.latestEventReplyId;
        if (!id || !latest || latest === displayedEventReply.current || streamsRef.current.has(id)) return;
        const version = chatViewVersion.current;
        const detail = await api.getSession(id);
        if (cancelled || navigationRef.current || id !== activeIdRef.current || version !== chatViewVersion.current || streamsRef.current.has(id)) return;
        const replies = detail.messages.filter((message) => message.eventReplyTo);
        displayedEventReply.current = replies.at(-1)?.id;
        setMessages((previous) => {
          const present = new Set(previous.map((message) => message.id));
          const missing = new Set(replies.filter((message) => !present.has(message.id)).map((message) => message.id));
          if (!missing.size) return previous;
          // Respect server ordering even if an alert was committed just before a user sent a message.
          const additions = new Map<string | undefined, ChatMessage[]>();
          let before: string | undefined;
          for (const message of [...detail.messages].reverse()) {
            if (present.has(message.id)) before = message.id;
            else if (missing.has(message.id)) additions.set(before, [message, ...(additions.get(before) ?? [])]);
          }
          return [...previous.flatMap((message) => [...(additions.get(message.id) ?? []), message]), ...(additions.get(undefined) ?? [])];
        });
      } catch { /* Retain the current chat and retry on the next poll. */ }
      finally { polling = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [mainId, markUnread]);

  const displayChat = useCallback((id: string, history: ChatMessage[]) => {
    chatViewVersion.current += 1;
    displayedEventReply.current = history.filter((message) => message.eventReplyTo).at(-1)?.id;
    activeIdRef.current = id;
    setActiveId(id);
    setMessages(history);
    setDraft("");
    clearAttachments();
    setFocusSignal((value) => value + 1);
    // Opening a session is reading it.
    markUnread(id, false);
  }, [clearAttachments, markUnread]);

  const loadSession = useCallback(async (id: string) => {
    // If a boundary commits while the history request is in flight, the old
    // snapshot may lack both the sealed tool batch and the new user message.
    const opening = streamsRef.current.get(id);
    let revision = opening?.boundaries;
    let detail = await api.getSession(id);
    while (opening && revision !== opening.boundaries) {
      revision = opening.boundaries;
      detail = await api.getSession(id);
    }
    // A turn that finished while this session was in the background has already
    // been persisted; the cached message covers the race where the fetch ran
    // just before the server appended it.
    const finished = finishedRef.current.get(id);
    if (finished) finishedRef.current.delete(id);
    const history = finished && !detail.messages.some((message) => message.id === finished.id)
      ? [...detail.messages, finished]
      : detail.messages;
    // A still-running turn only exists on the client until `done`; put its
    // partial answer back under the persisted user message.
    const stream = streamsRef.current.get(id);
    displayChat(detail.id, stream && !stream.settled ? [...history, stream.placeholder] : history);
  }, [displayChat]);

  const withChatNavigation = useCallback(async (action: () => Promise<void>, errorText: string) => {
    if (navigationRef.current) return;
    navigationRef.current = true;
    setNavigationBusy(true);
    try {
      await action();
    } catch (error) {
      showToast((error as Error).message || errorText);
    } finally {
      navigationRef.current = false;
      setNavigationBusy(false);
    }
  }, [showToast]);

  const initializeChat = useCallback(() => withChatNavigation(async () => {
    const list = await api.listSessions();
    latestEventReplies.current = new Map(list.flatMap(({ id, latestEventReplyId }) => latestEventReplyId ? [[id, latestEventReplyId]] : []));
    setSessions(list);
    const pinnedId = localStorage.getItem(MAIN_SESSION_KEY);
    const pinned = list.find((session) => session.id === pinnedId);
    if (pinned) {
      setMainId(pinned.id);
      await loadSession(pinned.id);
      return;
    }

    // Keep existing sessions as side chats. Pin a separate main chat instead of
    // promoting the most recent conversation, which may change on every reload.
    const session = await api.createSession();
    setSessions(upsertSession(list, session));
    setMainId(session.id);
    displayChat(session.id, []);
    localStorage.setItem(MAIN_SESSION_KEY, session.id);
  }, "无法初始化主会话"), [displayChat, loadSession, withChatNavigation]);

  const selectModel = useCallback(
    async (modelId: string) => {
      setModelBusy(true);
      try {
        const view = await api.activateModel(modelId);
        setConfig(view.runtime);
        setModels(view.models);
        if (view.runtime) showToast(`已切换到 ${view.runtime.modelLabel}`);
      } catch (error) {
        showToast((error as Error).message || "切换模型失败");
      } finally {
        setModelBusy(false);
      }
    },
    [showToast],
  );

  const setThinking = async (thinkingLevel: ThinkingLevel) => {
    if (!config || modelBusy) return;
    setModelBusy(true);
    try {
      const view = await api.configureThinking(config.modelId, thinkingLevel);
      setConfig(view.runtime);
      setModels(view.models);
    } catch (error) {
      showToast((error as Error).message || "设置思考模式失败");
    } finally {
      setModelBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    api
      .getConfig()
      .then((value) => {
        if (!cancelled) setConfig(value);
      })
      .catch(() => {
        if (!cancelled) {
          setConfig(null);
          showToast("无法读取服务端配置");
        }
      });

    // The saved multi-model list is only exposed by the settings view.
    api
      .getSettings()
      .then((view) => {
        if (cancelled) return;
        setModels(view.models);
        setBrowserEnabled(view.browserEnabled);
      })
      .catch(() => undefined);

    api
      .getVoice()
      .then((view) => {
        if (!cancelled) setVoice(view.capabilities);
      })
      .catch(() => undefined);

    void initializeChat();

    return () => {
      cancelled = true;
    };
  }, [initializeChat, showToast]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4200);
    return () => clearTimeout(timer);
  }, [toast]);

  // Seeing the chat is reading it. This covers switching back from 动态 and
  // returning to a session that already had the dot.
  useEffect(() => {
    if (section !== "chat" || !activeId) return;
    if (document.visibilityState !== "visible") return;
    markUnread(activeId, false);
  }, [section, activeId, markUnread]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (sectionRef.current !== "chat") return;
      if (activeIdRef.current) markUnread(activeIdRef.current, false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [markUnread]);

  // Feed boards are backend-owned. Import this browser's old localStorage
  // boards once, then read the current list.
  const loadBoards = useCallback(async () => {
    try {
      const legacy = readLegacyBoards();
      if (legacy.length > 0 && !localStorage.getItem(FEED_MIGRATED_KEY)) {
        await api.migrateFeedBoards(legacy);
        clearLegacyBoards();
      }
      const { boards: list } = await api.getFeedBoards();
      setBoards(list);
      setActiveBoardId((current) =>
        current && list.some((board) => board.id === current) ? current : (list[0]?.id ?? null),
      );
    } catch (error) {
      showToast((error as Error).message || "无法读取动态板块");
    }
  }, [showToast]);

  useEffect(() => { void loadBoards(); }, [loadBoards]);

  // Reading the feed never starts generation. Check for published posts while
  // the feed is open, without blocking the posts already on screen.
  useEffect(() => {
    if (section !== "activity" || !activeBoardId) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      const signal = controller.signal;
      const statusRequest = api.getFeedStatus(signal).then((status) => {
        if (!signal.aborted) setFeedStatus(status);
        return status;
      }).catch(() => null);
      try {
        const { posts: published } = await api.getFeedPosts(activeBoardId, signal);
        if (signal.aborted) return;
        setPosts(published);
        setFeedLoadError(false);
      } catch {
        if (!signal.aborted) setFeedLoadError(true);
      } finally {
        if (!signal.aborted) setFeedLoading(false);
        const status = await statusRequest;
        if (!signal.aborted) {
          timer = window.setTimeout(() => void refresh(), status?.running ? 4000 : 30_000);
        }
      }
    };
    setFeedLoading(true);
    setFeedLoadError(false);
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [activeBoardId, section]);

  useEffect(() => {
    return () => {
      for (const stream of streamsRef.current.values()) stream.controller.abort();
      streamsRef.current.clear();
    };
  }, []);

  const stopStream = useCallback((sessionId?: string) => {
    const id = sessionId ?? activeIdRef.current;
    if (!id) return;
    const stream = streamsRef.current.get(id);
    if (!stream) return;
    streamsRef.current.delete(id);
    markStreaming(id, false);
    // `done` already replaced the placeholder; there is nothing left to abort.
    if (stream.settled) return;
    stream.controller.abort();
    void api.stopSession(id).catch(() => undefined);
    if (activeIdRef.current !== id) return;
    const finalized = hasVisibleContent(stream.placeholder)
      ? { ...finalizeTools(stream.placeholder), id: makeId() }
      : null;
    setMessages((previous) => finalized
      ? previous.map((message) => message.id === "streaming" ? finalized : message)
      : previous.filter((message) => message.id !== "streaming"));
  }, [markStreaming]);

  const startStream = useCallback(
    async (
      sessionId: string,
      options: {
        message?: string;
        regenerate?: boolean;
        quote?: ChatQuote;
        attachmentIds?: string[];
        voice?: boolean;
        placeholder?: ChatMessage;
      },
    ) => {
      const placeholder = options.placeholder ?? {
        id: "streaming",
        role: "assistant",
        content: "",
        createdAt: Date.now(),
        toolCalls: [],
      };
      const controller = new AbortController();
      let ready!: (id?: string) => void;
      const submissions = new Promise<string | undefined>(resolve => { ready = resolve; });
      const stream: ActiveStream = { controller, placeholder, submissions, boundaries: 0, settled: false };
      chatViewVersion.current += 1;
      streamsRef.current.set(sessionId, stream);
      markStreaming(sessionId, true);
      // Sending a turn means the user is in this session.
      markUnread(sessionId, false);

      /** Update the placeholder in the map and, when this session is visible, on screen. */
      const update = (change: (message: ChatMessage) => ChatMessage) => {
        const current = streamsRef.current.get(sessionId);
        if (current !== stream) return;
        const snapshot = current.placeholder = change(current.placeholder);
        if (activeIdRef.current === sessionId) {
          setMessages((previous) => previous.map((message) =>
            message.id === "streaming" ? snapshot : message));
        }
      };

      const handlers: StreamHandlers = {
        onMeta: ({ session, model, runId }) => {
          ready(runId);
          setSessions((previous) => upsertSession(previous, session));
          // Do not switch the visible session: this turn may belong to a side
          // chat the user has already navigated away from.
          update((message) => ({ ...message, modelLabel: model }));
        },
        onSteered: ({ requestId, previous, user, session }) => {
          if (streamsRef.current.get(sessionId) !== stream) return;
          stream.boundaries++;
          setPendingSteers(items => items.filter(item => item.message.id !== requestId));
          setSessions(list => upsertSession(list, session));
          const next: ChatMessage = {
            id: "streaming", role: "assistant", content: "", createdAt: Date.now(),
            modelLabel: stream.placeholder.modelLabel,
          };
          stream.placeholder = next;
          if (activeIdRef.current === sessionId) {
            setMessages(items => {
              const history = items.filter(item => item.id !== "streaming");
              if (history.some(item => item.id === user.id)) return [...history, next];
              return [...history, ...(previous ? [previous] : []), user, next];
            });
          }
        },
        onDelta: (text) => update((message) => ({ ...message, content: message.content + text })),
        onThinkingDelta: (text) => update((message) => ({
          ...message, thinking: (message.thinking ?? "") + text, thinkingActive: true,
        })),
        onThinkingState: (active) => update((message) => ({ ...message, thinkingActive: active })),
        onTpmWait: (active) => update((message) => ({ ...message, tpmWait: active })),
        onToolStart: (tool) => update((message) => ({
          ...message,
          toolCalls: [
            ...(message.toolCalls ?? []),
            { ...tool, label: toolLabel(tool.name), status: "running" },
          ],
        })),
        onToolEnd: (tool) => {
          if (tool.name === "delegate") void refreshTasks();
          update((message) => ({
            ...message,
            ...(tool.attachment ? { attachments: [...(message.attachments ?? []), tool.attachment] } : {}),
            toolCalls: (message.toolCalls ?? []).map((call) =>
              call.id === tool.id
                ? {
                    ...call,
                    status: tool.status,
                    isError: tool.isError,
                    durationMs: tool.durationMs,
                    resultPreview: tool.resultPreview,
                    savedPath: tool.savedPath,
                    truncated: tool.truncated,
                    originalLength: tool.originalLength,
                  }
                : call,
            ),
          }));
        },
        onReaction: (emoji) => {
          if (activeIdRef.current === sessionId) applyReaction(emoji);
        },
        onDone: ({ message, session, error }) => {
          setSessions((previous) => upsertSession(previous, session));
          stream.settled = true;
          // A reply the user could not see becomes an unread dot. The active
          // session only counts as seen when the chat tab is visible.
          const viewed = activeIdRef.current === sessionId
            && sectionRef.current === "chat"
            && document.visibilityState === "visible";
          if (!viewed && hasVisibleContent(message)) markUnread(sessionId, true);
          if (activeIdRef.current === sessionId) {
            setMessages((previous) => previous.flatMap((item) =>
              item.id === "streaming" ? (hasVisibleContent(message) ? [message] : []) : [item]));
          } else if (hasVisibleContent(message)) {
            // The turn finished out of view; `loadSession` puts it back later.
            finishedRef.current.set(sessionId, message);
          }
          if (error) showToast(error);
        },
        onError: (message) => {
          showToast(message);
          update((item) => finalizeTools({
            ...item,
            id: makeId(),
            content: item.content
              ? `${item.content}\n\n> 生成中断：${message}`
              : `> 出错了：${message}`,
          }));
        },
      };

      try {
        await api.streamChat({
          sessionId,
          message: options.message ?? "",
          regenerate: options.regenerate,
          quote: options.quote,
          attachmentIds: options.attachmentIds,
          voice: options.voice,
          signal: controller.signal,
          handlers,
        });
      } catch (error) {
        if ((error as Error).name !== "AbortError") {
          showToast((error as Error).message || "生成失败");
        }
      } finally {
        ready(); // A failed initial request must also release waiting sends.
        // `stopStream` removes the entry first; only the owner cleans up here.
        if (streamsRef.current.get(sessionId) === stream) {
          streamsRef.current.delete(sessionId);
          markStreaming(sessionId, false);
          if (!stream.settled) {
            const finalized = hasVisibleContent(stream.placeholder)
              ? { ...finalizeTools(stream.placeholder), id: makeId() }
              : null;
            if (activeIdRef.current === sessionId) {
              setMessages((previous) => finalized
                ? previous.map((message) => message.id === "streaming" ? finalized : message)
                : previous.filter((message) => message.id !== "streaming"));
            }
            // A background turn that ends without `done` was interrupted; the
            // server persists its partial answer, so `loadSession` will show it
            // without a second client-side copy.
          }
        }
      }
    },
    [applyReaction, markStreaming, markUnread, showToast, refreshTasks],
  );

  const submitMessage = useCallback(async (sessionId: string, message: ChatMessage) => {
    const stream = streamsRef.current.get(sessionId);
    const input = {
      sessionId, message: message.content, quote: message.quote, voice: message.voice,
      attachmentIds: message.attachments?.map(ref => ref.id),
    };
    if (stream && !stream.settled) {
      setPendingSteers(items => [...items, { sessionId, message }]);
      stream.submissions = stream.submissions.then(async runId => {
        if (!runId || stream.settled || streamsRef.current.get(sessionId) !== stream) return runId;
        try {
          // A 202 is not a transcript entry. Only the original SSE stream can
          // confirm exactly where the user message joined the conversation.
          await api.steerChat(input, runId, message.id, stream.controller.signal);
        } catch (error) {
          if (streamsRef.current.get(sessionId) === stream) {
            setPendingSteers(items => items.map(item => item.message.id === message.id
              ? { ...item, error: (error as Error).message || "未能加入本轮" } : item));
          }
        }
        return runId;
      });
      return;
    }
    const placeholder: ChatMessage = {
      id: "streaming", role: "assistant", content: "", createdAt: Date.now(), toolCalls: [],
    };
    setMessages(previous => [...previous, message, placeholder]);
    await startStream(sessionId, { ...input, placeholder });
  }, [startStream]);

  const send = useCallback(async (override?: string, options: { voice?: boolean } = {}) => {
    const text = (override ?? draft).trim();
    const sessionId = activeIdRef.current;
    const voiceTurn = Boolean(options.voice);
    // Voice turns never pick up what is waiting in the composer.
    const fromComposer = override === undefined;
    const withAttachments = fromComposer && attachments.ready > 0;
    if ((!text && !withAttachments) || !sessionId || navigationRef.current) return;
    if (fromComposer && attachments.uploading) return;
    if (!fromComposer && streamsRef.current.has(sessionId)) return;

    const refs = withAttachments ? attachments.take() : [];
    const quote = voiceTurn ? null : pendingQuote;
    const userMessage: ChatMessage = {
      id: makeId(),
      role: "user",
      content: text,
      createdAt: Date.now(),
      quote: quote ?? undefined,
      ...(refs.length ? { attachments: refs } : {}),
      ...(voiceTurn ? { voice: true } : {}),
    };
    if (!voiceTurn) {
      setDraft("");
      setPendingQuote(null);
    }
    await submitMessage(sessionId, userMessage);
  }, [attachments, draft, pendingQuote, submitMessage]);

  const resolvePending = (item: PendingSteer, retry: boolean) => {
    if (item.sessionId !== activeIdRef.current || navigationRef.current || !item.error) return;
    setPendingSteers(items => items.filter(other => other !== item));
    if (retry) void submitMessage(item.sessionId, item.message);
  };

  const regenerate = useCallback(async () => {
    const sessionId = activeIdRef.current;
    if (!sessionId || streamsRef.current.has(sessionId) || navigationRef.current) return;

    const placeholder: ChatMessage = {
      id: "streaming",
      role: "assistant",
      content: "",
      createdAt: Date.now(),
      toolCalls: [],
    };
    setMessages((previous) => {
      const next = [...previous];
      while (next.at(-1)?.role === "assistant") next.pop();
      return [...next, placeholder];
    });
    // Regeneration makes a fresh reaction decision, so drop the old badge first.
    applyReaction(null);
    await startStream(sessionId, { regenerate: true, placeholder });
  }, [applyReaction, startStream]);

  const handleRegenerate = useCallback(() => {
    if (config) void regenerate();
    else openSettings("model");
  }, [config, openSettings, regenerate]);

  const closeSidebar = useCallback(() => {
    setSidebarOpen(false);
    if (sidebarOpen) {
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("main .topbar-menu")?.focus());
    }
  }, [sidebarOpen]);

  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 900px)");
    const onResize = () => { if (!narrow.matches) setSidebarOpen(false); };
    narrow.addEventListener("change", onResize);
    return () => narrow.removeEventListener("change", onResize);
  }, []);

  const selectChat = useCallback((id: string) => {
    if (navigationRef.current) return;
    // A quoted post belongs to the conversation it was opened from.
    setPendingQuote(null);
    setSection("chat");
    closeSidebar();
    if (id === activeIdRef.current) return;
    void withChatNavigation(async () => {
      // Navigation only changes what is on screen; an in-flight turn in the
      // previous session keeps running and is restored when it is reopened.
      await loadSession(id);
    }, "无法加载会话");
  }, [closeSidebar, loadSession, withChatNavigation]);

  const openMainChat = useCallback(() => {
    if (navigationRef.current) return;
    if (mainId) selectChat(mainId);
    else {
      setSection("chat");
      closeSidebar();
      void initializeChat();
    }
  }, [closeSidebar, initializeChat, mainId, selectChat]);

  const newSideChat = useCallback(() => {
    if (!mainId || navigationRef.current) return;
    setPendingQuote(null);
    setSection("chat");
    closeSidebar();
    void withChatNavigation(async () => {
      // Creating a side chat does not touch the session being left.
      const session = await api.createSession();
      setSessions((previous) => upsertSession(previous, session));
      displayChat(session.id, []);
    }, "无法创建旁聊");
  }, [closeSidebar, displayChat, mainId, withChatNavigation]);

  const reactToPost = useCallback(async (post: ActivityPost, kind: "like" | "dislike") => {
    const type = kind === "like"
      ? post.reaction?.liked ? "unlike" : "like"
      : post.reaction?.disliked ? "undislike" : "dislike";
    try {
      const reaction = await api.setPostFeedback(post.id, type);
      setPosts((previous) =>
        previous.map((item) => (item.id === post.id ? { ...item, reaction } : item)),
      );
    } catch (error) {
      showToast((error as Error).message || "无法记录互动");
    }
  }, [showToast]);

  /** 讨论 opens the main chat with the post quoted above the composer. */
  const discussPost = useCallback((post: ActivityPost) => {
    openMainChat();
    // openMainChat clears any stale quote; set this one after navigation and
    // focus the composer once ChatView has mounted.
    window.setTimeout(() => {
      setPendingQuote({ postId: post.id, title: post.title });
      setFocusSignal((value) => value + 1);
    }, 0);
  }, [openMainChat]);


  const discussTask = useCallback((task: BackgroundTask, edit = false) => {
    if (task.kind === "delegate") {
      selectChat(task.sessionId);
      setFocusSignal(value => value + 1);
      return;
    }
    openMainChat();
    window.setTimeout(() => {
      setPendingQuote({ taskId: `${task.kind}:${task.id}`, title: task.title ?? "后台任务" });
      if (edit) setDraft("I want to change this background task's goal. Please discuss how it should be changed with me first.");
      setFocusSignal((value) => value + 1);
    }, 0);
  }, [openMainChat, selectChat]);

  const modalOpen = Boolean(boardEditor || pendingDelete || pendingBoardDelete || settingsOpen || mcpOpen || skillsOpen || memoryOpen || voiceModeOpen);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || modalOpen) return;
      const command = event.metaKey || event.ctrlKey;
      if (command && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!event.repeat) newSideChat();
      }
      if (command && event.key === ",") {
        event.preventDefault();
        openSettings("model");
      }
      if (event.key === "Escape" && sidebarOpen) closeSidebar();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeSidebar, modalOpen, newSideChat, openSettings, sidebarOpen]);

  const rename = useCallback(
    async (id: string, title: string) => {
      try {
        const session = await api.renameSession(id, title);
        setSessions((previous) => upsertSession(previous, session));
      } catch (error) {
        showToast((error as Error).message || "重命名失败");
      }
    },
    [showToast],
  );

  const confirmDelete = () => {
    const target = pendingDelete;
    if (!target || target.id === mainId) return;
    setPendingDelete(null);
    void withChatNavigation(async () => {
      // A background turn for the deleted chat must stop before its file goes away.
      if (streamsRef.current.has(target.id)) stopStream(target.id);
      finishedRef.current.delete(target.id);
      setPendingSteers(items => items.filter(item => item.sessionId !== target.id));
      markUnread(target.id, false);
      await api.deleteSession(target.id);
      setSessions((previous) => previous.filter((session) => session.id !== target.id));
      if (activeIdRef.current === target.id && mainId) {
        activeIdRef.current = null;
        setActiveId(null);
        setMessages([]);
        setDraft("");
        await loadSession(mainId);
      }
    }, "删除旁聊失败");
  };

  const selectBoard = (id: string) => {
    setSection("activity");
    setActiveBoardId(id);
    closeSidebar();
  };

  const saveBoard = async (values: Pick<ActivityBoard, "name" | "description">) => {
    try {
      const existing = boardEditor?.board ?? null;
      const board = existing
        ? await api.updateFeedBoard(existing.id, values)
        : await api.createFeedBoard(values);
      setBoards((previous) =>
        previous.some((item) => item.id === board.id)
          ? previous.map((item) => (item.id === board.id ? board : item))
          : [...previous, board],
      );
      setBoardEditor(null);
      if (!existing) selectBoard(board.id);
      return true;
    } catch (error) {
      showToast((error as Error).message || "无法保存板块");
      return false;
    }
  };

  const confirmBoardDelete = async () => {
    const target = pendingBoardDelete;
    if (!target) return;
    setPendingBoardDelete(null);
    try {
      await api.deleteFeedBoard(target.id);
      const remaining = boards.filter((board) => board.id !== target.id);
      setBoards(remaining);
      if (activeBoardId === target.id) {
        setActiveBoardId(remaining[0]?.id ?? null);
        setPosts([]);
      }
    } catch (error) {
      showToast((error as Error).message || "无法删除板块");
    }
  };

  const activeBoard = boards.find((board) => board.id === activeBoardId) ?? boards[0] ?? null;
  const activeSession = sessions.find((session) => session.id === activeId);
  const isSideChat = Boolean(activeId && activeId !== mainId);
  const chatTitle = isSideChat ? (activeSession?.title === "新对话" ? "新旁聊" : activeSession?.title || "旁聊") : "主会话";
  const title = section === "tasks" ? "后台任务" : section === "activity" ? activeBoard?.name ?? "动态" : chatTitle;
  /** Only the visible session's turn drives the composer and stop button. */
  const streaming = activeId !== null && streamingIds.has(activeId);

  useEffect(() => { document.title = `${title} · Yours`; }, [title]);

  return (
    <div className="app">
      <Sidebar
        section={section}
        sessions={sessions}
        activeId={activeId}
        mainId={mainId}
        unreadIds={unreadIds}
        boards={boards}
        activeBoardId={activeBoard?.id ?? null}
        theme={theme}
        open={sidebarOpen}
        navigationBusy={navigationBusy}
        onClose={closeSidebar}
        onSectionChange={(next) => {
          if (next === "tasks") closeSidebar();
          setSection(next);
        }}
        onMain={openMainChat}
        onSelect={selectChat}
        onNewSideChat={newSideChat}
        onSelectBoard={selectBoard}
        onNewBoard={() => setBoardEditor({ board: null })}
        onEditBoard={(board) => setBoardEditor({ board })}
        onRequestBoardDelete={setPendingBoardDelete}
        onRename={(id, value) => void rename(id, value)}
        onRequestDelete={setPendingDelete}
        onToggleTheme={() => applyTheme(theme === "dark" ? "light" : "dark")}
        onOpenSettings={() => openSettings("model")}
        onOpenSkills={() => setSkillsOpen(true)}
        onOpenMemory={() => setMemoryOpen(true)}
        onOpenMcp={() => setMcpOpen(true)}
      />
      {section === "tasks" ? (
        <BackgroundTasks data={tasks} error={tasksError} onChange={() => void refreshTasks()} onNotify={showToast} onCancel={cancelWorker} onDiscuss={(task) => discussTask(task)} onEditGoal={(task) => discussTask(task, true)} />
      ) : section === "activity" ? (
        <ActivityView
          key={activeBoard?.id}
          board={activeBoard}
          posts={posts.filter((post) => post.boardId === activeBoard?.id)}
          status={feedStatus}
          loading={feedLoading}
          loadError={feedLoadError}
          onFeedback={(post, kind) => void reactToPost(post, kind)}
          onDiscuss={discussPost}
          sidebarOpen={sidebarOpen}
          onOpenSidebar={() => setSidebarOpen(true)}
        />
      ) : (
        <ChatView
          key={activeId}
          sessionId={activeId}
          title={chatTitle}
          browserEnabled={browserEnabled}
          browserTask={browserTask}
          onBrowserRelease={browserReleased}
          onCancelWorker={cancelWorker}
          sideChat={isSideChat}
          loading={navigationBusy || config === undefined}
          ready={Boolean(activeId)}
          messages={messages}
          streaming={streaming}
          pending={pendingSteers.filter(item => item.sessionId === activeId)}
          onPending={resolvePending}
          config={config ?? null}
          onOpenModelSettings={() => openSettings("model")}
          models={models}
          modelBusy={modelBusy}
          onThinkingChange={(level) => void setThinking(level)}
          draft={draft}
          focusSignal={focusSignal}
          onDraftChange={setDraft}
          onSend={() => void send()}
          onStop={() => stopStream()}
          onSelectModel={(modelId) => void selectModel(modelId)}
          onRegenerate={handleRegenerate}
          quote={pendingQuote}
          onClearQuote={() => setPendingQuote(null)}
          sidebarOpen={sidebarOpen}
          onOpenSidebar={() => setSidebarOpen(true)}
          onRetry={openMainChat}
          attachments={attachments}
          voice={voice}
          onOpenVoiceSettings={() => openSettings("voice")}
          onStartVoiceMode={() => setVoiceModeOpen(true)}
          onNotify={showToast}
        />
      )}
      {boardEditor && (
        <ActivityEditor
          board={boardEditor.board}
          onClose={() => setBoardEditor(null)}
          onSave={saveBoard}
        />
      )}
      <ConfirmDialog
        open={Boolean(pendingBoardDelete)}
        title="删除这个动态板块？"
        description={pendingBoardDelete ? `「${pendingBoardDelete.name}」和其中的动态将被永久删除，无法恢复。${
          pendingBoardDelete.id === DEFAULT_ACTIVITY_BOARD_ID ? "个性化推荐也会停止。" : ""
        }` : ""}
        confirmLabel="删除"
        danger
        onConfirm={() => void confirmBoardDelete()}
        onCancel={() => setPendingBoardDelete(null)}
      />
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title="删除这个旁聊？"
        description={
          pendingDelete
            ? `「${pendingDelete.title}」及其中的消息会被永久删除，无法恢复。`
            : ""
        }
        confirmLabel="删除"
        danger
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
      {toast && <Toast message={toast} onClose={() => setToast(null)} />}
      {voiceModeOpen && (
        <VoiceMode
          reply={messages.at(-1)?.role === "assistant" ? messages.at(-1)! : null}
          modelLabel={config?.modelLabel ?? "Yours"}
          onSend={(text) => send(text, { voice: true })}
          onInterrupt={() => stopStream()}
          onClose={() => setVoiceModeOpen(false)}
        />
      )}
      <SettingsDialog
        open={settingsOpen}
        initialTab={settingsTab}
        onVoiceChanged={(view) => setVoice(view.capabilities)}
        onClose={() => setSettingsOpen(false)}
        onSaved={(view) => {
          setConfig(view.runtime);
          setModels(view.models);
          showToast(view.runtime ? `已切换到 ${view.runtime.modelLabel}` : "请先配置聊天模型");
        }}
      />
      <McpDialog open={mcpOpen} onClose={() => setMcpOpen(false)} />
      <SkillsDialog open={skillsOpen} onClose={() => setSkillsOpen(false)} />
      <MemoryDialog
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
        onNotify={showToast}
      />
    </div>
  );
}
