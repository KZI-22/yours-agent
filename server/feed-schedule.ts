/**
 * Pure schedule math for the feed.
 *
 * Slots are minutes after local midnight, sorted ascending. A pass is due at
 * each slot; a slot that elapsed while the machine was busy or asleep is
 * caught up immediately, but only inside the day's active window. After the
 * last slot the scheduler waits for tomorrow's first one, so a machine that
 * wakes at 23:00 does not publish outside the configured hours.
 */

/** Slot timestamps for the local day containing `day`, in order. */
export function slotsOnDay(day: number, times: readonly number[]): number[] {
  const start = new Date(day);
  start.setHours(0, 0, 0, 0);
  const midnight = start.getTime();
  return times.map((minutes) => midnight + minutes * 60_000);
}

/** First slot strictly after `at`, searching today then tomorrow. */
export function nextSlotAfter(at: number, times: readonly number[]): number {
  if (times.length === 0) return Number.POSITIVE_INFINITY;
  for (const slot of slotsOnDay(at, times)) {
    if (slot > at) return slot;
  }
  const tomorrow = new Date(at);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return slotsOnDay(tomorrow.getTime(), times)[0];
}

/** When the next pass is due, given the last run and the configured slots. */
export function plannedRunAt(
  now: number,
  lastRunAt: number | null,
  times: readonly number[],
): number {
  // A fresh install looks back to just before today's midnight, so the first
  // slot of the current day is the plan instead of an arbitrary yesterday slot.
  let since = lastRunAt;
  if (since === null) {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    since = midnight.getTime() - 1;
  }
  const next = nextSlotAfter(since, times);
  if (next > now) return next;

  const today = slotsOnDay(now, times);
  if (today.length === 0) return Number.POSITIVE_INFINITY;
  // Yesterday's missed slots do not count: before today's first slot, wait for
  // it instead of running outside the configured hours.
  if (now < today[0]) return today[0];
  // A missed slot runs immediately, but only while the day's window is still
  // open; afterwards the plan moves to tomorrow's first slot.
  // A slot is a calendar minute, not a single millisecond. Normal callback
  // jitter must not discard the final slot every evening.
  if (now >= today[today.length - 1] + 60_000) {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return slotsOnDay(tomorrow.getTime(), times)[0];
  }
  return now;
}

/** `[480, 600]` → `"08:00, 10:00"`, for startup logs. */
export function formatTimes(times: readonly number[]): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return times
    .map((minutes) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`)
    .join(", ");
}
