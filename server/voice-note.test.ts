import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  stripVoiceModeNote,
  stripVoiceModeNotes,
  VOICE_MODE_NOTE,
} from "./voice-note.js";

test("a leading voice note is removed with its separator", () => {
  const text = `${VOICE_MODE_NOTE}\n\n百度ceo 李彦宏，下面沈抖`;
  assert.equal(stripVoiceModeNote(text), "百度ceo 李彦宏，下面沈抖");
});

test("every voice note is removed, including ones in the middle", () => {
  const text = `${VOICE_MODE_NOTE}\n\nfirst\n\n${VOICE_MODE_NOTE}\n\nsecond`;
  assert.equal(stripVoiceModeNote(text), "first\n\nsecond");
});

test("text without a voice note is returned unchanged", () => {
  const text = "普通文字，没有语音提示词";
  assert.equal(stripVoiceModeNote(text), text);
});

test("string user content is stripped", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: `${VOICE_MODE_NOTE}\n\nhello`, timestamp: 1 },
  ];
  const stripped = stripVoiceModeNotes(messages);
  assert.equal(stripped[0].role, "user");
  assert.equal(stripped[0].content, "hello");
});

test("text blocks are stripped while images are preserved", () => {
  const messages: AgentMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: `${VOICE_MODE_NOTE}\n\n这是什么` },
        { type: "image", data: "yours-attachment:1", mimeType: "image/png" },
      ],
      timestamp: 1,
    },
  ];
  const stripped = stripVoiceModeNotes(messages);
  assert.deepEqual(stripped[0].content, [
    { type: "text", text: "这是什么" },
    { type: "image", data: "yours-attachment:1", mimeType: "image/png" },
  ]);
});

test("a text block that only held a note is dropped", () => {
  const messages: AgentMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: VOICE_MODE_NOTE },
        { type: "image", data: "yours-attachment:1", mimeType: "image/png" },
      ],
      timestamp: 1,
    },
  ];
  const stripped = stripVoiceModeNotes(messages);
  assert.deepEqual(stripped[0].content, [
    { type: "image", data: "yours-attachment:1", mimeType: "image/png" },
  ]);
});

test("non-user messages and note-free histories keep their identity", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "hello", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      api: "openai-completions",
      provider: "yours-custom",
      model: "test-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    } as AgentMessage,
  ];
  assert.equal(stripVoiceModeNotes(messages), messages);
});

test("only user messages are stripped", () => {
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: `${VOICE_MODE_NOTE}\n\nquoted` }],
    api: "openai-completions",
    provider: "yours-custom",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  } as AgentMessage;
  const stripped = stripVoiceModeNotes([assistant]);
  assert.equal(stripped.length, 1);
  assert.equal(stripped[0], assistant);
});
