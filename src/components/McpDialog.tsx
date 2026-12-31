import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Loader2, Plug, RefreshCw, X } from "lucide-react";
import * as api from "../api";
import type { McpServerState, McpStatus } from "../types";

const STATE_LABEL: Record<McpServerState, string> = {
  ready: "已连接",
  connecting: "连接中",
  error: "失败",
  disabled: "已禁用",
  idle: "未连接",
};

function StateIcon({ state }: { state: McpServerState }) {
  if (state === "ready") return <Check size={13} className="tool-ok-icon" />;
  if (state === "connecting" || state === "idle") {
    return <Loader2 size={13} className="tool-spin" />;
  }
  if (state === "disabled") return <Plug size={13} />;
  return <AlertTriangle size={13} className="tool-error-icon" />;
}

export function McpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setStatus(await api.getMcpStatus());
    } catch (value) {
      setError((value as Error).message || "无法读取 MCP 状态");
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setBusy(true);
    void load().finally(() => setBusy(false));
  }, [open, load]);

  const reload = async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.reloadMcp());
    } catch (value) {
      setError((value as Error).message || "重新加载 MCP 配置失败");
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="dialog-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog mcp-dialog" role="dialog" aria-modal="true" aria-label="MCP 服务">
        <header className="dialog-head">
          <div className="dialog-icon">
            <Plug size={17} />
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={17} />
          </button>
        </header>
        <h2>MCP 服务</h2>

        <div className="mcp-toolbar">
          <span className="mcp-count">{status ? `${status.toolCount} 个工具` : ""}</span>
          <button type="button" className="mcp-reload" onClick={() => void reload()} disabled={busy}>
            <RefreshCw size={13} className={busy ? "tool-spin" : ""} />
            重新连接
          </button>
        </div>

        {error && <div className="settings-error">{error}</div>}
        {status?.error && <div className="settings-error">{status.error}</div>}
        {status && !status.enabled && <div className="settings-error">MCP 已关闭。</div>}

        <div className="mcp-servers">
          {status?.servers.map((server) => (
            <section key={server.name} className={`mcp-server is-${server.state}`}>
              <div className="mcp-server-head">
                <span className="mcp-server-name">{server.name}</span>
                <span className="mcp-server-meta">{server.toolCount} 个工具</span>
                <span className={`mcp-state is-${server.state}`}>
                  <StateIcon state={server.state} />
                  {STATE_LABEL[server.state]}
                </span>
              </div>
              {server.description && <div className="mcp-server-desc">{server.description}</div>}
              {server.error && <div className="mcp-server-error">{server.error}</div>}
            </section>
          ))}
          {status && status.configured && status.servers.length === 0 && (
            <div className="settings-empty">还没有连接任何 MCP 服务。</div>
          )}
        </div>

        {status && !status.configured && (
          <div className="mcp-empty">
            <p>还没有连接任何 MCP 服务。</p>
            <p className="mcp-hint">
              在 <code>{status.configPath}</code> 中配置后会自动连接。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
