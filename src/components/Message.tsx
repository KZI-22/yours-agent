import { memo, useEffect, useRef, useState } from "react";
import { AudioLines, Check, Copy, MessagesSquare, RotateCcw } from "lucide-react";
import type { ChatMessage } from "../types";
import { MessageAttachments } from "./Attachments";
import { LogoMark } from "./Logo";
import { ToolCalls } from "./ToolCalls";
import { ThinkingBlock } from "./ThinkingBlock";
import { Markdown } from "./Markdown";

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function MessageView({
  waiting,
  message,
  streaming,
  isLast,
  modelLabel,
  onRegenerate,
}: {
  waiting?: string[];
  message: ChatMessage;
  streaming: boolean;
  isLast: boolean;
  modelLabel: string;
  onRegenerate: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard may be unavailable
    }
  };

  if (message.role === "user") {
    return (
      <article className="message message-user">
        <div className="user-stack">
          {message.quote && (
            <div className="user-quote" title={message.quote.title}>
              <MessagesSquare size={12} aria-hidden="true" />
              <span>{"taskId" in message.quote ? "讨论后台任务" : "messageId" in message.quote ? "继续聊" : "讨论动态"} · {message.quote.title}</span>
            </div>
          )}
          {message.attachments && message.attachments.length > 0 && (
            <MessageAttachments attachments={message.attachments} />
          )}
          {message.content.trim() && (
            <div className="user-bubble">
              <Markdown>{message.content}</Markdown>
            </div>
          )}
          {message.reaction && (
            <span
              className="user-reaction"
              title="Yours 的反应"
              aria-label={`Yours 的反应：${message.reaction}`}
            >
              {message.reaction}
            </span>
          )}
        </div>
        <div className="message-meta message-meta-user">
          {message.voice && (
            <span className="message-voice" title="来自实时语音对话">
              <AudioLines size={12} aria-hidden="true" /> 语音
            </span>
          )}
          <span>{formatTime(message.createdAt)}</span>
          {message.content.trim() && (
            <button type="button" className="ghost-icon" onClick={copy} aria-label="复制">
              {copied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}
        </div>
      </article>
    );
  }

  const empty = !message.content.trim();
  const hasTools = (message.toolCalls?.length ?? 0) > 0;
  const hasThinking = Boolean(message.thinking || (streaming && message.thinkingActive));

  return (
    <article className={`message message-agent ${streaming ? "is-streaming" : ""}`}>
      <div className="agent-avatar">
        <LogoMark size={24} />
      </div>
      <div className="agent-body">
        <div className="agent-head">
          <span className="agent-name">Yours</span>
          <span className="agent-model">{modelLabel}</span>
          <span className="agent-time">{formatTime(message.createdAt)}</span>
        </div>
        {hasThinking && <ThinkingBlock text={message.thinking ?? ""} active={Boolean(message.thinkingActive)} streaming={streaming} />}
        {hasTools && <ToolCalls calls={message.toolCalls} waiting={waiting} />}
        {!empty && (
          <div className="agent-content agent-bubble">
            <Markdown sourceLinks>{message.content}</Markdown>
          </div>
        )}
        {message.attachments && message.attachments.length > 0 && (
          <MessageAttachments attachments={message.attachments} />
        )}
        {streaming && message.tpmWait && (
          <div className="agent-retry" role="status">模型每分钟用量已达上限，等待 1 分钟后自动重试。可随时停止。</div>
        )}
        {!streaming && (
          <div className="agent-actions">
            {!empty && (
              <button type="button" className="ghost-icon" onClick={copy} aria-label="复制回复">
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}
            {isLast && !message.eventReplyTo && !message.browserQueued && (
              <button type="button" className="ghost-icon" onClick={onRegenerate} aria-label="重新生成">
                <RotateCcw size={14} />
                <span>重新生成</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export const Message = memo(MessageView);
