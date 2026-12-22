// "What <agent> can do" on a self-hosted agent's Settings tab, as shown, and
// the rows companion plugins add to it.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error plain JS plugin code, without types.
import { createAbilities } from "./abilities.js";
// @ts-expect-error plain JS plugin code, without types.
import { createActivity } from "./activity.js";
// @ts-expect-error plain JS plugin code, without types.
import { createPanelRows } from "./panel-rows.js";
// @ts-expect-error plain JS plugin code, without types.
import { plainProblem } from "./problems.js";

afterEach(cleanup);

const agent = { pubkey: "9".repeat(64), name: "Giraffe" };
const row = (id: string, order: number) => ({
  id,
  order,
  component: ({ locked }: { locked?: boolean }) => (
    <p>
      {id}
      {locked ? " waits" : ""}
    </p>
  ),
});
const companions = () =>
  screen.queryAllByText(/^(tasks|desktop)/).map((node) => node.textContent);

it("has one line per switch and one note, and locks the others while one restarts the agent", async () => {
  let enabled = true;
  let finish = () => {};
  const client = {
    panelRows: createPanelRows(),
    call: vi.fn(async (method: string, params: { enabled?: boolean }) => {
      if (method === "attention.view") return { enabled };
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      enabled = params.enabled === true;
      return {};
    }),
  };
  client.panelRows.add("settings", row("tasks", 10));
  const { Abilities } = createAbilities({ React, client });
  render(<Abilities agent={agent} access={{}} />);
  expect(
    screen.getByRole("region", { name: "What Giraffe can do" }),
  ).toBeVisible();
  expect(screen.getAllByText(/restarts Giraffe\./)).toHaveLength(1);
  const watch = await screen.findByRole("switch", {
    name: "Watch and check in",
  });
  expect(watch).toBeChecked();
  await userEvent.click(watch);
  expect(screen.getByText("Restarting Giraffe…")).toBeVisible();
  expect(companions()).toEqual(["tasks waits"]);
  await act(async () => finish());
  await waitFor(() => expect(screen.getByRole("switch")).not.toBeChecked());
  expect(companions()).toEqual(["tasks"]);
});

it("shows a switch as changed when only the read after it fails", async () => {
  let offline = false;
  const client = {
    panelRows: createPanelRows(),
    call: async (method: string) => {
      if (method === "attention.set") offline = true;
      else if (offline) throw new Error("connect ECONNREFUSED");
      return { enabled: true };
    },
  };
  const { Abilities } = createAbilities({ React, client });
  render(<Abilities agent={agent} access={{}} />);
  await userEvent.click(await screen.findByRole("switch"));
  await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled());
  expect(screen.getByRole("switch")).not.toBeChecked();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says why instead of a switch on an older or an offline machine", async () => {
  let problem = "Unknown method attention.view";
  const client = {
    panelRows: createPanelRows(),
    call: async () => {
      throw new Error(problem);
    },
  };
  const { Abilities } = createAbilities({ React, client });
  const { unmount } = render(<Abilities agent={agent} access={{}} />);
  expect(await screen.findByText(/older buzz-host/)).toBeVisible();
  // Asking again would change nothing.
  expect(screen.queryByRole("button")).toBeNull();
  unmount();
  problem = "connect ECONNREFUSED";
  render(<Abilities agent={agent} access={{}} />);
  expect(await screen.findByText(/Its machine didn’t answer/)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Retry Watch and check in" }),
  ).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
});

it("adds a companion's rows when it loads late, in order, and drops them when it is turned off", async () => {
  const panelRows = createPanelRows();
  const { ActivityTab } = createActivity({
    React,
    client: { panelRows },
    ctx: {
      reflect: { get: () => ({ component: () => <p>transcript</p> }) },
    },
  });
  render(<ActivityTab agent={agent} />);
  expect(screen.getByText("transcript")).toBeVisible();
  expect(companions()).toEqual([]);
  let off = () => {};
  act(() => {
    off = panelRows.add("activity", row("tasks", 20));
    panelRows.add("activity", row("desktop", 10));
  });
  expect(companions()).toEqual(["desktop", "tasks"]);
  act(() => off());
  expect(companions()).toEqual(["desktop"]);
  expect(screen.getByText("transcript")).toBeVisible();
});

it("puts a machine's refusals in plain words and keeps the rest", () => {
  expect(
    plainProblem(new Error("Desktops are not enabled for this guest token")),
  ).not.toMatch(/token/);
  expect(plainProblem("quota exceeded")).toBe("quota exceeded");
});
