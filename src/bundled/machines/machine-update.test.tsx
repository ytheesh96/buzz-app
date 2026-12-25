// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { MachineClient } from "./machine-services";
import {
  canOfferUpdate,
  loadMachineUpdate,
  lookForMachineUpdate,
  machineUpdateSnapshot,
  parseUpdateInfo,
  resetMachineUpdates,
  startMachineUpdate,
  updateLine,
} from "./machine-update";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import {
  MachineCardUpdate,
  MachinesUpdateAction,
  MachineVersionRow,
} from "./MachineUpdate";

afterEach(() => {
  cleanup();
  resetMachineUpdates();
});

const available = {
  managed: true,
  installed: "0.1.0",
  latest: "0.2.0",
  available: true,
  channel: "stable",
  checkedAt: "2026-12-06T04:12:00.000Z",
  inProgress: false,
  state: "idle",
  autoUpdate: true,
};

type Reply = unknown | Error;

/** A client whose `host.update.status` answers come from `statuses`, in order (the last repeats). */
function fakeClient(statuses: Reply[], start: Reply = { started: true }) {
  let i = 0;
  const call = vi.fn(async (method: string) => {
    if (method === "host.update.start") {
      if (start instanceof Error) throw start;
      return start;
    }
    if (method !== "host.update.status")
      throw new Error(`unexpected ${method}`);
    const reply = statuses[Math.min(i++, statuses.length - 1)];
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { client: { call } as MachineClient, call };
}

const starts = (call: ReturnType<typeof fakeClient>["call"]) =>
  call.mock.calls.filter(([method]) => method === "host.update.start").length;

const instant = { sleep: () => Promise.resolve(), refresh: vi.fn() };

it("parses the status buzz-host reports and ignores anything else", () => {
  expect(parseUpdateInfo(available)).toMatchObject({
    managed: true,
    installed: "0.1.0",
    latest: "0.2.0",
    available: true,
  });
  expect(parseUpdateInfo(null)).toBeUndefined();
  expect(parseUpdateInfo({ installed: "0.1.0" })).toBeUndefined();
  const line = (raw: unknown) => {
    const info = parseUpdateInfo(raw);
    return updateLine(info ? { phase: "idle", info } : undefined);
  };
  expect(line(available)).toBe("Update ready: v0.2.0");
  expect(line({ ...available, available: false })).toBe("");
});

it("updates, follows the run across buzz-host's restart and refreshes the machine", async () => {
  const refresh = vi.fn();
  const { client, call } = fakeClient([
    available,
    { ...available, inProgress: true, state: "downloading" },
    new Error("connection closed"), // buzz-host restarting
    {
      ...available,
      installed: "0.2.0",
      available: false,
      state: "done",
      lastFinishedAt: "2026-12-06T05:00:00.000Z",
    },
  ]);
  await loadMachineUpdate(client, "m1");
  await startMachineUpdate(client, "m1", { ...instant, refresh });
  expect(starts(call)).toBe(1);
  const update = machineUpdateSnapshot("m1");
  expect(update?.phase).toBe("done");
  expect(updateLine(update)).toBe("Updated to v0.2.0.");
  expect(refresh).toHaveBeenCalledWith("m1");
});

it("does not mistake an earlier run's outcome for this one", async () => {
  const before = {
    ...available,
    state: "rolled-back",
    lastError: "old failure",
    lastFinishedAt: "2026-12-01T00:00:00.000Z",
  };
  const { client } = fakeClient([
    before,
    before, // the updater hasn't picked up the request yet
    { ...available, inProgress: true, state: "installing" },
    {
      ...available,
      installed: "0.2.0",
      available: false,
      state: "done",
      lastFinishedAt: "2026-12-06T05:00:00.000Z",
    },
  ]);
  await loadMachineUpdate(client, "m1");
  await startMachineUpdate(client, "m1", instant);
  expect(machineUpdateSnapshot("m1")?.phase).toBe("done");
});

it("goes on saying it updates while the files are swapped", async () => {
  const { client } = fakeClient([
    available,
    // Between two versions it doesn't look like a release install.
    { ...available, managed: false, inProgress: true, state: "installing" },
    {
      ...available,
      installed: "0.2.0",
      available: false,
      state: "done",
      lastFinishedAt: "2026-12-06T05:00:00.000Z",
    },
  ]);
  await loadMachineUpdate(client, "m1");
  const offered: boolean[] = [];
  await startMachineUpdate(client, "m1", {
    sleep: async () => {
      offered.push(canOfferUpdate(machineUpdateSnapshot("m1")));
    },
  });
  expect(offered).toEqual([true, true]);
});

it("looks again only once the machine's own minute is over", async () => {
  let clock = 1_800_000_000_000;
  let asked = Number.NEGATIVE_INFINITY;
  const yesterday = new Date(clock - 86_400_000).toISOString();
  const answers: boolean[] = [];
  const client = {
    async call(_method: string, params: { refresh?: true }) {
      if (params.refresh) {
        clock += 5; // on its way
        answers.push(clock - asked >= 60_000);
        if (clock - asked >= 60_000) asked = clock;
        clock += 5;
      }
      // Offline: it only knows its answer of yesterday.
      return { ...available, checkedAt: yesterday };
    },
  } as unknown as MachineClient;
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(false);
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(false);
  expect(answers).toEqual([true, true]);
});

it("doesn't wait to look again at a machine that didn't answer", async () => {
  const slept = vi.fn(async () => {});
  const deps = { sleep: slept };
  let there = false;
  const client = {
    async call() {
      if (!there) throw new Error("The connection was closed");
      return { ...available, checkedAt: new Date().toISOString() };
    },
  } as unknown as MachineClient;
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(false);
  there = true;
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(true);
  expect(slept).not.toHaveBeenCalled();
});

it("doesn't take the answer of a minute ago for a new one", async () => {
  let clock = 1_800_000_000_000;
  const checkedAt = new Date(clock - 70_000).toISOString();
  // Offline: an older buzz-host repeats its last answer without a word.
  const client = {
    call: async () => ({ ...available, checkedAt }),
  } as unknown as MachineClient;
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(false);
});

it("looks again at once where the machine says that it couldn't look", async () => {
  const slept = vi.fn(async () => {});
  let looked = false;
  const checkedAt = new Date().toISOString();
  const client = {
    call: async (_method: string, params: { refresh?: true }) => ({
      ...available,
      checkedAt,
      ...(params.refresh ? { looked } : {}),
    }),
  } as unknown as MachineClient;
  const deps = { sleep: slept };
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(false);
  looked = true;
  expect(await lookForMachineUpdate(client, "m1", undefined, deps)).toBe(true);
  expect(slept).not.toHaveBeenCalled();
});

it("knows that a machine with a slow clock looked", async () => {
  const HOUR = 3_600_000;
  const behind = () => new Date(Date.now() - HOUR).toISOString();
  let checkedAt = new Date(Date.now() - 20 * HOUR).toISOString();
  const client = {
    async call(_method: string, params: { refresh?: true }) {
      if (params.refresh) checkedAt = behind();
      return { ...available, checkedAt };
    },
  } as unknown as MachineClient;
  expect(await lookForMachineUpdate(client, "m1")).toBe(true);
});

it("reports a rolled-back update with its reason", async () => {
  const { client } = fakeClient([
    available,
    {
      ...available,
      state: "rolled-back",
      failedVersion: "0.2.0",
      lastError: "buzz-host was not healthy after the upgrade",
      lastFinishedAt: "2026-12-06T05:00:00.000Z",
    },
  ]);
  await loadMachineUpdate(client, "m1");
  await startMachineUpdate(client, "m1", instant);
  const update = machineUpdateSnapshot("m1");
  expect(update?.phase).toBe("failed");
  expect(updateLine(update)).toBe(
    "Update to v0.2.0 failed and was rolled back: buzz-host was not healthy after the upgrade",
  );
});

it("shows why host.update.start refused", async () => {
  const { client } = fakeClient(
    [available],
    new Error("An update is already running"),
  );
  await loadMachineUpdate(client, "m1");
  await startMachineUpdate(client, "m1", instant);
  expect(updateLine(machineUpdateSnapshot("m1"))).toBe(
    "Update failed: An update is already running",
  );
});

it("ignores a second click while an update runs", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { client, call } = fakeClient([
    available,
    { ...available, state: "done", lastFinishedAt: "2026-12-06T05:00Z" },
  ]);
  await loadMachineUpdate(client, "m1");
  const first = startMachineUpdate(client, "m1", {
    ...instant,
    sleep: () => gate,
  });
  await startMachineUpdate(client, "m1", instant);
  await startMachineUpdate(client, "m1", instant);
  release();
  await first;
  expect(starts(call)).toBe(1);
});

it("follows an update that is already running when the page opens", async () => {
  const { client, call } = fakeClient([
    { ...available, inProgress: true, state: "restarting" },
    {
      ...available,
      installed: "0.2.0",
      available: false,
      state: "done",
      lastFinishedAt: "2026-12-06T05:00:00.000Z",
    },
  ]);
  let followed: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    followed = resolve;
  });
  await loadMachineUpdate(client, "m1", undefined, {
    sleep: () => Promise.resolve(),
    refresh: () => followed(),
  });
  await done;
  expect(starts(call)).toBe(0);
  expect(machineUpdateSnapshot("m1")?.phase).toBe("done");
});

