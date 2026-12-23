// Timers rest while Buzz's window is hidden and catch up when it's back, and
// a read that brings nothing new redraws nothing.
import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { createAttention } from "./attention.js";
import { createComposer } from "./composer.js";
import { createDesktop } from "../viewport/desktop.js";
import { whileVisible } from "./visible.js";
import { createDelegationLines } from "../orchestrator/timeline.js";

/** A window to hide and show, and a clock to move. */
function setup(t) {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    createElement: () => ({}),
  });
  globalThis.document = doc;
  t.onTestFinished(() => delete globalThis.document);
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "Date",
    ],
    now: 1_800_000_000_000,
  });
  t.onTestFinished(() => vi.useRealTimers());
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const turn = (state) => async () => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event("visibilitychange"));
    await settle();
  };
  return {
    settle,
    hide: turn("hidden"),
    show: turn("visible"),
    async wait(ms, step = 500) {
      for (let at = 0; at < ms; at += step) {
        vi.advanceTimersByTime(step);
        await settle();
      }
    },
  };
}

test("whileVisible: rests while hidden, catches up once when shown, and stops", async (t) => {
  const { hide, show, wait } = setup(t);
  let runs = 0;
  const stop = whileVisible(() => runs++, 10_000);
  await wait(30_000);
  assert.equal(runs, 3);
  await hide();
  await wait(60_000);
  assert.equal(runs, 3);
  await show();
  await wait(1, 1);
  assert.equal(runs, 4, "one run, at once");
  await wait(9_000);
  assert.equal(runs, 4);
  await wait(1_000);
  assert.equal(runs, 5);
  await hide();
  await show();
  assert.equal(runs, 5, "a quick switch away misses nothing");
  stop();
  await hide();
  await show();
  await wait(60_000);
  assert.equal(runs, 5);
});

test("composer: session state rests while hidden, and every open chat is read again when shown", async (t) => {
  const { hide, show, wait } = setup(t);
  let reads = 0;
  const client = {
    call: async () => {
      reads++;
      return { state: "active" };
    },
  };
  const { hostedSessions } = createComposer({ client, ctx: { agents: {} } });
  const read = () => hostedSessions.state({ pubkey: "p" }, { channelId: "c" });
  const stop = hostedSessions.subscribe(read); // Buzz reads again on each change
  read();
  await wait(1, 1);
  assert.equal(read(), "active");
  await wait(10_000);
  const before = reads;
  assert.ok(before >= 4, `${before} reads while busy`);
  await hide();
  await wait(120_000);
  assert.equal(reads, before);
  await show();
  await wait(1, 1);
  assert.equal(reads, before + 1, "at once, though last read over 30 s ago");
  await wait(4_000);
  assert.ok(reads >= before + 2, "and on as before");
  stop();
  const stopped = reads;
  await wait(60_000);
  assert.equal(reads, stopped);
});

for (const [state, push, asks] of [
  ["active", false, 30],
  ["idle", false, 12],
  ["idle", true, 4],
])
  test(`composer: an unchanged ${state} chat is asked about ${asks} times a minute and redraws at most twice (push: ${push})`, async (t) => {
    const { hide, show, wait } = setup(t);
    let reads = 0;
    let answer = state;
    const client = {
      pushes: () => push,
      call: async () => {
        reads++;
        return { state: answer };
      },
    };
    const { hostedSessions } = createComposer({ client, ctx: { agents: {} } });
    const read = () =>
      hostedSessions.state({ pubkey: "p" }, { channelId: "c" });
    let draws = 0;
    const stop = hostedSessions.subscribe(() => {
      draws++;
      read();
    });
    read();
    await wait(1, 1);
    assert.equal(draws, 1, "the first answer");
    await wait(120_000);
    reads = draws = 0;
    await wait(60_000);
    assert.ok(Math.abs(reads - asks) <= 1, `${reads} reads`);
    assert.ok(draws <= 2, `${draws} redraws`);
    // Buzz still reads it, so a change is told however long it was quiet.
    draws = 0;
    answer = "compacting";
    await wait(15_000);
    assert.equal(draws, 1);
    assert.equal(read(), "compacting");
    await hide();
    reads = 0;
    await wait(120_000);
    assert.equal(reads, 0, "never asked while hidden");
    await show();
    await wait(1, 1);
    assert.equal(reads, 1);
    stop();
  });

