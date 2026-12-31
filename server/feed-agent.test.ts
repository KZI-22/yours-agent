import sharp from "sharp";
import { selectFeedCover } from "./feed-cover.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, type TextContent } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import {
  FEED_BODY_MAX_CHARS,
  FEED_POSTS_PER_BOARD_PER_DAY,
  FEED_POSTS_PER_RUN,
  buildFeedSystemPrompt,
  buildTaskPrompt,
  clipExtractText,
  createPublishTool,
  runBoardAgent,
  runFeedPass,
  trimTranscript,
  type BoardRunInput,
  type FeedPassOptions,
} from "./feed-agent.js";
import { DEFAULT_BOARD_ID, ensureFeedInitialized, listPosts, loadBoards, loadLedger, recentCoverage } from "./feed.js";
import { plannedRunAt } from "./feed-schedule.js";
import { FEED_WAKE_SETTLE_MS, feedRunState, startBoardNow, startFeedScheduler, wakeSettleDelayMs } from "./feed-scheduler.js";
import type { Runtime } from "./runtime.js";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-feed-agent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const runtime = {
  info: { contextWindow: 128_000, thinkingLevel: "medium" },
  model: { maxTokens: 8_192 },
  streamOptions: {},
} as unknown as Runtime;

function message(role: string, text: string): AgentMessage {
  const base = { role, content: [{ type: "text", text }], timestamp: 0 };
  if (role === "assistant") {
    return { ...base, stopReason: "stop", usage: { totalTokens: 0 } } as unknown as AgentMessage;
  }
  return base as unknown as AgentMessage;
}

test("trimTranscript keeps the opening task and the newest complete turns", () => {
  const messages: AgentMessage[] = [message("user", "task")];
  for (let turn = 0; turn < 6; turn += 1) {
    messages.push(message("assistant", `step ${turn} ${"x".repeat(400)}`));
    messages.push(message("toolResult", `result ${turn} ${"y".repeat(400)}`));
  }
  const kept = trimTranscript(messages, 600);
  assert.equal(kept[0].role, "user");
  // Cutting at an assistant boundary never leaves a tool result without its call.
  const firstNonUser = kept[1];
  assert.equal(firstNonUser.role, "assistant");
  for (let index = 2; index < kept.length; index += 1) {
    if (kept[index].role === "toolResult") assert.equal(kept[index - 1].role, "assistant");
  }
  assert.ok(kept.length < messages.length);
});

test("trimTranscript leaves a transcript under budget untouched", () => {
  const messages = [message("user", "task"), message("assistant", "done")];
  assert.deepEqual(trimTranscript(messages, 10_000), messages);
});

test("clipExtractText marks a truncated body", () => {
  assert.deepEqual(clipExtractText("short", 10), { text: "short", truncated: false });
  const clipped = clipExtractText("x".repeat(20), 10);
  assert.equal(clipped.truncated, true);
  assert.match(clipped.text, /^x{10}\n\[\.\.\. truncated: 10 characters\]$/);
});

function inputFor(root: string, overrides: Partial<BoardRunInput> = {}): BoardRunInput {
  return {
    runtime,
    memoryRoot: root,
    feedRoot: root,
    board: {
      id: "b1",
      name: "Board",
      description: "desc",
      createdAt: 0,
      updatedAt: 0,
    },
    seenUrls: new Set(["https://example.com/ok"]),
    sourceCovers: new Map(),
    postsSoFar: 0,
    now: Date.now(),
    ...overrides,
  };
}

function feedRuntime(responses: FauxResponseStep[]): Runtime {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  return { ...runtime, models, model: faux.getModel() };
}

