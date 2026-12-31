import assert from "node:assert/strict";
import test from "node:test";

import { createInactivityWatchdog, WATCHDOG_TICK_MS } from "./inactivity-watchdog.js";

function setup(t: test.TestContext, timeoutMs = 10 * 60_000) {
  let now = 0;
  const events: string[] = [];
  const watchdog = createInactivityWatchdog({
    timeoutMs,
    now: () => now,
    onStall: (idleMs) => events.push(`stall:${idleMs}`),
    onSuspend: (gapMs) => events.push(`suspend:${gapMs}`),
  });
  t.after(() => watchdog.stop());
  return {
    watchdog,
    events,
    at: (at: number) => {
      now = at;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("regular ticks with no activity abort after the timeout", (t) => {
  const { watchdog, events, at } = setup(t);
  for (let tick = 1; tick <= 20; tick += 1) {
    at(tick * WATCHDOG_TICK_MS);
    watchdog.check();
  }
  // Exactly ten minutes is not yet over the limit.
  assert.deepEqual(events, []);
  at(21 * WATCHDOG_TICK_MS);
  watchdog.check();
  assert.deepEqual(events, ["stall:630000"]);
});

test("a tick after a long suspension restarts the clock instead of stalling", (t) => {
  const { watchdog, events, at } = setup(t);
  // The machine sleeps right after the run starts; the next tick arrives
  // sixteen minutes later. The process was frozen, not idle.
  at(16 * 60_000);
  watchdog.check();
  assert.deepEqual(events, ["suspend:960000"]);

  // Regular ticks after the wake still enforce a full timeout window.
  for (let tick = 1; tick <= 20; tick += 1) {
    at(16 * 60_000 + tick * WATCHDOG_TICK_MS);
    watchdog.check();
  }
  assert.deepEqual(events, ["suspend:960000"]);
  at(16 * 60_000 + 21 * WATCHDOG_TICK_MS);
  watchdog.check();
  assert.deepEqual(events, ["suspend:960000", "stall:630000"]);
});

test("activity keeps the run alive", (t) => {
  const { watchdog, events, at } = setup(t);
  for (let tick = 1; tick <= 40; tick += 1) {
    at(tick * WATCHDOG_TICK_MS);
    watchdog.touch();
    watchdog.check();
  }
  assert.deepEqual(events, []);
  // Once activity stops, regular ticks still enforce the timeout.
  const stoppedAt = 40 * WATCHDOG_TICK_MS;
  for (let tick = 1; tick <= 21; tick += 1) {
    at(stoppedAt + tick * WATCHDOG_TICK_MS);
    watchdog.check();
  }
  assert.deepEqual(events, ["stall:630000"]);
});

test("a gap of exactly three ticks is not a suspension", (t) => {
  const { watchdog, events, at } = setup(t);
  at(3 * WATCHDOG_TICK_MS);
  watchdog.check();
  assert.deepEqual(events, []);
});

test("stop silences the watchdog", (t) => {
  const { watchdog, events, at } = setup(t);
  watchdog.stop();
  at(60 * 60_000);
  watchdog.check();
  assert.deepEqual(events, []);
});
