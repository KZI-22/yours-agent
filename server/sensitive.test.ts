import assert from "node:assert/strict";
import { test } from "node:test";

import { containsSensitive, sensitiveLines } from "./sensitive.js";

test("sensitiveLines detects phone numbers, student ids, id cards and emails", () => {
  assert.deepEqual(sensitiveLines("电话：13800138000"), [1]);
  assert.deepEqual(sensitiveLines("我的手机 13800138000，随时联系"), [1]);
  assert.deepEqual(sensitiveLines("学号：25723522"), [1]);
  assert.deepEqual(sensitiveLines("身份证：110101199001011234"), [1]);
  assert.deepEqual(sensitiveLines("mail me at alice@example.com"), [1]);
});

test("sensitiveLines reports every matching line", () => {
  const text = [
    "普通内容",
    "手机 13800138000",
    "另一行普通内容",
    "学号：25723522",
  ].join("\n");
  assert.deepEqual(sensitiveLines(text), [2, 4]);
  assert.equal(containsSensitive(text), true);
});

test("sensitiveLines leaves ordinary technical text alone", () => {
  assert.deepEqual(
    sensitiveLines("2026-12-07 用户在讨论长期记忆架构，路径 .data/memory/daily/2026-12-07.md"),
    [],
  );
  assert.deepEqual(sensitiveLines("端口 8787，版本 1.7.0，模型 deepseek-v4-1-flash-261017"), []);
  assert.equal(containsSensitive("普通文本"), false);
});