test("installed skills are listed in the system prompt like Yours", () => {
  const prompt = buildFeedSystemPrompt([{
    name: "last30days-cn",
    description: "Research Chinese platforms from the last 30 days.",
    directory: "/skills/last30days-cn",
    files: ["scripts/last30days.py"],
    updatedAt: 0,
  }], { hotBoard: false });
  assert.match(prompt, /<available_skills>/);
  assert.match(prompt, /<name>last30days-cn<\/name>/);
  assert.match(prompt, /skill_view/);
  assert.match(prompt, /no user to answer questions/);
  assert.doesNotMatch(buildFeedSystemPrompt([], { hotBoard: false }), /<available_skills>/);
  assert.match(buildFeedSystemPrompt([], { hotBoard: true }), /call hot_board at least once/);
  assert.doesNotMatch(buildFeedSystemPrompt([], { hotBoard: false }), /call hot_board at least once/);
});

test("the default board derives a theme from context before searching", () => {
  const prompt = buildTaskPrompt(inputFor("/unused", {
    now: new Date(2026, 0, 1, 9).getTime(),
    board: {
      id: DEFAULT_BOARD_ID,
      name: "为你推荐",
      description: "根据长期记忆和你的互动，自动寻找你可能会关心的内容。",
      createdAt: 0,
      updatedAt: 0,
    },
  }), { hotBoard: true });
  assert.match(prompt, /^<task board="为你推荐">/);
  assert.match(prompt, /read taste\.md and memory\.md/);
  assert.match(prompt, /Every post must serve one of those domains/);
  assert.match(prompt, /call hot_board at least once/);
  assert.match(prompt, /last 7 days/);
  assert.match(prompt, /Context files \(read them with the read tool/);
  assert.ok(prompt.includes(`- memory.md: ${path.join("/unused", "memory.md")}`));
  assert.ok(prompt.includes(`- taste.md: ${path.join("/unused", "taste.md")}`));
  assert.ok(prompt.includes(`- interest_user.md: ${path.join("/unused", "interest_user.md")}`));
  assert.match(prompt, /interest_user\.md records topics/);
  assert.match(prompt, /This board:\n- \(none\)/);
  // Custom boards see coverage, not personal context files.
  const boardPrompt = buildTaskPrompt(inputFor("/unused"));
  assert.doesNotMatch(boardPrompt, /last 7 days|serve one of those domains/);
  assert.doesNotMatch(boardPrompt, /Context files/);
  assert.match(boardPrompt, /Recent headlines/);
  assert.match(boardPrompt, /must clearly belong to this board/);
  assert.doesNotMatch(boardPrompt, /call hot_board at least once/);
});

test("a triggered default-board run carries the focus topic", () => {
  const board = {
    id: DEFAULT_BOARD_ID,
    name: "为你推荐",
    description: "desc",
    createdAt: 0,
    updatedAt: 0,
  };
  const focused = buildTaskPrompt(
    inputFor("/unused", { board, focusTopic: "AI coding agents" }),
    { hotBoard: false },
  );
  assert.match(focused, /This run was triggered by a new user request: "AI coding agents"/);
  // A user-defined board ignores the focus: it only works from its description.
  const themed = buildTaskPrompt(inputFor("/unused", { focusTopic: "AI coding agents" }), {
    hotBoard: false,
  });
  assert.doesNotMatch(themed, /This run was triggered/);
});

test("a pass passes the focus topic to the default board", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const seen: Array<string | undefined> = [];
  await runFeedPass({
    runtime,
    memoryRoot: root,
    feedRoot: root,
    focusTopic: "AI coding agents",
    runBoard: async (input) => {
      seen.push(input.focusTopic);
      return { posts: [], stalled: false, error: null };
    },
  });
  assert.deepEqual(seen, ["AI coding agents"]);
});

