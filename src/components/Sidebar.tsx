// The rail chooses a module; the adjacent list chooses a destination in it.
// Conversation content and send stay primary; use neutral surfaces and the
// existing spacing, type, and radius tokens for navigation in both themes.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FocusEvent, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  Activity, BookOpen, Brain, ChevronDown, ChevronRight, Hash, ListTodo, MessageCircle,
  MoreHorizontal, Pencil, Plug, Plus, Search, Settings2, Trash2, X,
} from "lucide-react";
import type { ActivityBoard } from "../activity";
import type { SessionSummary } from "../types";
import { LogoMark } from "./Logo";
import { ThemeToggle } from "./ThemeToggle";

export type WorkspaceSection = "chat" | "activity" | "tasks";

type RailTip = { label: string; top: number; left: number };

interface SidebarProps {
  section: WorkspaceSection;
  sessions: SessionSummary[];
  activeId: string | null;
  mainId: string | null;
  /** Sessions whose reply finished while the user was elsewhere. */
  unreadIds: Set<string>;
  boards: ActivityBoard[];
  activeBoardId: string | null;
  theme: "light" | "dark";
  open: boolean;
  navigationBusy: boolean;
  onClose: () => void;
  onSectionChange: (section: WorkspaceSection) => void;
  onMain: () => void;
  onSelect: (id: string) => void;
  onNewSideChat: () => void;
  onSelectBoard: (id: string) => void;
  onNewBoard: () => void;
  onEditBoard: (board: ActivityBoard) => void;
  onRequestBoardDelete: (board: ActivityBoard) => void;
  onRename: (id: string, title: string) => void;
  onRequestDelete: (session: SessionSummary) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenSkills: () => void;
  onOpenMemory: () => void;
  onOpenMcp: () => void;
}

