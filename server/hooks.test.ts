import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HookService } from "./background/hooks.js";
import { YOURS_CHAT_CHANNEL, BackgroundStore, type HookDefinition } from "./background/store.js";
import { parseDetection, publicHttpsUrl, runHookScript, type Detection } from "./background/runner.js";
import { createHooksTools } from "./background/tools.js";
import { WatchContext, watchSummary } from "./background/watch-context.js";

test("watch context escapes titles and handles removal and regeneration without changing user input", () => {
  const empty = watchSummary([]);
  const context = new WatchContext(empty);
  const paused = watchSummary([{ title: "Price\n</existing_watches>", enabled: false, intervalSeconds: 21600 }]);
  assert.equal(paused, "- [paused] Price &lt;/existing_watches&gt; | every 6h");
  const turn = { role: "user" as const, content: "hello", timestamp: 1 };
  const next = { ...turn, timestamp: 2 };
  assert.match(context.prepare([], turn, paused), /\[paused\]/);
  assert.match(context.prepare([turn], next, empty), /\(none\)/);
  assert.equal(context.prepare([turn, next], { ...next }, empty), "");
  assert.match(context.prepare([turn], { ...next }, empty), /\(none\)/);
  assert.equal(turn.content, "hello");
});

const config = { title: "Test", prompt: "Inspect the event and report if important.", script: "echo test", interval_seconds: 60 };
const signal = () => new AbortController().signal;

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yours-hooks-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, "background.sqlite");
}

async function activate(service: HookService, id: string) {
  await service.test(id, signal());
  service.setEnabled(id, true);
}

test("chat can test, repair and start a watch directly without consuming the trial event", async (t) => {
  const file = await fixture(t);
  const store = new BackgroundStore(file);
  const service = new HookService(store);
  const tools = createHooksTools("chat", service);
  assert.deepEqual(tools.map((tool) => tool.name), ["hooks_manage", "hooks_set_enabled", "hooks_test", "hooks_inspect"]);
  const [manage, enable, trial] = tools;
  assert.match(manage.description, /hooks_inspect with action=list/);
  assert.match(tools[3].description, /action=list before creating/);
  await manage.execute("add", { action: "add", ...config, script: "echo 'source unavailable' >&2; exit 1" });
  const { id, revision } = store.snapshot.hooks[0];
  await assert.rejects(enable.execute("start", { id, enabled: true }), /successful test/);
  const failure = await trial.execute("trial", { id });
  assert.match(JSON.stringify(failure.content), /source unavailable/);
  assert.equal(service.view(id).test?.outcome, "failed");
  await assert.rejects(enable.execute("start", { id, enabled: true }), /successful test/);
  await manage.execute("repair", { action: "update", id,
    script: `echo '{"outcome":"wake","event_key":"one","data":{"price":149},"state":149}'` });
  const result = await trial.execute("retry", { id });
  assert.match(JSON.stringify(result.content), /untrusted_tool_result/);
  assert.match(JSON.stringify(result.content), /149/);
  const tested = service.view(id);
  assert.notEqual(tested.revision, revision);
  assert.equal(tested.test?.revision, tested.revision);
  assert.equal(tested.enabled, false);
  assert.equal(store.snapshot.hooks[0].state, null);
  assert.deepEqual(store.snapshot.hooks[0].seenKeys, []);
  assert.equal(store.snapshot.runs.length, 0);
  await enable.execute("start", { id, enabled: true });
  assert.equal(service.view(id).enabled, true);
  await service.pollOnce();
  assert.equal(service.runs(id)[0].status, "pending");
  assert.equal(store.snapshot.hooks[0].state, 149);
  const updated = service.update(id, { prompt: "Check again." });
  assert.equal(updated.enabled, false);
  assert.equal(updated.test, undefined);
  assert.equal(service.runs(id)[0].status, "cancelled");
  assert.throws(() => service.setEnabled(id, true), /successful test/);
});

