// One agent list for every plugin that reads it: one `list` per refresh no
// matter how many subscribe, polling at the shortest interval asked for, and
// resting while the window is hidden or nobody subscribes.
import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { agentListOf, createAgentList } from "./agent-list.js";
import { createClientService } from "./service.js";
import { createDelegationLines } from "../orchestrator/timeline.js";
import { createDesktop } from "../viewport/desktop.js";
import { createAgentRecordSync } from "./agent-records.js";

function setup(t) {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    createElement: () => ({}),
  });
  globalThis.document = doc;
  t.onTestFinished(() => delete globalThis.document);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date"],
    now: 1_800_000_000_000,
  });
  t.onTestFinished(() => vi.useRealTimers());
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    settle,
    async hide() {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      await settle();
    },
    async show() {
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      await settle();
    },
    async wait(ms, step = 1000) {
      for (let at = 0; at < ms; at += step) {
        vi.advanceTimersByTime(step);
        await settle();
      }
    },
  };
}

function counting(agents = []) {
  const loads = { count: 0, fail: false };
  const load = async () => {
    loads.count++;
    if (loads.fail) throw new Error("offline");
    return { agents, errors: [] };
  };
  return { loads, load };
}

test("concurrent subscribers share one load, and each hears the list", async (t) => {
  const { settle } = setup(t);
  const { loads, load } = counting([{ pubkey: "a" }]);
  const list = createAgentList({ load });
  const heard = [];
  list.subscribe((r) => heard.push(["one", r.agents.length]));
  list.subscribe((r) => heard.push(["two", r.agents.length]));
  await settle();
  assert.equal(loads.count, 1);
  assert.deepEqual(heard, [
    ["one", 1],
    ["two", 1],
  ]);
  // A late subscriber gets the fresh list without another load.
  let late = null;
  list.subscribe((r) => (late = r));
  await settle();
  assert.equal(loads.count, 1);
  assert.equal(late, list.snapshot());
});

test("polls at the shortest interval asked for, rests while hidden, and stops with its last subscriber", async (t) => {
  const { wait, hide } = setup(t);
  const { loads, load } = counting();
  const list = createAgentList({ load });
  const offSlow = list.subscribe(() => {}, { everyMs: 30_000 });
  const offFast = list.subscribe(() => {}, { everyMs: 15_000 });
  await wait(60_000);
  assert.equal(loads.count, 5, "one at once, then every 15 s");
  offFast();
  await wait(60_000);
  assert.equal(loads.count, 7, "back to every 30 s");
  await hide();
  await wait(120_000);
  assert.equal(loads.count, 7, "nothing while hidden");
  offSlow();
  assert.equal(loads.count, 7);
});

test("nobody polling: a subscriber reloads only a list older than a minute", async (t) => {
  const { settle, wait } = setup(t);
  const { loads, load } = counting();
  const list = createAgentList({ load });
  const off = list.subscribe(() => {});
  await settle();
  off();
  await wait(30_000);
  list.subscribe(() => {})();
  await settle();
  assert.equal(loads.count, 1);
  await wait(31_000);
  list.subscribe(() => {})();
  await settle();
  assert.equal(loads.count, 2);
});

test("read with maxAgeMs 0 waits for a load that starts after it", async (t) => {
  const { settle } = setup(t);
  let release;
  let count = 0;
  const list = createAgentList({
    load: () => {
      count++;
      return count === 1
        ? new Promise((r) => (release = () => r({ agents: [], errors: [] })))
        : Promise.resolve({ agents: [{ pubkey: "new" }], errors: [] });
    },
  });
  const first = list.read({ maxAgeMs: 30_000 });
  const shared = list.read({ maxAgeMs: 30_000 });
  const fresh = list.read({ maxAgeMs: 0 });
  await settle();
  assert.equal(count, 1);
  release();
  assert.equal(await first, await shared);
  assert.equal((await fresh).agents[0].pubkey, "new");
  await settle();
  assert.equal(count, 2);
});

test("a failed load is retried in 10 s while someone subscribes and the window is visible", async (t) => {
  const { wait, settle, hide, show } = setup(t);
  const { loads, load } = counting();
  loads.fail = true;
  const list = createAgentList({ load });
  const off = list.subscribe(() => {});
  await settle();
  assert.equal(loads.count, 1);
  await wait(10_000);
  assert.equal(loads.count, 2);
  await hide();
  await wait(60_000);
  assert.equal(loads.count, 2, "the retry due while hidden waits");
  await show();
  assert.equal(loads.count, 3, "and runs when the window is shown");
  off();
  await wait(30_000);
  assert.equal(loads.count, 3, "no retries once nobody subscribes");
});

test("the client service shares one list, and closing it stops loads", async (t) => {
  const { settle } = setup(t);
  const calls = [];
  const owner = createClientService({
    call: async (method, _params, { onPart, onLate, ...options }) => {
      calls.push({ method, options });
      return { agents: [] };
    },
    close() {},
  });
  const svc = owner.service;
  assert.equal(agentListOf(svc), svc.agents);
  svc.agents.subscribe(() => {});
  svc.agents.subscribe(() => {});
  await settle();
  assert.deepEqual(calls, [
    { method: "list", options: { allMachines: true, timeoutMs: 30000 } },
  ]);
  owner.close();
  await assert.rejects(svc.agents.read());
});

