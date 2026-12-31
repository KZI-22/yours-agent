import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import WebSocket from "ws";
import { DATA_DIR, LOCAL_TOOLS_ENABLED } from "./env.js";
import { truncateExtractText, wrapUntrusted } from "./tool-harness.js";
import type { ToolPolicy } from "./tool-permissions.js";

const run = promisify(execFile);
const config = fileURLToPath(new URL("./browser-config.json", import.meta.url));
const installHint = "Install agent-browser 0.45.0 and run agent-browser install. Yours will not use desktop Chrome.";

// Never let CLI auto-discovery fall back to a system browser or a user's config.
function testingChrome() {
  const root = path.join(os.homedir(), ".agent-browser", "browsers");
  const executable = process.platform === "darwin"
    ? "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    : process.platform === "win32" ? "chrome.exe" : "chrome";
  const builds = fs.existsSync(root) ? fs.readdirSync(root).filter(name => /^chrome-[\d.]+$/.test(name)) : [];
  for (const build of builds.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
    const candidate = path.join(root, build, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(installHint);
}

type BrowserData = { active?: boolean; closed?: boolean; port?: number; connected?: boolean; url?: string; snapshot?: string; cdpUrl?: string;
  tabs?: { tabId: string; targetId: string; active: boolean; title: string; url: string }[] };
type Command = (args: string[], signal?: AbortSignal) => Promise<BrowserData>;
type BackgroundTab = { targetId: string; command: Command; detach: () => Promise<void> };
type BrowserController = Command & { attach?: (reserved: Set<string>) => Promise<BackgroundTab> };
type Slot = BackgroundTab & { running?: Promise<BrowserData>; retired?: boolean };
const maxBackgroundTabs = 3;

// Restore the screencast after a new attachment without invoking `tab`, which clears element refs.
function activatePreview(cdpUrl: string, targetId: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(cdpUrl, { handshakeTimeout: 3000 });
    const timer = setTimeout(() => socket.terminate(), 5000);
    const fail = () => reject(new Error("Could not restore the Yours browser preview."));
    socket.on("error", fail);
    socket.once("close", () => { clearTimeout(timer); fail(); });
    socket.once("open", () => socket.send(JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId } })));
    socket.on("message", raw => {
      try {
        const reply = JSON.parse(raw.toString());
        if (reply.id !== 1) return;
        if (reply.result) resolve(); else fail();
      } catch { fail(); }
      socket.close();
    });
  });
}

export function browserCli(directory: string): BrowserController {
  const root = path.resolve(directory);
  const session = "yours-" + createHash("sha256").update(root).digest("hex").slice(0, 16);
  const invoke = async (args: string[], signal?: AbortSignal, worker?: string): Promise<BrowserData> => {
    const downloads = path.join(root, "downloads");
    fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const localBin = path.join(os.homedir(), ".local", "bin");
    const flags = ["--config", config, "--session", worker ?? session, "--json"];
    if (!worker) flags.push("--executable-path", testingChrome(), "--profile", path.join(root, "profile"),
      "--no-auto-connect", "--headed", "false");
    let output: string;
    try {
      const executable = process.argv.includes("--yours-desktop")
        ? path.join(import.meta.dirname, "../bin", process.platform === "win32" ? "agent-browser.exe" : "agent-browser")
        : "agent-browser";
      const result = await run(executable, [...flags, ...args], {
        cwd: root, signal, timeout: 35_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        // In particular, do not inherit CDP, auto-connect, provider, extension or restore settings.
        env: { HOME: os.homedir(), PATH: [localBin, process.env.PATH].join(path.delimiter),
          ...(process.platform === "win32" && { USERPROFILE: os.homedir(), APPDATA: process.env.APPDATA,
            LOCALAPPDATA: process.env.LOCALAPPDATA, TEMP: os.tmpdir(), TMP: os.tmpdir() }),
          LANG: process.env.LANG, TMPDIR: process.env.TMPDIR, AGENT_BROWSER_DOWNLOAD_PATH: downloads,
          AGENT_BROWSER_STREAM_QUALITY: "94", AGENT_BROWSER_STREAM_MAX_WIDTH: "3840",
          AGENT_BROWSER_STREAM_MAX_HEIGHT: "2400" },
      });
      output = result.stdout;
    } catch (error) {
      signal?.throwIfAborted();
      // execFile's error includes the entire command (possibly form text).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(installHint);
      throw new Error("Browser command failed. Check the page in Yours, then take a fresh snapshot.");
    }
    let result;
    try { result = JSON.parse(output); } catch { throw new Error("Invalid agent-browser response."); }
    if (!result?.success || !result.data) throw new Error("Browser action failed. Check the page and snapshot again.");
    return result.data;
  };
  const command: BrowserController = async (args, signal) => {
    // A changed launch flag relaunches a live session and loses open pages.
    // Only supply it on cold start; the daemon retains it between commands.
    if (args[0] === "close" || args[0] === "session") return invoke(args, signal);
    const { active } = await invoke(["session", "info"], signal);
    if (args[0] === "tab" && args[1] === "close") {
      if (!active) throw new Error("The browser is already closed.");
      if (((await invoke(["tab", "list"], signal)).tabs?.length ?? 0) < 2)
        throw new Error("Cannot close the only tab. Quit the browser only if the user requested it.");
    }
    return invoke(active ? args : ["--args", "--force-device-scale-factor=2", ...args], signal);
  };
  command.attach = async reserved => {
    // Only attach to the browser launched by this instance. Never accept an endpoint from a tool call.
    const { cdpUrl } = await invoke(["get", "cdp-url"]);
    if (!cdpUrl || !/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\da-f-]+$/i.test(cdpUrl))
      throw new Error("Yours browser unavailable for parallel browsing.");
    const existing = (await invoke(["tab", "list"])).tabs;
    const active = existing?.find(tab => tab.active);
    if (!existing || !active?.targetId) throw new Error("Cannot identify the foreground tab.");
    const worker = `${session}-${randomUUID()}`;
    const runPinned: Command = (args, signal) => invoke(["--cdp", cdpUrl, "--pin-tab", ...args], signal, worker);
    // Closing an attached session disconnects that client only. The owning daemon retains the page.
    const detach = async () => { await invoke(["close"], undefined, worker); };
    try {
      const current = async () => (await runPinned(["tab", "list"])).tabs?.find(tab => tab.active);
      const tab = await current();
      if (!tab?.targetId || tab.url !== "about:blank" || reserved.has(tab.targetId) || existing.some(t => t.targetId === tab.targetId))
        throw new Error("Could not reserve an independent browser tab.");
      const targetId = tab.targetId;
      await activatePreview(cdpUrl, active.targetId);
      return { targetId, detach, command: async (args, signal) => {
        if ((await current())?.targetId !== targetId) throw new Error("Background tab lost. Stop browsing.");
        signal?.throwIfAborted();
        return runPinned(args, signal);
      } };
    } catch (error) {
      await detach().catch(() => {});
      throw error;
    }
  };
  return command;
}

