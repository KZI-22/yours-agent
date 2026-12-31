/**
 * Feed storage: user-defined activity boards and the posts the feed agent
 * publishes into them.
 *
 * FEED_DIR holds boards.json and feedback.jsonl. SQLite owns posts and
 * scheduled progress, scoped to that directory. posts.json is import-only.
 *
 * Boards used to live in the browser's localStorage; they are migrated once
 * through POST /api/feed/boards/migrate, after which the backend is the only
 * source of truth. One mutation at a time is serialised on a single key so two
 * requests cannot interleave a read-modify-write of the same file.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { backgroundStore } from "./background/store.js";
import { contentScope, WorkerLedger } from "./background/worker-ledger.js";
import { FEED_DIR, FEED_ENABLED, FEED_TIMES } from "./env.js";
import { nextSlotAfter } from "./feed-schedule.js";
import { wrapUntrusted } from "./tool-harness.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { createLogger } from "./log.js";

const log = createLogger("feed");

export interface FeedBoard {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  updatedAt: number;
}

export interface FeedSource {
  title: string;
  url: string;
}

export interface FeedCoverImage {
  url: string;
  alt?: string;
  sourceUrl: string;
}

export interface FeedPost {
  id: string;
  boardId: string;
  title: string;
  summary: string;
  body: string;
  /** Cover declared by the primary source, attached without model involvement. */
  coverImage?: FeedCoverImage;
  /** 1-5 pages the post was composed from. */
  sources: FeedSource[];
  /** 1-3 topic tags used for taste matching. */
  topics: string[];
  /** Why this was recommended to this user. */
  why: string;
  createdAt: number;
}

export interface FeedLedger {
  lastRunAt: number | null;
  lastError: string | null;
}

export type FeedbackType = "like" | "unlike" | "dislike" | "undislike" | "discuss";

/** One interaction with a post, appended to feedback.jsonl. */
export interface FeedbackEvent {
  postId: string;
  type: FeedbackType;
  at: number;
}

export interface PostReaction {
  liked: boolean;
  disliked: boolean;
  discussed: boolean;
}

/** Fold the append-only event log into the current state of each post. */
export function reactionsFrom(events: readonly FeedbackEvent[]): Map<string, PostReaction> {
  const reactions = new Map<string, PostReaction>();
  for (const event of events) {
    const state = reactions.get(event.postId) ?? { liked: false, disliked: false, discussed: false };
    if (event.type === "like") {
      state.liked = true;
      state.disliked = false;
    } else if (event.type === "unlike") {
      state.liked = false;
    } else if (event.type === "dislike") {
      state.disliked = true;
      state.liked = false;
    } else if (event.type === "undislike") {
      state.disliked = false;
    } else if (event.type === "discuss") {
      state.discussed = true;
    }
    reactions.set(event.postId, state);
  }
  return reactions;
}

/** The board the agent drives on its own from memory and interactions. */
export const DEFAULT_BOARD_ID = "for-you";
const DEFAULT_BOARDS: Omit<FeedBoard, "createdAt" | "updatedAt">[] = [
  {
    id: DEFAULT_BOARD_ID,
    name: "为你推荐",
    description: "根据长期记忆和你的互动，自动寻找你可能会关心的内容。",
  },
];

function mutex(root: string): string {
  return `feed:${root}`;
}
const boardsFile = (root: string) => path.join(root, "boards.json");
const postsFile = (root: string) => path.join(root, "posts.json");

function nowIso(): number {
  return Date.now();
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`无法读取 ${path.basename(file)}：${(error as Error).message}`);
    }
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function isBoard(value: unknown): value is FeedBoard {
  const board = value as Partial<FeedBoard> | null;
  return Boolean(
    board &&
      typeof board.id === "string" &&
      typeof board.name === "string" &&
      typeof board.description === "string",
  );
}

function isPost(value: unknown): value is FeedPost {
  const post = value as Partial<FeedPost> | null;
  return Boolean(
    post &&
      typeof post.id === "string" &&
      typeof post.boardId === "string" &&
      typeof post.title === "string" &&
      typeof post.body === "string" &&
      typeof post.summary === "string" &&
      typeof post.why === "string" &&
      Number.isSafeInteger(post.createdAt) &&
      Array.isArray(post.sources) && post.sources.every(source => typeof source?.url === "string" && typeof source.title === "string") &&
      Array.isArray(post.topics) && post.topics.every(topic => typeof topic === "string"),
  );
}

/* --------------------------------- boards --------------------------------- */

async function readBoardsUnlocked(root: string): Promise<FeedBoard[]> {
  const raw = await readJson<unknown>(boardsFile(root), []);
  return Array.isArray(raw) ? raw.filter(isBoard) : [];
}

export function loadBoards(root = FEED_DIR): Promise<FeedBoard[]> {
  return enqueueFileTask(mutex(root), () => readBoardsUnlocked(root));
}

