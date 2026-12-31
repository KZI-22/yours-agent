import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, Clock3, Globe, LoaderCircle, MessagesSquare, PanelLeft, Upload, X } from "lucide-react";
import type { DraftAttachments } from "../attachments";
import type { ChatMessage, ChatQuote, PendingSteer, RuntimeInfo, StoredModel, ThinkingLevel, VoiceCapabilities } from "../types";
import { BrowserPanel } from "./BrowserPanel";
import type { DelegatedTask } from "../types";
import { delegateStatus } from "../delegates";
import { Composer } from "./Composer";
import { EmptyState } from "./EmptyState";
import { Message } from "./Message";
import { useToolAccess } from "./ToolAccess";

export function ChatView({
  sessionId,
  title,
  browserEnabled,
  browserTask,
  onBrowserRelease,
  onCancelWorker,
  sideChat,
  loading,
  ready,
  messages,
  streaming,
  pending,
  onPending,
  config,
  models,
  modelBusy,
  onThinkingChange,
  draft,
  focusSignal,
  onDraftChange,
  onSend,
  onStop,
  onSelectModel,
  onRegenerate,
  quote,
  onClearQuote,
  sidebarOpen,
  onOpenSidebar,
  onRetry,
  attachments,
  voice,
  onOpenModelSettings,
  onOpenVoiceSettings,
  onStartVoiceMode,
  onNotify,
}: {
  sessionId: string | null;
  title: string;
  browserEnabled: boolean;
  browserTask?: DelegatedTask;
  onBrowserRelease: () => void;
  onCancelWorker: (id: string) => void;
  sideChat: boolean;
  loading: boolean;
  ready: boolean;
  messages: ChatMessage[];
  streaming: boolean;
  pending: PendingSteer[];
  onPending: (item: PendingSteer, retry: boolean) => void;
  config: RuntimeInfo | null;
  models: StoredModel[];
  modelBusy: boolean;
  onThinkingChange: (level: ThinkingLevel) => void;
  draft: string;
  focusSignal: number;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onSelectModel: (modelId: string) => void;
  onRegenerate: () => void;
  quote: ChatQuote | null;
  onClearQuote: () => void;
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onRetry: () => void;
  attachments: DraftAttachments;
  voice: VoiceCapabilities;
  onOpenModelSettings: () => void;
  onOpenVoiceSettings: () => void;
  onStartVoiceMode: () => void;
  onNotify: (message: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const access = useToolAccess(onNotify);
  const waiting = access.state?.waiting.filter(item => item.sessionId === sessionId).map(item => item.callId);
  const column = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const acceptsDrop = ready && !loading && Boolean(config);
  const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

  useLayoutEffect(() => {
    const node = scroller.current;
    const content = column.current;
    if (!node || !content) return;

    // Compare with the bottom *before* layout changed. Growth alone opens
    // a gap, while even a small upward scroll should stop auto-follow.
    let previousBottom = 0;
    const isAtBottom = () => previousBottom - node.scrollTop <= 1;
    const trackPosition = () => setAtBottom(isAtBottom());
    const followContent = () => {
      const wasAtBottom = isAtBottom();
      previousBottom = Math.max(0, node.scrollHeight - node.clientHeight);
      if (wasAtBottom) node.scrollTop = previousBottom;
      trackPosition();
    };

    followContent();
    node.addEventListener("scroll", trackPosition);
    const observer = new ResizeObserver(followContent);
    observer.observe(node);
    observer.observe(content, { box: "border-box" });
    return () => {
      node.removeEventListener("scroll", trackPosition);
      observer.disconnect();
    };
  }, []);

  const [browserMode, setBrowserMode] = useState<"manual" | "preview" | null>(null);
  const browserRequested = browserEnabled && (browserTask?.status === "running" || browserTask?.status === "queued") && browserTask.runId;
  useLayoutEffect(() => {
    if (browserRequested && window.matchMedia("(min-width: 1151px)").matches) setBrowserMode(mode => mode ?? "preview");
  }, [browserRequested]);

  const chat = (
    <main
      className="chat conversation"
      aria-labelledby="conversation-title"
      aria-busy={streaming || undefined}
      inert={sidebarOpen}
      onDragEnter={(event) => {
        if (!acceptsDrop || !hasFiles(event)) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!acceptsDrop || !hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!acceptsDrop || !hasFiles(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        attachments.add([...event.dataTransfer.files]);
      }}
    >
      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <Upload size={22} />
            <strong>松开以添加到消息</strong>
            <span>图片、PDF、文档、代码，单个最大 25 MB</span>
          </div>
        </div>
      )}
      <header className="topbar">
        <div className="topbar-left">
          <button type="button" className="icon-btn topbar-menu" onClick={onOpenSidebar} aria-label="打开侧栏"
            aria-expanded={sidebarOpen} aria-controls="yours-sidebar">
            <PanelLeft size={18} />
          </button>
          <h1 id="conversation-title" className="topbar-title" title={title}>{title}</h1>
          {sideChat && <span className="chat-kind"><MessagesSquare size={14} aria-hidden="true" /> 旁聊</span>}
        </div>
        {browserEnabled && <button className="browser-toggle" aria-expanded={!!browserMode} onClick={() => setBrowserMode(browserMode ? null : "manual")}>
          <Globe size={16} />浏览器{browserTask && ` · ${delegateStatus(browserTask)}`}
        </button>}
      </header>

      <div className="chat-scroll" ref={scroller}>
        <div className="chat-column" ref={column}>
          {loading ? (
            <div className="chat-feedback" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true" /> 正在加载会话…</div>
          ) : !ready ? (
            <div className="chat-feedback">
              <span>无法打开主会话</span>
              <button type="button" className="btn-secondary" onClick={onRetry}>重试</button>
            </div>
          ) : messages.length === 0 ? (
            <EmptyState onConfigure={onOpenModelSettings} config={config} sideChat={sideChat} />
          ) : (
            <>
              <div className="date-divider">
                <span>{new Date(messages[0].createdAt).toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}</span>
              </div>
              {messages.map((message) => (
                <Message
                  key={message.id}
                  message={message}
                  streaming={streaming && message.id === "streaming"}
                  waiting={message.id === "streaming" ? waiting : undefined}
                  isLast={message.id === messages.at(-1)?.id}
                  modelLabel={message.modelLabel ?? config?.modelLabel ?? "Yours"}
                  onRegenerate={onRegenerate}
                />
              ))}
              <div className="chat-end-space" />
            </>
          )}
        </div>
      </div>

      {!loading && !atBottom && messages.length > 0 && (
        <div className="scroll-bottom-anchor">
          <button
            type="button"
            className="scroll-bottom"
            onClick={() => {
              const node = scroller.current;
              if (node) node.scrollTo({ top: node.scrollHeight, behavior: streaming ? "auto" : "smooth" });
            }}
            aria-label="回到底部"
          >
            <ArrowDown size={16} />
          </button>
        </div>
      )}

      {ready && !loading && !config && messages.length > 0 && (
        <div className="chat-feedback">
          <span>先配置模型，再继续对话</span>
          <button type="button" className="btn-primary" onClick={onOpenModelSettings}>配置模型</button>
        </div>
      )}
      {ready && !loading && pending.length > 0 && (
        <div className="steer-queue" role="status" aria-label="补充消息">
          {pending.map(item => {
            const { message, error } = item;
            const label = [message.content, message.attachments?.map(file => file.name).join("、")].filter(Boolean).join(" · ");
            return (
              <div className="steer-item" key={message.id}>
                <span className={error ? "steer-error" : undefined} title={error}>
                  {!error && <Clock3 size={13} aria-hidden="true" />}{error ? "未加入" : "等待加入"}
                </span>
                <span className="steer-preview" title={label}>{label}</span>
                {error && <>
                  <button type="button" className="steer-retry" onClick={() => onPending(item, true)}>重新发送</button>
                  <button type="button" className="ghost-icon" aria-label="移除未发送的消息" onClick={() => onPending(item, false)}>
                    <X size={14} />
                  </button>
                </>}
              </div>
            );
          })}
        </div>
      )}
      {ready && !loading && config && (
        <Composer
          access={access}
          value={draft}
          onChange={onDraftChange}
          onSend={onSend}
          onStop={onStop}
          streaming={streaming}
          config={config}
          models={models}
          modelBusy={modelBusy}
          onThinkingChange={onThinkingChange}
          focusSignal={focusSignal}
          onSelectModel={onSelectModel}
          quote={quote}
          onClearQuote={onClearQuote}
          attachments={attachments}
          voice={voice}
          onOpenVoiceSettings={onOpenVoiceSettings}
          onStartVoiceMode={onStartVoiceMode}
          onNotify={onNotify}
        />
      )}
    </main>
  );
  return (
    <>
      {chat}
      {browserMode && <BrowserPanel task={browserTask} onCancel={onCancelWorker} onRelease={onBrowserRelease}
        previewOnly={browserMode === "preview"} onClose={() => setBrowserMode(null)} />}
    </>
  );
}