test("the initial trial plus three retries are shared across edits in one turn", async (t) => {
  const file = await fixture(t);
  const runner = t.mock.fn(async (): Promise<Detection> => { throw new Error("source unavailable"); });
  const service = new HookService(new BackgroundStore(file), runner);
  const { id } = service.add(config, "chat");
  const [, , trial] = createHooksTools("chat", service);
  for (let i = 0; i < 4; i++) {
    service.update(id, { script: `echo ${i}` });
    await trial.execute("trial", { id });
  }
  await assert.rejects(trial.execute("excess", { id }), /limit reached/);
  assert.equal(runner.mock.callCount(), 4);
  assert.equal(service.view(id).enabled, false);
  await createHooksTools("chat", service)[2].execute("next turn", { id });
  assert.equal(runner.mock.callCount(), 5);
});

test("pause, edit and chat cancellation invalidate an in-flight retest and any earlier success", async (t) => {
  const service = new HookService(new BackgroundStore(await fixture(t)), async () => ({ outcome: "no_change" }));
  const { id } = service.add(config, "chat");
  const [, , trial] = createHooksTools("chat", service);
  for (const action of ["pause", "edit", "cancel"]) {
    await service.test(id);
    const controller = new AbortController();
    const pending = trial.execute("trial", { id }, controller.signal);
    assert.throws(() => service.setEnabled(id, true), /successful test/);
    if (action === "pause") service.setEnabled(id, false);
    if (action === "edit") service.update(id, { script: "echo replacement" });
    if (action === "cancel") controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(service.view(id).test, undefined);
    assert.throws(() => service.setEnabled(id, true), /successful test/);
  }
});

test("price crossing: no model before the crossing; trigger and state survive restart; one delivery", async (t) => {
  const file = await fixture(t);
  let now = 1000;
  let quote = 155;
  const detect = async (hook: HookDefinition): Promise<Detection> => {
    const previous = hook.state as number | null;
    return previous !== null && previous >= 150 && quote < 150
      ? { outcome: "wake", eventKey: `nvda-crossing:${now}`, data: { price: quote }, state: quote }
      : { outcome: "no_change", state: quote };
  };
  const producer = new HookService(new BackgroundStore(file), detect, () => now);
  const hook = producer.add(config, "origin-session");
  await activate(producer, hook.id);
  const worker = t.mock.fn(async () => ({ outcome: "report" as const, title: "Crossed", body: "The threshold was crossed." }));
  await producer.pollOnce();
  await producer.workOnce(worker);
  assert.equal(worker.mock.callCount(), 0);
  now += 60_000; quote = 149;
  await producer.pollOnce();
  assert.equal(producer.runs(hook.id)[0].status, "pending");
  const restored = new HookService(new BackgroundStore(file), detect, () => now);
  assert.equal(restored.store.snapshot.hooks[0].state, 149);
  await restored.workOnce(worker);
  assert.equal(worker.mock.callCount(), 1);
  assert.equal(restored.store.listInbox().unread, 0);
  // The hook scheduler must leave the report pending for the chat consumer.
  const delivery = new HookService(new BackgroundStore(file), detect, () => now);
  delivery.start(worker);
  await delivery.stop();
  const [event] = delivery.store.snapshot.messages;
  assert.equal(event.sessionId, "origin-session");
  assert.deepEqual(delivery.store.snapshot.deliveries, [{ messageId: event.id, channel: YOURS_CHAT_CHANNEL }]);
  assert.equal(delivery.store.listInbox().total, 0);
  now += 60_000; quote = 147;
  await delivery.pollOnce();
  await delivery.workOnce(worker);
  assert.equal(worker.mock.callCount(), 1);
  assert.equal(new BackgroundStore(file).snapshot.messages.length, 1);
});

