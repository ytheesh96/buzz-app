// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resetRemoteMachinesCache,
  SELF_HOSTED_TYPE_KEY,
} from "../../features/agents/remote-machines";
import type { RegisteredAgentType } from "../../features/agents/service";
import { startingPlace, useAgentPlace } from "./agent-place";
import claudeManifest from "../claude-code/manifest.json";
import { TYPE_ID } from "../claude-code/run";
import type { ClaudeState } from "./claude-state";
import { setNewAgentModel } from "./new-agent-model";
import { addMachine, computer, fresh, signedIn } from "./testing";
import { turnOnWindow } from "./turn-on";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
afterEach(() => {
  cleanup();
  turnOnWindow.close();
});

const type = (key: string, extra: object = {}) =>
  ({
    key,
    id: key.split("/")[1],
    title: key,
    defaults: () => ({ config: {} }),
    ...extra,
  }) as unknown as RegisteredAgentType;
const types = [
  type(`${claudeManifest.id}/${TYPE_ID}`, { title: "Claude" }),
  type(SELF_HOSTED_TYPE_KEY, { remote: {} }),
];

let config: Record<string, unknown>;
const made = vi.fn();
function Form({ state }: { state: ClaudeState }) {
  const [start] = useState(() => startingPlace(types, state));
  const [chosen, setChosen] = useState(start?.typeKey);
  const [value, setValue] = useState<unknown>(start?.config);
  config = value as Record<string, unknown>;
  const current = types.find(({ key }) => key === chosen);
  const place = useAgentPlace({
    enabled: true,
    types,
    type: current,
    config: value,
    disabled: false,
    carried: () => ({}),
    choose: (item, next) => {
      setChosen(item.key);
      setValue(next);
    },
    onEdit: () => {},
    state,
  });
  return (
    <>
      {place.body ?? place.rows}
      <button type="button" onClick={() => place.first?.run(made)}>
        {place.first?.label ?? "Create agent"}
      </button>
      {place.refused && <output>{place.refused}</output>}
      {place.dialog}
    </>
  );
}

it("starts on Claude on this computer, with the model chosen for new agents", async () => {
  setNewAgentModel("opus");
  const pc = computer({
    answer: () => fresh({ on: true, signIn: signedIn() }),
  });
  render(<Form state={pc.state} />);
  expect(
    await screen.findByText(
      "Answers while this computer is on, even with Buzz closed.",
    ),
  ).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Harness" })).toHaveTextContent(
    "Claude",
  );
  expect(screen.getByRole("combobox", { name: "Runs on" })).toHaveTextContent(
    "This computer",
  );
  expect(screen.getByRole("button", { name: "Create agent" })).toBeVisible();
  expect(config).toEqual({
    runtime: "claude",
    model: "opus",
    machineId: pc.state.hereMachine()?.id,
  });
  await userEvent.click(screen.getByRole("combobox", { name: "Harness" }));
  expect(await screen.findAllByRole("option", { name: /Claude/ })).toHaveLength(
    1,
  );
});

it("turns Claude on first, then goes on with this computer's machine", async () => {
  made.mockClear();
  let on = false;
  const pc = computer({
    program: false,
    answer: () => (on ? fresh({ on, signIn: signedIn() }) : fresh()),
  });
  render(<Form state={pc.state} />);
  expect(
    await screen.findByText("Claude is off here. Buzz turns it on first."),
  ).toBeVisible();
  const open = vi.spyOn(turnOnWindow, "open").mockImplementation(() => {});
  await userEvent.click(
    screen.getByRole("button", { name: "Turn on Claude and create" }),
  );
  const [machine, options] = open.mock.calls[0] ?? [];
  expect(machine).toBeUndefined();
  open.mockRestore();
  on = true;
  await act(async () => {
    await pc.host.start();
    await pc.state.refresh();
  });
  act(() => options?.onReady?.());
  const id = pc.state.hereMachine()?.id;
  expect(id).toBeTruthy();
  await vi.waitFor(() => expect(made).toHaveBeenCalledWith(id));
  await waitFor(() => expect(config.machineId).toBe(id));
});