export function Sidebar({
  section, sessions, activeId, mainId, unreadIds, boards, activeBoardId, theme, open, navigationBusy,
  onClose, onSectionChange, onMain, onSelect, onNewSideChat, onSelectBoard, onNewBoard,
  onEditBoard, onRequestBoardDelete,
  onRename, onRequestDelete, onToggleTheme, onOpenSettings, onOpenSkills, onOpenMemory, onOpenMcp,
}: SidebarProps) {
  const isChat = section === "chat";
  const [sideChatsOpen, setSideChatsOpen] = useState(true);
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const editRef = useRef<HTMLInputElement>(null);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLLIElement>(null);

  // Rail labels: one floating pill shared by every rail item. It renders in a
  // portal because the rail scrolls (`overflow: auto`) and would clip it.
  const [railTip, setRailTip] = useState<RailTip | null>(null);
  const [railTipLeaving, setRailTipLeaving] = useState(false);
  const railTipTimers = useRef<{ show: number | null; hide: number | null }>({ show: null, hide: null });

  const showRailTip = useCallback((label: string, target: HTMLElement) => {
    const timers = railTipTimers.current;
    if (timers.hide !== null) {
      window.clearTimeout(timers.hide);
      timers.hide = null;
    }
    if (timers.show !== null) window.clearTimeout(timers.show);
    setRailTipLeaving(false);
    // Short hover intent so sweeping the rail does not flash every label.
    timers.show = window.setTimeout(() => {
      timers.show = null;
      const rect = target.getBoundingClientRect();
      const top = Math.min(Math.max(rect.top + rect.height / 2, 28), window.innerHeight - 28);
      setRailTip({ label, top, left: rect.right + 8 });
    }, 100);
  }, []);

  const hideRailTip = useCallback(() => {
    const timers = railTipTimers.current;
    if (timers.show !== null) {
      window.clearTimeout(timers.show);
      timers.show = null;
    }
    if (timers.hide !== null) window.clearTimeout(timers.hide);
    setRailTipLeaving(true);
    timers.hide = window.setTimeout(() => {
      timers.hide = null;
      setRailTip(null);
      setRailTipLeaving(false);
    }, 150);
  }, []);

  useEffect(() => () => {
    const timers = railTipTimers.current;
    if (timers.show !== null) window.clearTimeout(timers.show);
    if (timers.hide !== null) window.clearTimeout(timers.hide);
  }, []);

  useEffect(() => {
    if (!railTip) return;
    window.addEventListener("resize", hideRailTip);
    return () => window.removeEventListener("resize", hideRailTip);
  }, [railTip, hideRailTip]);

  const railHoverHandlers = (label: string) => ({
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => showRailTip(label, event.currentTarget),
    onPointerLeave: hideRailTip,
    onPointerDown: hideRailTip,
    onBlur: hideRailTip,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      const target = event.target as HTMLElement;
      // Pointer clicks focus too; only keyboard focus earns the label.
      if (target.matches(":focus-visible")) showRailTip(label, event.currentTarget);
    },
  });

  const usingMain = !activeId || activeId === mainId;
  const mainUnread = Boolean(mainId && unreadIds.has(mainId));
  const search = query.trim().toLowerCase();
  const matches = sessions.filter((session) => session.id !== mainId && (
    !search || session.title.toLowerCase().includes(search) || session.preview.toLowerCase().includes(search) ||
    (session.title === "新对话" && "新旁聊".includes(search))
  ));

  useLayoutEffect(() => {
    if (!open) return;
    const close = sidebarClose.current;
    close?.focus({ preventScroll: true });
    if (document.activeElement === close) return;
    // Give the drawer's visibility change a paint before retrying focus.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (document.activeElement === document.body) close?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (activeId && activeId !== mainId) {
      setSideChatsOpen(true);
      setQuery("");
    }
  }, [activeId, mainId]);

  useEffect(() => {
    if (editingId) {
      editRef.current?.focus();
      editRef.current?.select();
    }
  }, [editingId]);

  useEffect(() => {
    setMenuId(null);
    setEditingId(null);
  }, [open, section]);

  useEffect(() => {
    if (!menuId) return;
    menuRef.current?.scrollIntoView({ block: "nearest" });
    const dismiss = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuId(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      menuRef.current?.querySelector<HTMLButtonElement>(".session-more")?.focus();
      setMenuId(null);
    };
    // Collapsing an inline menu on pointerdown would move the next row before its click.
    document.addEventListener("click", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [menuId]);

  const commitRename = () => {
    const title = editValue.trim();
    if (editingId && title) onRename(editingId, title);
    setEditingId(null);
  };

  return (
    <>
      {open && <button type="button" tabIndex={-1} className="sidebar-backdrop" aria-label="关闭侧栏" onClick={onClose} />}
      <aside id="yours-sidebar" className={`workbench-sidebar ${open ? "sidebar-open" : ""}`} aria-label="工作区侧栏">
        <div className="app-rail" onScroll={hideRailTip}>
          <div className="rail-home" title="Yours"><LogoMark size={28} /></div>
          <nav className="rail-modules" aria-label="全局导航">
            <button type="button" className="rail-button" aria-label="会话" aria-pressed={isChat}
              aria-controls="workspace-panel" onClick={() => onSectionChange("chat")} {...railHoverHandlers("会话")}>
              <MessageCircle size={22} aria-hidden="true" />
            </button>
            <button type="button" className="rail-button" aria-label="动态" aria-pressed={section === "activity"}
              aria-controls="workspace-panel" onClick={() => onSectionChange("activity")} {...railHoverHandlers("动态")}>
              <Activity size={22} aria-hidden="true" />
            </button>
            <button type="button" className="rail-button" aria-label="后台任务"
              aria-pressed={section === "tasks"} aria-controls="workspace-panel" onClick={() => onSectionChange("tasks")} {...railHoverHandlers("后台任务")}>
              <ListTodo size={22} aria-hidden="true" />
            </button>
          </nav>
          <div className="rail-tools" role="group" aria-label="Yours 工具">
            <button type="button" className="rail-button" aria-label="长期记忆" onClick={onOpenMemory}
              {...railHoverHandlers("长期记忆")}><Brain size={20} aria-hidden="true" /></button>
            <button type="button" className="rail-button" aria-label="技能" onClick={onOpenSkills}
              {...railHoverHandlers("技能")}><BookOpen size={20} aria-hidden="true" /></button>
            <button type="button" className="rail-button" aria-label="MCP 服务" onClick={onOpenMcp}
              {...railHoverHandlers("MCP 服务")}><Plug size={20} aria-hidden="true" /></button>
          </div>
          <div className="rail-footer">
            <div className="rail-item" {...railHoverHandlers(theme === "dark" ? "浅色模式" : "夜间模式")}>
              <ThemeToggle compact showTitle={false} theme={theme} onToggle={onToggleTheme} />
            </div>
            <button type="button" className="rail-button" aria-label="模型设置" aria-keyshortcuts="Meta+, Control+,"
              onClick={onOpenSettings} {...railHoverHandlers("模型设置")}><Settings2 size={20} aria-hidden="true" /></button>
          </div>
        </div>

        <div className="sidebar" id="workspace-panel">
          <div className="sidebar-head">
            {isChat ? (
              <div className="search-box" role="search">
                <Search size={16} aria-hidden="true" />
                <input value={query} onChange={(event) => {
                  setQuery(event.target.value);
                  if (event.target.value.trim()) setSideChatsOpen(true);
                  setMenuId(null);
                }} aria-label="搜索旁聊" placeholder="搜索旁聊" spellCheck={false} />
                {query && <button type="button" className="search-clear" onClick={() => setQuery("")} aria-label="清除搜索"><X size={13} aria-hidden="true" /></button>}
              </div>
            ) : <span className="sidebar-title">{section === "tasks" ? "后台任务" : "动态"}</span>}
            <button ref={sidebarClose} type="button" className="icon-btn sidebar-close" onClick={onClose} aria-label="关闭侧栏">
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          {isChat ? (
            <nav className="workspace-nav" aria-label="会话列表">
              <button type="button" className="workspace-link" aria-current={usingMain ? "page" : undefined}
                aria-label={mainUnread ? "主会话，有未读回复" : undefined}
                disabled={navigationBusy && !mainId} onClick={onMain}>
                <span className="session-title">主会话</span>
                <span className={`session-unread${mainUnread ? " is-unread" : ""}`} aria-hidden="true" />
              </button>
              <section className="workspace-group" aria-label="旁聊">
                <div className="workspace-group-head">
                  <button type="button" className="workspace-toggle" aria-expanded={sideChatsOpen} aria-controls="side-chats"
                    onClick={() => { setMenuId(null); setSideChatsOpen(!sideChatsOpen); }}>
                    <span>旁聊</span>{sideChatsOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  </button>
                  <button type="button" className="icon-btn workspace-add" disabled={navigationBusy || !mainId}
                    title="新建旁聊（⌘/Ctrl K）" aria-label="新建旁聊" aria-keyshortcuts="Meta+K Control+K"
                    onClick={onNewSideChat}><Plus size={16} aria-hidden="true" /></button>
                </div>
                <ul id="side-chats" className="workspace-list" hidden={!sideChatsOpen}>
                  {matches.length === 0 && <li className="sidebar-empty" role="status">{search ? "没有匹配的旁聊" : "还没有旁聊"}</li>}
                  {matches.map((session) => {
                    const active = session.id === activeId;
                    const editing = editingId === session.id;
                    const menuOpen = menuId === session.id;
                    const unread = unreadIds.has(session.id);
                    const title = session.title === "新对话" ? "新旁聊" : session.title;
                    return (
                      <li key={session.id} ref={menuOpen ? menuRef : null}>
                        <div className={`session-item${active ? " session-active" : ""}`}>
                          {editing ? (
                            <input ref={editRef} className="session-rename" aria-label="旁聊名称" value={editValue}
                              onChange={(event) => setEditValue(event.target.value)} onBlur={commitRename}
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) return;
                                if (event.key === "Enter") commitRename();
                                if (event.key === "Escape") { event.preventDefault(); setEditingId(null); }
                              }} />
                          ) : (
                            <>
                              <button type="button" className="workspace-link session-main" title={title} aria-current={active ? "page" : undefined}
                                aria-label={unread ? `${title}，有未读回复` : undefined}
                                onClick={() => { setMenuId(null); setQuery(""); onSelect(session.id); }}>
                                <span className="session-title">{title}</span>
                                <span className={`session-unread${unread ? " is-unread" : ""}`} aria-hidden="true" />
                              </button>
                              <button type="button" className="session-more" aria-label={`旁聊操作：${title}`} aria-expanded={menuOpen}
                                onClick={() => setMenuId(menuOpen ? null : session.id)}><MoreHorizontal size={15} aria-hidden="true" /></button>
                            </>
                          )}
                        </div>
                        {menuOpen && (
                          <div className="session-menu">
                            <button type="button" onClick={() => { setMenuId(null); setEditingId(session.id); setEditValue(session.title); }}><Pencil size={14} aria-hidden="true" /> 重命名</button>
                            <button type="button" className="danger" onClick={() => { setMenuId(null); onRequestDelete(session); }}><Trash2 size={14} aria-hidden="true" /> 删除</button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            </nav>
          ) : section === "activity" ? (
            <nav className="workspace-nav" aria-label="动态板块列表">
              <section className="workspace-group" aria-labelledby="activity-boards-label">
                <div className="workspace-group-head">
                  <span className="workspace-label" id="activity-boards-label">板块</span>
                  <button type="button" className="icon-btn workspace-add" onClick={onNewBoard} title="新建动态板块" aria-label="新建动态板块">
                    <Plus size={16} aria-hidden="true" />
                  </button>
                </div>
                <ul className="workspace-list">
                  {boards.length === 0 && <li className="sidebar-empty">还没有动态板块</li>}
                  {boards.map((board) => {
                    const active = activeBoardId === board.id;
                    const menuOpen = menuId === board.id;
                    return (
                      <li key={board.id} ref={menuOpen ? menuRef : null}>
                        <div className={`session-item${active ? " session-active" : ""}`}>
                          <button type="button" className="workspace-link session-main" title={board.name}
                            aria-current={active ? "page" : undefined} onClick={() => { setMenuId(null); onSelectBoard(board.id); }}>
                            <Hash size={15} aria-hidden="true" /><span>{board.name}</span>
                          </button>
                          <button type="button" className="session-more board-more" aria-label={`板块操作：${board.name}`} aria-expanded={menuOpen}
                            onClick={() => setMenuId(menuOpen ? null : board.id)}><MoreHorizontal size={15} aria-hidden="true" /></button>
                        </div>
                        {menuOpen && (
                          <div className="session-menu">
                            <button type="button" onClick={() => { setMenuId(null); onEditBoard(board); }}><Pencil size={14} aria-hidden="true" /> 编辑</button>
                            <button type="button" className="danger" onClick={() => { setMenuId(null); onRequestBoardDelete(board); }}><Trash2 size={14} aria-hidden="true" /> 删除</button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            </nav>
          ) : <p className="sidebar-empty">后台监听的通知和待确认请求会汇集在这里。</p>}
        </div>
      </aside>
      {railTip && createPortal(
        <div className="rail-tip" role="tooltip" data-visible={!railTipLeaving}
          style={{ top: railTip.top, left: railTip.left }}>
          {railTip.label}
        </div>,
        document.body,
      )}
    </>
  );
}
