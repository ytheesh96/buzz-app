// @vitest-environment jsdom
import type { EventTemplate } from "nostr-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  REMOTE_MACHINES_KEY,
  resetRemoteMachinesCache,
} from "../../features/agents/remote-machines";
import type { RelayEvent } from "../../features/relay/events";
import type { RelayData } from "../../features/relay/service";
import { keypair, signed } from "../../features/relay/testing";
import { startPluginSwitches } from "./plugin-switches";

const machines = vi.hoisted(() => ({ connected: () => {} }));
vi.mock("../../features/agents/machine-events", async (importActual) => ({
  ...(await importActual<object>()),
  watchMachines: ({ refresh }: { refresh: () => void }) => {
    machines.connected = refresh;
    return () => {};
  },
}));

const owner = keypair();
const NEW = { capabilities: { plugins: ["buzz.docs"] } };
const disposals: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  localStorage.clear();
});
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  resetRemoteMachinesCache();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

/** One start of the app, with its machines' `hello` answers by machine id. */
function app(
  docs: boolean | undefined,
  hellos: Record<string, object>,
  { ready = true, cards = {} as Record<string, object> } = {},
) {
  localStorage.setItem(
    REMOTE_MACHINES_KEY,
    JSON.stringify(
      Object.keys(hellos).map((id) => ({
        id,
        name: id,
        url: `wss://${id}.example.org`,
        token: `bha_${id}`,
        role: "admin",
        ...cards[id],
      })),
    ),
  );
  resetRemoteMachinesCache();
  let on = docs;
  const listeners = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const sign = vi.fn(async (event: EventTemplate) => signed(owner, event));
  const reports: { machine: string; event: RelayEvent }[] = [];
  const state = { ready };
  const call = vi.fn(
    async (
      method: string,
      params?: Record<string, unknown>,
      options?: { machineId?: string },
    ) => {
      const machine = options?.machineId ?? "";
      if (method === "hello") return hellos[machine];
      if (method !== "plugins.report") throw new Error("Unknown method");
      reports.push({ machine, event: params?.event as RelayEvent });
      return {};
    },
  );
  const stop = startPluginSwitches({
    relay: {
      snapshot: () => ({
        status: state.ready ? "ready" : "connecting",
        viewer: owner.pubkey,
        session: { configArtifactWriter: { sign } },
      }),
      subscribe: (listener: () => void) => {
        relayListeners.add(listener);
        return () => relayListeners.delete(listener);
      },
    } as unknown as RelayData,
    client: { call },
    switches: () =>
      on === undefined
        ? undefined
        : new Map([
            ["buzz.docs", on],
            ["someone.private", true],
          ]),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  disposals.push(stop);
  const connected = machines.connected;
  return {
    stop,
    async connect() {
      connected();
      await settle();
    },
    sign,
    call,
    reports,
    told: () =>
      reports.map(({ machine, event }) => [
        machine,
        JSON.parse(event.content).plugins,
      ]),
    async flip(next: boolean) {
      on = next;
      for (const listener of listeners) listener();
      await settle();
    },
    async signIn() {
      state.ready = true;
      for (const listener of relayListeners) listener();
      await settle();
    },
  };
}

it("tells each machine at connect and on each flip, signed as the user, naming only its plugins", async () => {
  const one = app(false, { box: NEW, friend: NEW });
  await settle();
  const off = { "buzz.docs": { on: false, at: 0 } };
  expect(one.told()).toEqual([
    ["box", off],
    ["friend", off],
  ]);
  expect(one.reports[0]?.event).toMatchObject({
    kind: 45010,
    pubkey: owner.pubkey,
    tags: [["type", "buzz-host.plugins"]],
  });

  vi.setSystemTime(2_000_000);
  await one.flip(true);
  const flipped = { "buzz.docs": { on: true, at: 2_000_000 } };
  expect(one.told().slice(2)).toEqual([
    ["box", flipped],
    ["friend", flipped],
  ]);

  // A connect says the same again, with the time of the flip.
  vi.setSystemTime(3_000_000);
  await one.connect();
  expect(one.told().slice(4)).toEqual([
    ["box", flipped],
    ["friend", flipped],
  ]);
  // One signature for each state, not for each machine or connect.
  expect(one.sign.mock.calls.length).toBe(2);
});

it("tells a machine that isn't known to be the user's own only of Docs", async () => {
  const asks = {
    capabilities: { plugins: ["buzz.docs", "someone.private"] },
  };
  const one = app(
    false,
    { mine: asks, guest: asks, claimed: asks },
    {
      cards: {
        mine: { source: "discovered" },
        guest: { role: "guest" },
        // Says it is the user's own; nothing has shown that.
        claimed: { role: "admin" },
      },
    },
  );
  await settle();
  const all = (docs: object) => ({
    "buzz.docs": docs,
    "someone.private": { on: true, at: 0 },
  });
  const off = { on: false, at: 0 };
  expect(one.told()).toEqual([
    ["mine", all(off)],
    ["guest", { "buzz.docs": off }],
    ["claimed", { "buzz.docs": off }],
  ]);

  await one.flip(true);
  const on = { on: true, at: 1_000_000 };
  expect(one.told().slice(3)).toEqual([
    ["mine", all(on)],
    ["guest", { "buzz.docs": on }],
    ["claimed", { "buzz.docs": on }],
  ]);

  // Once it is known to be the user's own, it hears the rest.
  const saved = JSON.parse(localStorage.getItem(REMOTE_MACHINES_KEY) ?? "[]");
  localStorage.setItem(
    REMOTE_MACHINES_KEY,
    JSON.stringify(
      saved.map((card: { id: string }) =>
        card.id === "claimed" ? { ...card, source: "discovered" } : card,
      ),
    ),
  );
  window.dispatchEvent(
    new StorageEvent("storage", { key: REMOTE_MACHINES_KEY }),
  );
  await settle();
  expect(one.told().slice(6)).toEqual([["claimed", all(on)]]);
});

it("sends nothing to an older buzz-host", async () => {
  const one = app(true, { old: { capabilities: {} }, older: {} });
  await settle();
  await one.flip(false);
  expect(one.reports).toEqual([]);
  expect(one.sign).not.toHaveBeenCalled();
});

it("keeps the time of a flip over a restart, and notices one made in between", async () => {
  const first = app(true, { box: NEW });
  await first.flip(false);
  first.stop();
  vi.setSystemTime(5_000_000);
  const second = app(false, { box: NEW });
  await settle();
  expect(second.told()).toEqual([
    ["box", { "buzz.docs": { on: false, at: 1_000_000 } }],
  ]);
  second.stop();
  const third = app(true, { box: NEW });
  await settle();
  expect(third.told()).toEqual([
    ["box", { "buzz.docs": { on: true, at: 5_000_000 } }],
  ]);
});

it("doesn't take back a flip another window already saw", async () => {
  const behind = app(true, { box: NEW });
  await settle();
  const ahead = app(true, { box: NEW });
  await ahead.flip(false);
  await behind.flip(true); // Its list was read again, still the old one.
  await behind.connect();
  expect(behind.told().at(-1)).toEqual([
    "box",
    { "buzz.docs": { on: false, at: 1_000_000 } },
  ]);
});

it("waits until the switches are known and the user is signed in", async () => {
  const one = app(undefined, { box: NEW }, { ready: false });
  await settle();
  await one.flip(false);
  expect(one.reports).toEqual([]);
  await one.signIn();
  expect(one.told()).toEqual([["box", { "buzz.docs": { on: false, at: 0 } }]]);
});

it("doesn't let a machine that hangs or is off hold up the others, nor tell them again", async () => {
  const one = app(true, { box: NEW, hung: NEW, off: NEW });
  const answer = one.call.getMockImplementation();
  one.call.mockImplementation(async (method, params, options) => {
    if (options?.machineId === "hung") return new Promise(() => {});
    if (options?.machineId === "off") throw new Error("offline");
    return answer?.(method, params, options);
  });
  await one.connect();
  const before = one.reports.length;
  await one.flip(false);
  expect(one.told().slice(before)).toEqual([
    ["box", { "buzz.docs": { on: false, at: 1_000_000 } }],
  ]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(one.reports.length).toBe(before + 1);
});

it("tries again when a machine didn't take it", async () => {
  const one = app(true, { box: NEW });
  one.call.mockRejectedValueOnce(new Error("offline"));
  await one.connect();
  const before = one.reports.length;
  one.call.mockRejectedValueOnce(new Error("offline"));
  await one.flip(false);
  expect(one.reports.length).toBe(before);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(one.told().at(-1)?.[1]).toEqual({
    "buzz.docs": { on: false, at: 1_000_000 },
  });
});

it("doesn't tell of a plugin kept from before that isn't among the switches", async () => {
  localStorage.setItem(
    "buzz-plugin-switches.v1",
    JSON.stringify({ "someone.old": { on: true, at: 0 } }),
  );
  const asks = { capabilities: { plugins: ["buzz.docs", "someone.old"] } };
  const one = app(true, { friend: asks });
  await settle();
  expect(one.told()).toEqual([
    ["friend", { "buzz.docs": { on: true, at: 0 } }],
  ]);
});