const parameters = obj({
  action: oneOf(["open", "snapshot", "click", "fill", "press", "scroll", "back", "forward", "reload", "tabs", "tab", "new_tab", "close_tab", "close"]),
  url: opt(str({ description: "Absolute HTTP(S) address for open or new_tab." })),
  ref: opt(str({ description: "Element ref such as @e1 for click/fill, or tab id such as t2 for tab/close_tab." })),
  value: opt(str({ description: "Non-sensitive text for fill, a key for press, or up/down for scroll." })),
});

export type BrowserAction = { action: string; url?: string; ref?: string; value?: string };
export function browserArgs({ action, url, ref, value }: BrowserAction): string[] {
  switch (action) {
    case "open": case "new_tab": {
      const target = typeof url === "string" && url.length <= 8192 ? URL.parse(url) : null;
      if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password)
        throw new Error("Enter an HTTP(S) URL without credentials.");
      return action === "open" ? ["open", target.href] : ["tab", "new", target.href];
    }
    case "close": return ["close"];
    case "close_tab":
      if (ref === undefined) return ["tab", "close"];
      if (typeof ref === "string" && /^t\d+$/.test(ref)) return ["tab", "close", ref];
      break;
    case "snapshot": return ["snapshot", "-c"];
    case "click": case "fill":
      if (typeof ref !== "string" || !/^@e\d+$/.test(ref)) break;
      if (action === "click") return [action, ref];
      if (typeof value === "string" && value.length <= 4000 && !/^-|\0/.test(value)) return [action, ref, value];
      break;
    case "press":
      if (typeof value === "string" && /^(Enter|Tab|Escape|Backspace|Space|Arrow(Up|Down|Left|Right))$/.test(value)) return [action, value];
      break;
    case "scroll": if (value === "up" || value === "down") return [action, value, "500"]; break;
    case "back": case "forward": case "reload": return [action];
    case "tabs": return ["tab", "list"];
    case "tab": if (typeof ref === "string" && /^t\d+$/.test(ref)) return ["tab", ref]; break;
  }
  throw new Error("Invalid browser action or arguments. Use a fresh snapshot for element refs.");
}

// Only the foreground session drives the preview. Overlapping turns get their
// own pinned daemon and ref table, but share the same Chrome profile.
export class YoursBrowser {
  private pending = Promise.resolve();
  private operator?: symbol;
  private foreground?: symbol;
  private background = new Map<symbol, Slot>();
  private generation = 0;
  private interrupted = new AbortController();
  onAvailable?: () => void;
  get blockedBy(): "user_control" | "busy" | undefined {
    if (this.stopping) return "busy";
    if (this.operator) return "user_control";
    return this.foreground ? "busy" : undefined;
  }
  private viewers = new Map<symbol, () => void>();
  private stopping = false;
  constructor(private command: BrowserController) {}

