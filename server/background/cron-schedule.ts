export const CRON_REPEATS = ["hourly", "daily", "weekdays", "weekly", "monthly"] as const;
export type CronRepeat = typeof CRON_REPEATS[number];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// Use UTC fields as a calendar, independent of the server's current timezone.
function calendar(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23",
    minute: "numeric", second: "numeric", fractionalSecondDigits: 3,
  });
  function local(at: number) {
    const p = Object.fromEntries(format.formatToParts(at).map(part => [part.type, Number(part.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, p.fractionalSecond);
  }
  function instant(wall: number) {
    // A repeated wall time uses the earlier instant. In a spring gap, move
    // forward by the gap just for this occurrence, never changing the anchor.
    const before = wall - DAY, after = wall + DAY;
    const first = wall - (local(before) - before);
    if (local(first) === wall) return first;
    const second = wall - (local(after) - after);
    return local(second) === wall ? second : first;
  }
  return { local, instant };
}

export function cronSchedule(input: string, repeat?: CronRepeat, timeZone?: string) {
  if (typeof input !== "string" || !input.trim()) throw new Error("at must be an ISO 8601 date-time.");
  if (repeat === undefined) {
    if (timeZone !== undefined) throw new Error("timeZone requires repeat.");
    return { at: Date.parse(input) };
  }
  if (!CRON_REPEATS.includes(repeat)) throw new Error("Invalid cron repeat rule.");
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)(Z|[+-]\d\d:?\d\d)?$/i.exec(input);
  if (!match) throw new Error("Recurring at must be an ISO 8601 date-time.");
  const [, date, offset] = match;
  const wall = Date.parse(`${date}Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== date.slice(0, 10)) {
    throw new Error("Invalid recurring date.");
  }
  const zone = timeZone ?? (offset ? (/^z$/i.test(offset) ? "UTC" : offset) : Intl.DateTimeFormat().resolvedOptions().timeZone);
  if (typeof zone !== "string" || !zone || timeZone === null) throw new Error("Invalid timeZone.");
  const clock = calendar(zone);
  const at = offset ? Date.parse(input) : clock.instant(wall);
  if (!Number.isFinite(at) || clock.local(at) !== wall) throw new Error("at does not match timeZone or falls in a clock gap.");
  if (repeat === "weekdays" && [0, 6].includes(new Date(wall).getUTCDay())) throw new Error("Choose a weekday for the first run.");
  return { at, firstAt: at, repeat, timeZone: zone };
}

/** Find the latest due or first future slot without iterating missed periods. */
export function cronSlot(firstAt: number, repeat: CronRepeat, timeZone: string, now: number, direction: "due" | "next") {
  const next = direction === "next";
  if (repeat === "hourly") return firstAt + (Math.floor((now - firstAt) / HOUR) + Number(next)) * HOUR;
  const clock = calendar(timeZone);
  const anchor = new Date(clock.local(firstAt));
  const today = new Date(clock.local(now));
  const step = next ? 1 : -1;
  const candidate = new Date(today);
  candidate.setUTCHours(anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds());
  const base = candidate.getTime();
  for (let i = 0; Math.abs(i) <= 7; i += step) {
    if (repeat === "monthly") {
      candidate.setUTCFullYear(today.getUTCFullYear(), today.getUTCMonth() + i + 1, 0);
      candidate.setUTCDate(Math.min(anchor.getUTCDate(), candidate.getUTCDate()));
    } else {
      candidate.setTime(base + i * DAY);
      const weekday = candidate.getUTCDay();
      if (repeat === "weekly" && weekday !== anchor.getUTCDay()) continue;
      if (repeat === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    }
    const at = clock.instant(candidate.getTime());
    if (next ? at > now : at <= now) return Math.max(firstAt, at);
  }
  throw new Error("No matching cron slot.");
}