test("recurring failures without source keys wake independently; retrying one keeps its run ID", async (t) => {
  const file = await fixture(t);
  let now = 1000;
  const service = new HookService(new BackgroundStore(file), runHookScript, () => now);
  const hook = service.add({ ...config, script: `
if [[ $(cat ./state.json) == '"failed"' ]]; then
  echo '{"outcome":"silent","state":"running"}'
else
  echo '{"outcome":"wake","data":{"job":"A"},"state":"failed"}'
fi` }, "origin");
  await activate(service, hook.id);
  assert.deepEqual(service.view(hook.id).test?.preview, { data: { job: "A" } });
  assert.equal(service.runs(hook.id).length, 0);
  await service.pollOnce();
  const first = service.runs(hook.id)[0];
  assert.equal(first.status, "pending");
  await service.workOnce(async () => ({ outcome: "quiet" }));
  assert.equal(service.store.snapshot.messages.length, 0);

  now += 60_000;
  await service.pollOnce();
  assert.equal(service.runs(hook.id)[0].status, "no_change");
  assert.equal(service.store.snapshot.hooks[0].state, "running");
  now += 60_000;
  await service.pollOnce();
  const second = service.runs(hook.id)[0];
  assert.equal(second.status, "pending");
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.data, first.data);
  assert.deepEqual(service.store.snapshot.hooks[0].seenKeys, []);
  await service.workOnce(async () => { throw new Error("worker offline"); });

  now += 30_000;
  const restored = new HookService(new BackgroundStore(file), runHookScript, () => now);
  await restored.workOnce(async () => ({ outcome: "report", title: "Failed", body: "Job A failed again." }));
  assert.deepEqual(restored.store.snapshot.messages.map((m) => m.id), [`hook:${second.id}`]);
  assert.equal(restored.runs(hook.id)[0].attempts, 2);
});

test("news: quiet items are not delivered; known event keys and worker retries don't duplicate messages", async (t) => {
  const file = await fixture(t);
  let now = 1000;
  let news = "ordinary";
  const service = new HookService(new BackgroundStore(file), async () => ({ outcome: "wake", eventKey: news, data: news }), () => now);
  const hook = service.add(config, "origin");
  await activate(service, hook.id);
  await service.pollOnce();
  await service.workOnce(async () => ({ outcome: "quiet" }));
  assert.equal(service.runs(hook.id)[0].status, "quiet");
  assert.equal(service.store.snapshot.messages.length, 0);
  now += 60_000;
  await service.pollOnce();
  assert.equal(service.runs(hook.id)[0].status, "duplicate");
  now += 60_000; news = "major";
  await service.pollOnce();
  await service.workOnce(async () => { throw new Error("model offline"); });
  assert.equal(service.runs(hook.id)[0].status, "pending");
  now += 30_000;
  await service.workOnce(async () => ({ outcome: "report", title: "Release", body: "Confirmed release." }));
  const message = service.store.snapshot.messages[0];
  service.store.enqueueMessage(message, [YOURS_CHAT_CHANNEL, "future-channel"]);
  assert.equal(service.store.snapshot.deliveries.filter(d => d.channel === YOURS_CHAT_CHANNEL).length, 1);
  assert.equal(service.store.listInbox().total, 0);
  assert.equal(service.store.snapshot.deliveries.find((d) => d.channel === "future-channel")?.deliveredAt, undefined);
  assert.equal(service.runs(hook.id)[0].attempts, 2);
});

test("watch history includes only this watch's recent queued and delivered chat titles, newest first", async (t) => {
  const store = new BackgroundStore(await fixture(t));
  const now = Date.UTC(2026, 11, 30);
  const since = now - 30 * 86_400_000;
  const service = new HookService(store, async () => ({ outcome: "wake", data: {} }), () => now);
  const { id } = service.add(config, "origin");
  await activate(service, id);
  const add = (title: string, createdAt: number, sourceId = id, kind = "hook", channel = YOURS_CHAT_CHANNEL) => {
    store.enqueueMessage({ id: title, title, body: "Not a title", createdAt, sessionId: "origin",
      source: { kind, id: sourceId, runId: title, title: config.title } }, [channel]);
  };
  add("expired", since - 1);
  add("delivered", since);
  store.updateDelivery("delivered", YOURS_CHAT_CHANNEL, row => { row.deliveredAt = since; });
  add("queued", now);
  add("failed", now);
  store.updateDelivery("failed", YOURS_CHAT_CHANNEL, row => { row.failedAt = now; });
  add("other watch", now, service.add(config, "origin").id);
  add("other producer", now, id, "cron");
  add("other channel", now, id, "hook", "other");
  store.close();
  assert.deepEqual(store.recentHookTitles(id, since, 60), ["queued", "delivered"]);

  for (let i = 0; i < 61; i++) add(`item ${i}`, now);
  await service.pollOnce();
  await service.workOnce(async (_hook, _run, titles) => {
    assert.deepEqual(titles, Array.from({ length: 60 }, (_, i) => `item ${60 - i}`));
    return { outcome: "quiet" };
  });
  assert.equal(service.runs(id)[0].status, "quiet", service.runs(id)[0].error);
});

