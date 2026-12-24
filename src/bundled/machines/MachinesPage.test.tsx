// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import {
  addRemoteMachine,
  type RemoteMachine,
  type RemoteMachineStatus,
  removeRemoteMachine,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import { provideMachineService } from "./machine-services";
import { MachinesPage, StatusPill } from "./MachinesPage";

const statuses = vi.hoisted(() => ({
  current: undefined as Record<string, object> | undefined,
}));
vi.mock("../../features/agents/remote-machines", async (original) => {
  const real =
    await original<typeof import("../../features/agents/remote-machines")>();
  return {
    ...real,
    useRemoteMachineStatuses: () => {
      const read = real.useRemoteMachineStatuses();
      return statuses.current ?? read;
    },
  };
});

const DETAILS_WIDTH = 304;
const profiles = new Map();
const session = {
  profiles: {
    snapshot: () => profiles,
    subscribe: () => () => {},
    ensure: async () => {},
  },
};
const connection = { status: "ready", session, viewer: "ab".repeat(32) };
const relay = {
  subscribe: () => () => {},
  snapshot: () => connection,
} as unknown as RelayData;
const details = () => screen.queryByRole("complementary");
const thisComputer = () =>
  screen.queryByRole("button", { name: /^This computer/ });

/** Renders the page `width` px wide and settles its layout, the way a browser
 * does: lay out, tell the ResizeObservers, and again if that moved anything.
 * Returns what each pass showed. */
function settle(width: number) {
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        callbacks.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    },
  );
  // jsdom has no layout: the details take their width out of the area beside
  // them, and everything else is as wide as the page.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      const beside = this.parentElement?.querySelector(":scope > aside");
      return beside && beside !== this ? width - DETAILS_WIDTH : width;
    },
  );
  render(<MachinesPage relay={relay} navigator={{ open: vi.fn() }} />);
  return Array.from({ length: 6 }, () => {
    act(() => {
      for (const callback of [...callbacks]) callback();
    });
    return details() !== null;
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// At 989px the map fits, but not beside the details: showing them used to hide
// them again, over and over, for as long as the page was open.
it.each([
  [749, false],
  [989, false],
  [1204, true],
])("settles on one layout in a page %ipx wide", (width, beside) => {
  expect(settle(width)).toEqual(Array(6).fill(beside));
});

it("opens the details in place of a map they don't fit beside", () => {
  settle(989);
  fireEvent.click(thisComputer() as HTMLElement);
  expect(details()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All machines" }));
  expect(details()).toBeNull();
  expect(thisComputer()).not.toBeNull();
});

it("says in a card's spoken name that an update is ready", async () => {
  const machine = addRemoteMachine({
    name: "Studio",
    url: "wss://studio.example.org/_buzz-host",
    token: "",
  });
  statuses.current = {
    [machine.id]: { state: "online", activePath: "direct" },
  };
  const info = {
    managed: true,
    installed: "0.1.0",
    latest: "0.2.0",
    available: true,
    inProgress: false,
    state: "idle",
  };
  const stop = provideMachineService("client", {
    call: async (method) => (method === "host.update.status" ? info : {}),
  });
  settle(989);
  expect(
    await screen.findByRole("button", { name: "Studio, Direct, Update ready" }),
  ).toBeTruthy();
  stop();
  statuses.current = undefined;
  act(() => removeRemoteMachine(machine.id));
});

it("asks on a found card whether it is a machine added by hand, only while Buzz can't tell", () => {
  const found = addRemoteMachine({
    name: "studio",
    machineId: "studio",
    url: "wss://studio.example.org",
    source: "discovered",
  });
  const mine = addRemoteMachine({
    name: "My Studio",
    machineId: "studio",
    url: "wss://studio.example.net",
    checkedId: { machineId: "studio" },
  });
  statuses.current = { [mine.id]: { state: "online" } };
  settle(989);
  const hint =
    "This may be the same machine as My Studio. Only if it is, remove this card to join them.";
  fireEvent.click(screen.getByRole("button", { name: /^studio/ }));
  expect(screen.getByText(hint)).toBeTruthy();
  act(() => {
    updateRemoteMachine(mine.id, {
      checkedId: { machineId: "studio", same: false },
    });
  });
  expect(screen.queryByText(hint)).toBeNull();
  statuses.current = undefined;
  act(() => {
    removeRemoteMachine(found.id);
    removeRemoteMachine(mine.id);
  });
});

it("counts machines only once one has answered", () => {
  const machines = [{ id: "a" }, { id: "b" }] as unknown as RemoteMachine[];
  const at = (states: Record<string, RemoteMachineStatus["state"]>) =>
    Object.fromEntries(
      Object.entries(states).map(([id, state]) => [id, { state }]),
    ) as Record<string, RemoteMachineStatus>;
  const view = render(<StatusPill machines={[]} statuses={{}} />);
  expect(screen.queryByRole("status")).toBeNull();
  const shows = (states: Parameters<typeof at>[0]) => {
    view.rerender(<StatusPill machines={machines} statuses={at(states)} />);
    return screen.getByRole("status").textContent;
  };
  expect(shows({})).toBe("Checking…");
  expect(shows({ a: "online" })).toBe("1 machine online");
  expect(shows({ a: "online", b: "offline" })).toBe(
    "1 machine online· 1 offline",
  );
  expect(shows({ a: "offline", b: "offline" })).toBe(
    "0 machines online· 2 offline",
  );
});
