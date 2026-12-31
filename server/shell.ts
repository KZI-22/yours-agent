import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function gitBash() {
  // System32/bash.exe is the WSL launcher and cannot run these local scripts reliably.
  const roots = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Git"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git")];
  for (const dir of (process.env.PATH ?? "").split(";")) {
    if (path.isAbsolute(dir) && /^(cmd|bin)$/i.test(path.basename(dir)) && fs.existsSync(path.join(dir, "git.exe"))) {
      roots.push(path.dirname(dir));
    }
  }
  for (const root of roots) {
    if (!root) continue;
    const file = path.join(root, "bin", "bash.exe");
    if (fs.existsSync(file)) return file;
  }
}

export const bashPath = process.platform === "win32" ? gitBash() : "/bin/bash";

export function killShellTree(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      const taskkill = path.join(process.env.SystemRoot!, "System32", "taskkill.exe");
      execFileSync(taskkill, ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: 2500 });
    } catch { child.kill("SIGKILL"); }
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
}