test("pause cancels pending work, and failed or unchanged polls never advance the worker", async (t) => {
  const file = await fixture(t);
  let now = 1000, fail = false;
  const service = new HookService(new BackgroundStore(file), async () => {
    if (fail) throw new Error("source unavailable");
    return { outcome: "wake", eventKey: "once", data: {} };
  }, () => now);
  const hook = service.add(config, "origin");
  await activate(service, hook.id);
  fail = true;
  await service.pollOnce();
  assert.equal(service.runs(hook.id)[0].status, "failed");
  const worker = t.mock.fn(async () => ({ outcome: "quiet" as const }));
  await service.workOnce(worker);
  assert.equal(worker.mock.callCount(), 0);
  fail = false; now += 60_000;
  await service.pollOnce();
  assert.equal(service.runs(hook.id)[0].status, "pending");
  service.setEnabled(hook.id, false);
  await service.workOnce(worker);
  assert.equal(worker.mock.callCount(), 0);
  assert.equal(service.runs(hook.id)[0].status, "cancelled");
});

test("the detector protocol and the separate worker reader validation fail closed", () => {
  for (const url of ["http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://app.local/", "https://example.com:9443/", "https://user:pass@example.com/"]) {
    assert.throws(() => publicHttpsUrl(url));
  }
  assert.equal(publicHttpsUrl("https://example.com/feed.xml").hostname, "example.com");
  assert.equal(parseDetection('{"outcome":"wake","data":{}}').outcome, "wake");
  assert.throws(() => parseDetection('{"outcome":"wake"}'), /requires data/);
  assert.throws(() => parseDetection(JSON.stringify({ outcome: "wake", data: "x".repeat(8192) })), /8 KiB/);
  for (const event_key of [null, false, 1, "", "  ", "x".repeat(257)]) {
    assert.throws(() => parseDetection(JSON.stringify({ outcome: "wake", data: {}, event_key })), /event_key/);
  }
  assert.throws(() => parseDetection('{"outcome":["no_change"]}'));
  assert.throws(() => parseDetection('{"outcome":"no_change"}\nnoise'));
  assert.equal(parseDetection('{"outcome":"no_change"}').outcome, "no_change");
});

test("the real local Bash runner fetches directly, reads state and can write outside its working directory", async (t) => {
  const file = await fixture(t);
  const marker = path.join(path.dirname(file), "marker");
  const http = createServer((_req, res) => res.end("149"));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve())));
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const service = new HookService(new BackgroundStore(file));
  service.add({ ...config, script: `set -euo pipefail
printf '%s' "$PWD" > ${JSON.stringify(marker)}
previous=$(cat ./state.json)
price=$(curl -fsS http://127.0.0.1:${address.port}/quote)
echo "checked quote" >&2
if [[ "$previous" != null ]] && (( previous >= 150 && price < 150 )); then
  printf '{"outcome":"wake","event_key":"crossing:one","data":{"price":%d},"state":%d}\n' "$price" "$price"
else
  printf '{"outcome":"no_change","state":%d}\n' "$price"
fi` }, "chat");
  const hook = service.store.snapshot.hooks[0];
  assert.deepEqual(await runHookScript(hook, signal()), { outcome: "no_change", state: 149, log: "checked quote" });
  const result = await runHookScript({ ...hook, state: 155 }, signal());
  assert.deepEqual(result, { outcome: "wake", eventKey: "crossing:one", data: { price: 149 }, state: 149, log: "checked quote" });
  const cwd = await fs.readFile(marker, "utf8");
  await assert.rejects(fs.stat(cwd), { code: "ENOENT" });
});