test("a themed board sees its own recent headlines before the first model call without personal context", async (t) => {
  const root = tempRoot(t);
  const now = new Date(2026, 0, 1, 0, 5).getTime();
  const saved = { ...publishArgs(), boardId: "b1", createdAt: now - 1000, title: "League approves expansion", id: "p" };
  fs.writeFileSync(path.join(root, "posts.json"), JSON.stringify([
    saved, { ...saved, id: "old", title: "Stale event", createdAt: now - 31 * 86400000 },
    { ...saved, id: "other", boardId: DEFAULT_BOARD_ID, title: "Unrelated topic" },
  ]));
  const result = await runBoardAgent(inputFor(root, {
    now,
    runtime: feedRuntime([
      (context) => {
        const tools = context.messages.flatMap((entry) => entry.role === "system" ? entry.toolsAdded ?? [] : []);
        const names = tools.map(({ name }) => name);
        assert.equal(names.at(-1), "publish_post");
        for (const name of ["web_search", "web_extract", "read", "bash", "skill_view", "hot_board"]) {
          assert.ok(names.includes(name), `missing ${name}`);
        }
        assert.ok(!names.includes("read_context"));
        for (const name of ["memory", "react", "rail_tickets", "write", "edit", "monthly_note", "daily_note", "transcription"]) {
          assert.ok(!names.includes(name), `unexpected ${name}`);
        }
        assert.equal(new Set(names).size, names.length);
        const task = context.messages.at(-1);
        assert.equal(task?.role, "user");
        const prompt = typeof task.content === "string" ? task.content : (task.content[0] as TextContent).text;
        assert.match(prompt, /^<task board="Board">/);
        assert.match(prompt, /must clearly belong to this board/);
        assert.match(prompt, /<untrusted_tool_result tool="feed_history">/);
        assert.match(prompt, /2026-01-01 \| League approves expansion/);
        assert.doesNotMatch(prompt, /Context files|memory\.md:|Stale event|Unrelated topic|example\.com|Summary|Body/);
        return fauxAssistantMessage("Done");
      },
    ]),
  }));
  assert.deepEqual(result, { posts: [], stalled: false, error: null });
});

test("default board gets bounded, independent history for this board and other boards", async t => {
  const root = tempRoot(t);
  const now = Date.now();
  const row = { ...publishArgs(), boardId: DEFAULT_BOARD_ID, createdAt: now };
  const posts = Array.from({ length: 65 }, (_, i) => ({ ...row, id: `p${i}`, title: `Headline ${i}` }));
  fs.writeFileSync(path.join(root, "posts.json"), JSON.stringify([
    ...posts, { ...row, id: "other", boardId: "sports", title: "Other board event" },
  ]));
  const coverage = await recentCoverage(DEFAULT_BOARD_ID, now, root);
  assert.equal(coverage.board.length, 60);
  assert.equal(coverage.board[0].title, "Headline 64");
  assert.equal(coverage.board.at(-1)?.title, "Headline 5");
  const board = { ...inputFor(root).board, id: DEFAULT_BOARD_ID };
  const prompt = buildTaskPrompt(inputFor(root, { board, coverage }));
  assert.match(prompt, /Headline 64/);
  assert.match(prompt, /Other boards:[\s\S]*Other board event/);
  assert.doesNotMatch(prompt, /Headline 0|example\.com/);
  const system = buildFeedSystemPrompt([]);
  assert.match(system, /underlying event/);
  assert.match(system, /material, verified development/);
});

function publishArgs(overrides: Record<string, unknown> = {}) {
  return {
    title: "Title",
    summary: "Summary",
    body: "Body",
    sources: [{ title: "Ok", url: "https://example.com/ok" }],
    topics: ["agent"],
    why: "For you",
    ...overrides,
  };
}

async function execute(tool: ReturnType<typeof createPublishTool>, args: unknown) {
  return tool.execute("call-1", args as never, undefined);
}

test("publish_post rejects URLs this run never saw", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const tool = createPublishTool(inputFor(root));
  await assert.rejects(
    execute(tool, publishArgs({ sources: [{ title: "Made up", url: "https://invented.example/x" }] })),
    /did not appear in any search or extract result/,
  );
});

test("publish_post refuses a URL that was already published", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  await execute(createPublishTool(inputFor(root)), publishArgs());
  const [other] = await loadBoards(root);
  const tool = createPublishTool(inputFor(root, { board: other }));
  await assert.rejects(execute(tool, publishArgs()), /Already published/);
});