test("composer: an open chat is asked about again after the computer slept", async (t) => {
  const { settle, wait } = setup(t);
  let answer = "active";
  const client = { call: async () => ({ state: answer }) };
  const { hostedSessions } = createComposer({ client, ctx: { agents: {} } });
  const read = () => hostedSessions.state({ pubkey: "p" }, { channelId: "c" });
  const stop = hostedSessions.subscribe(read);
  read();
  await wait(3_000);
  assert.equal(read(), "active");
  // Asleep, no timer runs; awake, the clock is five minutes on.
  vi.setSystemTime(Date.now() + 5 * 60_000);
  answer = "idle";
  await settle();
  await wait(5_000);
  assert.equal(
    hostedSessions.state({ pubkey: "p" }, { channelId: "c" }),
    "idle",
  );
  stop();
});

test("composer: a chat nobody reads any more is forgotten", async (t) => {
  const { wait } = setup(t);
  let reads = 0;
  const client = {
    call: async () => {
      reads++;
      return { state: "idle" };
    },
  };
  const { hostedSessions } = createComposer({ client, ctx: { agents: {} } });
  const stop = hostedSessions.subscribe(() => {});
  hostedSessions.state({ pubkey: "p" }, { channelId: "c" });
  await wait(70_000);
  reads = 0;
  await wait(60_000);
  assert.equal(reads, 0);
  stop();
});

test("composer: a chat left while its agent worked doesn't make a quiet one asked about more often", async (t) => {
  const { wait } = setup(t);
  let reads = 0;
  const client = {
    call: async (_method, { channelId }) => {
      reads++;
      return { state: channelId === "left" ? "active" : "idle" };
    },
  };
  const { hostedSessions } = createComposer({ client, ctx: { agents: {} } });
  const read = (channelId) =>
    hostedSessions.state({ pubkey: "p" }, { channelId });
  const stop = hostedSessions.subscribe(() => read("open"));
  read("left");
  read("open");
  await wait(120_000);
  reads = 0;
  await wait(60_000);
  assert.ok(Math.abs(reads - 12) <= 1, `${reads} reads`);
  stop();
});

test("attention: a read with nothing new redraws nothing until the minute turns", async (t) => {
  const { hide, show, wait, settle } = setup(t);
  let record = { attention: {} };
  let reads = 0;
  const client = {
    call: async (method) => {
      if (method !== "attention.view") return {};
      reads++;
      return {
        enabled: true,
        record: structuredClone(record),
        history: [],
        queued: 0,
        inFlight: [],
      };
    },
  };
  const store = createAttention({
    React: { createElement: () => null },
    client,
    ctx: {},
  }).hostedAttention("p");
  store.setAgent({ name: "Po" });
  let draws = 0;
  const stop = store.subscribe(() => draws++);
  await settle();
  assert.equal(draws, 1);
  await wait(40_000);
  assert.equal(reads, 5);
  assert.equal(draws, 1);
  record = { attention: { "interest/x": {} } };
  await wait(10_000);
  assert.equal(draws, 2);
  assert.ok("interest/x" in store.source.snapshot().running[0].attention);
  await wait(20_000);
  assert.equal(draws, 3, "the minute turned: times read differently");

  await hide();
  const before = reads;
  await wait(60_000);
  assert.equal(reads, before);
  await show();
  await wait(1, 1);
  assert.equal(reads, before + 1);
  stop();
});