it("asks for the sign-in alone when Claude is on without one", async () => {
  const pc = computer({ answer: () => fresh({ on: true }) });
  render(<Form state={pc.state} />);
  expect(
    await screen.findByRole("button", { name: "Sign in and create" }),
  ).toBeVisible();
});

it("doesn't ask for a sign-in when Claude can't tell whether it has one", async () => {
  const pc = computer({
    answer: () => fresh({ on: true, claude: { installed: true } }),
  });
  render(<Form state={pc.state} />);
  expect(
    await screen.findByText(
      "Answers while this computer is on, even with Buzz closed.",
    ),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Create agent" })).toBeVisible();
});

it("offers a machine with Claude off as a choice that can't be taken", async () => {
  const pc = computer({
    answer: (_method, _params, machine) =>
      machine === "Studio" ? fresh() : fresh({ on: true, signIn: signedIn() }),
  });
  addMachine("Studio");
  addMachine("Mini");
  const user = userEvent.setup();
  render(<Form state={pc.state} />);
  await waitFor(() => expect(pc.state.snapshot().here.state).toBe("on"));
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  const studio = await screen.findByRole("option", { name: /Studio/ });
  await waitFor(() => expect(studio).toHaveTextContent("Claude is off there"));
  expect(studio).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("option", { name: "Add machine…" })).toBeVisible();
  await user.click(screen.getByRole("option", { name: /Mini/ }));
  expect(
    screen.getByText("Answers while Mini is on. It has its own files."),
  ).toBeVisible();
  expect(config.runtime).toBe("claude");
});

it("keeps the agents Buzz runs itself where nothing runs in the background", () => {
  const pc = computer({
    program: false,
    supported: false,
    answer: () => fresh(),
  });
  // Known before the form opens, as the Settings and Agents pages read it.
  return pc.host.refresh().then(() => {
    render(<Form state={pc.state} />);
    expect(
      screen.getByText("This computer, only while Buzz is open."),
    ).toBeVisible();
  });
});

it("offers a machine to add where nothing can run", async () => {
  // Loaded on first use, which takes a test a while.
  await import("../../app/RemoteMachinesSettings");
  const pc = computer({
    program: false,
    supported: false,
    answer: () => fresh(),
  });
  await pc.host.refresh();
  // Claude's own plugin is off, so there are no agents for Buzz to run either.
  const app = types.shift();
  render(<Form state={pc.state} />);
  expect(screen.queryByText(/even with Buzz closed/)).toBeNull();
  expect(screen.queryByText("Model")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Add machine" }));
  expect(
    await screen.findByRole("dialog", { name: "Add machine" }),
  ).toBeVisible();
  if (app) types.unshift(app);
}, 30_000);

it("says why a chosen machine can't take the agent any more", async () => {
  let status = fresh({ on: true, signIn: signedIn() });
  const pc = computer({ answer: () => status });
  const mini = addMachine("Mini");
  const user = userEvent.setup();
  render(<Form state={pc.state} />);
  await waitFor(() => expect(pc.state.snapshot().here.state).toBe("on"));
  await user.click(screen.getByRole("combobox", { name: "Runs on" }));
  await user.click(await screen.findByRole("option", { name: /Mini/ }));
  expect(screen.queryByRole("status")).toBeNull();
  status = fresh({ on: true, claude: { installed: true } });
  (status.signIn as Record<string, unknown>).signedIn = false;
  await act(async () => void (await pc.state.read(mini.id)));
  expect(screen.getByRole("status")).toHaveTextContent(
    "Claude needs a sign-in there",
  );
  status = fresh();
  await act(async () => void (await pc.state.read(mini.id)));
  expect(screen.getByRole("status")).toHaveTextContent("Claude is off there");
});

it("creates nothing once its form is gone", async () => {
  made.mockClear();
  const off = computer({ program: false, answer: () => fresh() });
  const { unmount } = render(<Form state={off.state} />);
  const open = vi.spyOn(turnOnWindow, "open").mockImplementation(() => {});
  await userEvent.click(
    await screen.findByRole("button", { name: "Turn on Claude and create" }),
  );
  const [, options] = open.mock.calls[0] ?? [];
  open.mockRestore();
  unmount();
  await off.host.start();
  expect(off.state.hereMachine()).toBeDefined();
  options?.onReady?.();
  expect(made).not.toHaveBeenCalled();
});