test("Orchestrator lines, Viewport previews and the record sync make one list call together", async (t) => {
  const { settle } = setup(t);
  const owner = "a".repeat(64);
  const relayOrigin = "wss://relay.example";
  const calls = [];
  const raw = {
    call: async (method) => {
      calls.push(method);
      if (method === "list")
        return {
          agents: [
            { pubkey: "b".repeat(64), orchestrate: true, desktop: true },
          ],
          errors: [],
        };
      return { enabled: true, tasks: [] };
    },
    listMachines: () => [{ id: "m" }],
    close() {},
  };
  const svc = createClientService(raw).service;
  const lines = createDelegationLines({
    React: { createElement: () => null },
    client: svc,
    openChat: () => false,
    canOpenChat: () => false,
    notice: () => null,
  });
  const React = { createElement: () => null };
  const desktop = createDesktop({
    React,
    client: svc,
    ctx: { effect() {} },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  const sync = createAgentRecordSync({
    client: { ...svc, agents: svc.agents },
    relay: {
      snapshot: () => ({
        status: "ready",
        origin: relayOrigin,
        viewer: owner,
        session: {
          outbox: { supports: () => true },
          read: async () => [],
        },
      }),
    },
    log: { info() {}, warn() {} },
  });
  const session = {
    viewer: owner,
    channels: { list: () => ({ channels: [{ id: "dm", members: [owner] }] }) },
  };
  const offLines = lines.source.subscribe(
    { session, channelId: "dm" },
    () => {},
  );
  const offDesktop = desktop.subscribeDesktopAgents(() => {});
  await sync.run();
  await settle();
  assert.equal(calls.filter((m) => m === "list").length, 1);
  offLines();
  offDesktop();
  sync.stop();
});

test("with server push it reads on each pushed agent change instead of polling, and stops with its last subscriber", async (t) => {
  const { settle, wait } = setup(t);
  const { loads, load } = counting([{ pubkey: "a" }]);
  const watches = [];
  const watch = (options) => {
    const entry = { ...options, stopped: false };
    watches.push(entry);
    return () => {
      entry.stopped = true;
    };
  };
  const list = createAgentList({ load, watch });
  const off = list.subscribe(() => {}, { everyMs: 15_000 });
  await settle();
  assert.equal(loads.count, 1);
  assert.equal(watches.length, 1);
  assert.deepEqual(watches[0].topics, ["agents"]);
  assert.equal(
    watches[0].fallbackMs,
    15_000,
    "the watch decides how slowly to poll a host that doesn't push",
  );

  // No timer of its own: a minute passes with no loads.
  await wait(60_000, 5_000);
  assert.equal(loads.count, 1);
  // A pushed change reads a fresh list.
  watches[0].refresh();
  await settle();
  assert.equal(loads.count, 2);

  off();
  assert.equal(watches[0].stopped, true);
});

test("the client service passes server push through to companion plugins, and ends it when closed", () => {
  const stops = [];
  const client = {
    call: async () => ({ agents: [] }),
    watch: () => {
      const stop = () => stops.push("stopped");
      return stop;
    },
    pushes: () => true,
    close() {},
  };
  const owner = createClientService(client);
  const stop = owner.service.watch({ topics: ["agents"], refresh() {} });
  owner.service.watch({ topics: ["timers"], refresh() {} });
  assert.equal(owner.service.pushes({}), true);
  stop();
  assert.deepEqual(stops, ["stopped"]);
  owner.close();
  assert.deepEqual(
    stops,
    ["stopped", "stopped"],
    "closing the service ends the watches still running",
  );
  assert.equal(owner.service.pushes({}), false);
  // After close, a watch does nothing.
  owner.service.watch({ topics: ["agents"], refresh() {} })();
  assert.equal(stops.length, 2);
});

test("shows each machine's agents as it answers, and one still out keeps what it had", async (t) => {
  const { settle } = setup(t);
  const ends = [];
  const loads = [];
  const list = createAgentList({
    load: (parts) => {
      loads.push(parts);
      return new Promise((resolve) => ends.push(resolve));
    },
  });
  const heard = [];
  list.subscribe((r) =>
    heard.push([
      r.agents.map((a) => a.name).join(),
      r.errors.map((e) => e.machineId).join(),
    ]),
  );
  await settle();
  const awake = (name) => [{ pubkey: "a", name, machineId: "m1" }];
  loads[0].onPart({ agents: awake("A"), errors: [], pending: ["m2"] });
  assert.deepEqual(heard, [["A", ""]]);
  ends[0]({
    agents: [...awake("A"), { pubkey: "b", name: "B", machineId: "m2" }],
    errors: [],
  });
  await settle();
  loads[0].onLate();
  await settle();
  loads[1].onPart({ agents: awake("A2"), errors: [], pending: ["m2"] });
  ends[1]({ agents: awake("A2"), errors: [{ machineId: "m2" }] });
  await settle();
  assert.deepEqual(heard, [
    ["A", ""],
    ["A,B", ""],
    ["A2,B", ""],
    ["A2", "m2"],
  ]);
});
