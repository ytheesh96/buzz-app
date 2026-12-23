// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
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
afterEach(cleanup);

/** A machine that last looked for a new version before `latest` came out. */
function oldMachine(latest: string | null) {
  const machine = addMachine("This computer", { claude: 0 });
  let seen: string | null = latest && "0.1.42";
  const client = {
    async call(_method: string, params: { refresh?: boolean }) {
      if (params.refresh) seen = latest;
      return {
        managed: true,
        installed: "0.1.42",
        latest: seen,
        available: seen !== null && seen !== "0.1.42",
        inProgress: false,
        state: "idle",
      };
    },
  } as unknown as MachineClient;
  return { machine, stop: provideMachineService("client", client) };
}

it.each([
  ["0.1.43", "Update"],
  ["0.1.42", undefined],
  [null, undefined],
])("asks for the newest version now, which is %s", async (latest, button) => {
  const { machine, stop } = oldMachine(latest);
  render(<UpdateMachineRows machine={machine} />);
  if (button)
    expect(await screen.findByRole("button", { name: /Update/ })).toBeEnabled();
  else {
    expect(
      await screen.findByText(
        latest
          ? "The newest version is installed, and it can't set Claude up yet."
          : /^Couldn't check for an update/,
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  }
  stop();
});