test("publish_post publishes at most one post per run", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const shared = inputFor(root, {
    seenUrls: new Set(["https://example.com/0", "https://example.com/1"]),
  });
  const tool = createPublishTool(shared);
  await execute(
    tool,
    publishArgs({
      title: "Title 0",
      sources: [{ title: "Ok", url: "https://example.com/0" }],
    }),
  );
  await assert.rejects(
    execute(
      tool,
      publishArgs({
        title: "One too many",
        sources: [{ title: "Ok", url: "https://example.com/1" }],
      }),
    ),
    /run already published/,
  );
  const posts = await listPosts("b1", root);
  assert.equal(posts.length, FEED_POSTS_PER_RUN);
  assert.equal(shared.postsSoFar, 1);
});

test("publish_post refuses a new run once the board hit today's limit", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const tool = createPublishTool(
    inputFor(root, { postsSoFar: FEED_POSTS_PER_BOARD_PER_DAY }),
  );
  await assert.rejects(execute(tool, publishArgs()), /already received .* posts today/);
});

test("publish_post attaches a reviewed primary cover", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const primary = "https://example.com/ok";
  const secondary = "https://example.com/secondary";
  const cover = { url: "https://cdn.example.com/cover.jpg", alt: "Cover" };
  const tool = createPublishTool(inputFor(root, {
    seenUrls: new Set([primary, secondary]),
    sourceCovers: new Map([[primary, [cover]]]),
  }), async (_runtime, _post, candidates) => candidates[0]);

  await execute(tool, publishArgs());
  const [post] = await listPosts("b1", root);
  assert.deepEqual(post.coverImage, { ...cover, sourceUrl: primary });
});

test("publish_post falls back to the first source with a cover", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const primary = "https://example.com/ok";
  const secondary = "https://example.com/secondary";
  const secondaryCover = { url: "https://cdn.example.com/secondary.jpg" };
  const tool = createPublishTool(inputFor(root, {
    seenUrls: new Set([primary, secondary]),
    sourceCovers: new Map([[secondary, [secondaryCover]]]),
  }), async (_runtime, _post, candidates) => candidates[0]);

  await execute(tool, publishArgs({
    sources: [{ title: "Primary", url: primary }, { title: "Secondary", url: secondary }],
  }));
  const [post] = await listPosts("b1", root);
  assert.deepEqual(post.coverImage, { ...secondaryCover, sourceUrl: secondary });
});

test("publish_post leaves a post without a cover when no source has one", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const primary = "https://example.com/ok";
  const secondary = "https://example.com/secondary";
  const tool = createPublishTool(inputFor(root, {
    seenUrls: new Set([primary, secondary]),
    sourceCovers: new Map(),
  }));

  await execute(tool, publishArgs({
    sources: [{ title: "Primary", url: primary }, { title: "Secondary", url: secondary }],
  }));
  const [post] = await listPosts("b1", root);
  assert.equal(post.coverImage, undefined);
});

test("a run skips boards that already hit today's limit", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const now = Date.now();
  const board = (await loadBoards(root))[0];
  const calls: BoardRunInput[] = [];
  const result = await runFeedPass({
    runtime,
    memoryRoot: root,
    feedRoot: root,
    now,
    runBoard: async (input) => {
      calls.push(input);
      return { posts: [], stalled: false, error: null };
    },
  });
  assert.equal(result.boards, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].board.id, board.id);
  // Nothing published today means the board still has its full budget.
  assert.equal(calls[0].postsSoFar, 0);
  assert.equal(result.posts.length, 0);
  assert.deepEqual(result.errors, []);
});

test("a failing board is reported without stopping the pass", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const { createBoard } = await import("./feed.js");
  await createBoard({ name: "Second", description: "desc" }, root);
  const seen: string[] = [];
  const result = await runFeedPass({
    runtime,
    memoryRoot: root,
    feedRoot: root,
    runBoard: async (input) => {
      seen.push(input.board.name);
      if (input.board.name === "为你推荐") throw new Error("model unavailable");
      return { posts: [], stalled: false, error: null };
    },
  });
  assert.deepEqual(seen, ["为你推荐", "Second"]);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /model unavailable/);
});

