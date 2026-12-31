import { useEffect, useRef, useState } from "react";
import { Check, MessageCircle, MoreHorizontal, Pencil, Square, Trash2 } from "lucide-react";
import { activeDelegate, delegateStatus } from "../delegates";
import * as api from "../api";
import type { BackgroundCronTask, BackgroundTask, BackgroundTaskPage } from "../types";

function scheduleText(task: BackgroundCronTask) {
  if (!task.repeat) return null;
  const cadence = { hourly: "每小时", daily: "每天", weekdays: "周一至周五", weekly: "每周", monthly: "每月" }[task.repeat];
  if (task.status === "cancelled") return cadence;
  const label = task.nextAttemptAt ? "重试" : task.status === "running" ? "本次" : "下次";
  const time = new Date(task.nextAttemptAt ?? task.at);
  return `${cadence} · ${label} ${time.toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}

function statusText(task: BackgroundTask) {
  if (task.kind === "delegate") return delegateStatus(task);
  if (task.kind === "hook") return task.status === "enabled" ? "运行中" : "已暂停";
  return ({ pending: "等待执行", running: "执行中", reported: "已完成", failed: "失败/待重试", cancelled: "已取消" } as const)[task.status];
}
export function BackgroundTasks({ data, error, onChange, onNotify, onDiscuss, onEditGoal, onCancel }: {
  onCancel: (id: string) => void;
  data: BackgroundTaskPage | null;
  error: boolean;
  onChange: () => void;
  onNotify: (message: string) => void;
  onDiscuss: (task: BackgroundTask) => void;
  onEditGoal: (task: BackgroundTask) => void;
}) {
  const [menu, setMenu] = useState<string | null>(null);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const visibleTasks = data?.tasks.filter(task => task.kind !== "delegate" || task.agent !== "browser");
  useEffect(() => {
    if (!menu) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuWrapRef.current?.contains(event.target)) setMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menu]);
  const beginRename = (task: BackgroundTask) => {
    setMenu(null);
    setRenaming(`${task.kind}:${task.id}`);
    setName(task.title ?? "");
  };
  const saveRename = async (task: BackgroundTask) => {
    const title = name.trim();
    if (!title) return onNotify("名称不能为空。");
    setBusy(task.id);
    try {
      if (task.kind === "cron") {
        await api.updateBackgroundTask(task.id, "cron", { title });
      } else {
        await api.updateBackgroundTask(task.id, "hook", { title });
      }
      setRenaming(null);
      onChange();
    } catch (error) { onNotify((error as Error).message); }
    finally { setBusy(null); }
  };
  const remove = async (task: BackgroundTask) => {
    setMenu(null);
    setBusy(task.id);
    try { await api.deleteBackgroundTask(task.id, task.kind); onChange(); }
    catch (error) { onNotify((error as Error).message); }
    finally { setBusy(null); }
  };

  return (
    <main className="chat activity-view tasks-view" aria-labelledby="tasks-title">
      <header className="topbar"><div className="topbar-left"><span className="topbar-title">后台任务</span></div></header>
      <div className="chat-scroll"><div className="activity-column">
        <h1 id="tasks-title" className="activity-heading">后台任务</h1>
        {error && <p className="activity-notice" role="status">暂时无法读取任务列表。 <button className="activity-action" type="button" onClick={onChange}>重试</button></p>}
        {!data && !error && <p className="activity-muted" role="status">正在读取任务…</p>}
        {visibleTasks?.length === 0 && <div className="activity-feed activity-empty"><h2>暂无后台任务</h2></div>}
        {visibleTasks && visibleTasks.length > 0 && <section className="task-list" aria-label="后台任务列表">
          {visibleTasks.map((task) => {
            const key = `${task.kind}:${task.id}`;
            const editing = renaming === key;
            const done = task.status === "reported" || task.status === "completed";
            return <article className="task-row" key={key}>
              <span className={`task-check ${done ? "task-check-done" : ""}`} aria-hidden="true">
                {done && <Check size={14} />}
              </span>
              <div className="task-row-content">
                {editing ? <form className="task-rename" onSubmit={(event) => { event.preventDefault(); void saveRename(task); }}>
                  <input autoFocus value={name} onChange={(event) => setName(event.target.value)} onBlur={() => setRenaming(null)} />
                </form> : <h2>{task.title || "未命名任务"}</h2>}
                {task.kind === "cron" && task.repeat && <div className="task-schedule">{scheduleText(task)}</div>}
                {task.kind === "delegate" && <div className="task-schedule">{task.agent}</div>}
              </div>
              <span className={`task-status task-status-${task.status}`}>{statusText(task)}</span>
              <div className="task-menu-wrap" ref={menu === key ? menuWrapRef : null}>
                <button type="button" className="task-menu-button" aria-label="任务操作" aria-expanded={menu === key} onClick={() => setMenu(menu === key ? null : key)}><MoreHorizontal size={19} /></button>
                {menu === key && <div className="task-menu" role="menu">
                  <button type="button" onClick={() => { setMenu(null); onDiscuss(task); }}><MessageCircle size={15} />{task.kind === "delegate" ? "回到对话" : "讨论"}</button>
                  {activeDelegate(task) && <button type="button" onClick={() => { setMenu(null); onCancel(task.id); }}><Square size={15} />停止任务</button>}
                  {task.kind !== "delegate" && <>
                    <button type="button" onClick={() => beginRename(task)}><Pencil size={15} />重命名</button>
                    <button type="button" onClick={() => { setMenu(null); onEditGoal(task); }}><Pencil size={15} />修改目标</button>
                  </>}
                  <button type="button" className="task-menu-danger" disabled={busy === task.id} onClick={() => void remove(task)}><Trash2 size={15} />删除</button>
                </div>}
              </div>
            </article>;
          })}
        </section>}
      </div></div>
    </main>
  );
}
