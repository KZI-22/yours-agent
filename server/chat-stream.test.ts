import assert from "node:assert/strict";
import type { AttachmentRef } from "./attachments.js";
import type { SettingsView } from "./agent.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("HTTP SSE preserves thinking on success, stop, error and regenerate without duplicating history", async (t) => {
  const root = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "yours-thinking-http-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const requests: Record<string, unknown>[] = [];
  const auth: (string | undefined)[] = [];
  let idleReply: "valid" | "invalid" | "hold" = "valid";
  const mock = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as Record<string, unknown>;
    requests.push(parsed);
    auth.push(req.headers.authorization);
    const content = (parsed.messages as { role: string; content: unknown }[]).filter((message) => message.role === "user").at(-1)?.content;
    const query = Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null = null, promptTokens?: number) => `data: ${JSON.stringify({
      id: "test", choices: [{ index: 0, delta, finish_reason }],
      ...(promptTokens === undefined ? {} : { usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } }),
    })}\n\n`;
    if (typeof query === "string" && query.startsWith("This is an internal Yours maintenance request")) {
      if (idleReply === "hold") return; // The client must be able to cancel this stream.
      res.write(chunk({ role: "assistant", content: idleReply === "valid" ? "## Task goals\nIdle checkpoint" : "Not a checkpoint" }));
      res.write(chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.write(chunk({ role: "assistant", reasoning_content: " 原始\n思考 <tag> " }));
    const browserWorker = (parsed.tools as { function: { name: string } }[] | undefined)
      ?.some(tool => tool.function.name === "browser_finish");
    if (browserWorker || (query === "open fixture" && (parsed.messages as { role: string }[]).at(-1)?.role === "user")) {
      const name = browserWorker ? "browser_finish" : "delegate";
      const args = browserWorker ? { type: "failed", body: "Fixture site is unavailable." }
        : { action: "start", agent: "browser", prompt: "Open the fixture site." };
      res.write(chunk({ tool_calls: [{ index: 0, id: name, type: "function", function: { name, arguments: JSON.stringify(args) } }] }));
      res.write(chunk({}, "tool_calls"));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (query === "open fixture" || String(query).includes("Fixture site is unavailable.")) {
      res.write(chunk({ content: query === "open fixture" ? "I'll open the fixture site." : "The site is unavailable." }));
      res.write(chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (query === "show files" && (parsed.messages as { role: string }[]).at(-1)?.role === "user") {
      res.write(chunk({ tool_calls: ["photo.png", "report.txt", "missing.jpg"].map((file, index) => ({
        index, id: `send_${index}`, type: "function", function: { name: "send_file", arguments: JSON.stringify({ path: file }) },
      })) }));
      res.write(chunk({}, "tool_calls"));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (query === "stop") await sleep(250);
    if (query === "error") { res.end(); return; }
    res.write(chunk({ content: "正文", reasoning_content: "尾部" }));
    res.write(chunk({}, "stop", query === "grow" ? 201_000 : query === "returned" ? 100 : undefined));
    res.end("data: [DONE]\n\n");
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const mockPort = (mock.address() as { port: number }).port;
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = (reserve.address() as { port: number }).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  await fs.mkdir(path.join(directory, ".data"));
  await fs.writeFile(path.join(directory, ".data/settings.json"), JSON.stringify({
    version: 1, provider: "custom", api: "openai-completions", baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    model: "one", contextWindow: 1_000_000, reasoning: true, thinkingLevel: "high", allowNoKey: true,
    models: [
      { id: "one", contextWindow: 1_000_000, reasoning: true, thinkingLevel: "high" },
      { id: "two", contextWindow: 1_000_000, reasoning: true, thinkingLevel: "low" },
    ],
  }));
  const child = spawn(process.execPath, [path.join(root, "node_modules/tsx/dist/cli.mjs"), path.join(root, "server/index.ts")], {
    cwd: directory, env: {
      PATH: process.env.PATH, HOME: directory, PORT: String(port),
      YOURS_IDLE_COMPACTION_DELAY_MS: "150", YOURS_CONSOLIDATION: "off", YOURS_FEED: "off",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => output += chunk);
  child.stderr.on("data", (chunk) => output += chunk);
  t.after(async () => { if (child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); } });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { ready = (await fetch(`${url}/api/health`)).ok; } catch { /* starting */ }
    if (ready || child.exitCode !== null) break;
    await sleep(40);
  }
  assert.ok(ready, output);
  const request = async (endpoint: string, method: string, body?: unknown) => {
    const response = await fetch(url + endpoint, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, method === "POST" && endpoint === "/api/sessions" ? 201 : 200, await response.clone().text());
    return response.json();
  };
  const session = await request("/api/sessions", "POST") as { id: string };
  const readStream = async (query: string, regenerate = false, stop = false, sessionId = session.id) => {
    const response = await fetch(url + (regenerate ? "/api/regenerate" : "/api/chat"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, message: query }),
    });
    assert.equal(response.status, 200);
    const events: { type: string; data: Record<string, unknown> }[] = [];
    let buffer = "";
    let stopped = false;
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      while (buffer.includes("\n\n")) {
        const split = buffer.indexOf("\n\n");
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const lines = block.split("\n");
        const type = lines.find((line) => line.startsWith("event: "))!.slice(7);
        const data = JSON.parse(lines.find((line) => line.startsWith("data: "))!.slice(6));
        events.push({ type, data });
        if (stop && type === "thinking_delta" && !stopped) { stopped = true; await request(`/api/sessions/${sessionId}/stop`, "POST"); }
      }
    }
    return events;
  };
  const success = await readStream("hello");
  const thinking = success.filter((event) => event.type === "thinking_delta").map((event) => event.data.text).join("");
  assert.equal(thinking, " 原始\n思考 <tag> 尾部");
  const done = success.find((event) => event.type === "done")!.data.message as { content: string; thinking: string };
  assert.equal(done.content, "正文");
  assert.equal(done.thinking, thinking);
  const detail = await request(`/api/sessions/${session.id}`, "GET") as { messages: { thinking: string }[] };
  assert.equal(detail.messages.at(-1)?.thinking, thinking);

  const regen = await readStream("", true);
  assert.equal((regen.find((event) => event.type === "done")!.data.message as { thinking: string }).thinking, thinking);
  assert.equal((requests.at(-1)!.messages as { role: string }[]).filter((message) => message.role === "user").length, 1);
  const stopped = await readStream("stop", false, true);
  const stopDone = stopped.find((event) => event.type === "done")!.data;
  assert.equal(stopDone.stopped, true);
  assert.equal((stopDone.message as { thinking: string }).thinking, " 原始\n思考 <tag> ");
  const failed = await readStream("error");
  const failDone = failed.find((event) => event.type === "done")!.data;
  assert.ok(failDone.error);
  assert.equal((failDone.message as { thinking: string }).thinking, " 原始\n思考 <tag> ");
  await readStream("", true);
  const failedRegenUsers = (requests.at(-1)!.messages as { role: string }[]).filter((message) => message.role === "user");
  assert.equal(failedRegenUsers.length, 3); // hello, stop, error: retain the previous turns

  const two = await request("/api/settings/model", "PUT", { model: "two" }) as SettingsView;
  assert.ok(two.runtime);
  assert.equal(two.runtime.thinkingLevel, "low");
  await request("/api/settings/thinking", "PUT", { model: "two", thinkingLevel: "off" });
  const off = await readStream("off");
  assert.equal(off.some((event) => event.type === "thinking_delta"), false);
  const persisted = JSON.parse(await fs.readFile(path.join(directory, ".data/settings.json"), "utf8"));
  assert.equal(persisted.models[0].thinkingLevel, "high");
  assert.equal(persisted.models[1].thinkingLevel, "off");
  const invalid = await fetch(url + "/api/settings/thinking", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "one", thinkingLevel: "high" }) });
  assert.equal(invalid.status, 400);

  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await sleep(25);
    }
    assert.fail(output);
  };
  const transcriptDir = path.join(directory, ".data", "sessions");
  const readTranscript = async (id: string) => fs.readFile(path.join(transcriptDir, `session-${id}.jsonl`), "utf8").catch(() => "");
  const archives = async (id: string) => fs.readdir(path.join(transcriptDir, id)).catch(() => []);
  const lastRequestMessage = (payload: Record<string, unknown>) => (payload.messages as unknown[]).at(-1);
  const isIdleRequest = (payload: Record<string, unknown>) => JSON.stringify(lastRequestMessage(payload)).includes("This is an internal Yours maintenance request");
  const userTranscript = (payload: Record<string, unknown>) => JSON.stringify(
    (payload.messages as Array<{ role: string }>).filter((message) => message.role === "user"),
  );
  const grow = async () => {
    const { id } = await request("/api/sessions", "POST") as { id: string };
    for (const text of ["old chat text", "keep one", "keep two", "grow"]) await readStream(text, false, false, id);
    return id;
  };

  await t.test("assistant attachments stream, persist independently of source files and follow session deletion", async () => {
    const { id } = await request("/api/sessions", "POST") as { id: string };
    const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await fs.writeFile(path.join(directory, "photo.png"), photo);
    await fs.writeFile(path.join(directory, "report.txt"), "saved report");
    const events = await readStream("show files", false, false, id);
    const ends = events.filter(e => e.type === "tool_end");
    const refs = ends.flatMap(e => e.data.attachment ? [e.data.attachment as AttachmentRef] : []);
    assert.deepEqual(refs.map(ref => ref.kind), ["image", "text"]);
    assert.equal(ends.at(-1)?.data.isError, true);
    const reply = events.find(e => e.type === "done")!.data.message as { attachments: AttachmentRef[] };
    assert.deepEqual(reply.attachments, refs);
    await waitFor(async () => (await readTranscript(id)).includes(refs[0].id));
    const stored = await request(`/api/sessions/${id}`, "GET") as { messages: typeof reply[] };
    assert.deepEqual(stored.messages.at(-1)?.attachments, refs);
    assert.ok(!(await readTranscript(id)).includes(photo.toString("base64")));
    assert.ok(!JSON.stringify(requests.at(-1)).includes("saved report"));
    await fs.unlink(path.join(directory, "photo.png"));
    await fs.writeFile(path.join(directory, "report.txt"), "changed");
    const getFile = (ref: AttachmentRef) => fetch(`${url}/api/uploads/${ref.id}/content`);
    const image = await getFile(refs[0]);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.match(image.headers.get("content-disposition")!, /^inline/);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), photo);
    const report = await getFile(refs[1]);
    assert.match(report.headers.get("content-disposition")!, /^attachment/);
    assert.equal(await report.text(), "saved report");
    assert.equal((await fetch(`${url}/api/sessions/${id}`, { method: "DELETE" })).status, 204);
    await waitFor(async () => (await getFile(refs[0])).status === 404);
  });

  await t.test("an idle checkpoint is applied once without changing visible messages", async () => {
    const id = await grow();
    const before = await request(`/api/sessions/${id}`, "GET");
    const normal = requests.at(-1)!;
    await waitFor(async () => (await readTranscript(id)).includes("<conversation_summary>"));
    const replay = requests.at(-1)!;
    assert.ok(isIdleRequest(replay));
    assert.deepEqual(replay.tools, normal.tools);
    assert.deepEqual((replay.messages as unknown[]).slice(0, (normal.messages as unknown[]).length), normal.messages);
    assert.deepEqual(await request(`/api/sessions/${id}`, "GET"), before);
    const files = await archives(id);
    assert.equal(files.length, 1);
    const archive = await fs.readFile(path.join(transcriptDir, id, files[0]), "utf8");
    assert.ok(archive.includes('"threshold":200000'));
    assert.ok(archive.includes('"reason":"idle"'));
    assert.ok(archive.includes("old chat text"));
    assert.ok(!archive.includes("keep one"));
    await readStream("", true, false, id);
    assert.match(userTranscript(requests.at(-1)!), /<conversation_summary>/);
    assert.ok(!userTranscript(requests.at(-1)!).includes("old chat text"));
    await readStream("returned", false, false, id);
    assert.match(userTranscript(requests.at(-1)!), /<conversation_summary>/);
  });

  await t.test("a rejected idle summary does not trigger a fallback request or archive", async () => {
    idleReply = "invalid";
    const id = await grow();
    await waitFor(() => output.includes("闲置压缩跳过，保留原历史") && isIdleRequest(requests.at(-1)!));
    assert.ok(isIdleRequest(requests.at(-1)!));
    await sleep(200);
    assert.ok(isIdleRequest(requests.at(-1)!));
    assert.deepEqual(await archives(id), []);
    assert.ok(!(await readTranscript(id)).includes("<conversation_summary>"));
  });

  await t.test("a returning user cancels an in-flight idle summary without blocking chat", async () => {
    idleReply = "hold";
    const id = await grow();
    const count = requests.length;
    await waitFor(() => requests.length > count && isIdleRequest(requests.at(-1)!));
    const events = await readStream("returned", false, false, id);
    assert.ok(events.some((event) => event.type === "done" && !event.data.error));
    const sent = userTranscript(requests.at(-1)!);
    assert.ok(sent.includes("old chat text") && !sent.includes("<conversation_summary>"));
    assert.deepEqual(await archives(id), []);
  });

  await t.test("browser submission streams one acknowledgement before the separate worker outcome", async () => {
    const { id } = await request("/api/sessions", "POST") as { id: string };
    const events = await readStream("open fixture", false, false, id);
    assert.equal(events.find(event => event.type === "tool_end")?.data.browserQueued, true);
    assert.equal(events.filter(event => event.type === "delta").map(event => event.data.text).join(""), "I'll open the fixture site.");
    const done = events.find(event => event.type === "done")!.data.message as { content: string; browserQueued?: boolean; toolCalls?: unknown[] };
    assert.equal(done.content, "I'll open the fixture site.");
    assert.equal(done.browserQueued, true);
    assert.equal(done.toolCalls, undefined);
    for (let attempt = 0; attempt < 80; attempt++) {
      const { messages } = await request(`/api/sessions/${id}`, "GET") as { messages: { role: string; content: string; eventReplyTo?: string }[] };
      if (messages.length > 2) {
        assert.deepEqual(messages.map(message => message.role), ["user", "assistant", "assistant"]);
        assert.equal(messages[1].content, done.content);
        assert.equal(messages[2].content, "The site is unavailable.");
        assert.match(messages[2].eventReplyTo ?? "", /^delegate:/);
        return;
      }
      await sleep(50);
    }
    assert.fail("No browser result was delivered");
  });

  await t.test("switching custom endpoints never reuses a different endpoint's key", async () => {
    const settings = { provider: "custom", api: "openai-completions", model: "one" };
    const a = 'http://127.0.0.1:' + mockPort + '/first/v1';
    const b = 'http://127.0.0.1:' + mockPort + '/second/v1';
    const send = async (baseUrl: string, expectedKey: string, input: Record<string, unknown>) => {
      const view = await request("/api/settings", "PUT", { ...settings, baseUrl, ...input });
      assert.ok(!JSON.stringify(view).includes("mock-secret"));
      const messages = await readStream("ping");
      assert.ok(messages.some((event) => event.type === "done" && !event.data.error));
      assert.equal(auth.at(-1), "Bearer " + expectedKey);
    };
    await send(a, "mock-secret-a", { apiKey: "mock-secret-a" });
    await send(b, "yours-local", { allowNoKey: true });
    await send(b, "mock-secret-b", { apiKey: "mock-secret-b" });
    await send(a, "mock-secret-a", {});
    await send(b, "mock-secret-b", {});
  });

  await t.test("Ark settings switch between a catalog model and a deployment on the same account", async () => {
    const provider = "volcengine-ark";
    const model = "deepseek-v4-1-flash-261017";
    const deployment = "ep-account";
    const baseUrl = `http://127.0.0.1:${mockPort}/api/v3`;
    const view = await request("/api/settings", "PUT", {
      provider, model, baseUrl, apiKey: "ark-test-key",
      models: [{ id: model, thinkingLevel: "low" }, { id: deployment, api: "openai-completions" }],
    }) as SettingsView;
    assert.ok(view.runtime);
    assert.equal(view.runtime.providerId, provider);
    assert.equal(view.runtime.thinkingLevel, "low");
    assert.equal(view.key.stored, true);
    assert.ok(!JSON.stringify(view).includes("ark-test-key"));
    const send = async (id: string, effort?: string) => {
      const events = await readStream("ping");
      assert.ok(events.some((event) => event.type === "done" && !event.data.error));
      assert.equal(auth.at(-1), "Bearer ark-test-key");
      assert.equal(requests.at(-1)?.model, id);
      assert.deepEqual(requests.at(-1)?.thinking, { type: "enabled" });
      assert.equal(requests.at(-1)?.reasoning_effort, effort);
    };
    await send(model, "low");
    const switched = await request("/api/settings/model", "PUT", { model: deployment }) as SettingsView;
    assert.ok(switched.runtime);
    assert.deepEqual(switched.runtime.thinkingLevels, ["off", "high"]);
    await request("/api/settings/thinking", "PUT", { model: deployment, thinkingLevel: "high" });
    await send(deployment);
    await request("/api/settings/model", "PUT", { model });
    await send(model, "low");
  });

  await t.test("without a configured model, history and setup work but chat cannot append or regenerate", async () => {
    const cleared = await request("/api/settings", "DELETE") as SettingsView;
    assert.equal(cleared.runtime, null);
    assert.equal(cleared.source, "unconfigured");
    assert.equal(await request("/api/config", "GET"), null);
    const before = await request(`/api/sessions/${session.id}`, "GET");
    for (const route of ["chat", "regenerate"]) {
      const result = await fetch(url + "/api/" + route, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: session.id, message: "blocked" }),
      });
      assert.equal(result.status, 409);
      assert.match(await result.text(), /模型设置/);
    }
    assert.deepEqual(await request(`/api/sessions/${session.id}`, "GET"), before);
    const providers = await request("/api/providers", "GET") as { id: string }[];
    assert.ok(providers.some((p) => p.id === "deepseek"));
    const saved = await request("/api/settings", "PUT", {
      provider: "custom", model: "one", allowNoKey: true, api: "openai-completions",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    }) as SettingsView;
    assert.equal(saved.runtime?.modelId, "one");
    assert.ok((await readStream("back")).some((event) => event.type === "done" && !event.data.error));
  });
});
