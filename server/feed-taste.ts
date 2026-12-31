/**
 * taste.md: what the user actually responds to in the feed.
 *
 * It is derived, not hand-maintained: likes, dislikes and discussions are
 * folded from the append-only feedback log, then rendered as a small Markdown
 * file next to memory.md. The publishing agent reads it on every run; it never
 * writes it. A rebuild rewrites the whole file, so hand edits are transient
 * (the header comment says so).
 *
 * Kept short on purpose: the newest interactions matter most, and a long file
 * would just restate the feed itself.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { postsForFeedback, readFeedback, reactionsFrom, type FeedPost, type FeedbackEvent } from "./feed.js";

export const TASTE_MAX_ITEMS = 20;
const HEADER = "# Taste";
const COMMENT =
  "<!-- Yours 根据你在动态里的点赞、不感兴趣和讨论自动维护；可以直接编辑，下一次互动会覆盖这一节。 -->";

export function tastePath(root = MEMORY_DIR): string {
  return path.join(root, "taste.md");
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function itemLine(post: FeedPost, at: number): string {
  const topics = post.topics.length ? ` (${post.topics.join(", ")})` : "";
  return `- [${formatDate(at)}] ${post.title}${topics}`;
}

/**
 * Render the whole file from the current posts and interactions. Deleting a
 * post therefore also drops it from taste, which is what "forget this" should
 * mean.
 */
export function renderTaste(posts: readonly FeedPost[], events: readonly FeedbackEvent[]): string {
  const reactions = reactionsFrom(events);
  const lastAt = new Map<string, number>();
  for (const event of events) {
    lastAt.set(event.postId, Math.max(lastAt.get(event.postId) ?? 0, event.at));
  }

  const pick = (predicate: (state: { liked: boolean; disliked: boolean; discussed: boolean }) => boolean) =>
    posts
      .filter((post) => {
        const state = reactions.get(post.id);
        return state ? predicate(state) : false;
      })
      .sort((a, b) => (lastAt.get(b.id) ?? 0) - (lastAt.get(a.id) ?? 0))
      .slice(0, TASTE_MAX_ITEMS);

  const likes = pick((state) => state.liked && !state.discussed);
  const discussed = pick((state) => state.discussed);
  const dislikes = pick((state) => state.disliked);

  const section = (title: string, items: FeedPost[]) => [
    `## ${title}`,
    "",
    ...(items.length > 0
      ? items.map((post) => itemLine(post, lastAt.get(post.id) ?? post.createdAt))
      : ["- (暂无)"]),
  ];

  return [
    HEADER,
    "",
    COMMENT,
    "",
    ...section("Likes", likes),
    "",
    ...section("Discussed", discussed),
    "",
    ...section("Dislikes", dislikes),
    "",
  ].join("\n");
}

/** Rewrite taste.md when the derived content differs. Returns whether it wrote. */
export function writeTaste(
  posts: readonly FeedPost[],
  events: readonly FeedbackEvent[],
  root = MEMORY_DIR,
): Promise<boolean> {
  const next = renderTaste(posts, events);
  return enqueueFileTask(root, async () => {
    let current: string;
    try {
      current = await fs.readFile(tastePath(root), "utf8");
    } catch {
      current = "";
    }
    if (current === next) return false;
    await fs.mkdir(root, { recursive: true });
    await atomicWriteFile(tastePath(root), next);
    return true;
  });
}

/** Only posts referenced by the feedback log can contribute to taste. */
export async function refreshTaste({ feedRoot, memoryRoot, events }: {
  feedRoot?: string; memoryRoot?: string; events?: readonly FeedbackEvent[];
} = {}) {
  const feedback = events ?? await readFeedback(feedRoot);
  return writeTaste(await postsForFeedback(feedback, feedRoot), feedback, memoryRoot);
}
