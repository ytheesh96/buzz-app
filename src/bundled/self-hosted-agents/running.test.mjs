// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addRemoteMachine,
  mergeAgentMachines,
  resetRemoteMachinesCache,
} from "../../features/agents/remote-machines";
import { createAgentList } from "./agent-list.js";
import { followRunning } from "./running.js";

const key = (digit) => digit.repeat(64);
const stops = [];
beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** Buzz just opened: machines, what each lists, and one community. */
function opened(lists) {
  for (const [name, agents] of Object.entries(lists)) {
    addRemoteMachine({ id: name, url: `wss://${name}.example`, role: "admin" });
    mergeAgentMachines(name, Object.keys(agents));
  }
  const presence = () => ({ reported: vi.fn() });
  let changed = () => {};
  const list = createAgentList({
    load: async () => ({
      agents: Object.entries(lists).flatMap(([machineId, agents]) =>
        Object.entries(agents).map(([pubkey, status]) => ({
          pubkey,
          status,
          machineId,
        })),
      ),
      errors: [],
    }),
    watch: ({ refresh }) => {
      changed = refresh;
      return () => {};
    },
  });
  const listeners = new Set();
  let session = { presence: presence() };
  stops.push(
    followRunning({
      client: { agents: list },
      relay: {
        snapshot: () => ({ session }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    }),
  );
  return {
    changed: () => changed(),
    told: () =>
      session.presence.reported.mock.calls.map(([pubkey, running]) => [
        pubkey,
        running,
      ]),
    /** Another community is opened. */
    join() {
      session = { presence: presence() };
      for (const listener of listeners) listener();
    },
  };
}

it("tells which agents run as soon as Buzz is opened, and on each change", async () => {
  const lists = { studio: { [key("a")]: "active", [key("b")]: "inactive" } };
  const buzz = opened(lists);
  await vi.waitFor(() =>
    expect(buzz.told()).toEqual([
      [key("a"), true],
      [key("b"), false],
    ]),
  );
  lists.studio[key("b")] = "activating";
  buzz.changed();
  await vi.waitFor(() =>
    expect(buzz.told().slice(2)).toEqual([
      [key("a"), true],
      [key("b"), true],
    ]),
  );
  buzz.join();
  expect(buzz.told()).toHaveLength(2);
});

it("says nothing of a machine that doesn't know, or of another machine's agent", async () => {
  const buzz = opened({
    studio: { [key("a")]: "active", [key("b")]: "unknown" },
    other: { [key("a")]: "inactive", [key("c")]: "failed" },
  });
  await vi.waitFor(() =>
    expect(buzz.told()).toEqual([
      [key("a"), true],
      [key("c"), false],
    ]),
  );
});
