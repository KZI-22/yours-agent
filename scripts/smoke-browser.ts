/** Opt-in: exercise the installed CLI against a local fixture, never the user's profile. */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import sharp from "sharp";
import { YoursBrowser, browserCli } from "../server/browser.js";

const site = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Set-Cookie", "fixture=1; Max-Age=300; HttpOnly; SameSite=Strict");
  res.end(`<title>Browser fixture</title><h1>${req.headers.cookie === "fixture=1" ? "Returning" : "First visit"}</h1>
    <button onclick="this.textContent=this.textContent==='Demo'?'Clicked':'Again'">Demo</button>`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-browser-"));
const cli = browserCli(root);
const browser = new YoursBrowser(cli);
const turn = browser.createTurn();
const tool = turn.tools[0];
async function inspect(page = tool) {
  const result = await page.execute("test", { action: "snapshot" });
  return (result.content[0] as { text: string }).text;
}
try {
  assert.ok(tool, "Enable local tools to run this check.");
  await tool.execute("open", { action: "open", url });
  const first = await inspect();
  assert.match(first, /First visit/);
  const ref = first.match(/button "Demo" .*?ref=(e\d+)/)?.[1];
  assert.ok(ref, "Missing button ref");
  await tool.execute("click", { action: "click", ref: `@${ref}` });
  assert.match(await inspect(), /Clicked/);
  await tool.execute("new", { action: "new_tab", url });
  await tool.execute("close-tab", { action: "close_tab" });
  assert.match(await inspect(), /Clicked/);
  await assert.rejects(tool.execute("keep-last", { action: "close_tab" }), /only tab/);
  const previousRef = (await inspect()).match(/button "Clicked" .*?ref=(e\d+)/)?.[1];
  assert.ok(previousRef);
  const parallel = browser.createTurn();
  try {
    const other = parallel.tools[0];
    await other.execute("open", { action: "open", url: `${url}other` });
    await tool.execute("previous", { action: "click", ref: `@${previousRef}` });
    const [original, background] = await Promise.all([inspect(), inspect(other)]);
    assert.match(original, /Again/);
    assert.match(background, /Returning/);
    const otherRef = background.match(/button "Demo" .*?ref=(e\d+)/)?.[1];
    assert.ok(otherRef);
    await other.execute("click", { action: "click", ref: `@${otherRef}` });
    assert.match(await inspect(other), /Clicked/);
    assert.equal((await cli(["get", "url"])).url, url);
  } finally {
    await parallel.finish();
  }
  const viewer = Symbol();
  let stopped = false;
  browser.watch(viewer, () => { stopped = true; });
  const port = await browser.streamPort(viewer, true);
  assert.ok(port);
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  try {
    const frame = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing browser frame")), 5000);
      socket.on("error", reject);
      socket.once("open", () => browser.resize(viewer, 680, 750).catch(reject));
      socket.on("message", raw => {
        const message = JSON.parse(raw.toString());
        // Ignore the daemon's previous viewport until the panel resize lands.
        if (message.type !== "frame" || message.metadata.deviceWidth !== 680 || message.metadata.deviceHeight !== 750) return;
        clearTimeout(timer);
        resolve(Buffer.from(message.data, "base64"));
      });
    });
    const { width, height } = await sharp(frame).metadata();
    assert.deepEqual([width, height], [1360, 1500]);
    await tool.execute("quit", { action: "close" });
    assert.ok(stopped);
    assert.equal((await cli(["session", "info"])).active, false);
  } finally {
    socket.terminate();
  }
  turn.finish();
  const next = browser.createTurn();
  await next.tools[0].execute("reopen", { action: "open", url });
  const result = await next.tools[0].execute("verify", { action: "snapshot" });
  assert.match((result.content[0] as { text: string }).text, /Returning/);
  await next.finish();
  let saved: string | undefined;
  const worker = browser.createTurn({ progress: (_, id) => { saved = id; } });
  await inspect(worker.tools[0]);
  await worker.finish();
  assert.ok(saved);
  await cli(["tab", "new", `${url}other`]);
  const resume = browser.createTurn({ targetId: saved, progress: (_, id) => assert.equal(id, saved) });
  const resumedRef = (await inspect(resume.tools[0])).match(/button "Demo" .*?ref=(e\d+)/)?.[1];
  assert.ok(resumedRef);
  await resume.tools[0].execute("click", { action: "click", ref: `@${resumedRef}` });
  assert.match(await inspect(resume.tools[0]), /Clicked/);
  assert.equal((await cli(["get", "url"])).url, url);
  await resume.finish();
  console.log("Browser click, parallel tabs, 2x frame, shutdown, persistent cookie and task resumption passed.");
} finally {
  turn.finish();
  site.close();
  await cli(["close"]).catch(() => {});
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
