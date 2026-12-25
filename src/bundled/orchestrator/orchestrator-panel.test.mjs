// What a handed-out task says about itself, re-reading tasks only while one is
// live and the page is visible, and the way to a worker's Solo chat. The rows
// as shown are in tasks.test.tsx.
import { test } from "vitest";
import assert from "node:assert/strict";

import {
  POLL_LIVE_MS,
  createTaskPoller,
  finishedCounts,
  formatElapsed,
  roughTime,
  taskElapsed,
  taskLine,
  workerChannelOf,
  workerChatTarget,
} from "./orchestrator.js";

const HEX = (c) => c.repeat(64);
const NOW = 1_800_000_000_000;

test("formatElapsed and taskElapsed: seconds, minutes, hours; from start (or queueing) to end or now", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(8_400), "8s");
  assert.equal(formatElapsed(252_000), "4m 12s");
  assert.equal(formatElapsed(3_720_000), "1h 02m");
  assert.equal(formatElapsed(-5), "0s");
  assert.equal(formatElapsed(undefined), "0s");
  assert.equal(taskElapsed({ startedAt: NOW - 10_000 }, NOW), 10_000);
  assert.equal(
    taskElapsed({ createdAt: NOW - 2_000 }, NOW),
    2_000,
    "a queued task counts from creation",
  );
  assert.equal(
    taskElapsed({ startedAt: NOW - 10_000, endedAt: NOW - 4_000 }, NOW),
    6_000,
    "a finished task stops counting",
  );
  assert.equal(taskElapsed({ elapsedMs: 1234 }, NOW), 1234);
});

test("a task's line: who, roughly how long and the step; then its result or why it failed", () => {
  const running = {
    status: "running",
    workerName: "Octopus",
    startedAt: NOW - 252_000,
    latestStep: { title: "Running vitest\n shard 3 of 8" },
  };
  assert.equal(
    taskLine(running, NOW),
    "Octopus · 4 min · Running vitest shard 3 of 8",
  );
  assert.equal(taskLine({ status: "queued" }, NOW), "Waiting to start");
  assert.equal(
    taskLine({ status: "starting", workerName: "Octopus" }, NOW),
    "Octopus · Starting",
  );
  assert.equal(
    taskLine({ ...running, latestStep: null }, NOW),
    "Octopus · 4 min · Working",
  );
  assert.match(
    taskLine({ ...running, latestStep: { title: "x".repeat(300) } }, NOW),
    / · x{99}…$/,
    "long steps are cut",
  );
  const over = (status, more) => taskLine({ status, ...more }, NOW);
  assert.equal(
    over("completed", { result: { text: "\nAll green;\n\nPR #12 opened" } }),
    "All green;",
  );
  assert.equal(over("completed"), "Done");
  assert.equal(over("failed", { error: "quota exceeded" }), "quota exceeded");
  assert.equal(over("failed"), "Failed");
  assert.equal(over("timed_out"), "Timed out");
  assert.equal(over("interrupted"), "Interrupted");
  assert.equal(over("cancelled"), "Stopped");
  assert.equal(roughTime(59_000), "under 1 min");
  assert.equal(roughTime(3_600_000), "1 hr");
  assert.equal(roughTime(3_900_000), "1 hr 5 min");
});

test("the finished line always says when something failed", () => {
  const text = (...statuses) =>
    finishedCounts(statuses.map((status) => ({ status }))).map((c) => c.text);
  assert.deepEqual(text("completed", "completed"), ["2 done"]);
  assert.deepEqual(
    text("completed", "failed", "timed_out", "interrupted", "cancelled"),
    ["1 done", "3 failed", "1 stopped"],
  );
});