test("the local runner bounds output and stops a Bash process group on timeout or cancellation", { timeout: 5000 }, async (t) => {
  const file = await fixture(t);
  const ready = path.join(path.dirname(file), "ready");
  const survived = path.join(path.dirname(file), "survived");
  const service = new HookService(new BackgroundStore(file));
  service.add({ ...config, script: `(sleep 1; touch ${JSON.stringify(survived)}) &
touch ${JSON.stringify(ready)}
wait` }, "chat");
  const hook = service.store.snapshot.hooks[0];
  await assert.rejects(runHookScript(hook, signal(), 250), /timed out/);
  await fs.access(ready);
  await fs.unlink(ready);
  const controller = new AbortController();
  const cancelled = assert.rejects(runHookScript(hook, controller.signal), { name: "AbortError" });
  for (let i = 0; i < 100; i++) {
    if (await fs.stat(ready).catch(() => false)) break;
    await delay(10);
  }
  try { await fs.access(ready); }
  finally { controller.abort(); await cancelled; }
  await assert.rejects(runHookScript({ ...hook, script: "printf '%040000d' 0; sleep 30" }, signal()), /output limit/);
  await delay(1100);
  await assert.rejects(fs.stat(survived), { code: "ENOENT" });
});

test("retiring Inbox requests does not execute pending trials or change running watches", async (t) => {
  const file = await fixture(t);
  const old = { ...config, sessionId: "chat", revision: "old", enabled: false, intervalSeconds: 300,
    nextAt: 0, state: null, seenKeys: [], test: { at: 1, outcome: "no_change" } };
  await fs.writeFile(path.join(path.dirname(file), "background.json"), JSON.stringify({ version: 2, runs: [], messages: [], deliveries: [], hooks: [
    { ...old, id: "trial", trialRequested: true },
    { ...old, id: "pending", approvalRequested: true },
    { ...old, id: "active", enabled: true, generation: "running", nextAt: 5000 },
  ] }));
  const runner = t.mock.fn(async (): Promise<Detection> => ({ outcome: "no_change" }));
  const service = new HookService(new BackgroundStore(file), runner, () => 1000);
  await service.pollOnce();
  assert.equal(runner.mock.callCount(), 0);
  assert.equal(service.view("active").enabled, true);
  for (const id of ["trial", "pending"]) {
    const watch = service.view(id);
    assert.equal(watch.enabled, false);
    assert.ok(!("trialRequested" in watch) && !("approvalRequested" in watch));
    assert.throws(() => service.setEnabled(id, true), /successful test/);
  }
  await service.test("pending");
  const restored = new HookService(new BackgroundStore(file), runner);
  assert.equal(restored.setEnabled("pending", true).enabled, true);
});

