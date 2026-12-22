// The tasks an agent handed out (Activity) and their switch (Settings), as shown.
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error plain JS plugin code, without types.
import { createTasks } from "./tasks.js";

afterEach(cleanup);

const agent = { pubkey: "9".repeat(64), name: "Giraffe" };
const minutes = (n: number) => Date.now() - n * 60_000;
const running = {
  taskId: "t1",
  label: "Fix flaky tests",
  workerName: "Octopus",
  runtime: "claude",
  model: "opus",
  status: "running",
  createdAt: minutes(5),
  startedAt: minutes(4),
  workerChannelId: "w1",
  latestStep: { title: "Running vitest" },
};
const waiting = { taskId: "t2", label: "Write docs", status: "queued" };
const done = {
  taskId: "t3",
  label: "Old docs pass",
  status: "completed",
  startedAt: minutes(30),
  endedAt: minutes(20),
  result: { text: "Docs done\nAnd checked" },
};
const failed = { ...done, taskId: "t4", label: "Ship it", status: "failed" };
type Task = Record<string, unknown> & { taskId: string };
type Answer = (params: Record<string, unknown>) => unknown;

function setup(first: Task[], answers: Record<string, Answer> = {}) {
  let tasks = first;
  const calls: [string, Record<string, unknown>][] = [];
  const all: Record<string, Answer> = {
    "orchestrator.tasks": () => ({ enabled: true, tasks }),
    "orchestrator.cancel": ({ taskId }) => {
      tasks = tasks.map((task) =>
        task.taskId === taskId ? { ...task, status: "cancelled" } : task,
      );
    },
    ...answers,
  };
  const openChat = vi.fn();
  let refresh = () => {};
  const client = {
    subscribe: () => () => {},
    watch: (options: { refresh: () => void }) => {
      refresh = options.refresh;
      return () => {};
    },
    call: async (method: string, params: Record<string, unknown>) => {
      if (method !== "orchestrator.tasks") calls.push([method, params]);
      return all[method]?.(params);
    },
  };
  const rows = createTasks({
    React,
    client,
    openChat,
    canOpenChat: (task: Task) => Boolean(task.workerChannelId),
    avatar: () => undefined,
  });
  /** The tasks change on the machine, which says so. */
  const change = async (next: Task[]) => {
    tasks = next;
    await act(async () => refresh());
  };
  return { ...rows, calls, openChat, change };
}
const press = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole("button", { name }));

it("shows live tasks with Stop, and folds finished ones into a line that says one failed", async () => {
  const { TasksRow, calls } = setup([waiting, running, done, failed]);
  render(<TasksRow agent={agent} />);
  expect(
    await screen.findByText("Octopus · 4 min · Running vitest"),
  ).toBeVisible();
  expect(screen.getByText("Waiting to start")).toBeVisible();
  // Running ones first.
  expect(
    screen
      .getAllByRole("button", { name: /^Stop: / })
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Stop: Fix flaky tests", "Stop: Write docs"]);
  const fold = screen.getByRole("button", {
    name: "Finished tasks: 1 done, 1 failed",
  });
  expect(fold).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(fold);
  expect(await screen.findByText("Docs done")).toBeVisible();
  await press("Try again: Ship it");
  expect(calls).toEqual([
    ["orchestrator.retry", { pubkey: agent.pubkey, taskId: "t4" }],
  ]);
});

it("keeps the app and the exact running time in a task's details, with its chat", async () => {
  const { TasksRow, openChat } = setup([running]);
  render(<TasksRow agent={agent} />);
  const name = await screen.findByRole("button", { name: /^Fix flaky tests/ });
  expect(screen.queryByText(/Claude Code/)).toBeNull();
  await userEvent.click(name);
  expect(name).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Claude Code · opus")).toBeVisible();
  expect(screen.getByText(/^4m 0\ds$/)).toBeVisible();
  await press("Open chat: Fix flaky tests");
  expect(openChat).toHaveBeenCalledWith(
    expect.objectContaining({ taskId: "t1" }),
  );
});

it("stops one task and says so, keeping the keyboard's place", async () => {
  const { TasksRow, calls } = setup([running]);
  render(<TasksRow agent={agent} />);
  await press("Stop: Fix flaky tests");
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(
      "Stopped Fix flaky tests.",
    ),
  );
  expect(calls).toEqual([
    ["orchestrator.cancel", { pubkey: agent.pubkey, taskId: "t1" }],
  ]);
  expect(
    screen.getByRole("button", { name: "Finished tasks: 1 stopped" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { name: "Tasks it handed out" }),
    ).toHaveFocus(),
  );
});

