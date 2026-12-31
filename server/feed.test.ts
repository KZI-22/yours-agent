import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_BOARD_ID,
  citedUrls,
  countPostsSince,
  createBoard,
  createPost,
  deleteBoard,
  deletePost,
  getPost,
  getFeedStatus,
  postsForFeedback,
  ensureFeedInitialized,
  listPosts,
  loadBoards,
  loadLedger,
  migrateBoards,
  nextRunAt,
  recordRun,
  updateBoard,
  type FeedPost,
} from "./feed.js";
import { parseFeedTimes } from "./env.js";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-feed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const post = (overrides: Partial<FeedPost> = {}): Omit<FeedPost, "id" | "createdAt"> => ({
  boardId: "b1",
  title: "A title",
  summary: "A summary",
  body: "Body",
  sources: [{ title: "Source", url: "https://example.com/a" }],
  topics: ["agent"],
  why: "Because you follow this",
  ...overrides,
});

test("the default board is seeded once and a deleted copy stays deleted", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const boards = await loadBoards(root);
  assert.equal(boards.length, 1);
  assert.equal(boards[0].id, DEFAULT_BOARD_ID);

  await deleteBoard(DEFAULT_BOARD_ID, root);
  await ensureFeedInitialized(root);
  assert.equal((await loadBoards(root)).length, 0);
});

test("migrating legacy boards skips ids that already exist", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const first = await migrateBoards(
    [
      { id: "a", name: "Alpha", description: "first" },
      { id: DEFAULT_BOARD_ID, name: "dup", description: "should be skipped" },
    ],
    root,
  );
  assert.equal(first.added, 1);
  const again = await migrateBoards([{ id: "a", name: "Alpha again", description: "x" }], root);
  assert.equal(again.added, 0);
  const boards = await loadBoards(root);
  assert.deepEqual(boards.map((board) => board.id).sort(), [DEFAULT_BOARD_ID, "a"].sort());
  assert.equal(boards.find((board) => board.id === DEFAULT_BOARD_ID)?.name, "为你推荐");
});

test("deleting a board removes its posts and keeps other boards", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const board = await createBoard({ name: "Board", description: "desc" }, root);
  await createPost(post({ boardId: board.id }), root);
  await createPost(post({ boardId: DEFAULT_BOARD_ID }), root);

  assert.equal(await deleteBoard(board.id, root), true);
  const posts = await listPosts(undefined, root);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].boardId, DEFAULT_BOARD_ID);
  assert.equal(await deleteBoard(board.id, root), false);
});

test("updating a board keeps its id and refreshes updatedAt", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const created = await createBoard({ name: "Old", description: "old" }, root);
  const updated = await updateBoard(created.id, { name: "New" }, root);
  assert.equal(updated?.id, created.id);
  assert.equal(updated?.name, "New");
  assert.equal(updated?.description, "old");
  assert.equal(await updateBoard("missing", { name: "x" }, root), null);
});

test("posts are listed newest first and filtered by board", async (t) => {
  const root = tempRoot(t);
  await ensureFeedInitialized(root);
  const older = await createPost(post({ boardId: "b1", title: "older" }), root);
  const newer = await createPost(post({ boardId: "b1", title: "newer" }), root);
  await createPost(post({ boardId: "b2", title: "other" }), root);
  const all = await listPosts("b1", root);
  assert.deepEqual(all.map((item) => item.title), ["newer", "older"]);
  assert.equal(await countPostsSince("b1", older.createdAt, root), 2);
  assert.equal(await countPostsSince("b1", newer.createdAt + 1, root), 0);
  assert.deepEqual(await citedUrls(["https://example.com/a"], root), ["https://example.com/a"]);
  assert.equal(fs.existsSync(path.join(root, "posts.json")), false);
});

test("legacy posts import once, retaining feedback IDs, covers and independent feed roots", async t => {
  const root = tempRoot(t);
  const other = tempRoot(t);
  const file = path.join(root, "posts.json");
  const saved = { ...post(), id: "saved", createdAt: 12,
    coverImage: { url: "https://example.com/cover", sourceUrl: "https://example.com/a" } };
  const archive = JSON.stringify([saved]);
  fs.writeFileSync(file, archive);
  fs.writeFileSync(path.join(other, "posts.json"), archive);
  await ensureFeedInitialized(root);
  assert.deepEqual(await getPost(saved.id, root), saved);
  const events = [{ postId: saved.id, type: "like" as const, at: 20 }];
  assert.deepEqual(await postsForFeedback(events, root), [saved]);
  assert.equal((await getFeedStatus(false, root)).posts, 1);
  assert.equal(await deletePost(saved.id, root), true);
  await ensureFeedInitialized(root);
  assert.equal(await deletePost(saved.id, root), false);
  assert.deepEqual(await postsForFeedback(events, root), []);
  assert.deepEqual(await citedUrls([saved.sources[0].url], root), []);
  assert.deepEqual(await listPosts(undefined, other), [saved]);
  assert.equal(fs.readFileSync(file, "utf8"), archive);
});

test("invalid archives and duplicate IDs do not commit partial imports or block repair", async t => {
  const root = tempRoot(t);
  const file = path.join(root, "posts.json");
  const saved = { ...post(), id: "p", createdAt: 123 };
  for (const invalid of ["{", JSON.stringify([saved, {}]), JSON.stringify([saved, saved])]) {
    fs.writeFileSync(file, invalid);
    await assert.rejects(listPosts(undefined, root));
  }
  fs.writeFileSync(file, JSON.stringify([saved]));
  assert.deepEqual(await listPosts(undefined, root), [saved]);
});

test("the ledger round-trips the last run and its error", async (t) => {
  const root = tempRoot(t);
  assert.deepEqual(await loadLedger(root), { lastRunAt: null, lastError: null });
  await recordRun({ at: 1_000, error: "boom" }, root);
  assert.deepEqual(await loadLedger(root), { lastRunAt: 1_000, lastError: "boom" });
  await recordRun({ at: 2_000, error: null }, root);
  assert.deepEqual(await loadLedger(root), { lastRunAt: 2_000, lastError: null });
});

test("nextRunAt returns the next slot, or tomorrow's first after the last", () => {
  const times = [8, 10, 12, 14, 16, 18, 20, 22].map((hour) => hour * 60);
  const at = (hour: number, minute = 0, day = 9) =>
    new Date(2026, 11, day, hour, minute, 0, 0).getTime();
  assert.equal(nextRunAt(at(7, 30), times), at(8));
  assert.equal(nextRunAt(at(9, 30), times), at(10));
  assert.equal(nextRunAt(at(22, 30), times), at(8, 0, 10));
});

test("parseFeedTimes accepts hours and HH:MM, dedupes and sorts", () => {
  assert.deepEqual(parseFeedTimes("08:00, 10, 08:00,22:30"), [480, 600, 1_350]);
  assert.equal(parseFeedTimes(""), null);
  assert.equal(parseFeedTimes("   "), null);
  assert.equal(parseFeedTimes("24:00, 8:60, nope"), null);
});