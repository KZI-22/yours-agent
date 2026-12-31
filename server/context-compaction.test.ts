import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  applyCompaction,
  compactionThreshold,
  deleteSessionArchives,
  KEEP_TOKEN_BUDGET,
  maybeCompact,
  selectKeepWindow,
  serializeMessages,
} from "./context-compaction.js";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string, timestamp = 0): AgentMessage {
  return { role: "user", content: text, timestamp };
}

function assistant(text: string, timestamp = 0): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "custom",
    model: "test-model",
    usage,
    stopReason: "stop",
    timestamp,
  } as AgentMessage;
}

function system(text = "system prompt"): AgentMessage {
  return { role: "system", content: text, timestamp: 0 };
}

test("compaction threshold follows the configured rule", () => {
  assert.equal(compactionThreshold(1_000_000), 500_000);
  assert.equal(compactionThreshold(2_000_000), 1_000_000);
  assert.equal(compactionThreshold(256_000), 226_000);
  assert.equal(compactionThreshold(128_000), 98_000);
  assert.equal(compactionThreshold(32_000), 2_000);
  assert.equal(compactionThreshold(0), Number.POSITIVE_INFINITY);
  assert.equal(compactionThreshold(Number.NaN), Number.POSITIVE_INFINITY);
});

test("keep window takes the newest three turns and never drops the current one", () => {
  const messages: AgentMessage[] = [system()];
  for (let turn = 1; turn <= 5; turn += 1) {
    messages.push(user(`question ${turn}`), assistant(`answer ${turn}`));
  }

  const selection = selectKeepWindow(messages);
  assert.ok(selection);
  assert.equal(selection.leadCount, 1);
  assert.equal(messages[selection.keepStart].role, "user");
  assert.equal(messages[selection.keepStart].content, "question 3");
  // Two older turns (user + assistant each) are summarized.
  assert.equal(selection.prefixCount, 4);
});

test("an internal event and its assistant notification are treated as one turn", () => {
  const event: AgentMessage = { role: "yours_event", eventId: "hook:one", timestamp: 2 };
  const history = [user("original watch request"), assistant("watch installed"), event, assistant("price alert")];
  const selection = selectKeepWindow(history, 1);
  assert.equal(selection?.keepStart, 2);
  assert.match(serializeMessages(history.slice(2)), /internal Yours notification \(not user input\)/);
  assert.doesNotMatch(serializeMessages(history), /hook:one/);
});

test("keep window shrinks below three turns when they exceed the 20k budget", () => {
  const messages: AgentMessage[] = [system()];
  for (let turn = 1; turn <= 5; turn += 1) {
    messages.push(user(`question ${turn}`), assistant("x".repeat(80_000)));
  }

  const selection = selectKeepWindow(messages);
  assert.ok(selection);
  assert.equal(messages[selection.keepStart].content, "question 5");
  // A single oversized turn is still kept rather than split.
  assert.ok(selection.keptTokens > KEEP_TOKEN_BUDGET);
});

test("previous summaries do not consume one of the three turn slots", () => {
  const summary: AgentMessage = {
    role: "user",
    content: "<conversation_summary>\nold summary\n</conversation_summary>",
    timestamp: 0,
  };
  const messages: AgentMessage[] = [
    system(),
    summary,
    user("q1"),
    assistant("a1"),
    user("q2"),
    assistant("a2"),
    user("q3"),
    assistant("a3"),
  ];

  const selection = selectKeepWindow(messages);
  assert.ok(selection);
  assert.equal(selection.keepStart, 2);
  assert.equal(messages[selection.keepStart].content, "q1");
  assert.equal(selection.prefixCount, 1);
});

test("keep window refuses to compact when only one turn exists", () => {
  assert.equal(selectKeepWindow([system(), user("hi"), assistant("hello")]), null);
  assert.equal(selectKeepWindow([system(), user("hi")]), null);
  assert.equal(selectKeepWindow([]), null);
});

