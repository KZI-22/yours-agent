import type { ReviewSegment, ScheduledReview } from "./afterthought-agent.js";
import type { MessageEvent } from "./background/store.js";
import { formatLocalDateTime } from "./consolidation-format.js";
import type { Session } from "./store.js";

export const NOTICE_WINDOW_MS = 48 * 60 * 60_000;
const WINDOW_MS = 30 * 60_000;

/** Calendar slots, not fixed durations since midnight. A local key also
 * prevents a second pass during the repeated hour at the end of DST. */
export function reviewPlan(now: number, times: readonly number[], lastSlot?: string) {
  let due: { slot: string; expiresAt: number } | undefined;
  let nextAt: number | undefined;
  const day = new Date(now);
  // Include yesterday only for a late custom slot whose window crosses midnight.
  for (let offset = day.getHours() === 0 ? -1 : 0; offset <= 1; offset++) {
    for (const minutes of times) {
      const date = new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset,
        Math.floor(minutes / 60), minutes % 60);
      if (date.getHours() * 60 + date.getMinutes() !== minutes) continue; // skipped local hour
      const slot = formatLocalDateTime(date.getTime());
      if (lastSlot && slot <= lastSlot) continue;
      if (date.getTime() > now) {
        nextAt = date.getTime();
        return { due, nextAt };
      }
      const expiresAt = date.getTime() + WINDOW_MS;
      if (now < expiresAt) due = { slot, expiresAt };
    }
  }
  return { due, nextAt };
}

/** Rank by visible foreground answers, not updatedAt (renames and notifications). */
function candidate(session: Session): ReviewSegment | undefined {
  const messages: ReviewSegment["messages"] = [];
  for (let i = session.messages.length - 1; i >= 0 && messages.length < 6; i--) {
    const message = session.messages[i];
    if (message.eventReplyTo) continue;
    if (!messages.length && (message.role !== "assistant" || !message.content.trim())) return;
    messages.push({ index: i, message });
  }
  if (!messages.some(row => row.message.role === "user")) return;
  return { sessionId: session.id, messages: messages.reverse() };
}

export function recentNotices(events: MessageEvent[], now: number, live: Set<string>) {
  return events.filter(event => event.sessionId && live.has(event.sessionId) &&
    event.createdAt >= now - NOTICE_WINDOW_MS).slice(-8)
    .map(event => ({ at: formatLocalDateTime(event.createdAt), title: event.title, body: event.body }));
}

export function scheduledInput(slot: string, now: number, sessions: Session[], events: MessageEvent[]): ScheduledReview {
  const conversations = sessions.flatMap(session => candidate(session) ?? [])
    .sort((a, b) => b.messages.at(-1)!.message.createdAt - a.messages.at(-1)!.message.createdAt)
    .slice(0, 5);
  const notices = recentNotices(events, now, new Set(sessions.map(session => session.id)));
  return { trigger: "scheduled", slot, conversations, notices };
}
