// Activity feed types and the one-time import of boards that used to live in
// localStorage. Boards and posts are owned by the backend now; this file only
// holds shapes shared by the client and the migration reader.

// Matches the built-in board seeded by the server.
export const DEFAULT_ACTIVITY_BOARD_ID = "for-you";

export interface ActivityBoard {
  id: string;
  name: string;
  description: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface ActivitySource {
  title: string;
  url: string;
}

export interface ActivityCoverImage {
  url: string;
  alt?: string;
  sourceUrl: string;
}

export interface PostReaction {
  liked: boolean;
  disliked: boolean;
  discussed: boolean;
}

/** One post the feed agent published. The client renders it from these fields. */
export interface ActivityPost {
  id: string;
  boardId: string;
  title: string;
  summary: string;
  body: string;
  coverImage?: ActivityCoverImage;
  sources: ActivitySource[];
  topics: string[];
  why: string;
  createdAt: number;
  /** The user's current reaction, sent by the server with the post. */
  reaction?: PostReaction;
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
  lastSummary: string | null;
}

const LEGACY_KEY = "yours-activity-boards";
export const FEED_MIGRATED_KEY = "yours-feed-migrated";

/** Boards this browser created before the feed moved to the backend. */
export function readLegacyBoards(): { id: string; name: string; description: string }[] {
  try {
    const boards: unknown = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? "[]");
    if (!Array.isArray(boards)) return [];
    return boards.filter(
      (board): board is { id: string; name: string; description: string } =>
        Boolean(
          board &&
            typeof board.id === "string" &&
            typeof board.name === "string" &&
            typeof board.description === "string",
        ),
    );
  } catch {
    return [];
  }
}

/** The legacy copy is only removed after the backend confirms the import. */
export function clearLegacyBoards() {
  localStorage.removeItem(LEGACY_KEY);
  localStorage.setItem(FEED_MIGRATED_KEY, "1");
}