import { int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { completedMessageEntries } from "./consolidation.js";
import { formatLocalDateTime } from "./consolidation-format.js";
import type { ChatMessage, Session } from "./store.js";

export interface DreamRecord {
  session: number;
  time: string;
  speaker: "user" | "assistant";
  number: number;
  message: string;
  tools?: string[];
  part?: number;
}

export const historyParams = obj({
  query: opt(str({ maxLength: 200, description: "Case-insensitive phrase to find." })),
  session: opt(int({ minimum: 1, description: "Restrict results to this session alias." })),
  before: opt(int({ minimum: 1, description: "Return messages older than this message number." })),
  number: opt(
    int({ minimum: 1, description: "Read a single message by number instead of searching." }),
  ),
  offset: opt(int({ minimum: 0, description: "For a single message, resume at nextOffset." })),
});

export type HistoryQuery = Static<typeof historyParams>;

/** One pass-local numbering scheme for both pending pages and optional lookbacks. */
export function dreamHistory(sessions: Session[]) {
  const entries = sessions
    .flatMap((session, alias) =>
      completedMessageEntries(session).map(({ message, index }) => ({
        sessionId: session.id,
        alias: alias + 1,
        index,
        message,
      })),
    )
    .sort((a, b) => a.message.createdAt - b.message.createdAt);
  const numbers = new Map(entries.map(({ message }, i) => [message, i + 1]));

  function record(message: ChatMessage): DreamRecord {
    const number = numbers.get(message)!;
    return {
      number,
      session: entries[number - 1].alias,
      time: formatLocalDateTime(message.createdAt),
      speaker: message.role,
      message: message.content,
      tools: message.toolCalls
        ?.slice(0, 12)
        .map((call) => `${call.name.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 60)}: ${call.status}`),
    };
  }

  function browse(params: HistoryQuery, seen: Set<number>) {
    const { query, session, before, number, offset = 0 } = params;
    if (number !== undefined) {
      const entry = entries[number - 1];
      if (!entry) return null;
      seen.add(number);
      const text = entry.message.content;
      let end = Math.min(offset + 4_000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      return {
        ...record(entry.message),
        message: text.slice(offset, end),
        nextOffset: end < text.length ? end : null,
      };
    }
    const phrase = query?.toLowerCase() ?? "";
    const matches = [];
    for (let n = Math.min(entries.length, (before ?? Infinity) - 1); n > 0; n--) {
      const entry = entries[n - 1];
      if (session !== undefined && entry.alias !== session) continue;
      const text = entry.message.content;
      const hit = phrase ? text.toLowerCase().indexOf(phrase) : 0;
      if (hit < 0) continue;
      if (matches.length === 8) return { matches, nextBefore: matches.at(-1)!.number };
      const start = Math.max(0, hit - 160);
      seen.add(n);
      matches.push({
        number: n,
        session: entry.alias,
        time: formatLocalDateTime(entry.message.createdAt),
        speaker: entry.message.role,
        excerpt: text.slice(start, start + 480),
      });
    }
    return { matches, nextBefore: null };
  }

  // A deleted or regenerated message invalidates any draft that relied on it,
  // even if the message was processed long ago and only surfaced via search.
  function current(seen: Set<number>, live: Session[]) {
    const byId = new Map(live.map((s) => [s.id, s]));
    for (const n of seen) {
      const { sessionId, index, message } = entries[n - 1];
      if (byId.get(sessionId)?.messages[index]?.id !== message.id) return false;
    }
    return true;
  }

  return { record, browse, current };
}
