// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MachineRpcError } from "../../features/agents/machine-connection";
import type { watchMachines } from "../../features/agents/machine-events";
import {
  resetRemoteMachinesCache,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import { addMachine, computer, fresh, signedIn } from "./testing";

const stops: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

type Computer = ReturnType<typeof computer>;
const hereIs = async ({ state }: Computer, expected: string) => {
  stops.push(state.subscribe(() => {}));
  await vi.waitFor(() => expect(state.snapshot().here.state).toBe(expected));
};

it("tells off, only while Buzz is open, and on apart", async () => {
  const answer = () => fresh();
  await hereIs(computer({ program: false, answer }), "off");
  await hereIs(computer({ program: false, plugin: true, answer }), "app");
  // A background program that never had Claude turned on changes nothing.
  await hereIs(computer({ plugin: true, answer }), "app");
  resetRemoteMachinesCache();
  await hereIs(computer({ answer: () => fresh({ on: true }) }), "on");
});

it("says when a buzz-host can't set Claude up, or doesn't answer", async () => {
  await hereIs(computer({ claude: 0, answer: () => fresh() }), "old");
  resetRemoteMachinesCache();
  localStorage.clear();
  await hereIs(
    computer({
      answer: () => {
        throw new MachineRpcError("Unknown method claude.status");
      },
    }),
    "old",
  );
  await hereIs(
    computer({
      answer: () => {
        throw new Error("timed out");
      },
    }),
    "offline",
  );
});

it("leaves the plain plugin where Buzz can't run a background program", async () => {
  await hereIs(
    computer({ program: false, supported: false, answer: () => fresh() }),
    "unavailable",
  );
});

it("lists your other machines once each, and reads each once", async () => {
  addMachine("Studio desktop");
  addMachine("Attic", { claude: 0 });
  const pc = computer({
    answer: (_method, _params, machine) =>
      fresh({ on: machine === "Studio desktop", signIn: signedIn() }),
  });
  await hereIs(pc, "off");
  await vi.waitFor(() =>
    expect(
      pc.state
        .snapshot()
        .others.map(({ machine, claude }) => [machine.name, claude.state]),
    ).toEqual([
      ["Studio desktop", "ready"],
      ["Attic", "old"],
    ]),
  );
  expect(pc.made.map(([, , machine]) => machine).sort()).toEqual([
    "Studio desktop",
    "This computer",
  ]);
});

/** The machine learns its own Iroh address after this computer read its. */
const irohArrives = ({ state }: Computer) =>
  updateRemoteMachine(state.hereMachine()?.id ?? "", {
    routes: [
      { type: "iroh", nodeId: "key-here" },
      { type: "wss", url: "ws://127.0.0.1:8467" },
    ],
  });

it("still knows this computer once its Iroh address arrives", async () => {
  const pc = computer({ answer: () => fresh({ on: true }) });
  await hereIs(pc, "on");
  const seen = new Set<string>();
  stops.push(
    pc.state.subscribe(() => seen.add(pc.state.snapshot().here.state)),
  );
  pc.irohReady("key-here");
  irohArrives(pc);
  expect(pc.state.hereMachine()).toBeUndefined();
  // A call made right then waits for the proof instead of failing.
  expect((await pc.state.reachHere())?.name).toBe("This computer");
  await vi.waitFor(() => expect(pc.state.snapshot().here.state).toBe("on"));
  expect(seen).not.toContain("app");
  expect(seen).not.toContain("off");
});

it("sends nothing to a machine whose Iroh address isn't this computer's", async () => {
  const pc = computer({ answer: () => fresh({ on: true }) });
  await hereIs(pc, "on");
  pc.irohReady("another-key");
  irohArrives(pc);
  vi.useFakeTimers();
  try {
    const reached = pc.state.reachHere();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await reached).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  expect(pc.state.snapshot().here).toEqual({ state: "off" });
});

it("sees that a background program updated itself", async () => {
  let watched: Parameters<typeof watchMachines>[0] | undefined;
  const pc = computer({
    claude: 0,
    watch: (watch) => {
      watched = watch;
      return () => {};
    },
    answer: () => fresh({ on: true }),
  });
  await hereIs(pc, "old");
  const { id } = watched?.machines?.()[0] ?? {};
  updateRemoteMachine(id ?? "", { capabilities: { claude: 1 } });
  watched?.refresh();
  await vi.waitFor(() => expect(pc.state.snapshot().here.state).toBe("on"));
});

it("sees a sign-in made in a terminal once the window is back", async () => {
  let there = false;
  const pc = computer({
    answer: () => fresh({ on: true, ...(there ? { signIn: signedIn() } : {}) }),
  });
  await hereIs(pc, "on");
  expect(pc.state.snapshot().here.status?.signedIn).toBeNull();
  there = true;
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() =>
    expect(pc.state.snapshot().here.status?.signedIn).toBe(true),
  );
  // Nothing shows it any more, so nothing asks.
  for (const stop of stops.splice(0)) stop();
  const asked = pc.made.length;
  window.dispatchEvent(new Event("focus"));
  expect(pc.made).toHaveLength(asked);
});