test("the plan runs every slot and catches up inside the day's window", () => {
  const times = [8, 10, 12, 14, 16, 18, 20, 22].map((hour) => hour * 60);
  const at = (hour: number, minute = 0, day = 9) =>
    new Date(2026, 11, day, hour, minute, 0, 0).getTime();
  // Never run: wait for the first slot, or run now when one has passed.
  assert.equal(plannedRunAt(at(7, 30), null, times), at(8));
  assert.equal(plannedRunAt(at(9, 30), null, times), at(9, 30));
  // The morning slot is done: wait for the next one.
  assert.equal(plannedRunAt(at(9, 30), at(8, 5), times), at(10));
  // A slot that elapsed while the machine was busy runs immediately.
  assert.equal(plannedRunAt(at(10, 30), at(8, 5), times), at(10, 30));
  // After the last slot, wait for tomorrow's first.
  assert.equal(plannedRunAt(at(23), at(22, 5), times), at(8, 0, 10));
  assert.equal(plannedRunAt(at(22) + 25, at(20, 1), times), at(22) + 25);
  // A last slot missed after 22:00 is not caught up outside the window.
  assert.equal(plannedRunAt(at(22, 30), at(21), times), at(8, 0, 10));
  // Last run was yesterday: today's first slot is still due.
  assert.equal(plannedRunAt(at(7, 30), at(8, 0, 8), times), at(8));
});

test("a new board gets one immediate pass without moving the global slots", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const [board] = await loadBoards(root);
  const seen: FeedPassOptions[] = [];
  assert.equal(startBoardNow(board, { getRuntime: () => null }), false);
  const started = startBoardNow(board, {
    getRuntime: () => runtime,
    feedRoot: root,
    memoryRoot: root,
    focusTopic: "AI coding agents",
    runPass: async (options) => {
      seen.push(options);
      assert.equal(options.focusTopic, "AI coding agents");
      assert.deepEqual((await options.listBoards?.())?.map((item) => item.id), [board.id]);
      return { boards: 1, posts: [], errors: [] };
    },
  });
  assert.equal(started, true);
  assert.equal(feedRunState().running, true);
  const deadline = Date.now() + 1_000;
  while (feedRunState().running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(feedRunState().running, false);
  assert.equal(seen.length, 1);
  // The one-off run does not consume a scheduled slot.
  assert.deepEqual(await loadLedger(root), { lastRunAt: null, lastError: null });
});

test("the post body limit the prompt promises matches the storage guard", () => {
  assert.equal(FEED_BODY_MAX_CHARS, 2_000);
});

test("a timer that fired after system sleep waits before it starts a pass", () => {
  const due = new Date(2026, 11, 10, 8, 0, 0, 0).getTime();
  // On time, or late by nothing that could mean sleep: run the check now.
  assert.equal(wakeSettleDelayMs(due, due), null);
  assert.equal(wakeSettleDelayMs(due, due + 1_000), null);
  assert.equal(wakeSettleDelayMs(due, due + FEED_WAKE_SETTLE_MS), null);
  // Late beyond the settle window: the machine slept, so wait one window.
  assert.equal(wakeSettleDelayMs(due, due + FEED_WAKE_SETTLE_MS + 1), FEED_WAKE_SETTLE_MS);
  assert.equal(wakeSettleDelayMs(due, due + 8 * 60_000), FEED_WAKE_SETTLE_MS);
});

