import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { type TestContext, test } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";

import { adoptRuntime, canCompactIdle, compactIdleChat, getRuntime, runChat } from "./agent.js";
import { hooks } from "./background/hooks.js";
import { suggestBoardDescription } from "./board-description.js";
import { deleteSessionArchives } from "./context-compaction.js";
import { configureLogging, resetLogging } from "./log.js";
import { buildRuntime } from "./runtime.js";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const summary = "## Task goals\nsummary done";
const maintenanceMarker = "This is an internal Yours maintenance request";

type Payload = {
  messages: Array<{ role: string; content: unknown }>;
  tools?: unknown[];
  tool_choice?: string;
  max_tokens?: number;
  max_completion_tokens?: number;
};

type Reply = {
  text?: string;
  reaction?: boolean;
  promptTokens?: number;
  cachedTokens?: number;
};

async function setup(t: TestContext, name: string, reply: (payload: Payload, index: number) => Reply, openCode = false) {
  const original = getRuntime();
  t.after(() => adoptRuntime(null, original));
  const sessionId = `test-run-compact-${name}-${Date.now()}`;
  t.after(() => deleteSessionArchives(sessionId));
  const requests: Payload[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer(async (req, res) => {
    headers.push(req.headers);
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body) as Payload;
    const result = reply(payload, requests.push(payload) - 1);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id: "mock",
        object: "chat.completion.chunk",
        model: "test",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish && result.promptTokens !== undefined ? { usage: {
          prompt_tokens: result.promptTokens,
          completion_tokens: 10,
          total_tokens: result.promptTokens + 10,
          prompt_tokens_details: { cached_tokens: result.cachedTokens ?? 0 },
        } } : {}),
      })}\n\n`;
    res.write(chunk({ role: "assistant" }));
    if (result.text) res.write(chunk({ content: result.text }));
    if (result.reaction) {
      res.write(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
        name: "react", arguments: JSON.stringify({ emoji: "👍" }),
      } }] }));
    }
    res.write(chunk({}, result.reaction ? "tool_calls" : "stop"));
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const port = (server.address() as { port: number }).port;
  const runtime = buildRuntime({
    CHAT_MODE: openCode ? "pi" : "custom",
    ...(openCode ? { CHAT_PROVIDER: "opencode-go", OPENCODE_API_KEY: "local-test-key" } : {}),
    CHAT_API: "openai-completions",
    CHAT_BASE_URL: `http://127.0.0.1:${port}/v1`,
    CHAT_MODEL: openCode ? "deepseek-v4.1-flash" : "test",
    CHAT_API_KEY: "local-test-key",
    CHAT_CONTEXT_WINDOW: "60000",
    CHAT_MAX_TOKENS: "16000",
  }, new InMemoryCredentialStore());
  adoptRuntime(null, runtime);
  return {
    requests, headers, sessionId,
    chat: (history: AgentMessage[], input: string, onToolStart?: () => void) =>
      runChat(history, input, { onDelta: () => {}, onToolStart }, new AbortController().signal, { sessionId }),
  };
}

function history(turns: number, replyChars: number): AgentMessage[] {
  return Array.from({ length: turns }, (_, index): AgentMessage[] => [
    { role: "user", content: `question ${index + 1}`, timestamp: 2 * index },
    {
      role: "assistant", content: [{ type: "text", text: "x".repeat(replyChars) }],
      api: "openai-completions", provider: "yours-custom", model: "test", usage,
      stopReason: "stop", timestamp: 2 * index + 1,
    },
  ]).flat();
}

function assertReplay(original: Payload, replay: Payload) {
  assert.ok(original.tools?.length);
  assert.deepEqual(replay.tools, original.tools);
  assert.deepEqual(replay.messages.slice(0, original.messages.length), original.messages);
  assert.equal(replay.messages.at(-1)?.role, "user");
  assert.match(JSON.stringify(replay.messages.at(-1)), new RegExp(maintenanceMarker));
}

