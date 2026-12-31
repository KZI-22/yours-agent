import { useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, Loader2, RefreshCw, Search, X } from "lucide-react";
import * as api from "../api";
import type { SkillsResponse } from "../types";

/** Read-only list of the skills currently available to the agent. */
export function SkillsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [data, setData] = useState<SkillsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api.getSkills());
    } catch (value) {
      setError((value as Error).message || "无法读取技能列表");
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setBusy(true);
    setQuery("");
    void load().finally(() => setBusy(false));
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const reload = async () => {
    setBusy(true);
    await load();
    setBusy(false);
  };

  const skills = useMemo(() => {
    const list = data?.skills ?? [];
    const keyword = query.trim().toLowerCase();
    if (!keyword) return list;
    return list.filter(
      (skill) =>
        skill.name.toLowerCase().includes(keyword) ||
        skill.description.toLowerCase().includes(keyword),
    );
  }, [data, query]);

  if (!open) return null;

  return (
    <div
      className="dialog-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog skills-dialog" role="dialog" aria-modal="true" aria-label="技能">
        <header className="dialog-head">
          <div className="dialog-icon">
            <BookOpen size={17} />
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={17} />
          </button>
        </header>

        <h2>技能</h2>

        <div className="skills-toolbar">
          <span className="skills-count">{data ? `${data.count} 个技能` : ""}</span>
          <button type="button" className="skills-reload" onClick={() => void reload()} disabled={busy}>
            <RefreshCw size={13} className={busy ? "tool-spin" : ""} />
            刷新
          </button>
        </div>

        {error && <div className="settings-error">{error}</div>}
        {data && !data.enabled && <div className="settings-warning">技能已关闭。</div>}
        {data && data.errors.length > 0 && (
          <div className="skills-errors">
            {data.errors.map((item, index) => (
              <div key={`${index}-${item}`} className="settings-error">
                {item}
              </div>
            ))}
          </div>
        )}

        {data && data.skills.length > 0 && (
          <label className="skills-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索技能"
              spellCheck={false}
            />
            {query && (
              <button
                type="button"
                className="search-clear"
                onClick={() => setQuery("")}
                aria-label="清除搜索"
              >
                <X size={13} />
              </button>
            )}
          </label>
        )}

        <div className="skills-list">
          {!data && !error && (
            <div className="skills-loading">
              <Loader2 size={14} className="tool-spin" />
              正在读取技能…
            </div>
          )}

          {data && data.skills.length === 0 && (
            <div className="skills-empty">
              <div className="skills-empty-mark">
                <BookOpen size={20} />
              </div>
              <p className="skills-empty-title">还没有可用技能</p>
              <p className="skills-empty-desc">
                把技能文件夹放进 <code>{data.directory}</code> 后即可使用。
              </p>
            </div>
          )}

          {skills.map((skill) => (
            <div key={skill.name} className="skill">
              <div className="skill-head">
                <span className="skill-icon">
                  <BookOpen size={14} />
                </span>
                <span className="skill-main">
                  <span className="skill-name">{skill.name}</span>
                  <span className="skill-desc">{skill.description || "未提供描述"}</span>
                </span>
              </div>
            </div>
          ))}

          {data && data.skills.length > 0 && skills.length === 0 && (
            <div className="skills-no-match">没有匹配「{query}」的技能</div>
          )}
        </div>
      </div>
    </div>
  );
}