  private serial<T>(fn: () => Promise<T>) {
    const next = this.pending.then(fn);
    this.pending = next.then(() => {}, () => {});
    return next;
  }

  streamPort(viewer: symbol, previewOnly = false) {
    return this.serial(async () => {
      if (!this.viewers.has(viewer)) throw new Error("The browser panel was closed.");
      // An automatic preview may arrive after the agent has already quit.
      if (previewOnly) {
        if (!(await this.command(["session", "info"])).active) return;
      } else {
        await this.command(["get", "url"]); // manual open may start an idle browser
      }
      const { port, connected } = await this.command(["stream", "status"]);
      if (!connected || !port || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Browser stream unavailable.");
      return port;
    });
  }

  watch(id: symbol, onStopped: () => void) {
    this.viewers.set(id, onStopped);
    return () => {
      this.viewers.delete(id);
      this.release(id);
    };
  }

  // A single shared page must not oscillate between different viewers' sizes.
  resize(id: symbol, width: number, height: number) {
    return this.serial(async () => {
      if (!this.viewers.has(id) || id !== (this.operator ?? this.viewers.keys().next().value)) return;
      if (!Number.isFinite(width) || !Number.isFinite(height)) return;
      const w = Math.round(Math.min(1920, Math.max(320, width)));
      const h = Math.round(Math.min(1200, Math.max(240, height)));
      await this.command(["set", "viewport", String(w), String(h), "2"]);
    });
  }

  get closing() { return this.stopping; }
  afterShutdown() { return this.pending; }

  // Disconnecting an attached client can bring its tab to the front. Defer
  // that handoff until the foreground turn no longer relies on its refs.
  private async detachTabs(all = false) {
    if (this.foreground && !all) return;
    for (const [id, tab] of this.background) {
      if (!all && !tab.retired) continue;
      await tab.running?.catch(() => {});
      await tab.detach();
      this.background.delete(id);
    }
  }

  private async stop() {
    this.stopping = true;
    try {
      await this.detachTabs(true);
      const result = await this.command(["close"]);
      if (!result.closed) throw new Error("Browser shutdown was not confirmed.");
      this.generation++;
      this.operator = undefined;
      this.foreground = undefined;
      for (const onStopped of this.viewers.values()) onStopped();
      this.viewers.clear();
    } finally {
      this.stopping = false;
    }
  }

  closeFromPanel(id: symbol) {
    return this.serial(async () => {
      if (!this.viewers.has(id)) return;
      if (this.operator && !this.controls(id)) throw new Error("Another panel has control.");
      await this.stop();
      this.interruptTurns();
    });
  }

  controls(id: symbol) { return this.operator === id; }
  private interruptTurns() {
    this.interrupted.abort();
    this.interrupted = new AbortController();
  }
  take(id: symbol, connected: () => boolean) {
    return this.serial(async () => {
      if (!connected()) return;
      if (this.operator && this.operator !== id) throw new Error("Another panel has control.");
      await Promise.allSettled(Array.from(this.background.values(), tab => tab.running));
      if (!connected()) return;
      this.generation++;
      this.foreground = undefined;
      await this.detachTabs(true);
      this.interruptTurns();
      if (connected()) this.operator = id;
    });
  }
  release(id: symbol) {
    if (this.controls(id)) { this.operator = undefined; this.onAvailable?.(); }
  }
  navigate(id: symbol, input: BrowserAction) {
    return this.serial(async () => {
      if (!this.controls(id) || !["open", "back", "forward", "reload", "tab", "new_tab", "close_tab"].includes(input.action))
        throw new Error("Take control before navigating.");
      if (input.action === "new_tab" && input.url === undefined) {
        await this.command(["tab", "new"]);
        return;
      }
      await this.command(browserArgs(input));
    });
  }

  private async dispatch(id: symbol, input: BrowserAction, signal?: AbortSignal) {
    let args = browserArgs(input);
    let tab = this.background.get(id);
    if (!tab && this.foreground && this.foreground !== id) {
      if (!this.command.attach || (input.action !== "open" && input.action !== "new_tab"))
        throw new Error("Another task is browsing. Start with open for an independent tab.");
      if (this.background.size >= maxBackgroundTabs) throw new Error("All background browser slots are busy. Try later.");
      tab = await this.command.attach(new Set(Array.from(this.background.values(), t => t.targetId)));
      this.background.set(id, tab);
      // Attachment already created a blank tab for this turn.
      if (input.action === "new_tab") args = browserArgs({ action: "open", url: input.url });
    }
    if (tab) {
      if (args[0] === "tab" || args[0] === "close") throw new Error("Background tasks cannot manage tabs. Use open to navigate.");
      if (tab.running) throw new Error("Wait for the preceding browser action to finish.");
      signal?.throwIfAborted();
      // Box the promise to release the controller queue while this tab is busy.
      const slot = tab;
      slot.running = slot.command(args, signal).finally(() => { slot.running = undefined; });
      return { result: slot.running };
    }
    if (input.action === "close") {
      if (Array.from(this.background.values()).some(t => !t.retired))
        throw new Error("Another task is browsing. Stop and try later.");
      await this.stop();
      return { result: { closed: true } };
    }
    this.foreground = id;
    return { result: await this.command(args, signal) };
  }

  createTurn(worker?: { targetId?: string; progress: (action: string, targetId?: string) => void }) {
    const id = Symbol();
    const generation = this.generation;
    let finished = false;
    let closed = false;
    let needsRestore = worker?.targetId;
    let needsSnapshot = true;
    let missingPage = false;
    const tool: AgentTool<typeof parameters> & ToolPolicy = {
      permission: ({ action }) => ["click", "fill", "press", "close", "close_tab"].includes(String(action)) ? "ask" : "local",
      name: "browser", label: "Yours Browser", parameters, executionMode: "sequential",
      description: "Operate the built-in persistent headless browser in Yours. Use this tool exclusively for interactive browsing, never shell commands or desktop browsers. Open a URL, snapshot for refs, click/fill, then snapshot again. When another task is browsing, start with open or new_tab for an independent background tab; use open for further navigation and do not manage tabs. For login or verification ask the user to take control in Yours; never request or type credentials. Only on explicit request, use close_tab for one of multiple tabs or close to shut down the entire Yours browser, retaining the profile. Do not snapshot after close. Stop when a user takes control.",
      execute: async (_call, input, signal) => {
        const dispatch = await this.serial(async () => {
          signal?.throwIfAborted();
          if (closed) throw new Error("Browser already closed. Do not reopen it in this turn.");
          if (finished || this.operator || this.generation !== generation)
            throw new Error("User took control. Stop browsing until the user asks you to continue in a new turn.");
          if (worker) {
            if (this.foreground && this.foreground !== id) throw new Error("The foreground browser is busy.");
            this.foreground = id;
            if (needsRestore) {
              const original = (await this.command(["tab", "list"], signal)).tabs?.find(tab => tab.targetId === needsRestore);
              if (original && !original.active) await this.command(["tab", original.tabId], signal);
              needsRestore = undefined;
              missingPage = !original;
            }
            if (missingPage && !["open", "new_tab", "tabs", "tab"].includes(input.action))
              throw new Error("The previous page is gone. Reopen the intended URL or ask for help. Do not repeat a submission.");
            if (needsSnapshot && ["click", "fill", "press"].includes(input.action)) throw new Error("Take a fresh snapshot first.");
          }
          const result = await this.dispatch(id, input, signal);
          if (worker && input.action !== "close") {
            const tabs = (await this.command(["tab", "list"], signal)).tabs;
            const targetId = tabs?.find(tab => tab.active)?.targetId;
            if (input.action !== "tabs") {
              missingPage = false;
              needsSnapshot = input.action !== "snapshot";
            }
            worker.progress(input.action, missingPage ? undefined : targetId);
          }
          return result;
        });
        const data: BrowserData = await dispatch.result;
        if (input.action === "close") {
          closed = true;
          return { content: [{ type: "text" as const, text: "Yours browser closed. The profile was retained." }], details: {} };
        }
        if (input.action === "close_tab")
          return { content: [{ type: "text" as const, text: "Tab closed." }], details: {} };
        const body = data.snapshot ?? data.tabs?.map(tab => `${tab.active ? "*" : ""}${tab.tabId} ${tab.title}`).join("\n")
          ?? "Action completed. Take a snapshot to verify the current page.";
        const { text, truncated } = truncateExtractText(body);
        return { content: [{ type: "text" as const, text: wrapUntrusted("browser", text) }], details: { truncated } };
      },
    };
    return {
      interrupted: this.interrupted.signal,
      tools: LOCAL_TOOLS_ENABLED ? [tool] : [],
      finish: () => {
        finished = true;
        return this.serial(async () => {
          if (this.foreground === id) this.foreground = undefined;
          const slot = this.background.get(id);
          if (slot) slot.retired = true;
          await this.detachTabs();
          this.onAvailable?.();
        }).catch(() => { /* Retry failed detach on the next handoff; idle daemons also expire. */ });
      },
    };
  }
}

export const browser = new YoursBrowser(browserCli(path.join(DATA_DIR, "browser")));
