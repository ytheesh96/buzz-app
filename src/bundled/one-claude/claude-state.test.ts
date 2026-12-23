// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MachineRpcError } from "../../features/agents/machine-connection";
import { resetRemoteMachinesCache } from "../../features/agents/remote-machines";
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