/**
 * Create boards.json with the default board when it does not exist yet.
 * Boards the user deletes later stay deleted; this only seeds a fresh install.
 */
export async function ensureFeedInitialized(root = FEED_DIR): Promise<void> {
  await enqueueFileTask(mutex(root), async () => {
    await ensurePosts(root);
    try {
      await fs.access(boardsFile(root));
      return;
    } catch {
      // Falls through: create the directory and the file.
    }
    const at = nowIso();
    await writeJson(
      boardsFile(root),
      DEFAULT_BOARDS.map((board) => ({ ...board, createdAt: at, updatedAt: at })),
    );
  });
}

export function createBoard(
  input: { name: string; description: string },
  root = FEED_DIR,
): Promise<FeedBoard> {
  return enqueueFileTask(mutex(root), async () => {
    const boards = await readBoardsUnlocked(root);
    const at = nowIso();
    const board: FeedBoard = {
      id: newId("board"),
      name: input.name.trim(),
      description: input.description.trim(),
      createdAt: at,
      updatedAt: at,
    };
    boards.push(board);
    await writeJson(boardsFile(root), boards);
    return board;
  });
}

export function updateBoard(
  id: string,
  input: { name?: string; description?: string },
  root = FEED_DIR,
): Promise<FeedBoard | null> {
  return enqueueFileTask(mutex(root), async () => {
    const boards = await readBoardsUnlocked(root);
    const index = boards.findIndex((board) => board.id === id);
    if (index === -1) return null;
    const next: FeedBoard = {
      ...boards[index],
      name: input.name?.trim() || boards[index].name,
      description: input.description?.trim() || boards[index].description,
      updatedAt: nowIso(),
    };
    boards[index] = next;
    await writeJson(boardsFile(root), boards);
    return next;
  });
}

/** Delete a board together with every post in it. */
export function deleteBoard(id: string, root = FEED_DIR): Promise<boolean> {
  return enqueueFileTask(mutex(root), async () => {
    const boards = await readBoardsUnlocked(root);
    const remaining = boards.filter((board) => board.id !== id);
    if (remaining.length === boards.length) return false;
    const scope = await ensurePosts(root);
    await writeJson(boardsFile(root), remaining);
    backgroundStore.deleteBoardPosts(scope, id);
    return true;
  });
}

/** Add boards imported from the browser's localStorage. Existing ids are skipped. */
export function migrateBoards(
  imported: readonly { id: string; name: string; description: string }[],
  root = FEED_DIR,
): Promise<{ added: number }> {
  return enqueueFileTask(mutex(root), async () => {
    const boards = await readBoardsUnlocked(root);
    const known = new Set(boards.map((board) => board.id));
    const at = nowIso();
    let added = 0;
    for (const board of imported) {
      if (!board?.id || !board.name || known.has(board.id)) continue;
      known.add(board.id);
      boards.push({
        id: board.id,
        name: String(board.name).slice(0, 40),
        description: String(board.description).slice(0, 500),
        createdAt: at,
        updatedAt: at,
      });
      added += 1;
    }
    if (added > 0) await writeJson(boardsFile(root), boards);
    return { added };
  });
}

/* ---------------------------------- posts --------------------------------- */

/** Never turn a malformed archive into a permanently empty import. File I/O
 * runs before the transaction; the import marker commits with every row. */
