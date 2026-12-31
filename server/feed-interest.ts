/**
 * interest_user.md: what the user explicitly asked to see in the activity feed.
 *
 * Yours is the only writer, through the `feed_interest` tool. The feed publisher
 * reads the file only for the automatic recommendation board. Entries are short
 * dated bullets, and the file stays human-editable. A successful new request
 * also asks the scheduler to run the recommendation board once, focused on that
 * request; the tool itself never publishes anything.
 *
 * The file lives next to memory.md and soul.md. It is intentionally separate
 * from taste.md: taste is derived from likes, dislikes and discussions on posts
 * that were already shown, while this file records a forward-looking request
 * made in conversation.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { oneOf, obj, str } from "@earendil-works/pi-schema";

import { formatLocalDate } from "./consolidation-format.js";
import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { createLogger } from "./log.js";
import { containsSecret } from "./memory.js";

const log = createLogger("feed");

export const INTEREST_FILE_NAME = "interest_user.md";
/** Keep the injected prompt and the feed context small. */
export const INTEREST_MAX_ENTRIES = 20;
export const INTEREST_MAX_CHARS = 4_000;
export const INTEREST_TEXT_MAX_CHARS = 200;

const HEADER = "# Feed interests";
const COMMENT =
  "<!-- Yours 记录你明确说想在动态里看到的内容；动态发布 agent 只读。可以直接编辑，下一次写入会保留仍有效的条目。 -->";
const SECTION = "## Wants";

export function interestFilePath(root = MEMORY_DIR): string {
  return path.join(root, INTEREST_FILE_NAME);
}

