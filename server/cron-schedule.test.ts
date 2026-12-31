import assert from "node:assert/strict";
import test from "node:test";
import { cronSchedule, cronSlot } from "./background/cron-schedule.js";

test("fixed offsets, weekday skips, weekly anchors and hourly catch-up", () => {
  const { at, timeZone } = cronSchedule("2027-01-01T08:15:00+08:00", "daily");
  assert.equal(at, Date.parse("2027-01-01T00:15Z"));
  assert.equal(timeZone, "+08:00");
  const friday = Date.parse("2027-01-01T08:15Z");
  const sunday = Date.parse("2027-01-03T11:30Z");
  assert.equal(cronSlot(friday, "hourly", "UTC", sunday, "due"), Date.parse("2027-01-03T11:15Z"));
  assert.equal(cronSlot(friday, "hourly", "UTC", sunday, "next"), Date.parse("2027-01-03T12:15Z"));
  assert.equal(cronSlot(friday, "weekdays", "UTC", sunday, "due"), friday);
  assert.equal(cronSlot(friday, "weekdays", "UTC", sunday, "next"), Date.parse("2027-01-04T08:15Z"));
  assert.equal(cronSlot(friday, "weekly", "UTC", friday, "next"), Date.parse("2027-01-08T08:15Z"));
});

test("month end clamps without losing the original day, including leap years", () => {
  const first = Date.parse("2027-01-31T08:00Z");
  const next = (now: number) => cronSlot(first, "monthly", "UTC", now, "next");
  assert.equal(next(first), Date.parse("2027-02-28T08:00Z"));
  assert.equal(next(next(first)), Date.parse("2027-03-31T08:00Z"));
  assert.equal(next(Date.parse("2028-02-01T00:00Z")), Date.parse("2028-02-29T08:00Z"));
});

test("calendar times survive DST; spring gaps shift once, fall overlaps run once", () => {
  const zone = "America/New_York";
  const first = cronSchedule("2027-03-13T08:00", "daily", zone).at;
  assert.equal(first, Date.parse("2027-03-13T13:00Z"));
  assert.equal(cronSlot(first, "daily", zone, first, "next"), Date.parse("2027-03-14T12:00Z"));
  const gap = Date.parse("2027-03-13T07:30Z");
  const shifted = cronSlot(gap, "daily", zone, gap, "next");
  assert.equal(shifted, Date.parse("2027-03-14T07:30Z"));
  assert.equal(cronSlot(gap, "daily", zone, shifted, "next"), Date.parse("2027-03-15T06:30Z"));
  const fold = Date.parse("2027-11-06T05:30Z");
  const early = cronSlot(fold, "daily", zone, fold, "next");
  assert.equal(early, Date.parse("2027-11-07T05:30Z"));
  assert.equal(cronSlot(fold, "daily", zone, early, "next"), Date.parse("2027-11-08T06:30Z"));
});

test("invalid repeat, dates, zones and ambiguous schedule requests fail before storage", () => {
  assert.throws(() => cronSchedule("2027-01-01T08:00Z", "sometimes" as never), /repeat/);
  assert.throws(() => cronSchedule("2027-02-30T08:00Z", "monthly"), /date/);
  assert.throws(() => cronSchedule("2027-01-02T08:00Z", "weekdays"), /weekday/);
  assert.throws(() => cronSchedule("2027-01-01T08:00Z", "daily", "Mars/Phobos"), RangeError);
  assert.throws(() => cronSchedule("2027-01-01T08:00Z", "daily", "Asia/Shanghai"), /timeZone/);
  assert.throws(() => cronSchedule("2027-03-14T02:30", "daily", "America/New_York"), /gap/);
});
