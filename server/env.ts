import fs from "node:fs";
import path from "node:path";

/**
 * Minimal .env loader. We deliberately do not log values.
 */
export function loadEnv() {
  const file = path.join(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

export const PORT = Number(process.env.PORT ?? 8787);
export const DATA_DIR = path.join(process.cwd(), ".data");
export const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
/** Speech-to-text and text-to-speech endpoints; keys live in the credential store. */
export const VOICE_FILE = path.join(DATA_DIR, "voice.json");
/** Files and images attached to chat messages, one directory per upload. */
export const UPLOADS_DIR = path.resolve(
  process.env.YOURS_UPLOADS_DIR?.trim() || path.join(DATA_DIR, "uploads"),
);

/**
 * External MCP servers. The config file uses the Claude-compatible
 * `mcpServers` shape; `YOURS_MCP=off` disables every server without deleting
 * the file. Relative config paths resolve from the project directory.
 */
export const MCP_FILE = path.resolve(
  process.env.YOURS_MCP_CONFIG?.trim() || path.join(DATA_DIR, "mcp.json"),
);
const MCP_FLAG = (process.env.YOURS_MCP ?? "on").trim().toLowerCase();
export const MCP_ENABLED = !["off", "false", "0", "no", "disabled"].includes(MCP_FLAG);
/** How long the first chat waits for MCP servers before taking a tool snapshot. */
export const MCP_STARTUP_WAIT_MS = 10_000;

/**
 * Local coding tools (read / write / edit / bash) act on this directory. Paths
 * are resolved against it and may not escape it. `YOURS_LOCAL_TOOLS=off` keeps
 * only the web tools.
 */
export const WORKSPACE_DIR = path.resolve(process.env.YOURS_WORKSPACE?.trim() || process.cwd());
const LOCAL_TOOLS_FLAG = (process.env.YOURS_LOCAL_TOOLS ?? "on").trim().toLowerCase();
export const LOCAL_TOOLS_ENABLED = !["off", "false", "0", "no", "disabled"].includes(
  LOCAL_TOOLS_FLAG,
);

/**
 * Skills are local instruction packs: one directory per skill, each with a
 * `SKILL.md` plus optional references/scripts. They are rescanned per turn, so
 * edits apply without a restart. `YOURS_SKILLS=off` removes `skill_view` and the
 * `<available_skills>` prompt section.
 */
export const SKILLS_DIR = path.resolve(
  process.env.YOURS_SKILLS_DIR?.trim() || path.join(process.cwd(), "skills"),
);
const SKILLS_FLAG = (process.env.YOURS_SKILLS ?? "on").trim().toLowerCase();
export const SKILLS_ENABLED = !["off", "false", "0", "no", "disabled"].includes(SKILLS_FLAG);

/**
 * Skills that only the background feed publisher can see. The chat agent
 * scans SKILLS_DIR and the feed agent scans this directory, so a research
 * skill can be installed for one without appearing in the other's prompt.
 */
export const FEED_SKILLS_DIR = path.resolve(
  process.env.YOURS_FEED_SKILLS_DIR?.trim() || path.join(process.cwd(), "feed-skills"),
);

/**
 * Long-term memory: `memory.md` (user profile) and `soul.md` (agent profile).
 * Both are injected into the system prompt every turn; the `memory` tool is the
 * only writer. The directory is created on startup.
 */
export const MEMORY_DIR = path.resolve(
  process.env.YOURS_MEMORY_DIR?.trim() || path.join(DATA_DIR, "memory"),
);

function positiveEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export const AFTERTHOUGHT_ENABLED = !["off", "false", "0", "no", "disabled"].includes(
  (process.env.YOURS_AFTERTHOUGHT ?? "on").trim().toLowerCase(),
);
export const AFTERTHOUGHT_WEB = !["off", "false", "0", "no", "disabled"].includes(
  (process.env.YOURS_AFTERTHOUGHT_WEB ?? "on").trim().toLowerCase(),
);
export const AFTERTHOUGHT_IDLE_MS = positiveEnv("YOURS_AFTERTHOUGHT_IDLE_MS", 5 * 60_000);

const reviewTimes = process.env.YOURS_AFTERTHOUGHT_TIMES?.trim();
export const AFTERTHOUGHT_TIMES: readonly number[] = reviewTimes?.toLowerCase() === "off"
  ? [] : parseFeedTimes(reviewTimes) ?? [8 * 60 + 30, 12 * 60 + 30, 20 * 60 + 30];

const IDLE_COMPACTION_FLAG = (process.env.YOURS_IDLE_COMPACTION ?? "on").trim().toLowerCase();
export const IDLE_COMPACTION_ENABLED = !["off", "false", "0", "no", "disabled"].includes(IDLE_COMPACTION_FLAG);
export const IDLE_COMPACTION_TOKENS = positiveEnv("YOURS_IDLE_COMPACTION_TOKENS", 200_000);
export const IDLE_COMPACTION_DELAY_MS = positiveEnv("YOURS_IDLE_COMPACTION_DELAY_MS", 5 * 60_000);

/**
 * Background memory consolidation. A constrained agent distills completed
 * conversations into daily/YYYY-MM-DD.md and may update memory.md, once a
 * session has ten new turns or one interval after the first new turn.
 * `YOURS_CONSOLIDATION=off` disables the scheduler entirely.
 */
const CONSOLIDATION_FLAG = (process.env.YOURS_CONSOLIDATION ?? "on").trim().toLowerCase();
export const CONSOLIDATION_ENABLED = !["off", "false", "0", "no", "disabled"].includes(
  CONSOLIDATION_FLAG,
);
/**
 * Delay from the first unconsolidated turn to a pass, and from a failed pass
 * to its retry (default: one hour).
 */
export const CONSOLIDATION_INTERVAL_MS = positiveEnv(
  "YOURS_CONSOLIDATION_INTERVAL_MS",
  60 * 60_000,
);

/**
 * Feed: background agent that publishes posts to activity boards.
 * `YOURS_FEED=off` disables the feed scheduler entirely.
 * `YOURS_FEED_TIMES=08:00,10:00,...` sets the local times when the agent runs
 * (default: every two hours from 08:00 to 22:00). `YOURS_FEED_TIME=HH` is the
 * legacy single-slot form, used only when `YOURS_FEED_TIMES` is unset.
 */
const FEED_FLAG = (process.env.YOURS_FEED ?? "on").trim().toLowerCase();
export const FEED_ENABLED = !["off", "false", "0", "no", "disabled"].includes(FEED_FLAG);
export const FEED_DIR = path.resolve(
  process.env.YOURS_FEED_DIR?.trim() || path.join(DATA_DIR, "feed"),
);

/** One local reflection slot, independent of the daily-note scheduler. */
export const DREAMING_ENABLED = !["off", "false", "0", "no", "disabled"].includes(
  (process.env.YOURS_DREAMING ?? "on").trim().toLowerCase(),
);
export const DREAMING_TIME = parseFeedTimes(process.env.YOURS_DREAMING_TIME)?.[0] ?? 0;
export const DREAMING_IDLE_MS = positiveEnv("YOURS_DREAMING_IDLE_MS", 30 * 60_000);

/** Editorial slots: every two hours from 08:00 to 22:00 local. */
const DEFAULT_FEED_TIMES = [8, 10, 12, 14, 16, 18, 20, 22].map((hour) => hour * 60);

/**
 * Parse `08:00,10:00` or `8` into sorted, deduped minutes after midnight.
 * Returns null when the value is empty or no entry is a valid time.
 */
export function parseFeedTimes(raw: string | undefined): number[] | null {
  if (!raw?.trim()) return null;
  const times = new Set<number>();
  for (const item of raw.split(",")) {
    const match = /^(\d{1,2})(?::(\d{2}))?$/.exec(item.trim());
    if (!match) continue;
    const hour = Number(match[1]);
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    if (hour > 23 || minute > 59) continue;
    times.add(hour * 60 + minute);
  }
  return times.size > 0 ? [...times].sort((a, b) => a - b) : null;
}

function configuredFeedTimes(): readonly number[] {
  const parsed = parseFeedTimes(process.env.YOURS_FEED_TIMES);
  if (parsed) return parsed;
  const legacy = process.env.YOURS_FEED_TIME?.trim();
  if (legacy) {
    const hour = Number(legacy);
    if (Number.isSafeInteger(hour) && hour >= 0 && hour <= 23) return [hour * 60];
  }
  return DEFAULT_FEED_TIMES;
}

/** Local times (minutes after midnight) when the feed agent runs. */
export const FEED_TIMES: readonly number[] = configuredFeedTimes();

/**
 * Process logs: one line per event with a local timestamp, level and tag. The
 * file is size-rotated (default 5 MiB, three files including the active one).
 * `YOURS_LOG_FILE=off` keeps logs on stdout only.
 */
export type LogLevelName = "debug" | "info" | "warn" | "error";
const LOG_LEVEL_NAMES = ["debug", "info", "warn", "error"] as const;
const LOG_LEVEL_RAW = (process.env.YOURS_LOG_LEVEL ?? "info").trim().toLowerCase();
export const LOG_LEVEL: LogLevelName = (LOG_LEVEL_NAMES as readonly string[]).includes(LOG_LEVEL_RAW)
  ? (LOG_LEVEL_RAW as LogLevelName)
  : "info";
const LOG_FILE_RAW = process.env.YOURS_LOG_FILE?.trim();
export const LOG_FILE: string | null =
  LOG_FILE_RAW && ["off", "false", "0", "none"].includes(LOG_FILE_RAW.toLowerCase())
    ? null
    : path.resolve(LOG_FILE_RAW || path.join(DATA_DIR, "logs", "yours.log"));
export const LOG_MAX_BYTES = positiveEnv("YOURS_LOG_MAX_BYTES", 5 * 1024 * 1024);
/** Total files kept, including the active one. At least 2 so rotation keeps history. */
export const LOG_MAX_FILES = Math.max(2, positiveEnv("YOURS_LOG_MAX_FILES", 3));
