// The Orchestrator tab's worker rows: elapsed time and latest step per task,
// re-reading tasks only while one is live and the page is visible, and the
// Open action that takes the owner to a worker's Solo chat.
import { test } from "vitest";
import assert from "node:assert/strict";
import { renderer } from "../self-hosted-agents/test-helpers.mjs";

import { ui } from "../self-hosted-agents/ui.js";
import {
  POLL_LIVE_MS,
  createOrchestrator,
  createTaskPoller,
  formatElapsed,
  chipText,
  startedAgo,
  taskActivity,
  taskElapsed,
  taskStep,
  taskSubtitle,
  taskSummary,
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

test("row text: live step or result, status line, and who runs it", () => {
  const running = {
    status: "running",
    startedAt: NOW - 252_000,
    latestStep: { title: "Running vitest\n shard 3 of 8" },
  };
  assert.equal(taskStep(running), "Running vitest shard 3 of 8");
  assert.equal(
    taskActivity(running, NOW),
    "Running · 4m 12s · Running vitest shard 3 of 8",
  );
  assert.equal(taskStep({ status: "queued" }), "Waiting for a free worker…");
  assert.equal(taskStep({ status: "starting" }), "Starting the worker…");
  assert.match(
    taskStep({ status: "running", latestStep: { title: "x".repeat(300) } }),
    /^x{99}…$/,
    "long steps fit one line",
  );
  assert.equal(
    taskActivity(
      {
        status: "completed",
        startedAt: NOW - 422_000,
        endedAt: NOW,
        result: { text: "All green;\n\nPR #12 opened" },
      },
      NOW + 60_000,
    ),
    "Done · 7m 02s · All green; PR #12 opened",
  );
  assert.equal(
    taskActivity(
      {
        status: "failed",
        startedAt: NOW - 3_000,
        endedAt: NOW,
        error: "quota exceeded",
      },
      NOW,
    ),
    "Failed · 3s · quota exceeded",
  );
  assert.equal(
    taskActivity(
      { status: "cancelled", startedAt: NOW - 30_000, endedAt: NOW },
      NOW,
    ),
    "Cancelled · 30s",
  );
  assert.equal(
    taskSubtitle({ workerName: "Octopus", runtime: "claude", model: "opus" }),
    "Octopus · claude · opus",
  );
});

test("card text: chip shows only the status, summary (step, error or nothing beside a result), started", () => {
  const running = {
    status: "running",
    startedAt: NOW - 252_000,
    createdAt: NOW - 260_000,
    latestStep: { title: "Running vitest" },
  };
  // The Elapsed / Took column already shows the duration, so no status repeats it.
  for (const [status, text] of [
    ["queued", "Queued"],
    ["starting", "Starting"],
    ["running", "Running"],
    ["completed", "Done"],
    ["failed", "Failed"],
    ["cancelled", "Cancelled"],
    ["timed_out", "Timed out"],
    ["interrupted", "Interrupted"],
  ]) {
    assert.equal(chipText({ ...running, status, endedAt: NOW }), text);
  }
  assert.equal(taskSummary(running), "Running vitest");
  assert.equal(
    taskSummary({ status: "failed", error: "quota exceeded" }),
    "quota exceeded",
  );
  assert.equal(
    taskSummary({ status: "completed", result: { text: "PR #12" } }),
    "",
    "the result has its own row",
  );
  assert.equal(startedAgo(running, NOW), "4m ago");
  assert.equal(startedAgo({ createdAt: NOW - 3 * 3600_000 }, NOW), "3h ago");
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

function stubClient(answers) {
  const calls = [];
  return {
    calls,
    async call(method, params = {}, options = {}) {
      calls.push({ method, params, options });
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params, options) : answer;
    },
  };
}

const AGENT = {
  pubkey: HEX("9"),
  name: "Giraffe",
  type: "local.buzz-host/buzz-host",
};

test("rendered: live rows show status, elapsed and step; Open goes to the worker chat; Cancel re-reads", async () => {
  const r = await renderer();
  let status = "running";
  const client = stubClient({
    "orchestrator.tasks": () => ({
      enabled: true,
      tasks: [
        {
          taskId: "t1",
          label: "Fix flaky tests",
          workerName: "Octopus",
          runtime: "claude",
          status,
          createdAt: Date.now() - 65_000,
          startedAt: Date.now() - 64_000,
          workerChannelId: "w1",
          link: "buzz://message?channel=w1&id=e1",
          ...(status === "running"
            ? { latestStep: { title: "Running vitest shard 3 of 8" } }
            : { endedAt: Date.now() }),
        },
        {
          taskId: "t0",
          label: "Old docs pass",
          status: "completed",
          startedAt: NOW - 9_000,
          endedAt: NOW - 1_000,
          result: { text: "Docs done" },
        },
      ],
    }),
    "orchestrator.cancel": () => {
      status = "cancelled";
      return { ok: true };
    },
    "orchestrator.retry": { task: {} },
  });
  const opened = [];
  const { OrchestratorTab } = createOrchestrator({
    React: r.React,
    client,
    uiKit: ui(r.React),
    openChat: (task) => opened.push(task.taskId) > 0,
    canOpenChat: (task) => Boolean(task.workerChannelId),
  });
  // The app's own opener only takes profile links here (as on the Agents page).
  await r.render(
    r.React.createElement(OrchestratorTab, {
      agent: AGENT,
      open: () => assert.fail("not a profile link"),
      canOpen: () => false,
    }),
  );

  assert.match(r.text(), /1 running · 1 finished/);
  const live = r.container.querySelector("[data-buzz-orch-task=t1]");
  const chip = live.querySelector("[data-buzz-orch-status]");
  assert.equal(chip.textContent, "Running", "the chip shows no duration");
  assert.match(
    live.querySelector(".buzz-orch-time").textContent,
    /^1m 0\ds$/,
    "the Elapsed column does",
  );
  assert.match(live.textContent, /Running vitest shard 3 of 8/);
  assert.match(live.textContent, /Octopus/);
  assert.match(live.textContent, /claude/);
  const done = r.container.querySelector("[data-buzz-orch-task=t0]");
  assert.match(done.textContent, /Done/);
  assert.match(done.textContent, /8s/);
  assert.match(done.textContent, /Docs done/);
  assert.equal(
    r.container
      .querySelector("[data-buzz-orch-dot=live]")
      ?.getAttribute("aria-label"),
    "Running",
  );
  assert.equal(
    r.container.querySelectorAll("[data-buzz-orch-dot=done]").length,
    1,
  );
  assert.equal(
    r.container.querySelectorAll(
      "button[aria-label='Open the worker chat for Old docs pass']",
    ).length,
    0,
    "no Open without a worker chat",
  );

  await r.click("Open the worker chat for Fix flaky tests");
  assert.deepEqual(opened, ["t1"]);

  await r.click("Cancel Fix flaky tests");
  assert.deepEqual(
    client.calls
      .filter((c) => c.method === "orchestrator.cancel")
      .map((c) => c.params),
    [{ pubkey: AGENT.pubkey, taskId: "t1" }],
  );
  assert.match(
    r.container.querySelector("[data-buzz-orch-task=t1]").textContent,
    /Cancelled/,
  );
  assert.doesNotMatch(r.text(), /Stop all/);
  assert.equal(r.container.querySelector("[data-buzz-orch-dot=live]"), null);

  // A finished task runs again: the same task id goes to orchestrator.retry, then a re-read.
  await r.click("Retry Fix flaky tests");
  assert.deepEqual(
    client.calls
      .filter((c) => c.method === "orchestrator.retry")
      .map((c) => c.params),
    [{ pubkey: AGENT.pubkey, taskId: "t1" }],
  );
  const reads = client.calls.filter((c) => c.method === "orchestrator.tasks");
  assert.ok(reads.every((c) => c.params.pubkey === AGENT.pubkey));
});

test("rendered: the app's link opener wins when it takes the link; no chat opener falls back to a plain link", async () => {
  const r = await renderer();
  const link = "buzz://message?channel=w1&id=e1";
  const client = stubClient({
    "orchestrator.tasks": {
      enabled: true,
      tasks: [
        {
          taskId: "t1",
          label: "Ship it",
          status: "completed",
          workerChannelId: "w1",
          link,
          startedAt: NOW,
          endedAt: NOW + 1000,
        },
      ],
    },
  });
  const opened = [];
  const first = createOrchestrator({
    React: r.React,
    client,
    uiKit: ui(r.React),
    openChat: () => assert.fail("app opener should win"),
  });
  await r.render(
    r.React.createElement(first.OrchestratorTab, {
      agent: AGENT,
      open: (x) => opened.push(x) > 0,
      canOpen: (x) => x === link,
    }),
  );
  await r.click("Open the worker chat for Ship it");
  assert.deepEqual(opened, [link]);

  const second = createOrchestrator({
    React: r.React,
    client,
    uiKit: ui(r.React),
  });
  await r.render(
    r.React.createElement(second.OrchestratorTab, {
      agent: AGENT,
      canOpen: () => false,
    }),
  );
  assert.equal(
    r.container
      .querySelector("a[aria-label='Open the worker chat for Ship it']")
      ?.getAttribute("href"),
    link,
  );
});

test("rendered: polls while live and not when idle or for non-self-hosted agents; unmount stops polling", async (t) => {
  const r = await renderer();
  const realSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  // Record the poller's 4 s ticks without waiting for them.
  globalThis.setTimeout = (fn, ms, ...rest) =>
    ms === POLL_LIVE_MS
      ? scheduled.push(fn) + 1e6
      : realSetTimeout(fn, ms, ...rest);
  const realClear = globalThis.clearTimeout;
  const cleared = [];
  globalThis.clearTimeout = (id) =>
    id > 1e6 ? cleared.push(id) : realClear(id);
  t.onTestFinished(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClear;
  });

  let live = true;
  const client = stubClient({
    "orchestrator.tasks": () => ({
      enabled: true,
      tasks: [
        {
          taskId: "t1",
          label: "Job",
          status: live ? "running" : "completed",
          startedAt: Date.now(),
        },
      ],
    }),
    "orchestrator.set": { ok: true },
  });
  const { OrchestratorTab } = createOrchestrator({
    React: r.React,
    client,
    uiKit: ui(r.React),
    isEligible: (a) => a.type === AGENT.type,
  });

  await r.render(
    r.React.createElement(OrchestratorTab, {
      agent: { ...AGENT, type: "buzz.claude-code" },
    }),
  );
  assert.match(r.text(), /self-hosted agents only/);
  assert.equal(
    client.calls.length,
    0,
    "no reads for an agent that isn't self-hosted",
  );

  await r.render(r.React.createElement(OrchestratorTab, { agent: AGENT }));
  assert.equal(client.calls.length, 1);
  assert.equal(scheduled.length, 1, "a live task schedules the next read");

  live = false;
  await r.act(async () => scheduled[0]());
  await r.flush();
  assert.equal(
    client.calls.length,
    3,
    "the read that saw it finish, plus one re-read",
  );
  assert.equal(scheduled.length, 1, "nothing live: no next read");
  assert.match(r.text(), /Done/);
  assert.doesNotMatch(r.text(), /Running/);

  // An action re-reads; a live task resumes polling; unmount clears the pending tick.
  live = true;
  await r.click("Orchestrator for Giraffe");
  assert.equal(
    client.calls.filter((c) => c.method === "orchestrator.set").length,
    1,
  );
  assert.equal(scheduled.length, 2, "polling resumed");
  r.unmount();
  assert.ok(
    cleared.includes(scheduled.length + 1e6),
    "unmount clears the pending read",
  );
});

test("rendered: Stop all asks first, and stops nothing until confirmed", async () => {
  const r = await renderer();
  const h = r.React.createElement;
  let status = "running";
  const client = stubClient({
    "orchestrator.tasks": () => ({
      enabled: true,
      tasks: [
        {
          taskId: "t1",
          label: "Fix flaky tests",
          status,
          createdAt: Date.now() - 5_000,
          startedAt: Date.now() - 4_000,
        },
      ],
    }),
    "orchestrator.cancel": () => {
      status = "cancelled";
      return { ok: true };
    },
  });
  const agentUi = {
    Button: ({ children, variant: _variant, size: _size, ...props }) =>
      h("button", { type: "button", ...props }, children),
    AlertDialog: ({ open, title, description, actions }) =>
      open
        ? h("div", { role: "alertdialog" }, title, " ", description, actions)
        : null,
  };
  const { OrchestratorTab } = createOrchestrator({
    React: r.React,
    client,
    uiKit: ui(r.React),
    agentUi: () => agentUi,
  });
  await r.render(
    h(OrchestratorTab, {
      agent: AGENT,
      open: () => false,
      canOpen: () => false,
    }),
  );
  const cancels = () =>
    client.calls.filter((c) => c.method === "orchestrator.cancel").length;

  const dialog = () => r.container.querySelector('[role="alertdialog"]');
  // Inside the dialog only: the row has its own Cancel.
  const press = async (text) => {
    const button = [...dialog().querySelectorAll("button")].find(
      (b) => b.textContent === text,
    );
    await r.React.act(async () =>
      button.dispatchEvent(
        new button.ownerDocument.defaultView.MouseEvent("click", {
          bubbles: true,
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  await r.click("Stop all 1 running or queued workers");
  assert.match(dialog()?.textContent ?? "", /Stop 1 worker\?/);
  assert.equal(cancels(), 0, "nothing stops before the confirmation");

  await press("Cancel");
  assert.equal(dialog(), null);
  assert.equal(cancels(), 0);

  await r.click("Stop all 1 running or queued workers");
  await press("Stop all");
  assert.equal(cancels(), 1);
  assert.equal(dialog(), null);
});