test("workerChatTarget: the worker channel in the viewer's community, or null", () => {
  assert.equal(
    workerChannelOf({
      workerChannelId: "w1",
      link: "buzz://message?channel=zz&id=e",
    }),
    "w1",
  );
  assert.equal(
    workerChannelOf({
      workerChannelId: "",
      link: "buzz://message?channel=w2&id=e",
    }),
    "w2",
  );
  assert.equal(workerChannelOf({ link: "not a url" }), "");
  const snap = {
    status: "ready",
    viewer: HEX("A"),
    origin: "wss://relay.example",
  };
  assert.deepEqual(workerChatTarget({ workerChannelId: "w1" }, snap), {
    version: 1,
    kind: "conversation",
    scope: { viewer: HEX("a"), communityOrigin: "wss://relay.example" },
    channelId: "w1",
  });
  assert.equal(workerChatTarget({}, snap), null, "no worker chat yet");
  assert.equal(
    workerChatTarget(
      { workerChannelId: "w1" },
      { ...snap, status: "connecting" },
    ),
    null,
  );
  assert.equal(workerChatTarget({ workerChannelId: "w1" }, undefined), null);
});

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    pending,
    setTimeout(fn, ms) {
      pending.set(++id, { fn, ms });
      return id;
    },
    clearTimeout(t) {
      pending.delete(t);
    },
    fire() {
      const [[t, { fn }]] = pending;
      pending.delete(t);
      fn();
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("poller: polls only while a task is live and the page is visible, re-reads once when one finishes, stops cleanly", async () => {
  const timers = fakeTimers();
  let visible = true;
  let tasks = [{ taskId: "t1", status: "running" }];
  const loads = [];
  const data = [];
  const poller = createTaskPoller({
    load: (signal) => {
      loads.push(signal);
      return Promise.resolve({ tasks });
    },
    onData: (d) => data.push(d),
    onError: (e) => assert.fail(String(e)),
    isVisible: () => visible,
    timers,
  });
  await poller.refresh();
  assert.equal(loads.length, 1);
  assert.equal(poller.polling, true, "a live task keeps polling");
  assert.equal([...timers.pending.values()][0].ms, POLL_LIVE_MS);

  timers.fire();
  await settle();
  assert.equal(loads.length, 2);
  assert.equal(poller.polling, true);

  // Hidden: the next tick is cancelled and nothing is read.
  visible = false;
  poller.visibilityChanged();
  assert.equal(poller.polling, false);
  assert.equal(timers.pending.size, 0);
  // Shown again: catches up at once, then keeps polling.
  visible = true;
  poller.visibilityChanged();
  await settle();
  assert.equal(loads.length, 3);
  assert.equal(poller.polling, true);

  // The task finishes: one immediate re-read for its final result, then no more polling.
  tasks = [{ taskId: "t1", status: "completed" }];
  timers.fire();
  await settle();
  assert.equal(
    loads.length,
    5,
    "the read that saw it finish, plus one re-read",
  );
  assert.equal(poller.polling, false);
  assert.equal(timers.pending.size, 0);
  assert.equal(data.length, 5);

  // Idle and visible: visibility changes don't start polling.
  poller.visibilityChanged();
  await settle();
  assert.equal(loads.length, 5);

  // A new delegation shows up on an explicit refresh; polling resumes; stop() ends it.
  tasks = [{ taskId: "t2", status: "queued" }];
  await poller.refresh();
  assert.equal(poller.polling, true);
  poller.stop();
  assert.equal(poller.polling, false);
  assert.equal(timers.pending.size, 0);
  await poller.refresh();
  assert.equal(loads.length, 6, "no reads after stop");
});

test("poller: a newer read aborts the one in flight; stop aborts it; errors keep live polling", async () => {
  const timers = fakeTimers();
  const signals = [];
  const resolvers = [];
  const data = [];
  const errors = [];
  const poller = createTaskPoller({
    load: (signal) => {
      signals.push(signal);
      return new Promise((resolve, reject) =>
        resolvers.push({ resolve, reject }),
      );
    },
    onData: (d) => data.push(d),
    onError: (e) => errors.push(e.message),
    isVisible: () => true,
    timers,
  });
  const first = poller.refresh();
  const second = poller.refresh();
  assert.equal(signals[0].aborted, true, "superseded read is aborted");
  resolvers[0].resolve({ tasks: [{ taskId: "old", status: "running" }] });
  resolvers[1].resolve({ tasks: [{ taskId: "t", status: "running" }] });
  await Promise.all([first, second]);
  assert.deepEqual(
    data.map((d) => d.tasks[0].taskId),
    ["t"],
    "only the newest read lands",
  );

  timers.fire();
  resolvers[2].reject(new Error("machine offline"));
  await settle();
  assert.deepEqual(errors, ["machine offline"]);
  assert.equal(
    poller.polling,
    true,
    "still live as far as we know: keep trying",
  );

  timers.fire();
  poller.stop();
  assert.equal(signals[3].aborted, true);
  resolvers[3].resolve({ tasks: [] });
  await settle();
  assert.equal(data.length, 1, "an aborted read never lands");
  assert.equal(timers.pending.size, 0);
});
