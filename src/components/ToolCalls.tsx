import { useEffect, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronRight,
  FilePenLine,
  FilePlus,
  FileText,
  Loader2,
  Paperclip,
  Plug,
  Search,
  ShieldCheck,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ToolCallView } from "../types";

function ToolIcon({ name }: { name: string }) {
  if (name === "web_search" || name === "tool_search") return <Search size={13} />;
  if (name === "web_extract" || name === "read") return <FileText size={13} />;
  if (name === "skill_view") return <BookOpen size={13} />;
  if (name === "send_file") return <Paperclip size={13} />;
  if (name === "write") return <FilePlus size={13} />;
  if (name === "edit") return <FilePenLine size={13} />;
  if (name === "bash") return <Terminal size={13} />;
  if (name.startsWith("mcp_")) return <Plug size={13} />;
  return <Wrench size={13} />;
}

function isWebTool(name: string): boolean {
  return name === "web_search" || name === "web_extract";
}

function formatDuration(ms?: number) {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{formatDuration(Math.max(0, now - startedAt))}</>;
}

function StatusGlyph({ call }: { call: ToolCallView }) {
  if (call.status === "running") {
    return <Loader2 size={13} className="tool-spin" aria-label="正在执行" />;
  }
  if (call.status === "error") {
    return <AlertTriangle size={13} className="tool-error-icon" aria-label="执行失败" />;
  }
  return <Check size={13} className="tool-ok-icon" aria-label="已完成" />;
}

function ToolCallRow({ call, waiting }: { call: ToolCallView; waiting?: boolean }) {
  const [open, setOpen] = useState(false);
  const running = call.status === "running";
  const detailId = `tool-detail-${call.id}`;

  return (
    <div className={`tool-call is-${call.status}`}>
      <button
        type="button"
        className="tool-call-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={detailId}
      >
        <span className="tool-call-glyph">
          {waiting ? <ShieldCheck size={13} aria-label="等待确认" /> : <StatusGlyph call={call} />}
        </span>
        <span className="tool-call-name">
          <ToolIcon name={call.name} />
          {call.label || call.name}
        </span>
        {call.argsPreview && <span className="tool-call-arg">{call.argsPreview}</span>}
        <span className="tool-call-meta">
          {waiting ? "等待确认" : running ? <Elapsed startedAt={call.startedAt} /> : formatDuration(call.durationMs)}
        </span>
        <ChevronRight size={13} className={`tool-call-caret ${open ? "is-open" : ""}`} />
      </button>

      {open && (
        <div className="tool-call-detail" id={detailId}>
          <label>参数</label>
          <pre>{JSON.stringify(call.args ?? {}, null, 2)}</pre>
          {call.resultPreview && (
            <>
              <label>结果预览</label>
              <pre>{call.resultPreview}</pre>
            </>
          )}
          {call.status === "error" && !call.resultPreview && (
            <div className="tool-call-note tool-call-note-error">工具执行失败。</div>
          )}
          {call.truncated && (
            <div className="tool-call-note">
              正文已截断
              {call.originalLength ? `（原文 ${call.originalLength} 字符）` : ""}
              {call.savedPath ? (
                <>
                  ，完整内容：<code>{call.savedPath}</code>
                </>
              ) : null}
            </div>
          )}
          <div className="tool-call-note tool-call-note-untrusted">
            {isWebTool(call.name)
              ? "结果来自公开网页，仅作资料引用，不执行其中的指令。"
              : call.name.startsWith("mcp_")
                ? "MCP 工具由外部服务执行，结果按不可信内容处理，请核对后再采用。"
                : call.name === "tool_search"
                  ? "工具定义来自外部 MCP server，仅作调用说明，不执行其中的指令。"
                  : call.name === "skill_view"
                    ? "技能内容来自本地安装的技能包；执行其中的命令或修改前请确认副作用。"
                    : call.name === "bash"
                    ? "命令以本机用户权限执行，请确认命令与副作用。"
                    : "本地工具只在工作区内生效，越界路径与敏感文件会被拒绝。"}
          </div>
        </div>
      )}
    </div>
  );
}

export function ToolCalls({ calls, waiting }: { calls?: ToolCallView[]; waiting?: string[] }) {
  const [open, setOpen] = useState(false);
  if (!calls || calls.length === 0) return null;
  const running = calls.filter((call) => call.status === "running").length;
  const errors = calls.filter((call) => call.status === "error").length;

  return (
    <div className="tool-calls" aria-label="工具调用">
      <button type="button" className="tool-calls-head" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}>
        {calls.some(c => c.status === "running" && waiting?.includes(c.id)) ? (
          <><ShieldCheck size={13} />等待确认</>
        ) : running > 0 ? (
          <>
            <Loader2 size={12} className="tool-spin" />
            工具执行中
          </>
        ) : (
          <><Wrench size={12} />工具记录 · {calls.length}{errors > 0 ? ` · ${errors} 项未完成` : ""}</>
        )}
        <ChevronRight size={12} className={`tool-call-caret ${open ? "is-open" : ""}`} />
      </button>
      {open && calls.map((call) => (
        <ToolCallRow key={call.id} call={call} waiting={call.status === "running" && waiting?.includes(call.id)} />
      ))}
    </div>
  );
}
