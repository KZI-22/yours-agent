import type { Server } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { browser, type YoursBrowser } from "./browser.js";

export function browserOrigin(host?: string, origin?: string) {
  if (!host || !origin || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

/** Bridge the viewport only. Do not proxy the daemon's dashboard, commands, or console. */
export function attachBrowserStream(server: Server, instance: YoursBrowser = browser, desktopKey?: string) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  server.on("upgrade", (req, socket, head) => {
    const previewOnly = req.url === "/api/browser/stream?preview=1";
    if ((desktopKey && req.headers["x-yours-desktop"] !== desktopKey) ||
        (!previewOnly && req.url !== "/api/browser/stream") || !browserOrigin(req.headers.host, req.headers.origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(req, socket, head, client => connect(instance, client, previewOnly));
  });
}

function connect(instance: YoursBrowser, client: WebSocket, previewOnly: boolean) {
  const id = Symbol();
  let upstream: WebSocket | undefined;
  const connected = () => client.readyState === WebSocket.OPEN;
  const send = (message: object) => { if (connected()) client.send(JSON.stringify(message)); };
  const stopped = () => {
    send({ type: "stopped" });
    client.close(1000, "stopped");
  };
  const unwatch = instance.watch(id, stopped);
  const report = (error: unknown) => send({ type: "error", message: error instanceof Error ? error.message : "Browser unavailable." });
  // A disconnected laptop should never hold the operator lock indefinitely.
  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive) return client.terminate();
    alive = false;
    if (connected()) client.ping();
  }, 20_000);
  client.on("pong", () => { alive = true; });
  client.on("error", () => client.terminate());
  client.on("close", () => {
    clearInterval(heartbeat);
    unwatch();
    upstream?.terminate();
  });
  client.on("message", async raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (upstream?.readyState !== WebSocket.OPEN) return;
      switch (message.type) {
        case "resize": await instance.resize(id, message.width, message.height); break;
        case "close": await instance.closeFromPanel(id); break;
        case "take":
          await instance.take(id, connected);
          send({ type: "control", active: instance.controls(id) });
          break;
        case "release":
          instance.release(id);
          send({ type: "control", active: false });
          break;
        case "navigate": await instance.navigate(id, message); break;
        case "input_mouse": case "input_keyboard":
          if (instance.controls(id)) upstream.send(JSON.stringify(message));
          break;
      }
    } catch (error) { report(error); }
  });
  void instance.streamPort(id, previewOnly).then(port => {
    if (!connected()) return;
    if (!port) return stopped();
    upstream = new WebSocket(`ws://127.0.0.1:${port}/?maxFps=12`, { handshakeTimeout: 5000 });
    // The daemon drops the stream before the CLI reports successful shutdown.
    const disconnected = async () => {
      if (instance.closing) await instance.afterShutdown();
      if (connected()) client.close();
    };
    upstream.on("error", disconnected);
    upstream.on("close", disconnected);
    upstream.on("message", raw => {
      if (!connected()) return;
      const text = raw.toString();
      let message;
      try { message = JSON.parse(text); } catch { return; }
      if (!message || instance.closing || (message.type === "frame" && client.bufferedAmount > 1024 * 1024)) return;
      if (["frame", "tabs", "url", "status"].includes(message.type)) client.send(text);
    });
  }).catch(error => { report(error); client.close(); });
}