async function ensurePosts(root: string): Promise<string> {
  const scope = contentScope(root);
  if (backgroundStore.hasFeedRoot(scope)) return scope;
  let raw: unknown = [];
  try {
    raw = JSON.parse(await fs.readFile(postsFile(root), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!Array.isArray(raw) || !raw.every(isPost)) throw new Error("Invalid feed posts.json archive.");
  backgroundStore.importFeedPosts(scope, raw);
  return scope;
}

function withPosts<T>(root: string, operation: (scope: string) => T): Promise<T> {
  return enqueueFileTask(mutex(root), async () => operation(await ensurePosts(root)));
}

export function getPost(id: string, root = FEED_DIR) {
  return withPosts(root, scope => backgroundStore.getFeedPost(scope, id));
}

/** One board's posts, newest first. Sequence breaks ties within one millisecond. */
export function listPosts(boardId?: string, root = FEED_DIR) {
  return withPosts(root, scope => backgroundStore.listFeedPosts(scope, boardId));
}

/** Keep the current board's history independent of traffic on other boards. */
export function recentCoverage(boardId: string, now: number, root = FEED_DIR) {
  const since = now - 30 * 24 * 60 * 60_000;
  const limit = 60;
  return withPosts(root, scope => ({
    board: backgroundStore.recentFeedTitles(scope, boardId, since, limit),
    others: boardId === DEFAULT_BOARD_ID
      ? backgroundStore.recentFeedTitles(scope, boardId, since, limit, true) : [],
  }));
}

export function postsForFeedback(events: readonly FeedbackEvent[], root = FEED_DIR) {
  const ids = [...new Set(events.map(event => event.postId))];
  return withPosts(root, scope => backgroundStore.feedPostsById(scope, ids));
}

/** Check only the candidate URLs against the entire feed's citation index. */
export function citedUrls(urls: readonly string[], root = FEED_DIR) {
  return withPosts(root, scope => backgroundStore.citedFeedUrls(scope, urls));
}

export function countPostsSince(boardId: string, since: number, root = FEED_DIR) {
  return withPosts(root, scope => backgroundStore.countFeedPosts(scope, boardId, since));
}

export function createPost(
  input: Omit<FeedPost, "id" | "createdAt">,
  root = FEED_DIR,
): Promise<FeedPost> {
  return withPosts(root, scope => {
    const post: FeedPost = { ...input, id: newId("post"), createdAt: nowIso() };
    backgroundStore.insertFeedPost(scope, post);
    return post;
  });
}

export function deletePost(id: string, root = FEED_DIR): Promise<boolean> {
  return withPosts(root, scope => backgroundStore.deleteFeedPost(scope, id));
}

/* -------------------------------- feedback -------------------------------- */

const feedbackFile = (root: string) => path.join(root, "feedback.jsonl");

/** Append one interaction. The log is append-only; state is derived by folding it. */
export async function appendFeedback(
  event: FeedbackEvent,
  root = FEED_DIR,
): Promise<void> {
  await enqueueFileTask(mutex(root), async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.appendFile(feedbackFile(root), `${JSON.stringify(event)}\n`, "utf8");
  });
}

export function readFeedback(root = FEED_DIR): Promise<FeedbackEvent[]> {
  return enqueueFileTask(mutex(root), async () => {
    let raw: string;
    try {
      raw = await fs.readFile(feedbackFile(root), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events: FeedbackEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as FeedbackEvent;
        if (parsed && typeof parsed.postId === "string" && typeof parsed.type === "string") {
          events.push(parsed);
        }
      } catch {
        // A torn last line is ignored; it was never acknowledged to the client.
      }
    }
    return events;
  });
}

export function isFeedbackType(value: unknown): value is FeedbackType {
  return (
    value === "like" ||
    value === "unlike" ||
    value === "dislike" ||
    value === "undislike" ||
    value === "discuss"
  );
}

/* ---------------------------------- ledger -------------------------------- */
const progress = new WorkerLedger<FeedLedger>("feed", "ledger.json", () => ({ lastRunAt: null, lastError: null }), raw => {
  const saved = JSON.parse(raw);
  if (!(saved?.lastRunAt === null || Number.isSafeInteger(saved?.lastRunAt)) ||
      !(saved.lastError === null || typeof saved.lastError === "string")) throw new Error("Invalid feed ledger.");
  return { lastRunAt: saved.lastRunAt, lastError: saved.lastError };
});

export function loadLedger(root = FEED_DIR): Promise<FeedLedger> {
  return progress.read(root);
}

export async function recordRun(input: { at: number; error: string | null }, root = FEED_DIR): Promise<void> {
  progress.write(root, { lastRunAt: input.at, lastError: input.error });
}

/**
 * Model-facing context for a post the user chose to discuss. Post bodies are
 * model-written from web content, so they are treated as reference data.
 */
export function formatQuotedPost(post: FeedPost): string {
  const lines = [
    `Title: ${post.title}`,
    post.summary ? `Summary: ${post.summary}` : "",
    `Published: ${new Date(post.createdAt).toISOString()}`,
    post.why ? `Why it was recommended: ${post.why}` : "",
    "",
    post.body,
  ].filter((line) => line !== "");
  if (post.sources.length > 0) {
    lines.push(
      "",
      "Sources:",
      ...post.sources.map((source, index) => `${index + 1}. ${source.title} ${source.url}`),
    );
  }
  return wrapUntrusted("feed_post", lines.join("\n"), { postId: post.id });
}

/* ---------------------------------- status -------------------------------- */

/** The next scheduled slot strictly after `now`. */
export function nextRunAt(now: number, times: readonly number[] = FEED_TIMES): number {
  return nextSlotAfter(now, times);
}

export interface FeedStatus {
  enabled: boolean;
  /** Local run times, in minutes after midnight. */
  runTimes: number[];
  lastRunAt: number | null;
  lastError: string | null;
  nextRunAt: number;
  running: boolean;
  boards: number;
  posts: number;
}

export async function getFeedStatus(running: boolean, root = FEED_DIR): Promise<FeedStatus> {
  const [boards, posts, ledger] = await Promise.all([
    loadBoards(root), withPosts(root, scope => backgroundStore.countFeedPosts(scope)), loadLedger(root),
  ]);
  return {
    enabled: FEED_ENABLED,
    runTimes: [...FEED_TIMES],
    lastRunAt: ledger.lastRunAt,
    lastError: ledger.lastError,
    nextRunAt: nextRunAt(Date.now()),
    running,
    boards: boards.length,
    posts,
  };
}