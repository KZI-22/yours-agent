import { useEffect, useRef } from "react";
import { Inbox as InboxIcon, PanelLeft } from "lucide-react";
import * as api from "../api";
import type { InboxMessage, InboxPage } from "../types";
import { Markdown } from "./Markdown";

export function Inbox({ data, error, offset, onOffset, onChange, onDiscuss, sidebarOpen, onOpenSidebar, onNotify }: {
  data: InboxPage | null;
  error: boolean;
  offset: number;
  onOffset: (offset: number) => void;
  onChange: () => void;
  onDiscuss: (message: InboxMessage) => void;
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onNotify: (message: string) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (!sidebarOpen) heading.current?.focus({ preventScroll: true }); }, [sidebarOpen]);

  const read = async (message: InboxMessage, discuss: boolean) => {
    try {
      if (!message.read) await api.readInboxMessage(message.id);
      onChange();
      if (discuss) onDiscuss(message);
    } catch (cause) { onNotify((cause as Error).message); }
  };

  return (
    <main className="chat activity-view inbox-view" aria-labelledby="inbox-title" inert={sidebarOpen}>
      <header className="topbar">
        <div className="topbar-left">
          <button type="button" className="icon-btn topbar-menu" onClick={onOpenSidebar} aria-label="打开侧栏"
            aria-expanded={sidebarOpen} aria-controls="yours-sidebar"><PanelLeft size={18} aria-hidden="true" /></button>
          <span className="topbar-title">收件箱</span>
        </div>
      </header>
      <div className="chat-scroll">
        <div className="activity-column">
          <h1 id="inbox-title" className="activity-heading" ref={heading} tabIndex={-1}>收件箱</h1>
          {error && <p className="activity-notice" role="status">暂时无法读取最新消息。 <button className="activity-action" type="button" onClick={onChange}>重试</button></p>}
          {!data && !error && <p className="activity-muted" role="status">正在读取收件箱…</p>}
          {data && data.messages.length === 0 && (
            <div className="activity-feed activity-empty">
              <div className="activity-empty-icon"><InboxIcon size={20} aria-hidden="true" /></div>
              <h2>暂无历史通知</h2>
            </div>
          )}
          {data && data.messages.length > 0 && (
            <section className="inbox-group" aria-labelledby="inbox-messages">
              <h2 id="inbox-messages">通知</h2>
              <ol className="activity-entries">
                {data.messages.map((message) => (
                  <li key={message.id} className="inbox-entry">
                    <div className="inbox-meta">
                      {!message.read && <span className="inbox-unread">未读</span>}
                      <span>{message.source.title}</span>
                      <time dateTime={new Date(message.createdAt).toISOString()}>{new Date(message.createdAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time>
                    </div>
                    <h3>{message.title}</h3>
                    <div className="inbox-body"><Markdown hideImages sourceLinks>{message.body}</Markdown></div>
                    <div className="inbox-actions">
                      <button className="activity-action" type="button" onClick={() => void read(message, true)}>继续聊</button>
                      {!message.read && <button className="activity-action" type="button" onClick={() => void read(message, false)}>标为已读</button>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {data && (offset > 0 || data.total > offset + 50) && (
            <nav className="inbox-actions" aria-label="通知分页">
              <button className="activity-action" type="button" disabled={offset === 0} onClick={() => onOffset(offset - 50)}>上一页</button>
              <button className="activity-action" type="button" disabled={data.total <= offset + 50} onClick={() => onOffset(offset + 50)}>下一页</button>
            </nav>
          )}
        </div>
      </div>
    </main>
  );
}
