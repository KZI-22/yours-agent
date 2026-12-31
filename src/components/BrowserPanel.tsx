import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { ArrowLeft, ArrowRight, Globe, LoaderCircle, Maximize2, Minimize2, MousePointer2, Plus, Power, RotateCw, Square, X } from "lucide-react";
import type { DelegatedTask } from "../types";
import { delegateStatus } from "../delegates";
import { ConfirmDialog } from "./ConfirmDialog";
import "./BrowserPanel.css";

type Tab = { active: boolean; title: string; url: string; tabId: string };

export function BrowserPanel({ previewOnly, onClose, task, onCancel, onRelease }: {
  previewOnly: boolean; onClose: () => void; task?: DelegatedTask; onCancel: (id: string) => void;
  onRelease: () => void;
}) {
  const socket = useRef<WebSocket | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const selectedTab = useRef<HTMLDivElement>(null);
  const addressBar = useRef<HTMLInputElement>(null);
  const dimensions = useRef({ width: 1280, height: 720 });
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"starting" | "live" | "closed">("starting");
  const [control, setControl] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const [closing, setClosing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const activeTab = tabs.find(tab => tab.active)?.tabId;
  const [address, setAddress] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const live = state === "live";
  const needsRelease = task?.status === "queued" && control;
  const otherPanel = task?.status === "queued" && task.blockedBy === "user_control" && !control;
  const closePanel = useRef(onClose);
  closePanel.current = onClose;
  const blank = !address || address === "about:blank";
  // Show progress immediately, but do not start Chrome or attach to a stale
  // page while this run is still waiting for its first browser operation.
  const [initialRun] = useState(task?.runId);
  const waitingForPage = previewOnly && !attempt && initialRun === task?.runId && !task?.activity &&
    (task?.status === "queued" || task?.status === "running");

  useEffect(() => {
    selectedTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setDraft(null);
  }, [activeTab]);

  useEffect(() => {
    if (control && activeTab && blank) addressBar.current?.focus();
  }, [activeTab, control, blank]);

  function send(message: object) {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }
  useEffect(() => {
    if (waitingForPage) return;
    const url = new URL("/api/browser/stream", window.location.href);
    if (previewOnly && !attempt) url.search = "?preview=1";
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    socket.current = ws;
    setAddress("");
    setTabs([]);
    image.current?.removeAttribute("src");
    setState("starting");
    setError("");
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      switch (message.type) {
        case "status": if (message.connected) setState("live"); break;
        case "control":
          setControl(message.active); setDraft(null); setError("");
          if (!message.active) onRelease();
          break;
        case "stopped": closePanel.current(); break;
        case "error": setClosing(false); setError(message.message); break;
        case "tabs": {
          setTabs(message.tabs);
          const active = message.tabs.find((tab: Tab) => tab.active);
          if (active) setAddress(active.url);
          break;
        }
        case "url": setAddress(message.url); break;
        case "frame":
          dimensions.current = { width: message.metadata.deviceWidth, height: message.metadata.deviceHeight };
          if (image.current) image.current.src = `data:image/jpeg;base64,${message.data}`;
          break;
      }
    };
    ws.onclose = () => {
      setState("closed"); setControl(false); setDraft(null); setConfirmExit(false); setClosing(false);
    };
    return () => {
      ws.onclose = ws.onmessage = null;
      ws.close();
    };
  }, [attempt, previewOnly, waitingForPage, onRelease]);

  useEffect(() => {
    const node = stage.current;
    if (!node || !live || closing) return;
    let timer: number;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => send({ type: "resize", width, height }), 160);
    });
    observer.observe(node);
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, [live, control, closing, activeTab]);

  function navigate(action: string, extra: object = {}) {
    setError("");
    setDraft(null);
    send({ type: "navigate", action, ...extra });
  }
  function mouse(event: MouseEvent<HTMLImageElement>, eventType: string, extra: object = {}) {
    if (!control) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const { width, height } = dimensions.current;
    send({ type: "input_mouse", eventType, x: (event.clientX - rect.left) * width / rect.width,
      y: (event.clientY - rect.top) * height / rect.height,
      button: eventType === "mouseMoved" || eventType === "mouseWheel" ? "none" : "left",
      clickCount: event.detail, ...extra });
  }
  function key(event: KeyboardEvent<HTMLImageElement>) {
    if (!control || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send({ type: "input_keyboard", eventType: event.type === "keydown" ? "keyDown" : "keyUp",
      key: event.key, code: event.code, modifiers: event.shiftKey ? 8 : 0,
      text: event.type === "keydown" && event.key.length === 1 ? event.key : undefined });
  }
  return (
    <aside className={`browser-panel${expanded ? " expanded" : ""}`} aria-label="Yours 浏览器">
      <header>
        <Globe size={16} /><strong>浏览器</strong>
        {!waitingForPage && <span className="browser-status" role="status">{live ? control ? "你正在操作" : "实时预览" : state === "closed" ? "已断开" : "正在连接"}</span>}
        {live && !otherPanel && <button className={`browser-take${needsRelease ? " browser-return" : ""}`} disabled={closing} onClick={() => send({ type: control ? "release" : "take" })}>
          <MousePointer2 size={14} />{control ? "交还给 Yours" : "接管"}
        </button>}
        <button className="icon-btn browser-expand" aria-label={expanded ? "恢复分栏" : "放大浏览器"} onClick={() => setExpanded(!expanded)}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
        {live && <button className="icon-btn browser-exit" aria-label="退出浏览器" title="退出浏览器" disabled={closing} onClick={() => setConfirmExit(true)}>
          {closing ? <LoaderCircle size={16} className="spin" /> : <Power size={16} />}
        </button>}
        <button className="icon-btn" aria-label="收起浏览器面板" title="收起面板，保留网页" onClick={onClose}><X size={18} /></button>
      </header>
      {task && <div className="browser-task">
        <span title={task.title}>{task.title}</span>
        <strong role="status">{needsRelease ? "交还后自动执行" : control ? "人工操作中" : delegateStatus(task)}</strong>
        <button className="icon-btn" type="button" aria-label="停止任务" title="停止任务" onClick={() => onCancel(task.id)}><Square size={14} /></button>
      </div>}
      {live && <nav className="browser-tabs" aria-label="浏览器标签页">
        <div className="browser-tab-strip">
          {tabs.map(tab => {
            const label = !tab.url || tab.url === "about:blank" ? "新标签页" : tab.title || tab.url;
            return <div key={tab.tabId} className={`browser-tab${tab.active ? " active" : ""}`} ref={tab.active ? selectedTab : null}>
              <button type="button" className="browser-tab-title" disabled={!control || closing} aria-current={tab.active ? "page" : undefined}
                title={tab.url === "about:blank" ? label : `${label}\n${tab.url}`} onClick={() => !tab.active && navigate("tab", { ref: tab.tabId })}>
                <Globe size={13} /><span dir="auto">{label}</span>
              </button>
              {tabs.length > 1 && control && <button type="button" className="icon-btn" title="关闭标签页" aria-label={`关闭标签页：${label}`}
                disabled={closing} onClick={() => navigate("close_tab", { ref: tab.tabId })}><X size={13} /></button>}
            </div>;
          })}
        </div>
        <button type="button" className="icon-btn" disabled={!control || closing} title={control ? "新建标签页" : "接管后可新建标签页"}
          aria-label="新建标签页" onClick={() => navigate("new_tab")}><Plus size={17} /></button>
      </nav>}
      <form onSubmit={event => {
        event.preventDefault();
        const target = draft?.trim();
        if (control && target) navigate("open", { url: /^https?:\/\//i.test(target) ? target : `https://${target}` });
      }}>
        <button type="button" className="icon-btn" aria-label="后退" disabled={!control} onClick={() => navigate("back")}><ArrowLeft size={16} /></button>
        <button type="button" className="icon-btn" aria-label="前进" disabled={!control} onClick={() => navigate("forward")}><ArrowRight size={16} /></button>
        <button type="button" className="icon-btn" aria-label="刷新网页" disabled={!control} onClick={() => navigate("reload")}><RotateCw size={15} /></button>
        <input ref={addressBar} aria-label="网址" placeholder={control ? "输入网址并回车" : "接管后可输入网址"} readOnly={!control} value={draft ?? (blank ? "" : address)}
          onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setDraft(null); }} />
      </form>
      {error && <div className="browser-error" role="alert">{error}</div>}
      <ConfirmDialog open={confirmExit} title="退出 Yours 浏览器？" danger confirmLabel="退出浏览器"
        description="所有会话共用的标签页都会关闭，未保存的内容可能丢失。浏览器资料会保留。"
        onCancel={() => setConfirmExit(false)} onConfirm={() => {
          setConfirmExit(false); setClosing(true); send({ type: "close" });
        }} />
      <div className="browser-stage" ref={stage}>
        <img ref={image} alt="网页实时画面" hidden={!live || blank} tabIndex={control ? 0 : -1} draggable={false}
          onMouseDown={event => { if (control && event.button === 0) { event.currentTarget.focus(); mouse(event, "mousePressed"); } }}
          onMouseUp={event => { if (event.button === 0) mouse(event, "mouseReleased"); }}
          onMouseMove={event => mouse(event, "mouseMoved")}
          onWheel={event => mouse(event, "mouseWheel", { deltaX: event.deltaX, deltaY: event.deltaY })}
          onKeyDown={key} onKeyUp={key} />
        {waitingForPage && otherPanel ? <><MousePointer2 size={20} /><span>请在接管浏览器的窗口交还控制权</span></>
          : waitingForPage ? <><LoaderCircle className="spin" size={20} />{task.status === "queued" ? "浏览器任务排队中…" : "正在等待网页…"}</>
          : state === "starting" ? <><LoaderCircle className="spin" size={20} />正在启动独立浏览器…</>
          : state === "closed" ? <><span>连接已断开，浏览器可能已休眠</span><button className="btn-secondary" onClick={() => setAttempt(attempt + 1)}>重新连接</button></>
          : blank && <><Globe size={28} /><span>{control ? "在上方输入网址，按回车打开" : "让 Yours 打开网页，或接管后自行浏览"}</span></>}
      </div>
      <footer>{otherPanel ? "另一窗口正在操作浏览器，交还后任务将自动执行。"
        : control ? "Yours 已暂停操作。完成后请交还控制权。" : "各会话共用此浏览器。登录时请先接管。"}</footer>
    </aside>
  );
}
