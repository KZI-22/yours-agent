import { useCallback, useEffect, useState } from "react";
import { Brain, Loader2, Moon, RefreshCw, X } from "lucide-react";
import * as api from "../api";
import type { MemoryFileView, MemoryKind } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";

const KINDS: MemoryKind[] = ["memory", "relationships", "soul", "alignment"];

const META: Record<MemoryKind, { label: string; file: string; hint: string }> = {
  memory: {
    label: "用户画像",
    file: "memory.md",
    hint: "条目以 - [YYYY-MM-DD] 开头；对话中 agent 会自动追加值得长期保留的事实。",
  },
  relationships: {
    label: "人际关系",
    file: "relationships.md",
    hint: "记录你主动提到的人：称呼、与你的关系和长期有效的信息；对话中和后台整理都会维护。",
  },
  alignment: { label: "相处指南", file: "alignment.md", hint: "Dreaming 可以保留原文，也可以改写整份指南，包括你手写的段落。" },
  soul: {
    label: "Agent 画像",
    file: "soul.md",
    hint: "agent 只在你明确要求时才修改这个文件。",
  },
};

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function formatTime(value: number): string {
  return new Date(value).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** View and edit the two long-term memory files; saves apply on the next turn. */
export function MemoryDialog({
  open,
  onClose,
  onNotify,
}: {
  open: boolean;
  onClose: () => void;
  onNotify?: (message: string) => void;
}) {
  const [files, setFiles] = useState<Partial<Record<MemoryKind, MemoryFileView>>>({});
  const [drafts, setDrafts] = useState<Record<MemoryKind, string>>({ memory: "", relationships: "", soul: "", alignment: "" });
  const [saved, setSaved] = useState<Record<MemoryKind, string>>({ memory: "", relationships: "", soul: "", alignment: "" });
  const [active, setActive] = useState<MemoryKind>("memory");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dreaming, setDreaming] = useState<{ enabled: boolean; running: boolean; lastSuccessAt: number | null; lastResult: string | null } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [response, dreamStatus] = await Promise.all([api.getMemory(), api.getDreamingStatus()]);
      setDreaming(dreamStatus);
      const nextFiles: Partial<Record<MemoryKind, MemoryFileView>> = {};
      const nextContent: Record<MemoryKind, string> = { memory: "", relationships: "", soul: "", alignment: "" };
      for (const file of response.files) {
        nextFiles[file.kind] = file;
        nextContent[file.kind] = file.content;
      }
      setFiles(nextFiles);
      setDrafts(nextContent);
      setSaved(nextContent);
    } catch (value) {
      setError((value as Error).message || "无法读取记忆文件");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setActive("memory");
    setError(null);
    setConfirmDiscard(false);
    void load();
  }, [open, load]);

  const dirty = drafts[active] !== saved[active];
  const anyDirty = KINDS.some((kind) => drafts[kind] !== saved[kind]);

  const requestClose = useCallback(() => {
    if (KINDS.some((kind) => drafts[kind] !== saved[kind])) setConfirmDiscard(true);
    else onClose();
  }, [drafts, saved, onClose]);

  const save = useCallback(async () => {
    if (saving || drafts[active] === saved[active]) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.saveMemory(active, drafts[active], active === "alignment" ? files.alignment?.revision : undefined);
      setFiles((previous) => ({ ...previous, [active]: updated }));
      setDrafts((previous) => ({ ...previous, [active]: updated.content }));
      setSaved((previous) => ({ ...previous, [active]: updated.content }));
      onNotify?.(`已保存 ${META[active].file}`);
    } catch (value) {
      setError((value as Error).message || "保存失败");
    } finally {
      setSaving(false);
    }
  }, [active, drafts, files, saved, saving, onNotify]);

  useEffect(() => {
    if (!open || active !== "alignment" || !dreaming?.running) return;
    const timer = window.setInterval(() => {
      void api.getDreamingStatus().then(setDreaming).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, active, dreaming?.running]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (confirmDiscard) return;
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, confirmDiscard, requestClose, save]);

  if (!open) return null;

  const file = files[active];
  const meta = META[active];

  return (
    <>
      <div
        className="dialog-overlay"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) requestClose();
        }}
      >
        <div className="dialog memory-dialog" role="dialog" aria-modal="true" aria-label="长期记忆">
          <header className="dialog-head">
            <div className="dialog-icon">
              <Brain size={17} />
            </div>
            <button type="button" className="icon-btn" onClick={requestClose} aria-label="关闭">
              <X size={17} />
            </button>
          </header>

          <h2>长期记忆</h2>
          <p className="memory-intro">
            画像文件会按会话固定；相处指南每轮更新读取。保存后下一轮生效。
          </p>

          <div className="memory-tabs" role="tablist" aria-label="记忆文件">
            {KINDS.map((kind) => {
              const item = META[kind];
              return (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={active === kind}
                  className={`memory-tab ${active === kind ? "active" : ""}`}
                  onClick={() => setActive(kind)}
                >
                  <span>{item.label}</span>
                  <code>{item.file}</code>
                  {drafts[kind] !== saved[kind] && (
                    <span className="memory-tab-dot" aria-label="未保存" />
                  )}
                </button>
              );
            })}
          </div>

          {active === "alignment" && <div className="dreaming-controls">
            <span><Moon size={14} /> {dreaming?.lastSuccessAt ? `上次做梦 ${formatTime(dreaming.lastSuccessAt)}` : "尚未做梦"}{dreaming?.lastResult === "failed" ? " · 上次失败" : ""}</span>
            <button type="button" className="btn-secondary" disabled={!dreaming?.enabled || dreaming.running || saving}
              onClick={async () => { try { await api.runDreaming(); setDreaming(await api.getDreamingStatus()); } catch (value) { setError((value as Error).message); } }}>
              {dreaming?.running ? "做梦中…" : "立即做梦"}
            </button>
          </div>}
          <div className="memory-meta">
            <code className="memory-path" title={file?.path}>
              {file?.path ?? ""}
            </code>
            {file && <span>{formatBytes(file.bytes)}</span>}
            {file && <span>更新于 {formatTime(file.updatedAt)}</span>}
            <span className="memory-meta-actions">
              <button
                type="button"
                className="icon-btn"
                title="重新加载（丢弃未保存修改）"
                aria-label="重新加载"
                onClick={() => void load()}
                disabled={loading || anyDirty}
              >
                <RefreshCw size={14} className={loading ? "tool-spin" : ""} />
              </button>
            </span>
          </div>

          {error && <div className="settings-error">{error}</div>}

          {!file ? (
            <div className="memory-loading">
              <Loader2 size={14} className="tool-spin" />
              正在读取记忆…
            </div>
          ) : (
            <>
              <textarea
                className="memory-editor"
                maxLength={active === "alignment" ? 5000 : undefined}
                value={drafts[active]}
                onChange={(event) =>
                  setDrafts((previous) => ({ ...previous, [active]: event.target.value }))
                }
                aria-label={`${meta.label} ${meta.file}`}
                spellCheck={false}
              />
              <div className="memory-foot">
                <span className="memory-hint">{meta.hint}</span>
                {active === "alignment" && <span className="memory-count">{drafts[active].length} / 5,000</span>}
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() =>
                    setDrafts((previous) => ({ ...previous, [active]: saved[active] }))
                  }
                  disabled={!dirty || saving}
                >
                  撤销
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void save()}
                  disabled={!dirty || saving}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        title="放弃未保存的修改？"
        description="记忆文件还有改动没有保存，关闭后这些修改会丢失。"
        confirmLabel="放弃修改"
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
      />
    </>
  );
}