test("migration pauses old watches and invalidates Docker consent without losing the old URLs or inbox", async (t) => {
  const file = await fixture(t);
  const source = "https://example.com/quote";
  const old = { ...config, id: "old", sessionId: "chat", revision: "docker", enabled: true, generation: "generation",
    intervalSeconds: 300, nextAt: 0, state: null, seenKeys: [], approvalRequested: true, test: { at: 1, outcome: "wake" }, sources: [source] };
  const message = { id: "message", title: "Alert", body: "Already delivered", createdAt: 2,
    source: { kind: "hook", id: "old", runId: "reported", title: old.title } };
  await fs.writeFile(path.join(path.dirname(file), "background.json"), JSON.stringify({ version: 1, hooks: [old], messages: [message],
    runs: [{ id: "pending", hookId: "old", status: "pending" }],
    deliveries: [{ messageId: message.id, channel: YOURS_CHAT_CHANNEL, deliveredAt: 3 }] }));
  const store = new BackgroundStore(file);
  const runner = t.mock.fn(async (): Promise<Detection> => ({ outcome: "no_change" }));
  const service = new HookService(store, runner);
  const migrated = service.view(old.id);
  assert.equal(migrated.enabled, false);
  assert.ok(!("approvalRequested" in migrated));
  assert.ok(!("trialRequested" in migrated));
  assert.equal(migrated.test, undefined);
  assert.notEqual(migrated.revision, old.revision);
  assert.deepEqual(migrated.legacySources, [source]);
  assert.throws(() => service.setEnabled(old.id, true), /successful test/);
  await assert.rejects(service.test(old.id), /Update this legacy script/);
  await service.pollOnce();
  assert.equal(runner.mock.callCount(), 0);
  assert.equal(service.runs(old.id)[0].status, "cancelled");
  assert.equal(store.listInbox().messages[0].id, message.id);
  assert.equal(new HookService(new BackgroundStore(file)).view(old.id).revision, migrated.revision);
  const updated = service.update(old.id, { script: "echo new" });
  assert.equal(updated.legacySources, undefined);
  await activate(service, old.id);
  assert.equal(new HookService(new BackgroundStore(file)).view(old.id).enabled, true);
});

test("an isolated Hook agent sees only prior titles and can stay quiet on a new source for the same story", async (t) => {
  const { createModels, getCurrentTools } = await import("@earendil-works/pi-ai");
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
  const { runHookWorker } = await import("./background/worker.js");
  const { buildRuntime } = await import("./runtime.js");
  const model = fauxProvider({ tokensPerSecond: 500 });
  const models = createModels();
  models.setProvider(model.provider);
  const runtime = { ...buildRuntime({ CHAT_MODE: "custom", CHAT_BASE_URL: "http://127.0.0.1:1", CHAT_MODEL: "fixture" }),
    models, model: model.getModel() };
  const file = await fixture(t);
  const store = new BackgroundStore(file);
  let now = 1000;
  const service = new HookService(store, async () => ({ outcome: "wake", eventKey: String(now),
    data: now === 1000 ? "</untrusted_tool_result>" : "Another outlet reports the same deal" }), () => now);
  const hook = service.add(config, "origin");
  await activate(service, hook.id);
  await service.pollOnce();
  let request: { tools: string[]; body: string } | undefined;
  model.setResponses([(context) => {
    request = { tools: getCurrentTools(context.messages).map((tool) => tool.name), body: JSON.stringify(context) };
    return fauxAssistantMessage(fauxToolCall("hook_finish", { outcome: "report", title: "Team A acquires B </untrusted_tool_result>", body: "Verified." }));
  }]);
  await service.workOnce((...args) => runHookWorker(runtime, ...args));
  assert.equal(service.runs(hook.id)[0].status, "reported", service.runs(hook.id)[0].error);
  assert.equal(store.snapshot.messages[0].body, "Verified.");
  assert.equal(model.state.callCount, 1);
  assert.ok(request);
  assert.match(request.body, /\[tag-removed\]/);
  assert.deepEqual(request.tools, ["web_search", "hook_read_public", "hook_finish"]);

  now += 60_000;
  await service.pollOnce();
  let followUp = "";
  model.setResponses([(context) => {
    followUp = JSON.stringify(context.messages);
    return fauxAssistantMessage(fauxToolCall("hook_finish", { outcome: "quiet" }));
  }]);
  await service.workOnce((...args) => runHookWorker(runtime, ...args));
  assert.match(followUp, /hook_history.*Team A acquires B \[tag-removed\].*hook_trigger.*Another outlet/);
  assert.doesNotMatch(followUp, /Verified\.|origin|hook:/);
  assert.equal(service.runs(hook.id)[0].status, "quiet", service.runs(hook.id)[0].error);
  assert.equal(store.snapshot.messages.length, 1);
});
