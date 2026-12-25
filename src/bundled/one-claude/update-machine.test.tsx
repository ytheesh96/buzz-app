// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRemoteMachinesCache } from "../../features/agents/remote-machines";
import {
  type MachineClient,
  provideMachineService,
} from "../machines/machine-services";
import { resetMachineUpdates } from "../machines/machine-update";
import { addMachine } from "./testing";
import { UpdateMachineRows } from "./UpdateMachine";

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
  resetMachineUpdates();
});
const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
});

/** A machine that last looked for a new version a day ago. `latest` is what it
 * finds now; `null` when it can't look. */
function oldMachine(latest: () => string | null) {
  const machine = addMachine("This computer", { claude: 0 });
  let seen = "0.1.42";
  let checkedAt = new Date(Date.now() - 86_400_000).toISOString();
  let installed = "0.1.42";
  let finished: string | undefined;
  const calls: string[] = [];
  const client = {
    async call(method: string, params: { refresh?: boolean }) {
      calls.push(params.refresh ? "look" : method);
      const found = latest();
      if (params.refresh && found) {
        seen = found;
        checkedAt = new Date().toISOString();
      }
      if (method === "host.update.start") {
        installed = seen;
        finished = `update to ${seen}`;
        return { started: true, latest: seen };
      }
      return {
        managed: true,
        installed,
        latest: seen,
        checkedAt,
        available: seen !== installed,
        inProgress: false,
        state: finished ? "done" : "idle",
        ...(finished ? { lastFinishedAt: finished } : {}),
      };
    },
  } as unknown as MachineClient;
  stops.push(provideMachineService("client", client));
  return { machine, calls };
}

it("looks for the newest version now, and offers it", async () => {
  const { machine, calls } = oldMachine(() => "0.1.43");
  render(<UpdateMachineRows machine={machine} />);
  expect(await screen.findByRole("button", { name: /Update/ })).toBeEnabled();
  expect(calls).not.toContain("host.update.start");
});

it("updates by itself when that was asked for", async () => {
  const { machine, calls } = oldMachine(() => "0.1.43");
  render(<UpdateMachineRows machine={machine} start />);
  expect(await screen.findByText(/^Updating to v0\.1\.43/)).toBeVisible();
  expect(calls.filter((call) => call === "host.update.start")).toHaveLength(1);
});

it("says there is none, and looks again on request", async () => {
  let latest = "0.1.42";
  const { machine } = oldMachine(() => latest);
  render(<UpdateMachineRows machine={machine} start />);
  expect(await screen.findByText(/^This is the newest version/)).toBeVisible();
  latest = "0.1.43";
  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText(/^Updating to v0\.1\.43/)).toBeVisible();
});

it("says when it couldn't look, though it knows an older answer", async () => {
  const { machine } = oldMachine(() => null);
  render(<UpdateMachineRows machine={machine} start />);
  expect(
    await screen.findByText(/^Couldn't look for a new version/),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
});

it("says so where an older version makes the next look wait", async () => {
  const { machine } = oldMachine(() => null);
  render(<UpdateMachineRows machine={machine} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Try again" }),
  );
  expect(
    await screen.findByText(/^Looking again within a minute/),
  ).toBeVisible();
});

it("says what to do where Buzz can't even ask", async () => {
  const machine = addMachine("Attic", { claude: 0 });
  const client = {
    call: () => Promise.reject(new Error("Unknown method")),
  } as unknown as MachineClient;
  stops.push(provideMachineService("client", client));
  render(<UpdateMachineRows machine={machine} start />);
  expect(
    await screen.findByText(/^Update Buzz's background program/),
  ).toBeVisible();
});

it("installs a second new version in one session just the same", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stops.push(() => vi.useRealTimers());
  let latest = "0.1.43";
  const { machine, calls } = oldMachine(() => latest);
  const updated = (version: string) =>
    screen.findByText(`Updated to v${version}.`, {}, { timeout: 5000 });
  const first = render(<UpdateMachineRows machine={machine} start />);
  await screen.findByText(/^Updating to v0\.1\.43/);
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(await updated("0.1.43")).toBeVisible();
  first.unmount();
  // Opened again without a newer one: nothing starts.
  const again = render(<UpdateMachineRows machine={machine} start />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(calls.filter((call) => call === "host.update.start")).toHaveLength(1);
  again.unmount();
  latest = "0.1.44";
  render(<UpdateMachineRows machine={machine} start />);
  expect(await screen.findByText(/^Updating to v0\.1\.44/)).toBeVisible();
  expect(calls.filter((call) => call === "host.update.start")).toHaveLength(2);
});