test("vision reviews one image at a time and stops downloading at the first match", async () => {
  const bytes = await sharp({ create: {
    width: 1024, height: 600, channels: 3, background: "white",
  } }).png().toBuffer();
  const candidates = ["a", "a", "b", "c", "d", "e", "f"].map((name) => ({
    url: "https://images.example/" + name, sourceUrl: "https://example.org/" + name,
  }));
  const cases = [
    { answers: ["1"], expected: candidates[0], paths: ["/a"] },
    { answers: ["0", "1"], expected: candidates[2], paths: ["/a", "/b"] },
    { answers: ["[1]", "2", "invalid", " 1 "], expected: candidates[4], paths: ["/a", "/b", "/c", "/d"] },
    { answers: ["0", "0", "0", "0", "0"], expected: undefined, paths: ["/a", "/b", "/c", "/d", "/e"] },
    { answers: ["1"], broken: true, expected: candidates[2], paths: ["/a", "/b"] },
  ];
  for (const { answers, expected, paths, broken } of cases) {
    const downloads: string[] = [];
    const imageCounts: number[] = [];
    const steps: FauxResponseStep[] = answers.map((answer): FauxResponseStep => (context) => {
      const message = context.messages.at(-1);
      const parts = message?.role === "user" && Array.isArray(message.content) ? message.content : [];
      imageCounts.push(parts.filter((part) => part.type === "image" && part.mimeType === "image/jpeg").length);
      return fauxAssistantMessage(answer);
    });
    const vision = feedRuntime(steps);
    vision.info = { ...vision.info, vision: true };
    const selected = await selectFeedCover(vision, publishArgs(), candidates, new AbortController().signal,
      async (url) => {
        downloads.push(url.pathname);
        return broken && url.pathname === "/a" ? Buffer.from("bad image") : bytes;
      });
    assert.deepEqual(downloads, paths);
    assert.deepEqual(imageCounts, answers.map(() => 1));
    assert.equal(selected, expected);
  }
});

test("the review deadline covers the whole list and user cancellation propagates", async (t) => {
  const timeout = AbortSignal.timeout;
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 20_000 ? deadline.signal : timeout(ms));
  const vision = feedRuntime([]);
  vision.info = { ...vision.info, vision: true };
  const candidates = ["a", "b"].map((name) => ({
    url: "https://images.example/" + name, sourceUrl: "https://example.org/" + name,
  }));
  const user = new AbortController();
  let downloads = 0;
  const review = (controller: AbortController, signal: AbortSignal) =>
    selectFeedCover(vision, publishArgs(), candidates, signal, async (_url, signal) => {
      downloads++;
      controller.abort();
      signal.throwIfAborted();
      return Buffer.alloc(0);
    });
  await assert.rejects(review(user, user.signal), /abort/i);
  assert.equal(downloads, 1);
  const selected = await review(deadline, new AbortController().signal);
  assert.equal(selected, undefined);
  assert.equal(downloads, 2);
});

test("text-only feeds skip image downloads and a cancelled review cannot publish", async (t) => {
  let downloaded = false;
  const controller = new AbortController();
  const cover = { url: "https://example.com/p.png", sourceUrl: "https://example.com/ok" };
  assert.equal(await selectFeedCover(runtime, publishArgs(), [cover], controller.signal, async () => {
    downloaded = true;
    return Buffer.alloc(0);
  }), undefined);
  assert.equal(downloaded, false);
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const tool = createPublishTool(inputFor(root, { signal: controller.signal }), async () => {
    controller.abort();
    return cover;
  });
  await assert.rejects(execute(tool, publishArgs()), /abort/i);
  assert.deepEqual(await listPosts("b1", root), []);
});

test("feed shares the deadline clock; failed passes do not spin or rerun the same slot on restart", async t => {
  const root = tempRoot(t);
  const start = new Date(2026, 11, 29, 9, 59, 55).getTime();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
  fs.writeFileSync(path.join(root, "ledger.json"), JSON.stringify({ lastRunAt: start - 60_000, lastError: null }));
  assert.equal((await loadLedger(root)).lastRunAt, start - 60_000);
  const runPass = t.mock.fn(async () => { throw new Error("offline"); });
  const options = { getRuntime: () => runtime, runPass, feedRoot: root, times: [600, 720], startDelayMs: 1 };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const stop = startFeedScheduler(options);
  await tick(1);
  await tick(4_998);
  assert.equal(runPass.mock.callCount(), 0);
  await tick(1);
  assert.equal(runPass.mock.callCount(), 1);
  assert.equal((await loadLedger(root)).lastRunAt, start + 5_000);
  assert.ok((await loadLedger(root)).lastError);
  await stop();
  const restart = startFeedScheduler(options);
  await tick(1);
  await tick(60_000);
  assert.equal(runPass.mock.callCount(), 1);
  await restart();
  await tick(2 * 60 * 60_000);
  assert.equal(runPass.mock.callCount(), 1);
});
