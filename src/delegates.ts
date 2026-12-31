import type { BackgroundTask, DelegatedTask } from "./types";

export function activeDelegate(task: BackgroundTask): task is DelegatedTask {
  return task.kind === "delegate" && !["completed", "failed", "cancelled"].includes(task.status);
}

const actions: Record<string, string> = {
  open: "打开网页", new_tab: "打开新标签页", snapshot: "读取网页", click: "点击元素", fill: "填写表单",
  scroll: "滚动页面", tabs: "查看标签页", tab: "切换标签页", reload: "刷新网页", press: "按键输入",
};
export function delegateStatus(task: DelegatedTask) {
  if (task.status === "queued" && task.blockedBy === "user_control") return "等待交还控制权";
  return { queued: "排队中", running: actions[task.activity ?? ""] ?? "执行中", waiting_input: "等待回复",
    waiting_takeover: "等待接管或交还", waiting_confirm: "等待确认", completed: "已完成", failed: "失败", cancelled: "已取消" }[task.status];
}