it("Stop all asks first, and stops nothing until confirmed", async () => {
  const { TasksRow, calls } = setup([running, waiting, done]);
  render(<TasksRow agent={agent} />);
  await press("Stop all");
  const dialog = await screen.findByRole("alertdialog", {
    name: "Stop 2 tasks?",
  });
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Keep running" }),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(calls).toEqual([]);

  await press("Stop all");
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Stop all",
    }),
  );
  await waitFor(() =>
    expect(
      calls.map(
        ([, params]: [string, Record<string, unknown>]) => params.taskId,
      ),
    ).toEqual(["t1", "t2"]),
  );
});

it("shows nothing without tasks or on an older machine, and says when it is offline", async () => {
  const read = vi.fn((): unknown => ({ enabled: true, tasks: [] }));
  const { TasksRow } = setup([], { "orchestrator.tasks": read });
  const { container, unmount } = render(<TasksRow agent={agent} />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
  unmount();

  read.mockImplementation(() => {
    throw new Error("Unknown method orchestrator.tasks");
  });
  const old = render(<TasksRow agent={agent} />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(old.container).toBeEmptyDOMElement();
  old.unmount();

  read.mockImplementation(() => {
    throw new Error("connect ECONNREFUSED");
  });
  render(<TasksRow agent={agent} />);
  expect(await screen.findByText(/Its machine didn’t answer/)).toBeVisible();
  await press("Retry reading tasks");
  expect(read).toHaveBeenCalledTimes(4);
});

it("switches handing out tasks, and refuses a guest's agent outside the sandbox in words", async () => {
  let enabled = false;
  const lock = vi.fn();
  const { HandOutRow, calls } = setup([], {
    "orchestrator.tasks": () => ({ enabled, tasks: [] }),
    "orchestrator.set": (params) => {
      enabled = params.enabled === true;
    },
  });
  const access = { guest: true, limits: {}, sandboxed: true };
  const { rerender } = render(
    <HandOutRow agent={agent} access={access} lock={lock} />,
  );
  await userEvent.click(
    await screen.findByRole("switch", { name: "Hand out tasks" }),
  );
  await waitFor(() => expect(screen.getByRole("switch")).toBeChecked());
  expect(calls).toEqual([
    ["orchestrator.set", { pubkey: agent.pubkey, enabled: true }],
  ]);
  // The other switches wait meanwhile.
  expect(lock.mock.calls).toEqual([[true], [false]]);

  enabled = false;
  rerender(
    <HandOutRow
      key="host"
      agent={agent}
      access={{ ...access, sandboxed: false }}
      lock={lock}
    />,
  );
  expect(
    await screen.findByText(/only agents in the Docker sandbox/),
  ).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("switch")).toBeNull());
});

it("drops the Stop all question with the last live task, so a later one doesn't bring it back", async () => {
  const { TasksRow, change } = setup([running]);
  render(<TasksRow agent={agent} />);
  await press("Stop all");
  await screen.findByRole("alertdialog", { name: "Stop 1 task?" });
  await change([done]);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await change([done, waiting]);
  expect(await screen.findByText("Waiting to start")).toBeVisible();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("runs a failed task again once, however fast the clicks, and then moves its button into the details", async () => {
  const again = { ...waiting, label: "Ship it", createdAt: minutes(0) };
  const old = { ...failed, createdAt: minutes(31) };
  const { TasksRow, calls, change } = setup([old]);
  const { unmount } = render(<TasksRow agent={agent} />);
  await press("Finished tasks: 1 failed");
  const button = await screen.findByRole("button", {
    name: "Try again: Ship it",
  });
  // Both land before the button is drawn as busy.
  await act(async () => {
    button.click();
    button.click();
  });
  expect(calls).toHaveLength(1);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull(),
  );
  unmount();

  // Opened later, the newer run itself says so.
  await change([again, old]);
  render(<TasksRow agent={agent} />);
  await press("Finished tasks: 1 failed");
  expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
  await userEvent.click(
    screen.getAllByRole("button", { name: /^Ship it/ })[1] as HTMLElement,
  );
  expect(
    screen.getByRole("button", { name: "Run again: Ship it" }),
  ).toBeVisible();
});
