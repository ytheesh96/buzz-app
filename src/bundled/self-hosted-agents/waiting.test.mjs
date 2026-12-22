// Self-hosted Agents: "Scheduled wake-ups", the agent's own Claude timers under Attention.
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  chatTarget,
  cronText,
  relativeIn,
  timerClock,
  timerSchedule,
} from "./waiting.js";

test("common crons read as words; others stay as written", () => {
  assert.equal(cronText("*/5 * * * *"), "Every 5 minutes");
  assert.equal(cronText("*/1 * * * *"), "Every minute");
  assert.equal(cronText("* * * * *"), "Every minute");
  assert.equal(cronText("7 * * * *"), "Every hour at :07");
  assert.equal(cronText("0 */2 * * *"), "Every 2 hours at :00");
  assert.equal(cronText("30 9 * * *"), "Every day at 09:30");
  assert.equal(cronText("0 9 * * 1-5"), "Weekdays at 09:00");
  assert.equal(cronText("0 9 * * 1"), "Every Monday at 09:00");
  assert.equal(cronText("0 9 * * 7"), "Every Sunday at 09:00");
  assert.equal(cronText("0 9 1 * *"), "0 9 1 * *");
  assert.equal(cronText("0,30 9 * * *"), "0,30 9 * * *");
});

test("a timer's schedule: once, repeating, or not a common shape", () => {
  assert.equal(timerSchedule({ kind: "wakeup" }), "One time");
  assert.equal(
    timerSchedule({ kind: "cron", cron: "*/10 * * * *", recurring: true }),
    "Every 10 minutes",
  );
  assert.equal(
    timerSchedule({ kind: "cron", cron: "30 9 * * *", recurring: false }),
    "One time",
  );
});

test("a timer with an unusual cron still says it is a schedule", () => {
  assert.equal(
    timerSchedule({ kind: "cron", cron: "0 9 1 * *", recurring: true }),
    "Custom schedule (0 9 1 * *)",
  );
});

test("a timer's time has no seconds, and a date once it is over a week away", () => {
  const now = new Date(2026, 11, 21, 21, 0).getTime();
  assert.equal(
    timerClock(new Date(2026, 11, 21, 21, 35, 46).getTime(), now),
    "Mon 9:35 PM",
  );
  assert.equal(
    timerClock(new Date(2026, 11, 30, 9, 0).getTime(), now),
    "Dec 30, 9:00 AM",
  );
  assert.equal(timerClock(undefined, now), "unknown");
});

test("next fire time is relative", () => {
  const now = 1_000_000_000_000;
  assert.equal(relativeIn(now + 10_000, now), "due now");
  assert.equal(relativeIn(now - 5 * 60_000, now), "Late");
  assert.equal(relativeIn(now + 4 * 60_000, now), "in 4 min");
  assert.equal(relativeIn(now + 3 * 3600_000, now), "in 3 hr");
  assert.equal(relativeIn(now + 2 * 86400_000, now), "in 2 days");
  assert.equal(relativeIn(undefined, now), "");
});

test("chat links need a ready relay", () => {
  const relay = {
    status: "ready",
    viewer: "A".repeat(64),
    origin: "wss://relay.test",
  };
  assert.deepEqual(chatTarget("c1", relay), {
    version: 1,
    kind: "conversation",
    scope: { viewer: "a".repeat(64), communityOrigin: "wss://relay.test" },
    channelId: "c1",
  });
  assert.equal(chatTarget("", relay), null);
  assert.equal(chatTarget("c1", { ...relay, status: "connecting" }), null);
});
