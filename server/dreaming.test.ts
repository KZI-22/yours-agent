import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createModels, getCurrentTools } from "@earendil-works/pi-ai";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { backgroundStore } from "./background/store.js";
import { readAlignment, writeAlignment } from "./alignment.js";
import {
  emptyDreamLedger,
  readDreamLedger,
  writeDreamLedger,
} from "./dreaming-ledger.js";
import { updateSessionState } from "./consolidation-ledger.js";
import { dreamHistory } from "./dreaming-history.js";
import { runDreamPass, type DreamPassOptions } from "./dreaming.js";
import { nextDreamSlot, startDreamScheduler } from "./dreaming-scheduler.js";
import type { Runtime } from "./runtime.js";
import type { Session } from "./store.js";

const at = (day: number, hour = 0) => new Date(2026, 11, day, hour).getTime();
const firstGuide = "# Alignment\n- Lead with the conclusion.\n";
const done = () => fauxAssistantMessage("Done");
const keep = (reason: string) => fauxAssistantMessage(fauxToolCall("alignment", { reason }));
const readLog = (root: string) => fs.readFileSync(path.join(root, "dreaming-log.md"), "utf8");
function response(content: string) {
  return fauxAssistantMessage(fauxToolCall("alignment", { content }), {
    stopReason: "toolUse",
  });
}
function setup(t: TestContext, responses: FauxResponseStep[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-dream-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const runtime = {
    models,
    model: faux.getModel(),
    info: { contextWindow: 128_000 },
    streamOptions: {},
  } as Runtime;
  const session: Session = {
    id: "test",
    title: "private title",
    createdAt: at(1),
    updatedAt: at(1),
    messages: [],
    piMessages: ["hidden archive"],
  };
  function append(text: string, i: number) {
    session.messages.push(
      { role: "user", content: text, createdAt: at(i), id: `u${i}` },
      {
        role: "assistant",
        content: "Okay",
        thinking: "private thoughts",
        createdAt: at(i, 1),
        id: `a${i}`,
      },
    );
  }
  append("Please lead with the conclusion.", 1);
  const options: DreamPassOptions = {
    root,
    runtime,
    listSessions: () => [session],
    signal: new AbortController().signal,
    ledger: emptyDreamLedger(),
    shouldPause: () => false,
  };
  return { options, session, append, runtime, root };
}

test("restricted loop receives original messages, no hidden fields or incomplete tail", async (t) => {
  const { options, root, session } = setup(t, [
    (context) => {
      assert.deepEqual(
        getCurrentTools(context.messages).map((tool) => tool.name),
        ["transcription", "memory", "soul", "relationships", "alignment"],
      );
      const raw = JSON.stringify(context.messages);
      assert.match(raw, /Please lead with the conclusion/);
      assert.doesNotMatch(
        raw,
        /hidden archive|private thoughts|unfinished|private title/,
      );
      const tool = getCurrentTools(context.messages).find((tool) => tool.name === "alignment")!;
      const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
      assert.deepEqual(Object.keys(schema.properties), ["content", "reason"]);
      assert.deepEqual(schema.required ?? [], []);
      return response(firstGuide);
    },
    done(),
  ]);
  session.messages.push({
    role: "user",
    content: "unfinished",
    createdAt: at(2),
    id: "u2",
  });
  assert.equal(await runDreamPass(options), "updated");
  assert.match(readAlignment(root).content, /Lead with the conclusion/);
  assert.equal(
    (await readDreamLedger(root)).sessions.test.processedThrough,
    "a1",
  );
  assert.equal(fs.existsSync(path.join(root, "consolidation.json")), false);
  assert.equal(
    await runDreamPass({ ...options, ledger: await readDreamLedger(root) }),
    "empty",
  );
});

test("updates log only lengths; an explicit reason advances progress without rewriting the guide", async (t) => {
  const letter = `Dear future me,\n\n${"Start with the answer, then explain why. ".repeat(10)}\n\n## When we disagree\n\nBe honest.`;
  const { options, root, append } = setup(t, [
    (context) => {
      const message = context.messages.at(-1)!;
      assert.equal(message.role, "user");
      const payload = JSON.parse(String(message.content));
      assert.equal(payload.guide, firstGuide);
      assert.deepEqual(Object.keys(payload).sort(), ["guide", "transcript"]);
      return response(letter);
    },
    done(),
    keep("已有指南涵盖了这项偏好。"),
    done(),
    (context) => {
      assert.doesNotMatch(JSON.stringify(context.messages), /已有指南涵盖/);
      return keep("没有新的交互偏好。");
    },
    done(),
  ]);
  await writeAlignment(firstGuide, readAlignment(root).revision, root);
  assert.equal(await runDreamPass(options), "updated");
  const saved = readAlignment(root);
  assert.equal(saved.content, letter);
  assert.ok(readLog(root).includes(`指南长度：${firstGuide.length} → ${letter.length} / 5000`));
  append("Thanks", 2);
  assert.equal(await runDreamPass(options), "unchanged");
  assert.equal(readAlignment(root).updatedAt, saved.updatedAt);
  assert.equal((await readDreamLedger(root)).sessions.test.processedThrough, "a2");
  const log = readLog(root);
  assert.equal(log.match(/^# Dreaming Log$/gm)?.length, 1);
  assert.equal(log.match(/^## /gm)?.length, 2);
  assert.match(log, /结果：未更新/);
  assert.match(log, /原因：已有指南涵盖了这项偏好。/);
  assert.doesNotMatch(log, /Dear future me|Thanks|Please lead/);
  append("Okay", 3);
  assert.equal(await runDreamPass(options), "unchanged");
});

test("look back, consult profiles, rewrite, reread and revise before a single commit", async (t) => {
  const final = "Distinguish discussion from delegation.";
  const { options, root, session, append } = setup(t, [
    (context) => {
      assert.doesNotMatch(
        JSON.stringify(context.messages),
        /Please lead|Profile fact|My personality/,
      );
      return fauxAssistantMessage([
        fauxToolCall("transcription", { query: "CONCLUSION" }),
        fauxToolCall("memory", {}),
        fauxToolCall("soul", {}),
      ]);
    },
    (context) => {
      const raw = JSON.stringify(context.messages);
      assert.match(raw, /Please lead with the conclusion/);
      assert.match(raw, /Profile fact/);
      assert.match(raw, /My personality/);
      assert.doesNotMatch(raw, /private thoughts|private title|hidden archive|unfinished/);
      return fauxAssistantMessage([
        fauxToolCall("transcription", { number: 2 }),
        fauxToolCall("alignment", { content: firstGuide }),
        fauxToolCall("alignment", {}),
      ]);
    },
    (context) => {
      const results = context.messages.filter((m) => m.role === "toolResult");
      assert.match(JSON.stringify(results.at(-3)), /Okay/);
      assert.doesNotMatch(JSON.stringify(results), /private thoughts/);
      const latest = results.at(-1)!.content[0];
      assert.equal(latest.type, "text");
      assert.equal(JSON.parse(latest.text), firstGuide);
      assert.equal(readAlignment(root).content, "Original");
      return response(final);
    },
    () => {
      assert.equal(readAlignment(root).content, "Original");
      assert.equal(options.ledger.sessions.test.processedThrough, "a1");
      return done();
    },
  ]);
  await writeAlignment("Original", readAlignment(root).revision, root);
  fs.writeFileSync(path.join(root, "memory.md"), "Profile fact");
  fs.writeFileSync(path.join(root, "soul.md"), "My personality");
  updateSessionState(options.ledger, "test", "a1", at(1, 1), 2, at(1, 2));
  append("Let's discuss.", 2);
  session.messages.push({ id: "u3", role: "user", content: "unfinished", createdAt: at(3) });
  assert.equal(await runDreamPass(options), "updated");
  assert.equal(readAlignment(root).content, final);
  assert.equal(options.ledger.sessions.test.processedThrough, "a2");
});

test("history pages across sessions are bounded, anonymous and exclude unfinished tails", (t) => {
  const { session, append } = setup(t);
  for (let i = 2; i <= 6; i++) append("More feedback", i);
  const text = "x".repeat(3999) + "🐳 end";
  const history = dreamHistory([
    session,
    {
      ...session,
      id: "private id",
      messages: [
        { id: "old", role: "assistant", content: text, createdAt: at(7) },
        { id: "new", role: "user", content: "unfinished", createdAt: at(8) },
      ],
    },
  ]);
  const seen = new Set<number>();
  const page = history.browse({}, seen)!;
  assert.ok(page.matches);
  assert.equal(page.matches.length, 8);
  assert.doesNotMatch(JSON.stringify(page), /private|unfinished/);
  const older = history.browse({ before: page.nextBefore!, session: 1 }, seen)!;
  assert.ok(older.matches);
  assert.deepEqual(
    older.matches.map((m) => m.number),
    [5, 4, 3, 2, 1],
  );
  const start = history.browse({ number: 13 }, seen)!;
  assert.ok("message" in start);
  const end = history.browse({ number: 13, offset: start.nextOffset! }, seen)!;
  assert.ok("message" in end);
  assert.equal(start.message + end.message, text);
  assert.equal(end.nextOffset, null);
  assert.equal(history.browse({ number: 14 }, seen), null);
});

test("a failed later turn, cancellation or activity cannot publish an intermediate draft", async (t) => {
  for (const reason of ["error", "abort", "activity", "regenerate"]) {
    let busy = false;
    const controller = new AbortController();
    const { options, root, session, append } = setup(t, [
      fauxAssistantMessage([
        fauxToolCall("transcription", { number: 1 }),
        fauxToolCall("alignment", { content: firstGuide }),
      ]),
      () => {
        if (reason === "error") return fauxAssistantMessage("Done", { stopReason: "error" });
        if (reason === "abort") controller.abort();
        if (reason === "activity") busy = true;
        if (reason === "regenerate") session.messages[0] = { ...session.messages[0], id: "new" };
        return response("Still not final.");
      },
    ]);
    updateSessionState(options.ledger, "test", "a1", at(1, 1), 2, at(1, 2));
    append("New discussion", 2);
    options.signal = controller.signal;
    options.shouldPause = () => busy;
    const before = readAlignment(root);
    const pass = runDreamPass(options);
    if (reason === "activity" || reason === "regenerate") assert.equal(await pass, "paused");
    else await assert.rejects(pass);
    assert.equal(readAlignment(root).revision, before.revision);
    assert.equal(fs.existsSync(path.join(root, "dreaming-log.md")), false);
    assert.equal(options.ledger.sessions.test.processedThrough, "a1");
  }
});

for (const [limit, window] of [
  ["output", 128_000],
  ["context", 8_000],
] as const) {
  test(`exhausting the ${limit} budget discards the draft and stops inference`, async (t) => {
    let requests = 0;
    const { options, root } = setup(
      t,
      Array.from({ length: 25 }, () => () => {
        requests++;
        return response("x".repeat(4500));
      }),
    );
    options.runtime.info.contextWindow = window;
    const before = readAlignment(root);
    await assert.rejects(runDreamPass(options), /budget exhausted/);
    assert.ok(requests > 1 && requests < 25);
    assert.equal(readAlignment(root).revision, before.revision);
    assert.deepEqual(options.ledger.sessions, {});
  });
}

test("legacy cursors survive without replaying transcripts or promoting private candidates", async (t) => {
  const { options, root, append } = setup(t, [(context) => {
    const raw = JSON.stringify(context.messages);
    assert.doesNotMatch(raw, /Please lead with the conclusion|unconfirmed hint/);
    assert.match(raw, /New feedback/);
    return response(firstGuide);
  }, done()]);
  updateSessionState(options.ledger, "test", "a1", at(1, 1), 2, at(1, 2));
  const previous = { ...options.ledger, lastResult: "updated", lastSuccessAt: at(2), nextSlot: at(3) };
  const file = path.join(root, "dreaming.json");
  fs.writeFileSync(file, JSON.stringify({
    ...previous, revision: "old", managed: ["old"], removed: [],
    candidates: [{ text: "unconfirmed hint", source: "old" }],
  }));
  options.ledger = await readDreamLedger(root);
  assert.deepEqual(options.ledger, previous);
  assert.equal(await runDreamPass(options), "empty");
  append("New feedback", 2);
  assert.equal(await runDreamPass(options), "updated");
  assert.equal(options.ledger.sessions.test.processedCount, 4);
  assert.deepEqual(await readDreamLedger(root), options.ledger);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).revision, "old");
});

test("a concurrent hand edit wins over a stale replacement", async (t) => {
  const { options, root, append } = setup(t, [response(firstGuide), done()]);
  await runDreamPass(options);
  append("Another message", 2);
  await assert.rejects(
    runDreamPass({
      ...options,
      runAgent: async (input) => {
        await writeAlignment(
          "new manual version",
          readAlignment(root).revision,
          root,
        );
        return { content: input.guide + "Stale advice" };
      },
    }),
  );
  assert.equal(
    (await readDreamLedger(root)).sessions.test.processedThrough,
    "a1",
  );
  assert.equal(readAlignment(root).content, "new manual version");
  assert.equal(readLog(root).match(/^## /gm)?.length, 1);
});

test("oversized turns are paged without clipping, failure replays only the unfinished batch", async (t) => {
  const { options, append, root } = setup(t);
  options.runtime.info.contextWindow = 16_000;
  const text = "long 🐳\n".repeat(1300);
  append(text, 2);
  let count = 0;
  await assert.rejects(
    runDreamPass({
      ...options,
      runAgent: async (input) => {
        count++;
        if (count === 3) {
          assert.equal(input.guide, "Draft page two");
          throw new Error("model error");
        }
        return { content: count === 1 ? firstGuide : "Draft page two" };
      },
    }),
    /model error/,
  );
  assert.equal(
    (await readDreamLedger(root)).sessions.test.processedThrough,
    "a1",
  );
  assert.equal(readAlignment(root).content, firstGuide);
  assert.equal(readLog(root).match(/^## /gm)?.length, 1);
  let seen = "";
  await runDreamPass({
    ...options,
    runAgent: async (input) => {
      seen += input.records
        .filter((r) => r.speaker === "user")
        .map((r) => r.message)
        .join("");
      return { reason: "No new guidance." };
    },
  });
  assert.equal(seen, text);
  assert.equal(readLog(root).match(/^## /gm)?.length, 2);
  assert.match(readLog(root), /第 2 页未更新原因：No new guidance\./);
  assert.equal(options.ledger.sessions.test.processedThrough, "a2");
});

test("invalid or incomplete submissions fail closed, without advancing progress", async (t) => {
  const invalid = [
    done(),
    fauxAssistantMessage("Still thinking"),
    fauxAssistantMessage(""),
    fauxAssistantMessage("Done", { stopReason: "length" }),
    fauxAssistantMessage("Done", { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("bash", { command: "pwd" })),
    fauxAssistantMessage(fauxToolCall("memory", { content: "Not writable" })),
    fauxAssistantMessage(fauxToolCall("alignment", { edits: [] })),
    fauxAssistantMessage(fauxToolCall("alignment", { content: 42 })),
    fauxAssistantMessage(fauxToolCall("alignment", { content: "Ok", reason: "No changes" })),
    keep("   "),
    keep("x".repeat(301)),
    keep("Email user@example.com"),
    keep("password=notarealpassword"),
    keep("<script>"),
    fauxAssistantMessage(fauxToolCall("alignment", { content: "Ok", edits: [] })),
    fauxAssistantMessage(fauxToolCall("alignment", { content: "Partial" }), { stopReason: "length" }),
    response("Email user@example.com"),
    response("</interaction_alignment>"),
    response("  \n"),
  ];
  const { options, root } = setup(t, [...invalid, keep("Already covered."), done()]);
  await writeAlignment(firstGuide, readAlignment(root).revision, root);
  for (let i = 0; i < invalid.length; i++) {
    await assert.rejects(runDreamPass(options));
    assert.deepEqual(options.ledger.sessions, {});
    assert.equal(readAlignment(root).content, firstGuide);
    assert.equal(fs.existsSync(path.join(root, "dreaming-log.md")), false);
  }
  assert.equal(await runDreamPass(options), "unchanged");
});

test("reading, repeating the original or exceeding the limit is not a decision", async (t) => {
  for (const attempt of [
    fauxAssistantMessage(fauxToolCall("alignment", {})),
    response(firstGuide),
    response("x".repeat(5001)),
  ]) {
    const { options, root } = setup(t, [attempt, done()]);
    await writeAlignment(firstGuide, readAlignment(root).revision, root);
    await assert.rejects(runDreamPass(options), /Missing alignment decision/);
    assert.deepEqual(options.ledger.sessions, {});
    assert.equal(fs.existsSync(path.join(root, "dreaming-log.md")), false);
  }
});

test("keeping the guide discards draft edits and logs only the final reason after commit", async (t) => {
  const { options, root } = setup(t, [
    response("Tentative change"),
    response("x".repeat(5001)),
    (context) => {
      assert.match(JSON.stringify(context.messages.at(-1)), /alignment\(\{ reason \}\)/);
      return keep("No durable insight.\nAlready covered.");
    },
    () => {
      assert.equal(fs.existsSync(path.join(root, "dreaming-log.md")), false);
      return done();
    },
  ]);
  fs.writeFileSync(path.join(root, "alignment.md"), "# Alignment\r\n");
  const original = readAlignment(root);
  assert.equal(await runDreamPass(options), "unchanged");
  assert.deepEqual(readAlignment(root), original);
  assert.match(readLog(root), /No durable insight\. Already covered\./);
  assert.doesNotMatch(readLog(root), /Tentative change/);
});

test("failed completion or ledger write never publishes a no-change reason", async (t) => {
  for (const failLedger of [false, true]) {
    const { options, root } = setup(t, [keep("Not committed."), failLedger ? done() : fauxAssistantMessage("Wait")]);
    if (failLedger) t.mock.method(backgroundStore, "saveWorkerLedger", () => { throw new Error("Disk full"); });
    await assert.rejects(runDreamPass(options));
    assert.deepEqual(options.ledger.sessions, {});
    assert.equal(fs.existsSync(path.join(root, "dreaming-log.md")), false);
  }
});

test("a log failure cannot replay a committed reflection", async (t) => {
  const { options, root } = setup(t, [keep("Already covered."), done()]);
  fs.mkdirSync(path.join(root, "dreaming-log.md"));
  assert.equal(await runDreamPass(options), "unchanged");
  assert.equal(await runDreamPass(options), "empty");
  assert.equal((await readDreamLedger(root)).sessions.test.processedThrough, "a1");
});

test("an over-limit replacement reports counts and the full current draft, then accepts a trimmed retry", async (t) => {
  const trimmed = "# Alignment\n- Lead with the conclusion.\n- Stay brief.\n";
  const { options, root } = setup(t, [
    () => response(readAlignment(root).content + "x".repeat(5001)),
    (context) => {
      const result = context.messages.filter((m) => m.role === "toolResult").at(-1)!;
      const first = result.content[0];
      assert.equal(first.type, "text");
      const report = JSON.parse(first.text);
      const current = readAlignment(root).content;
      const attempted = current.length + 5001;
      const overflow = attempted - 5_000;
      const num = (n: number) => n.toLocaleString("en-US");
      assert.ok(
        report.includes(
          `alignment.md is at ${num(current.length)}/${num(5_000)} characters. This replacement is ${num(attempted)} characters (+${num(5001)}), exceeding the limit by ${num(overflow)}.`,
        ),
      );
      assert.ok(report.includes(`## Current draft\n${current}`));
      assert.equal(readAlignment(root).content, current);
      return response(trimmed);
    },
    done(),
  ]);
  await writeAlignment(firstGuide, readAlignment(root).revision, root);
  assert.equal(await runDreamPass(options), "updated");
  assert.equal(readAlignment(root).content, trimmed);
  assert.equal(options.ledger.sessions.test.processedThrough, "a1");
});

test("returning user pauses at batch boundaries and deleted sessions cannot commit", async (t) => {
  const { options, append, session } = setup(t);
  updateSessionState(options.ledger, "test", "a1", at(1, 1), 2, at(1, 2));
  append("x".repeat(61000), 2);
  let busy = false;
  assert.equal(
    await runDreamPass({
      ...options,
      shouldPause: () => busy,
      runAgent: async () => {
        busy = true;
        return { reason: "No changes." };
      },
    }),
    "paused",
  );
  assert.equal(options.ledger.sessions.test.processedThrough, "a1");
  assert.equal(
    await runDreamPass({
      ...options,
      runAgent: async () => {
        session.messages = [];
        return { reason: "No changes." };
      },
    }),
    "paused",
  );
  assert.equal(options.ledger.sessions.test.processedThrough, "a1");
});

test("first install waits for night, including custom windows crossing midnight", () => {
  assert.equal(nextDreamSlot(at(5, 12), 0, true), at(6));
  assert.equal(nextDreamSlot(at(5, 2), 0, true), at(5));
  assert.equal(nextDreamSlot(at(5, 2), 23 * 60, true), at(4, 23));
  assert.equal(nextDreamSlot(at(5, 2), 0), at(6));
});

async function settled(isRunning: () => boolean) {
  for (let i = 0; i < 100 && isRunning(); i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isRunning(), false);
}

test("restart coalesces overdue nights, waits for idle, retries once an hour and schedules tomorrow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: at(9, 12) });
  const { runtime, root } = setup(t);
  await writeDreamLedger(root, { ...emptyDreamLedger(), nextSlot: at(4) });
  let calls = 0;
  const scheduler = await startDreamScheduler({
    root,
    getRuntime: () => runtime,
    isBusy: () => false,
    enabled: true,
    minutes: 0,
    idleMs: 30 * 60_000,
    listSessions: () => [],
    runPass: async () => {
      if (++calls === 1) throw new Error("test failure");
      return "empty";
    },
  });
  t.after(() => scheduler.stop());
  scheduler.activity();
  t.mock.timers.tick(30_000);
  assert.equal(calls, 0);
  t.mock.timers.tick(900_000);
  assert.equal(calls, 0);
  t.mock.timers.tick(900_000);
  assert.equal(calls, 1);
  await settled(() => scheduler.status().running);
  assert.equal(scheduler.status().lastResult, "failed");
  t.mock.timers.tick(3600_000);
  await settled(() => scheduler.status().running);
  assert.equal(calls, 2);
  assert.equal(scheduler.status().nextRunAt, at(10));
  assert.equal((await readDreamLedger(root)).nextSlot, at(10));
});

test("manual runs are single-flight, disabled or active chats suppress starts", async (t) => {
  const { runtime, root } = setup(t);
  let busy = true;
  const opts = {
    root,
    getRuntime: () => runtime,
    isBusy: () => busy,
    listSessions: () => [],
  };
  const scheduler = await startDreamScheduler({ ...opts, enabled: true });
  assert.equal(scheduler.run(), false);
  busy = false;
  assert.equal(scheduler.run(), true);
  assert.equal(scheduler.run(), false);
  await settled(() => scheduler.status().running);
  assert.equal(scheduler.status().lastResult, "empty");
  await scheduler.stop();
  const disabled = await startDreamScheduler({ ...opts, enabled: false });
  assert.equal(disabled.run(), false);
  await disabled.stop();
});

test("a corrupt progress file disables dreaming without resetting cursors or crashing startup", async t => {
  const { root, runtime } = setup(t);
  const file = path.join(root, "dreaming.json");
  fs.writeFileSync(file, "{");
  const scheduler = await startDreamScheduler({ root, getRuntime: () => runtime, isBusy: () => false });
  assert.equal(scheduler.status().enabled, false);
  assert.equal(scheduler.run(), false);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  await scheduler.stop();
});