it("shows nothing for a guest connection or an older buzz-host", async () => {
  const { client } = fakeClient([new Error("not permitted")]);
  await loadMachineUpdate(client, "m1");
  expect(machineUpdateSnapshot("m1")).toBeUndefined();
  const { container } = render(
    <MachineCardUpdate
      machineId="m1"
      machineName="omarchy"
      update={undefined}
      client={client}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("shows a git-deployed machine's version with a note and no button", async () => {
  const { client } = fakeClient([
    {
      managed: false,
      reason:
        "deployed from a git checkout (deploy.sh); update it with git instead",
      installed: null,
      latest: null,
      available: false,
      inProgress: false,
      state: "idle",
    },
  ]);
  await loadMachineUpdate(client, "m1");
  const update = machineUpdateSnapshot("m1");
  const card = render(
    <MachineCardUpdate
      machineId="m1"
      machineName="omarchy"
      update={update}
      client={client}
    />,
  );
  expect(card.container).toBeEmptyDOMElement();
  card.unmount();
  render(
    <MachineVersionRow
      machineId="m1"
      machineName="omarchy"
      update={update}
      client={client}
    />,
  );
  expect(
    screen.getByText("Not a release install, so it updates outside Buzz."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("offers Update on the card and shows the run", async () => {
  const { client, call } = fakeClient([
    available,
    { ...available, inProgress: true, state: "downloading" },
  ]);
  await loadMachineUpdate(client, "m1");
  const { rerender } = render(
    <MachineCardUpdate
      machineId="m1"
      machineName="omarchy"
      update={machineUpdateSnapshot("m1")}
      client={client}
    />,
  );
  expect(screen.getByText("Update ready: v0.2.0")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Update omarchy" }));
  expect(starts(call)).toBe(1);
  await act(async () => {});
  rerender(
    <MachineCardUpdate
      machineId="m1"
      machineName="omarchy"
      update={machineUpdateSnapshot("m1")}
      client={client}
    />,
  );
  const button = screen.getByRole("button", { name: "Update omarchy" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(button);
  expect(starts(call)).toBe(1);
  expect(screen.getByRole("status")).toHaveTextContent("Updating to v0.2.0…");
});

const machine = (id: string, name: string, role?: "guest") =>
  ({
    id,
    name,
    url: "",
    token: "",
    routes: [],
    source: "manual",
    ...(role ? { role } : {}),
  }) as RemoteMachine;

it("offers the page's Update button only when two or more machines need it", async () => {
  const first = fakeClient([available]);
  const second = fakeClient([available]);
  const call = vi.fn(
    async (method: string, params?: object, options?: object) =>
      (options as { machineId?: string } | undefined)?.machineId === "m_m1"
        ? first.client.call(method, params as never, options)
        : second.client.call(method, params as never, options),
  );
  const client = { call } as unknown as typeof first.client;
  const machines = [machine("m_m1", "m1"), machine("m_studio", "Studio")];
  const view = render(
    <MachinesUpdateAction machines={machines} client={client} />,
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();

  // One machine: the button in its details is enough.
  await act(() => loadMachineUpdate(client, "m_m1", undefined, instant));
  expect(screen.queryByRole("button")).not.toBeInTheDocument();

  await act(() => loadMachineUpdate(client, "m_studio", undefined, instant));
  expect(
    screen.getByRole("button", { name: "Updates ready for m1, Studio" }),
  ).toHaveTextContent("Update 2 machines");

  // A guest can't update a machine shared with them, so it doesn't count.
  view.rerender(
    <MachinesUpdateAction
      machines={[machine("m_m1", "m1", "guest"), machines[1] as RemoteMachine]}
      client={client}
    />,
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();

  view.rerender(<MachinesUpdateAction machines={machines} client={client} />);
  await userEvent.click(screen.getByRole("button", { name: /m1, Studio/ }));
  expect(starts(first.call)).toBe(1);
  expect(starts(second.call)).toBe(1);
});

it("drops an update's outcome once there is a newer version or a later result", async () => {
  const done = {
    ...available,
    installed: "0.2.0",
    available: false,
    state: "done",
    lastFinishedAt: "2026-12-06T05:00:00.000Z",
  };
  const { client } = fakeClient([
    available,
    done,
    done,
    { ...done, latest: "0.3.0", available: true },
  ]);
  await loadMachineUpdate(client, "m1");
  await startMachineUpdate(client, "m1", instant);
  await loadMachineUpdate(client, "m1");
  expect(updateLine(machineUpdateSnapshot("m1"))).toBe("Updated to v0.2.0.");
  await loadMachineUpdate(client, "m1");
  expect(updateLine(machineUpdateSnapshot("m1"))).toBe("Update ready: v0.3.0");

  const failed = {
    ...available,
    state: "failed",
    lastError: "no space left",
    lastFinishedAt: "2026-12-06T05:00:00.000Z",
  };
  const repaired = fakeClient([
    available,
    failed,
    failed,
    { ...done, lastFinishedAt: "2026-12-07T04:00:00.000Z" },
  ]).client;
  await loadMachineUpdate(repaired, "m2");
  await startMachineUpdate(repaired, "m2", instant);
  await loadMachineUpdate(repaired, "m2");
  expect(updateLine(machineUpdateSnapshot("m2"))).toBe(
    "Update failed: no space left",
  );
  await loadMachineUpdate(repaired, "m2");
  expect(updateLine(machineUpdateSnapshot("m2"))).toBe("");
});