function assertOnlyCheckpointPersists(result: Awaited<ReturnType<typeof runChat>>) {
  assert.equal(result.text, "ok");
  const first = result.piMessages[0];
  assert.equal(first.role, "user");
  const text = first.content as string;
  assert.match(text, /^<conversation_summary>/);
  assert.match(text, /## Task goals/);
  const transcript = JSON.stringify(result.piMessages);
  assert.ok(!transcript.includes(maintenanceMarker));
  assert.ok(!transcript.includes('"content":"question 1"'));
  const archivePath = /Original session archive: ([^\n]+)/.exec(text)?.[1];
  assert.ok(archivePath);
  return archivePath;
}

test("watch changes preserve the prefix, replay once and move into the prompt after compaction", async (t) => {
  const { chat, requests } = await setup(t, "watches", (_, index) => ({
    text: index === 3 ? summary : "ok", promptTokens: index === 2 ? 26_000 : undefined,
  }));
  const watch = { id: "private-id", sessionId: "other", revision: "rev", nextAt: 0,
    title: "Team news", enabled: true, intervalSeconds: 1800 };
  const watches = [watch];
  t.mock.method(hooks, "list", () => watches);
  const first = await chat(history(4, 100), "one");
  assert.match(JSON.stringify(requests[0].messages[0]), /\[enabled\] Team news \| every 30m/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /private-id|<system-reminder>/);
  watches.push({ ...watch, id: "another", title: "Job digest", intervalSeconds: 86400 });
  const second = await chat(first.piMessages, "two");
  assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages);
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /<system-reminder>.*Job digest \| daily.*two/);
  assert.doesNotMatch(JSON.stringify(second.piMessages), /system-reminder|Job digest/);
  watch.nextAt++;
  const third = await chat(second.piMessages, "three");
  assert.deepEqual(requests[2].messages.slice(0, requests[1].messages.length), requests[1].messages);
  assert.doesNotMatch(JSON.stringify(requests[2].messages.at(-1)), /system-reminder/);
  await chat(third.piMessages, "fresh input ".repeat(1900));
  assertReplay(requests[2], requests[3]);
  assert.match(JSON.stringify(requests[4].messages[0]), /Job digest \| daily/);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /system-reminder/);
});

test("loop compaction carries an archived watch update until the next turn refreshes the pin", async (t) => {
  const { chat, requests } = await setup(t, "watch-loop", (_, i) => {
    if (i === 4) return { reaction: true, promptTokens: 31_000 };
    return { text: i === 5 ? summary : "ok" };
  });
  const watch = { title: "Price alert", enabled: false, intervalSeconds: 3600 };
  t.mock.method(hooks, "list", () => [watch]);
  let result = await chat([], "first");
  watch.enabled = true;
  for (const input of ["changed", "third", "fourth", "tool turn"]) result = await chat(result.piMessages, input);
  assertReplay(requests[4], requests[5]);
  const retained = requests[6].messages.filter((message) => message.role === "user");
  assert.doesNotMatch(JSON.stringify(retained), /changed/);
  assert.match(JSON.stringify(retained.at(-1)), /<system-reminder>.*\[enabled\] Price alert.*tool turn/);
  await chat(result.piMessages, "next");
  assert.match(JSON.stringify(requests[7].messages[0]), /\[enabled\] Price alert/);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /<system-reminder>/);
});

test("OpenCode Go isolates summaries and keeps one session across tools and turns", async (t) => {
  const { chat, headers, sessionId } = await setup(t, "opencode", (_, index) =>
    index === 0 ? { text: summary } : index === 1 ? { reaction: true } : { text: "ok" }, true);
  const first = await chat(history(8, 14_000), "question 9");
  assert.equal(first.text, "ok");
  await chat(first.piMessages, "follow-up");
  assert.equal(headers.length, 4);
  assert.ok(headers[0]["x-opencode-session"]);
  assert.notEqual(headers[0]["x-opencode-session"], sessionId);
  for (const request of headers.slice(1)) {
    assert.equal(request["x-opencode-session"], sessionId);
    assert.match(request["user-agent"] ?? "", /^Yours\//);
  }
  await runChat([], "other chat", { onDelta() {} }, new AbortController().signal, { sessionId: "second-chat" });
  assert.equal(headers.at(-1)?.["x-opencode-session"], "second-chat");

  const signal = new AbortController().signal;
  for (const name of ["one", "two"]) {
    assert.equal(await suggestBoardDescription(getRuntime(), { name, draft: "" }, signal), "ok");
  }
  const ids = headers.slice(-3).map((h) => h["x-opencode-session"]);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 3);
});

test("without a request snapshot, compaction uses the isolated summary and keeps the archived original", async (t) => {
  const { chat, requests, headers } = await setup(t, "isolated", (_, index) => ({ text: index === 0 ? summary : "ok" }));
  const result = await chat(history(8, 14_000), "question 9");
  assert.equal(requests.length, 2);
  assert.ok(headers.every((h) => !h["x-opencode-session"]));
  assert.match(JSON.stringify(requests[0].messages[0]), /context compactor/);
  assert.equal(requests[0].max_completion_tokens ?? requests[0].max_tokens, 8_000);
  assert.equal(requests[0].tools, undefined);
  const archivePath = assertOnlyCheckpointPersists(result);
  const archive = await fs.readFile(path.join(process.cwd(), archivePath), "utf8");
  assert.match(archive, /"type":"meta"/);
  assert.match(archive, /question 1/);
});