/** Create the file once, so both Yours and the feed agent can always read it. */
export function ensureInterestFile(root = MEMORY_DIR): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  const file = interestFilePath(root);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${HEADER}\n\n${COMMENT}\n\n${SECTION}\n\n`, "utf8");
  }
  return file;
}

export interface InterestEntry {
  text: string;
  /** YYYY-MM-DD, present when the tool wrote the entry. */
  date?: string;
}

export interface InterestFile {
  path: string;
  content: string;
  entries: InterestEntry[];
}

function entryLine(entry: InterestEntry): string {
  return entry.date ? `- [${entry.date}] ${entry.text}` : `- ${entry.text}`;
}

const LEADING_DATE_PREFIX = /^\[(\d{4}-\d{2}-\d{2})\]\s*/;

function stripDatePrefix(text: string): string {
  let rest = text.trim();
  let match = LEADING_DATE_PREFIX.exec(rest);
  while (match) {
    rest = rest.slice(match[0].length).trim();
    match = LEADING_DATE_PREFIX.exec(rest);
  }
  return rest;
}

function normalize(value: string): string {
  return stripDatePrefix(value.replace(/\s+/g, " ").trim());
}

function comparable(value: string): string {
  return normalize(value).toLowerCase();
}

/** Accept the canonical format plus plain lines from a hand edit. */
export function parseInterests(text: string): InterestEntry[] {
  const entries: InterestEntry[] = [];
  let inComment = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (!line) continue;
    if (line.startsWith("<!--")) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (line.startsWith("#")) continue;
    const body = line.startsWith("- ") ? line.slice(2).trim() : line;
    if (!body) continue;
    const dated = /^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/.exec(body);
    if (dated) {
      const text = stripDatePrefix(dated[2]) || dated[2].trim();
      if (text) entries.push({ date: dated[1], text });
    } else {
      entries.push({ text: body });
    }
  }
  return entries;
}

export function renderInterests(entries: readonly InterestEntry[]): string {
  const lines = [HEADER, "", COMMENT, "", SECTION, ""];
  for (const entry of entries) lines.push(entryLine(entry));
  return `${lines.join("\n")}\n`;
}

export function readInterestFile(root = MEMORY_DIR): InterestFile {
  const file = ensureInterestFile(root);
  const content = fs.readFileSync(file, "utf8");
  return { path: file, content, entries: parseInterests(content) };
}

/** Text injected into the Yours system prompt. Empty when there is no request. */
export function readInterestForPrompt(root = MEMORY_DIR): string {
  try {
    return readInterestFile(root).entries.map(entryLine).join("\n");
  } catch (error) {
    log.warn(`读取 interest_user.md 失败：${(error as Error).message}`);
    return "";
  }
}

export interface AddInterestResult {
  added: boolean;
  entry: InterestEntry;
  entries: InterestEntry[];
}

export interface InterestWriteOptions {
  root?: string;
  now?: Date;
}

export function addInterest(
  input: string,
  options: InterestWriteOptions = {},
): Promise<AddInterestResult> {
  const root = options.root ?? MEMORY_DIR;
  return enqueueFileTask(root, async () => {
    const file = ensureInterestFile(root);
    const entries = parseInterests(await fsp.readFile(file, "utf8"));
    const text = normalize(input);
    if (!text) throw new Error("The interest text cannot be empty.");
    if (text.length > INTEREST_TEXT_MAX_CHARS) {
      throw new Error(
        `Keep one interest under ${INTEREST_TEXT_MAX_CHARS} characters; split a broad request into separate entries.`,
      );
    }
    if (containsSecret(text)) {
      throw new Error("That looks like a credential, so it was not written to interest_user.md.");
    }

    const existing = entries.find((entry) => comparable(entry.text) === comparable(text));
    if (existing) return { added: false, entry: existing, entries };

    const entry: InterestEntry = { text, date: formatLocalDate(options.now ?? new Date()) };
    const next = [...entries, entry];
    if (next.length > INTEREST_MAX_ENTRIES) {
      throw new Error(
        `interest_user.md already holds ${INTEREST_MAX_ENTRIES} entries. Remove older or stale entries first, then add this one.`,
      );
    }
    const content = renderInterests(next);
    if (content.length > INTEREST_MAX_CHARS) {
      throw new Error(
        `interest_user.md would exceed ${INTEREST_MAX_CHARS} characters. Remove or shorten older entries first.\n\nCurrent entries:\n${entries.map(entryLine).join("\n")}`,
      );
    }
    await atomicWriteFile(file, content);
    return { added: true, entry, entries: next };
  });
}

export interface RemoveInterestResult {
  removed: InterestEntry | null;
  entries: InterestEntry[];
}

export function removeInterest(
  input: string,
  options: { root?: string } = {},
): Promise<RemoveInterestResult> {
  const root = options.root ?? MEMORY_DIR;
  return enqueueFileTask(root, async () => {
    const file = ensureInterestFile(root);
    const entries = parseInterests(await fsp.readFile(file, "utf8"));
    const needle = comparable(input);
    if (!needle) throw new Error("The interest text cannot be empty.");

    const exact = entries.findIndex((entry) => comparable(entry.text) === needle);
    const matches = exact !== -1
      ? [exact]
      : entries
          .map((entry, index) => ({ entry, index }))
          .filter(({ entry }) => comparable(entry.text).includes(needle))
          .map(({ index }) => index);
    if (matches.length === 0) throw new Error(`No feed interest matched: ${input}`);
    if (matches.length > 1) {
      throw new Error(
        `"${input}" matches multiple feed interests; use more of the entry text.\n\n${entries.map(entryLine).join("\n")}`,
      );
    }

    const [removed] = entries.splice(matches[0], 1);
    await atomicWriteFile(file, renderInterests(entries));
    return { removed: removed ?? null, entries };
  });
}

const feedInterestParameters = obj({
  action: oneOf(["add", "remove"], {
    description:
      'Use "add" for a new request; use "remove" only when the user retracts or replaces an earlier one.',
  }),
  text: str({
    minLength: 1,
    maxLength: INTEREST_TEXT_MAX_CHARS,
    description:
      "For add, one short topic in the user's own terms. For remove, the existing entry or a unique part of it.",
  }),
});

export interface FeedInterestToolOptions extends InterestWriteOptions {
  /** Called only after a genuinely new entry is stored. Return whether a run was requested. */
  onAdded?: (topic: string) => boolean | Promise<boolean>;
}

export function createFeedInterestTool(
  options: FeedInterestToolOptions = {},
): AgentTool<typeof feedInterestParameters> {
  return {
    name: "feed_interest",
    label: "feed_interest",
    description:
      "Record a topic the user explicitly wants to see in their activity feed. Use it only when they ask for feed content on a topic (for example \"find me more about X\" or \"I want to see Y in my feed\"), not for general interests, one-off questions, or durable profile facts; those belong in memory or a normal reply. A successful new entry also starts one background run of the recommendation board, so do not call it speculatively.",
    parameters: feedInterestParameters,
    executionMode: "sequential",
    execute: async (_toolCallId, params) => {
      if (params.action === "remove") {
        const result = await removeInterest(params.text, { root: options.root });
        const text = result.removed
          ? `Removed "${result.removed.text}" from the feed interests.`
          : "No feed interest was removed.";
        return {
          content: [{ type: "text", text }],
          details: {
            action: "remove",
            added: false,
            triggered: false,
            entries: result.entries.map(entryLine),
          },
        };
      }

      const result = await addInterest(params.text, {
        root: options.root,
        now: options.now,
      });
      let triggered = false;
      if (result.added && options.onAdded) {
        try {
          triggered = await options.onAdded(result.entry.text);
        } catch (error) {
          log.warn(`触发为你推荐更新失败：${(error as Error).message}`);
        }
      }

      const text = !result.added
        ? `Already in the feed interests: "${result.entry.text}". Nothing changed and no new run was started.`
        : triggered
          ? `Recorded "${result.entry.text}". A recommendation feed run was requested.`
          : `Recorded "${result.entry.text}". The recommendation feed is not running right now, so no run was started.`;
      return {
        content: [{ type: "text", text }],
        details: {
          action: "add",
          added: result.added,
          triggered,
          entries: result.entries.map(entryLine),
        },
      };
    },
  };
}
