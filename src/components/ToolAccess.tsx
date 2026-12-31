// Rank the action above its source and queue count. Only the one-shot decision
// gets solid ink. Use --text-sm/xs, --panel-2, --radius-lg and --shadow-md.
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FilePenLine, Globe, LockKeyhole, LockKeyholeOpen, ShieldCheck, Terminal, Wrench } from "lucide-react";
import "./ToolAccess.css";

const modes = {
  safe: { name: "安全模式", icon: LockKeyhole, hint: "禁用本地工具、浏览器和 MCP，暂停监控" },
  standard: { name: "标准模式", icon: ShieldCheck, hint: "可读取文件，写入和运行命令等需确认" },
  full: { name: "完全访问", icon: LockKeyholeOpen, hint: "直接运行已启用的工具，无需逐次确认" },
};
type Mode = keyof typeof modes;
type Approval = {
  id: string; kind: "chat" | "browser" | "cron"; title?: string;
  tool: string; args: Record<string, unknown>; context?: unknown;
};
type State = { mode: Mode; count: number; request?: Approval; waiting: { sessionId: string; callId: string }[] };

export function useToolAccess(notify: (message: string) => void) {
  const [state, setState] = useState<State>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const channel = new EventSource("/api/permissions");
    channel.onmessage = event => setState(JSON.parse(event.data));
    channel.onerror = () => setState(undefined);
    return () => channel.close();
  }, []);

  async function save(action: { mode: Mode } | { id: string; allow: boolean; wholeTurn?: boolean }) {
    setBusy(true);
    try {
      const change = "mode" in action;
      const response = await fetch(change ? "/api/permissions" : `/api/permissions/${action.id}`, {
        method: change ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change ? { mode: action.mode, confirmFull: action.mode === "full" } : { allow: action.allow, wholeTurn: action.wholeTurn }),
      });
      if (!response.ok) notify(response.status === 409 ? "这次请求已结束" : "权限设置未生效，请重试");
      else if (!change && action.wholeTurn) notify("本轮已允许所有工具，结束后恢复逐次确认");
    } catch { notify("无法连接 Yours，请检查服务状态"); }
    finally { setBusy(false); }
  }
  return { state, busy, save };
}
export type Access = ReturnType<typeof useToolAccess>;

export function AccessPicker({ state, busy, save }: Access) {
  const [view, setView] = useState<"choices" | "confirm" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mode = state?.mode;
  const Icon = mode ? modes[mode].icon : LockKeyhole;
  const close = () => { setView(null); trigger.current?.focus(); };
  useEffect(() => { setView(null); }, [mode]);
  useEffect(() => {
    if (!view) return;
    const outside = (e: Event) => { if (!root.current?.contains(e.target as Node)) setView(null); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [view]);

  const choose = (next: Mode) => {
    if (next === "full" && mode !== next && view !== "confirm") { setView("confirm"); return; }
    close();
    if (mode !== next) void save({ mode: next });
  };
  const name = mode ? modes[mode].name : "连接中";
  return <div className="access-picker" ref={root}>
    <button type="button" className="model-pill access-toggle" data-mode={mode} ref={trigger}
      title={`工具权限 · ${name}`} aria-label={`工具权限：${name}`} aria-haspopup="dialog" aria-expanded={!!view}
      disabled={!mode || busy} onClick={() => setView(view ? null : "choices")}>
      <Icon size={15} /><span>{name}</span><ChevronDown size={12} />
    </button>
    {view && <div className="access-menu" role="dialog" aria-label="工具权限">
      {view === "choices" ? <>
        <div className="access-head">工具权限<span>所有会话与后台任务</span></div>
        {(Object.keys(modes) as Mode[]).map(key => {
          const { name, icon: Symbol, hint } = modes[key];
          return <button type="button" key={key} className="access-choice" aria-pressed={mode === key}
            onClick={() => choose(key)}>
            <Symbol size={16} /><span>{name}<small>{hint}</small></span>{mode === key && <Check size={16} />}
          </button>;
        })}
      </> : <div className="access-confirm">
        <strong><LockKeyholeOpen size={16} />开启完全访问？</strong>
        <p>所有会话和后台任务都能直接修改文件、运行命令和操作网站。此设置在重启后仍然生效。</p>
        <div className="access-actions">
          <button type="button" onClick={close}>取消</button>
          <button type="button" className="primary" onClick={() => choose("full")}>开启完全访问</button>
        </div>
      </div>}
      {!!state?.count && <div className="access-warning">切换模式将取消所有待确认的操作</div>}
    </div>}
  </div>;
}

const questions: Record<string, string> = {
  bash: "允许运行这条命令吗？", write: "允许写入文件吗？", edit: "允许修改文件吗？",
  browser: "允许浏览器执行这次操作吗？", cron_schedule: "允许创建定时任务吗？", cron_cancel: "允许取消定时任务吗？",
  hooks_manage: "允许更改监控任务吗？", hooks_test: "允许试运行监控脚本吗？", hooks_set_enabled: "允许此脚本按计划持续运行吗？",
};

export function ApprovalBar({ state, busy, save }: Access) {
  const request = state?.request;
  if (!request) return null;
  const { id, kind, title, tool, args, context } = request;
  const source = { chat: "会话", browser: "浏览器任务", cron: "定时任务" }[kind];
  const Icon = tool === "bash" ? Terminal : tool === "browser" ? Globe : ["write", "edit"].includes(tool) ? FilePenLine : Wrench;
  const detail = tool === "bash" ? String(args.command) : JSON.stringify(context === undefined ? args : { ...args, context }, null, 2);
  return <section className="approval-bar" key={id} aria-label="工具调用确认" aria-live="polite">
    <header><Icon size={16} /><strong>{questions[tool] ?? "允许调用外部工具吗？"}</strong>
      {state.count > 1 && <small>共 {state.count} 项</small>}
    </header>
    <pre tabIndex={0} dir="ltr">{detail}</pre>
    <footer>
      <span title={title}>{tool} · {source}{title && `：${title}`}</span>
      <div className="access-actions">
        <button type="button" disabled={busy} onClick={() => void save({ id, allow: false })}>拒绝</button>
        <button type="button" disabled={busy} title="允许这轮任务中所有工具调用，不影响其他任务"
          onClick={() => void save({ id, allow: true, wholeTurn: true })}>本轮都允许</button>
        <button type="button" disabled={busy} className="primary" onClick={() => void save({ id, allow: true })}>
          {tool === "hooks_set_enabled" ? "允许持续运行" : "允许本次"}
        </button>
      </div>
    </footer>
  </section>;
}