test("pre-turn compaction replays the last request prefix and logs the returned cache usage", async (t) => {
  const logDir = await fs.mkdtemp(path.join(process.env.TMPDIR || "/tmp", "yours-compact-log-"));
  const logFile = path.join(logDir, "test.log");
  configureLogging({ file: logFile, mirror: false });
  t.after(async () => {
    resetLogging();
    await fs.rm(logDir, { recursive: true, force: true });
  });
  const { chat, requests } = await setup(t, "warm", (_, index) => {
    if (index === 0) return { text: "previous answer", promptTokens: 26_000 };
    if (index === 1) return { text: summary, promptTokens: 27_000, cachedTokens: 24_576 };
    return { text: "ok" };
  });
  const first = await chat(history(4, 3_000), "last sent user message");
  const result = await chat(first.piMessages, "fresh input ".repeat(1_900));
  assert.equal(requests.length, 3);
  assertReplay(requests[0], requests[1]);
  assert.deepEqual(requests[1].messages.at(-2), { role: "assistant", content: "previous answer" });
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /Exclude the last 2 conversation turn/);
  assert.ok(!JSON.stringify(requests[1].messages).includes("fresh input"));
  assert.match(JSON.stringify(requests[2].messages[1]), /<conversation_summary>/);
  assertOnlyCheckpointPersists(result);
  assert.match(await fs.readFile(logFile, "utf8"), /前缀摘要 .*cacheRead=24576 cacheWrite=0/);
});

test("idle compaction after a notification replays only the historical event placeholder", async (t) => {
  const { chat, requests, sessionId } = await setup(t, "idle-event", (_, index) => ({
    text: ["Notification delivered", "Normal answer", summary][index], promptTokens: 8_000,
  }));
  const signal = new AbortController().signal;
  const eventTurn = { role: "yours_event", eventId: "private-event-id", timestamp: 42 } as const;
  const notification = await runChat(history(4, 100), "Private report body", { onDelta() {} }, signal, {
    sessionId, eventTurn,
  });
  assert.match(JSON.stringify(requests[0].messages.at(-1)), /Private report body/);
  assert.equal(canCompactIdle(notification.piMessages, 1), false);

  const next = await chat(notification.piMessages, "Continue the conversation");
  assert.equal(canCompactIdle(next.piMessages, 1), true);
  const result = await compactIdleChat(sessionId, next.piMessages, 1, signal);
  assert.ok(result);
  assert.equal(requests.length, 3);
  assertReplay(requests[1], requests[2]);
  assert.match(JSON.stringify(requests[2].messages), /previously received an internal event/);
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /Private report body|private-event-id/);
  assert.deepEqual(result.messages.filter((m) => m.role === "yours_event"), [eventTurn]);
  assert.match(JSON.stringify(result.summaryMessage), /summary done/);
});

test("idle summaries get 8,000 tokens and retain text beyond 8,000 characters", async (t) => {
  const longSummary = `${summary}\n${"Detailed findings. ".repeat(500)}\n## Errors and lessons learned\nnone`;
  const { chat, requests, sessionId } = await setup(t, "summary-budget", (_, index) => ({
    text: index === 0 ? "ok" : longSummary,
  }));
  const turn = await chat(history(4, 100), "last question");
  const result = await compactIdleChat(sessionId, turn.piMessages, 1, new AbortController().signal);
  assert.ok(result);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_completion_tokens ?? requests[0].max_tokens, 16_000);
  assert.equal(requests[1].max_completion_tokens ?? requests[1].max_tokens, 8_000);
  assert.ok((result.summaryMessage.content as string).includes(longSummary));
});

test("a runtime switch does not replay the previous route's model-facing prefix", async (t) => {
  const { chat, requests } = await setup(t, "runtime-switch", (_, index) => ({
    text: index === 1 ? summary : "ok", promptTokens: index === 0 ? 26_000 : undefined,
  }));
  const first = await chat(history(4, 3_000), "last sent user message");
  const previous = getRuntime();
  assert.ok(previous);
  adoptRuntime(null, { ...previous, model: { ...previous.model, id: "switched-model" } });
  const result = await chat(first.piMessages, "fresh input ".repeat(1_900));
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1].messages[0]), /context compactor/);
  assert.equal(requests[1].tools, undefined);
  assertOnlyCheckpointPersists(result);
});

test("in-loop compaction preserves tool results and falls back without executing a summary tool call", async (t) => {
  const { chat, requests } = await setup(t, "tool-loop", (_, index) => {
    if (index === 0) return { reaction: true, promptTokens: 31_000 };
    if (index === 1) return { reaction: true, text: summary };
    return { text: index === 2 ? summary : "ok" };
  });
  let toolsStarted = 0;
  const result = await chat(history(4, 3_000), "current turn", () => { toolsStarted += 1; });
  assert.equal(requests.length, 4);
  assertReplay(requests[0], requests[1]);
  assert.equal(requests[1].messages.at(-2)?.role, "tool");
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /Exclude the last 3 conversation turn/);
  assert.match(JSON.stringify(requests[2].messages[0]), /context compactor/);
  assert.equal(requests[2].tools, undefined);
  assert.equal(requests[3].messages.at(-1)?.role, "tool");
  assert.equal(toolsStarted, 1, "the summary's proposed tool call must never execute");
  assertOnlyCheckpointPersists(result);
});