test("applyCompaction replaces the prefix of a longer transcript", () => {
  const messages: AgentMessage[] = [system()];
  for (let turn = 1; turn <= 4; turn += 1) {
    messages.push(user(`q${turn}`), assistant(`a${turn}`));
  }
  const summary: AgentMessage = { role: "user", content: "<conversation_summary>old</conversation_summary>", timestamp: 10 };

  const compacted = applyCompaction(messages, { leadCount: 1, prefixCount: 2, summaryMessage: summary });
  assert.equal(compacted[0].role, "system");
  assert.equal(compacted[1], summary);
  assert.equal(compacted.length, 1 + 1 + 6);
  assert.equal((compacted[2] as { content: string }).content, "q2");
});

test("maybeCompact archives the prefix and inserts a structured summary", async () => {
  const sessionId = `test-compact-${Date.now()}`;
  const messages: AgentMessage[] = [system()];
  for (let turn = 1; turn <= 5; turn += 1) {
    messages.push(user(`question ${turn}`), assistant("x".repeat(20_000)));
  }

  try {
    const result = await maybeCompact({
      messages,
      contextWindow: 40_000, // threshold 10k
      sessionId,
      modelLabel: "test-model",
      now: 1_700_000_000_000,
      summarize: async () => "## Task goals\nAnswer the question\n\n## Completed\nnone",
    });

    assert.ok(result);
    assert.equal(result.messages[0].role, "system");
    assert.equal(result.summaryMessage.role, "user");
    const summaryText = result.summaryMessage.content as string;
    assert.match(summaryText, /^<conversation_summary>/);
    assert.match(summaryText, /## Task goals/);
    assert.match(summaryText, /Original session archive: /);
    assert.match(summaryText, /\.data\/sessions\//);
    assert.equal(result.messages[1], result.summaryMessage);

    const kept = result.messages.length - 2;
    assert.ok(kept > 0);
    assert.ok(result.afterTokens < result.beforeTokens);

    const archive = path.join(process.cwd(), result.archivedPath);
    const lines = (await fs.readFile(archive, "utf8")).trim().split("\n");
    const meta = JSON.parse(lines[0]) as { type: string; sessionId: string };
    assert.equal(meta.type, "meta");
    assert.equal(meta.sessionId, sessionId);
    assert.equal(lines.length, 1 + result.summarizedMessages);
  } finally {
    await deleteSessionArchives(sessionId);
  }
});

test("maybeCompact keeps history when the archive cannot be written", async () => {
  const messages: AgentMessage[] = [system(), user("q1"), assistant("a1"), user("q2"), assistant("a2")];
  const result = await maybeCompact({
    messages,
    contextWindow: 10_000,
    // A directory name longer than the filesystem limit makes mkdir fail.
    sessionId: "a".repeat(300),
    summarize: async () => "unused",
  });
  assert.equal(result, null);
});

test("maybeCompact falls back to a rule-based summary when the model fails", async () => {
  const sessionId = `test-fallback-${Date.now()}`;
  const messages: AgentMessage[] = [system()];
  for (let turn = 1; turn <= 3; turn += 1) {
    messages.push(user(`question ${turn}`), assistant("x".repeat(20_000)));
  }

  try {
    const result = await maybeCompact({
      messages,
      contextWindow: 40_000,
      sessionId,
      summarize: async () => {
        throw new Error("provider unavailable");
      },
    });

    assert.ok(result);
    const summaryText = result.summaryMessage.content as string;
    assert.match(summaryText, /## Compaction notes/);
    assert.match(summaryText, /provider unavailable/);
    assert.match(summaryText, /Original session archive: /);
  } finally {
    await deleteSessionArchives(sessionId);
  }
});

test("serializeMessages skips thinking and labels tool traffic", () => {
  const messages: AgentMessage[] = [
    system(),
    user("search"),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret reasoning" },
        { type: "toolCall", id: "t1", name: "web_search", arguments: { query: "yours" } },
      ],
      api: "openai-completions",
      provider: "custom",
      model: "test-model",
      usage,
      stopReason: "toolUse",
      timestamp: 1,
    } as AgentMessage,
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "web_search",
      content: [{ type: "text", text: "result body" }],
      isError: false,
      timestamp: 2,
    } as AgentMessage,
  ];

  const text = serializeMessages(messages);
  assert.doesNotMatch(text, /secret reasoning/);
  assert.match(text, /tool_call web_search/);
  assert.match(text, /tool_result web_search/);
});
