import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const dir = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "../release/Yours-win32-x64"));
const executablePath = path.join(dir, "Yours.exe");
execFileSync(path.join(dir, "resources/app/bin/agent-browser.exe"), ["--version"], { windowsHide: true, stdio: "inherit" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "Yours 测试 "));
const provider = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write('data: {"id":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"Desktop reply"}}]}\n\n');
  res.end('data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

async function check(previous) {
  const desktop = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`] });
  try {
    assert.equal(await desktop.evaluate(({ app }) => app.getPath("userData")), profile);
    const page = await desktop.firstWindow({ timeout: 90_000 });
    await page.waitForSelector("#root > *");
    const url = new URL(page.url()).origin;
    assert.equal((await fetch(url + "/api/health")).status, 403);
    assert.ok(await page.evaluate(async () => (await (await fetch("/api/skills")).json()).count));
    if (previous) {
      assert.equal(url, previous.url);
      const last = await page.evaluate(async id => {
        const session = await (await fetch("/api/sessions/" + id)).json();
        return session.messages.at(-1)?.content;
      }, previous.id);
      assert.equal(last, "Desktop reply");
      return;
    }
    const id = await page.evaluate(async () => {
      const res = await fetch("/api/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      return (await res.json()).id;
    });
    assert.ok(id);
    const stream = await page.evaluate(async sessionId => {
      const res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, message: "Hello" }) });
      return res.text();
    }, id);
    assert.match(stream, /Desktop reply/);
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
    assert.equal(await page.evaluate(async () => (await fetch("/api/health")).status), 200);
    await desktop.evaluate(({ app }) => { app.emit("second-instance"); });
    assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
    return { url, id };
  } finally {
    await desktop.close();
  }
}

try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  fs.mkdirSync(path.join(profile, ".data"));
  fs.writeFileSync(path.join(profile, ".data/settings.json"), JSON.stringify({
    version: 1, provider: "custom", api: "openai-completions", allowNoKey: true,
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, model: "fixture", contextWindow: 128000,
  }));
  const session = await check();
  await check(session);
  console.log("Windows desktop smoke passed.");
} finally {
  provider.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
