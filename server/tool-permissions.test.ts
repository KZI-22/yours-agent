import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { bashTool } from "./bash-tool.js";
import { editTool, readTool, writeTool } from "./local-tools.js";
import { ToolPermissions } from "./tool-permissions.js";

function fixture(t: TestContext, timeout?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-permissions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "permissions.json");
  const policy = new ToolPermissions(file, timeout);
  const executed: string[] = [];
  const tool = { ...bashTool, execute: async (id: string) => {
    executed.push(id);
    return { content: [], details: {} };
  } };
  const [guarded] = policy.guard([tool], { kind: "chat", sessionId: "one" });
  return { file, policy, executed, tool, run: guarded.execute };
}

test("parallel calls need independent single-use approvals, even with identical provider ids", async t => {
  const { policy, executed, run } = fixture(t);
  const a = run("same", { command: "first" });
  const b = run("same", { command: "second" });
  const [first, second] = policy.requests;
  assert.notEqual(first.id, second.id);
  assert.equal(second.args.command, "second");
  assert.equal(policy.decide("same", true), false);
  assert.deepEqual(executed, []);
  assert.ok(policy.decide(first.id, false));
  await assert.rejects(a, /declined/);
  assert.equal(policy.decide(first.id, true), false);
  assert.ok(policy.decide(second.id, true));
  await b;
  assert.equal(policy.decide(second.id, true), false);
  assert.deepEqual(executed, ["same"]);
  assert.equal(policy.requests.length, 0);
});

test("permission changes cancel pending calls and persist without modifying the enabled tool list", async t => {
  const { file, policy, executed, run } = fixture(t);
  assert.equal(policy.mode, "standard");
  const a = run("waiting", {});
  policy.setMode("full");
  await assert.rejects(a, /mode changed/);
  assert.equal(new ToolPermissions(file).mode, "full");
  await run("direct", {});
  policy.setMode("safe");
  await assert.rejects(run("blocked", {}), /Safe mode/);
  for (const tool of policy.guard([readTool, editTool, writeTool], { kind: "cron" })) {
    await assert.rejects(tool.execute("blocked", {}), /Safe mode/);
  }
  assert.deepEqual(executed, ["direct"]);
  fs.writeFileSync(file, "bad data");
  assert.equal(new ToolPermissions(file).mode, "safe");
});

test("a turn grant covers parallel and later tools but not another run of the same session", async t => {
  const { policy, tool, executed } = fixture(t);
  const source = { kind: "chat" as const, sessionId: "one" };
  const [a, b] = policy.guard([tool, { ...tool, name: "write" }], source);
  const [other] = policy.guard([tool], source);
  const first = a.execute("1", {});
  const parallel = b.execute("2", {});
  const separate = other.execute("1", {});
  const [one, two, independent] = policy.requests;
  assert.ok(policy.decide(one.id, true, true));
  assert.equal(policy.decide(two.id, true), false);
  await Promise.all([first, parallel]);
  await b.execute("3", {});
  assert.deepEqual(executed, ["1", "2", "3"]);
  assert.deepEqual(policy.requests, [independent]);
  policy.decide(independent.id, false);
  await assert.rejects(separate, /declined/);
  policy.setMode("safe");
  policy.setMode("standard");
  const changed = a.execute("4", {});
  policy.decide(policy.requests[0].id, false);
  await assert.rejects(changed, /declined/);
});

test("abort, timeout and automatic feed research never dispatch sensitive tools", async t => {
  const { policy, tool, executed, run } = fixture(t, 30);
  const stop = new AbortController();
  const waiting = run("cancel", {}, stop.signal);
  stop.abort();
  await assert.rejects(waiting, /cancelled/);
  await assert.rejects(run("timeout", {}), /expired/);
  const [feed] = policy.guard([tool], { kind: "feed" });
  await assert.rejects(feed.execute("unattended", {}), /unavailable/);
  assert.deepEqual(policy.requests, []);
  assert.deepEqual(executed, []);
});

test("approval cannot transfer to a changed script or survive cancellation before dispatch", async t => {
  const { policy, tool, executed, run } = fixture(t);
  let revision = 1;
  const [watch] = policy.guard([{ ...tool, approvalContext: () => ({ revision }) }], { kind: "chat" });
  const request = watch.execute("watch", {});
  revision++;
  policy.decide(policy.requests[0].id, true);
  await assert.rejects(request, /changed/);
  const stop = new AbortController();
  const pending = run("cancel", {}, stop.signal);
  policy.decide(policy.requests[0].id, true);
  stop.abort();
  await assert.rejects(pending, /abort/i);
  assert.deepEqual(executed, []);
});
