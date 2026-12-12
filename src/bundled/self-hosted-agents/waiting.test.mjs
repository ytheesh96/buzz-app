// Self-hosted Agents: "Waiting on", the agent's own Claude timers under Attention.
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  chatTarget,
  createWaiting,
  cronText,
  relativeIn,
  timerSchedule,
} from "./waiting.js";
import { createBuzzPrimitives } from "./ui.js";
import { renderer } from "./test-helpers.mjs";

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

test("a timer's schedule: wake-up, recurring cron, one-shot cron", () => {
  assert.equal(timerSchedule({ kind: "wakeup" }), "Wake-up");
  assert.equal(
    timerSchedule({ kind: "cron", cron: "*/10 * * * *", recurring: true }),
    "Every 10 minutes",
  );
  assert.equal(
    timerSchedule({ kind: "cron", cron: "30 9 * * *", recurring: false }),
    "Once (Every day at 09:30)",
  );
});

test("next fire time is relative", () => {
  const now = 1_000_000_000_000;
  assert.equal(relativeIn(now + 10_000, now), "due now");
  assert.equal(relativeIn(now - 5 * 60_000, now), "overdue");
  assert.equal(relativeIn(now + 4 * 60_000, now), "in 4m");
  assert.equal(relativeIn(now + 3 * 3600_000, now), "in 3h");
  assert.equal(relativeIn(now + 2 * 86400_000, now), "in 2d");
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

const AGENT = "b".repeat(64);
const timer = (over) => ({
  id: "t1",
  kind: "wakeup",
  tool: "ScheduleWakeup",
  scopeKey: "s1",
  sessionId: "sess1",
  prompt: "check the build",
  recurring: false,
  createdAt: Date.now(),
  nextFireAt: Date.now() + 5 * 60_000,
  ...over,
});

async function mount(r, client, ctx = {}) {
  const { Icon, Btn } = createBuzzPrimitives(r.React);
  const { WaitingOn } = createWaiting({
    React: r.React,
    client,
    ctx,
    Icon,
    Btn,
  });
  await r.render(r.React.createElement(WaitingOn, { pubkey: AGENT }));
}

test("rendered: lists timers, opens the chat, and cancels after a confirm", async () => {
  const r = await renderer();
  let timers = [
    timer({
      id: "c1",
      kind: "cron",
      tool: "CronCreate",
      cron: "*/15 * * * *",
      recurring: true,
      channelId: "chan1",
      nextFireAt: Date.now() + 60 * 60_000,
    }),
    timer({ id: "w1", lost: true }),
  ];
  const calls = [];
  const client = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "timers.list")
        return {
          pubkey: AGENT,
          timers,
          reportedAt: Date.now(),
          source: "runner",
        };
      if (method === "timers.cancel") {
        timers = timers.filter((t) => t.id !== params.id);
        return { cancelled: true, runner: "running", heldByClaude: false };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const opened = [];
  await mount(r, client, {
    navigation: { open: (target) => opened.push(target) },
    reflect: {
      get: (name) =>
        name === "relay"
          ? {
              snapshot: () => ({
                status: "ready",
                viewer: "a".repeat(64),
                origin: "wss://relay.test",
              }),
            }
          : undefined,
    },
  });
  assert.match(r.text(), /Waiting on/);
  const rows = [...r.container.querySelectorAll("li")].map(
    (li) => li.textContent,
  );
  assert.match(
    rows[0],
    /Lost · Wake-up · check the build/,
    "soonest first; lost is marked",
  );
  assert.match(rows[1], /Every 15 minutes · check the build/);
  assert.equal(r.container.querySelectorAll("li[data-lost]").length, 1);

  const open = async (label) => {
    const summary = r.container.querySelector(`summary[aria-label="${label}"]`);
    assert.ok(summary, `no row ${label}`);
    await r.act(async () =>
      summary.dispatchEvent(
        new r.dom.window.MouseEvent("click", { bubbles: true }),
      ),
    );
    await r.flush();
  };
  await open("Wake-up: check the build");
  assert.match(r.text(), /Claude process that set this wake-up is gone/);
  await open("Every 15 minutes: check the build");
  assert.match(r.text(), /CronCreate · next/);
  const link = [...r.container.querySelectorAll("a")].find(
    (a) => a.textContent === "its chat",
  );
  assert.ok(link, "the chat it runs in is a link when channelId is set");
  await r.act(async () =>
    link.dispatchEvent(new r.dom.window.MouseEvent("click", { bubbles: true })),
  );
  assert.equal(opened[0]?.channelId, "chan1");

  // Cancel asks first; Keep backs out without a call.
  await r.click("Cancel");
  assert.match(r.text(), /Cancel this timer\?/);
  await r.click("Keep");
  assert.equal(
    calls.some(([m]) => m === "timers.cancel"),
    false,
  );
  await r.click("Cancel");
  await r.click("Yes, cancel it");
  assert.deepEqual(
    calls.find(([m]) => m === "timers.cancel")[1],
    {
      pubkey: AGENT,
      scopeKey: "s1",
      sessionId: "sess1",
      id: "w1",
    },
    "the first open row (soonest) is the lost wake-up",
  );
  assert.equal(
    r.container.querySelectorAll("li").length,
    1,
    "the list refreshes",
  );
  assert.match(r.text(), /Every 15 minutes/);
});

test("rendered: a clear empty state, and nothing from a buzz-host without timers.list", async () => {
  const r = await renderer();
  await mount(r, {
    call: async () => ({ pubkey: AGENT, timers: [], source: "ledger" }),
  });
  assert.match(r.text(), /Waiting on/);
  assert.match(r.text(), /Nothing scheduled/);

  const old = await renderer();
  await mount(old, {
    call: async () => {
      throw new Error("Unknown method timers.list");
    },
  });
  assert.equal(old.text(), "");
});
