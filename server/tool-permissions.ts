import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DATA_DIR } from "./env.js";

export type AccessMode = "safe" | "standard" | "full";
export function isAccessMode(value: unknown): value is AccessMode {
  return value === "safe" || value === "standard" || value === "full";
}

// Server-only metadata, never part of the provider's tool schema.
type Rule = "local" | "ask" | "allow";
export type ToolPolicy = {
  permission: Rule | ((args: Record<string, unknown>) => Rule);
  // Include mutable resources (e.g. a saved script) in the approval and recheck before dispatch.
  approvalContext?: (args: Record<string, unknown>) => unknown;
};
type Source = { kind: "chat" | "browser" | "cron" | "feed"; sessionId?: string; title?: string };
type Request = Source & { id: string; callId: string; tool: string; args: Record<string, unknown>; context?: unknown };
type Turn = { approvedAt?: number };
type Pending = { request: Request; turn: Turn; settle: (reason?: string) => void };

export class ToolPermissions {
  private current: AccessMode;
  private modeVersion = 0;
  private pending = new Map<string, Pending>();
  private listeners = new Set<() => void>();

  constructor(private file: string, private timeoutMs = 5 * 60_000) {
    try {
      const mode = JSON.parse(fs.readFileSync(file, "utf8"))?.mode;
      this.current = isAccessMode(mode) ? mode : "safe";
    } catch (error) {
      this.current = (error as NodeJS.ErrnoException).code === "ENOENT" ? "standard" : "safe";
    }
  }

  get mode() { return this.current; }
  get requests() { return Array.from(this.pending.values(), p => p.request); }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private publish() { for (const listener of this.listeners) listener(); }

  setMode(mode: AccessMode) {
    if (mode === this.current) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ mode }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.file);
    this.current = mode;
    this.modeVersion++;
    // Never turn an outstanding question into an implicit yes.
    for (const entry of this.pending.values()) entry.settle("Access mode changed. The call was cancelled.");
    this.publish();
  }

  decide(id: string, allow: boolean, wholeTurn = false) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    if (allow && wholeTurn) {
      entry.turn.approvedAt = this.modeVersion;
      for (const item of this.pending.values()) {
        if (item.turn === entry.turn) item.settle();
      }
    } else {
      entry.settle(allow ? undefined : "The user declined this action. Do not retry or work around it.");
    }
    return true;
  }

  private ask(request: Request, turn: Turn, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const settle = (reason?: string) => {
        if (!this.pending.delete(request.id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (reason) reject(new Error(reason)); else resolve();
        this.publish();
      };
      const abort = () => settle("Tool approval cancelled.");
      const timer = setTimeout(() => settle("Tool approval expired. Do not retry without a user request."), this.timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(request.id, { request, turn, settle });
      this.publish();
    });
  }

  guard(tools: (AgentTool<any> & Partial<ToolPolicy>)[], source: Source): AgentTool<any>[] {
    // Each agent run gets a fresh tool set. Never key approvals by session or provider IDs.
    const turn: Turn = {};
    return tools.map(tool => {
      const rule = tool.permission;
      if (!rule) return tool;
      return {
        ...tool,
        execute: async (call, args, signal, update) => {
          signal?.throwIfAborted();
          const policy = typeof rule === "function" ? rule(args) : rule;
          if (this.mode === "safe" && policy !== "allow") {
            throw new Error("Safe mode blocks this tool. Do not attempt a workaround.");
          }
          if (this.mode === "standard" && policy === "ask" && turn.approvedAt !== this.modeVersion) {
            if (source.kind === "feed") throw new Error("This tool requires user approval and is unavailable for automatic feed research.");
            const version = this.modeVersion;
            const context = tool.approvalContext?.(args);
            await this.ask({ ...source, id: randomUUID(), callId: call, tool: tool.name, args, context }, turn, signal);
            signal?.throwIfAborted();
            if (version !== this.modeVersion || JSON.stringify(context) !== JSON.stringify(tool.approvalContext?.(args))) {
              throw new Error("The approved action changed. Execution cancelled.");
            }
          }
          return tool.execute(call, args, signal, update);
        },
      };
    });
  }
}

export const toolPermissions = new ToolPermissions(path.join(DATA_DIR, "permissions.json"));