test("delegation lines: showing the window again doesn't start a second round of reads", async (t) => {
  const { hide, show, wait, settle } = setup(t);
  const giraffe = "9".repeat(64);
  let reads = 0;
  const client = {
    async call(method) {
      if (method === "list")
        return {
          agents: [{ pubkey: giraffe, name: "Giraffe", orchestrate: true }],
        };
      reads++;
      return {
        tasks: [
          { taskId: "t", channelId: "dm", status: "running", createdAt: 1 },
        ],
      };
    },
  };
  const lines = createDelegationLines({
    React: { createElement: () => null },
    client,
    openChat: () => false,
    canOpenChat: () => false,
    notice: () => null,
  });
  const session = {
    viewer: "v",
    channels: {
      list: () => ({ channels: [{ id: "dm", members: [giraffe] }] }),
    },
  };
  const stop = lines.source.subscribe({ session, channelId: "dm" }, () => {});
  await settle();
  await wait(70_000); // past the lookup for a task that opened this chat
  const count = async (ms) => {
    const before = reads;
    await wait(ms);
    return reads - before;
  };
  assert.equal(await count(40_000), 10, "every 4 s");
  await hide();
  assert.equal(await count(40_000), 0);
  await show();
  for (let i = 0; i < 3; i++) {
    await hide();
    await show();
  }
  assert.equal(await count(40_000), 10, "still every 4 s");
  stop();
  assert.equal(await count(40_000), 0);
});

test("desktop preview: rests while hidden, redraws only for a new picture, and keeps the last 40 turns", async (t) => {
  const { hide, show, wait, settle } = setup(t);
  const pk = "a".repeat(64);
  let turns = [];
  let snapshots = 0;
  let image = "one";
  let effects = [];
  let still;
  let draws = 0;
  const React = {
    Fragment: "Fragment",
    createElement: (type, props, ...children) => ({
      type,
      props: { ...props, children },
    }),
    useState: (init) => {
      const value = typeof init === "function" ? init() : init;
      return [
        value,
        (next) => {
          const last = still;
          still = typeof next === "function" ? next(still) : next;
          if (still !== last) draws++;
        },
      ];
    },
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useMemo: (make) => make(),
    useEffect: (fn) => effects.push(fn),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  const client = {
    async call(method) {
      if (method === "list")
        return { agents: [{ pubkey: pk, name: "Desk", desktop: true }] };
      snapshots++;
      return {
        running: true,
        lastUse: { at: Date.now() },
        image,
        etag: image,
        width: 480,
        height: 300,
        at: Date.now(),
        lease: null,
      };
    },
  };
  const desktop = createDesktop({
    React,
    client,
    ctx: { effect() {} },
    uiKit: { h: React.createElement, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  desktop.subscribeDesktopAgents(() => {});
  await settle();
  const session = {
    agentActivity: {
      snapshot: () => ({ turns, records: [] }),
      subscribe: () => () => {},
    },
  };
  /** Draw the turn's card, and start it. */
  const draw = (turnId) => {
    turns = [
      {
        turnId,
        agent: pk,
        channelId: "c",
        triggeringEventIds: ["m"],
        timestamp: 1,
        state: "working",
      },
    ];
    const rows = desktop.DesktopPreview({
      session,
      channelId: "c",
      message: { id: "m" },
    });
    const [card] = rows.type(rows.props).props.children;
    effects = [];
    const drawn = card.type(card.props);
    const stops = effects.map((fn) => fn());
    return {
      drawn,
      stop: () => {
        for (const fn of stops) fn?.();
      },
    };
  };

  still = undefined;
  const card = draw("turn-0");
  assert.equal(card.drawn, null, "no picture yet");
  await settle();
  // One read without a picture (is the desktop in use?), then the first one.
  assert.equal(snapshots, 2);
  assert.equal(draws, 2, "the card's place, then its picture");
  await wait(6_000);
  assert.equal(snapshots, 6);
  assert.equal(draws, 2, "the same picture");
  image = "two";
  await wait(1_500);
  assert.equal(draws, 3);
  await hide();
  const before = snapshots;
  await wait(60_000);
  assert.equal(snapshots, before);
  await show();
  assert.equal(snapshots, before + 1, "at once");
  card.stop();
  await wait(60_000);
  assert.equal(snapshots, before + 1);

  for (let i = 1; i <= 40; i++) {
    const one = draw(`turn-${i}`);
    await settle();
    one.stop();
  }
  assert.equal(draw("turn-0").drawn, null, "the oldest was let go");
  assert.notEqual(draw("turn-40").drawn, null, "the latest is kept");
});
