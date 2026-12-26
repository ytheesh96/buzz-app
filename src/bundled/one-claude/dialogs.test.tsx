// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../../features/relay/session";
import type { Agents } from "../../features/agents/service";
import { resetRemoteMachinesCache } from "../../features/agents/remote-machines";
import claudeManifest from "../claude-code/manifest.json";
import { TYPE_ID } from "../claude-code/run";
import { provideReviews } from "./agent-lists";
import { ClaudePage } from "./ClaudePage";
import { TurnOffDialog } from "./TurnOffDialog";
import { TurnOnDialog } from "./TurnOnDialog";
import { addMachine, computer, fresh, KEY, signedIn } from "./testing";
import { createTurnOn, turnOnWindow } from "./turn-on";

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
afterEach(cleanup);

const agent = (letter: string, name: string, running = true) => ({
  pubkey: letter.repeat(64),
  name,
  running,
});

/** Claude agents Buzz runs itself. */
function appAgents(...names: string[]) {
  const list = names.map((name, index) => ({
    key: name,
    pubkey: `${index}`.repeat(64),
    name,
    type: `${claudeManifest.id}/${TYPE_ID}`,
    place: "here",
  }));
  const elsewhere = {
    ...list[0],
    pubkey: "9".repeat(64),
    name: "On my laptop",
    place: "elsewhere",
  };
  const snapshot = {
    status: "ready",
    agents: [...list, elsewhere],
    running: list,
  };
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as Agents;
}

it("names who stops and who goes on, then turns off both halves", async () => {
  const user = userEvent.setup();
  addMachine("Studio desktop");
  addMachine("Attic", { claude: 0 });
  let on = true;
  const pc = computer({
    plugin: true,
    answer: (method, _params, machine) => {
      if (method === "claude.set") {
        on = false;
        return { on: false, stopped: [], failed: [] };
      }
      return machine === "Studio desktop"
        ? fresh({ on: true, agents: [agent("d", "Atlas")] })
        : fresh({
            on,
            agents: [agent("a", "Scout"), agent("b", "Idle", false)],
          });
    },
  });
  const onClose = vi.fn();
  const stopped = vi.fn();
  const session = {
    presence: { stopped },
    profiles: {
      ensure: async () => {},
      subscribe: () => () => {},
      snapshot: () => new Map(),
    },
  } as unknown as RelaySession;
  render(
    <TurnOffDialog
      state={pc.state}
      agents={appAgents("Quill")}
      session={session}
      onClose={onClose}
    />,
  );
  const dialog = await screen.findByRole("alertdialog", {
    name: "Turn off Claude on this computer?",
  });
  const inside = within(dialog);
  expect(await inside.findByText("On Studio desktop")).toBeVisible();
  expect(inside.getByText("Agents on Attic")).toBeVisible();
  const text = dialog.textContent ?? "";
  expect(text.indexOf("Scout")).toBeGreaterThan(text.indexOf("Stops"));
  expect(text.indexOf("Quill")).toBeLessThan(text.indexOf("Keeps"));
  expect(text.indexOf("Atlas")).toBeGreaterThan(text.indexOf("Keeps"));
  // It wasn't answering, so nothing about it stops.
  expect(inside.queryByText("Idle")).toBeNull();

  await user.click(inside.getByRole("button", { name: "Turn off" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(pc.made).toContainEqual([
    "claude.set",
    { enabled: false },
    "This computer",
  ]);
  expect(pc.state.plugin.enabled()).toBe(false);
  // Their dots don't wait for the relay to notice.
  expect(stopped).toHaveBeenCalledTimes(2);
});

it("says which agent kept running", async () => {
  const user = userEvent.setup();
  const pc = computer({
    answer: (method) =>
      method === "claude.set"
        ? { on: false, stopped: [], failed: [{ name: "Scout" }] }
        : fresh({ on: true, agents: [agent("a", "Scout")] }),
  });
  const onClose = vi.fn();
  render(
    <TurnOffDialog
      state={pc.state}
      agents={undefined}
      session={undefined}
      onClose={onClose}
    />,
  );
  await screen.findByText("Scout");
  await user.click(screen.getByRole("button", { name: "Turn off" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't stop Scout. Try again.",
  );
  expect(onClose).not.toHaveBeenCalled();
});

it("tells of each agent that stopped, also when another needed a second try", async () => {
  const user = userEvent.setup();
  const [scout, quill] = [agent("a", "Scout"), agent("b", "Quill")];
  let tries = 0;
  const pc = computer({
    answer: (method) => {
      if (method === "claude.set")
        return ++tries === 1
          ? { on: false, stopped: [quill], failed: [scout] }
          : { on: false, stopped: [scout], failed: [] };
      return fresh({
        on: tries === 0,
        agents: [
          { ...scout, running: tries < 2 },
          { ...quill, running: tries < 1 },
        ],
      });
    },
  });
  const stopped = vi.fn();
  const session = {
    presence: { stopped },
    profiles: {
      ensure: async () => {},
      subscribe: () => () => {},
      snapshot: () => new Map(),
    },
  } as unknown as RelaySession;
  const onClose = vi.fn();
  render(
    <TurnOffDialog
      state={pc.state}
      agents={undefined}
      session={session}
      onClose={onClose}
    />,
  );
  await screen.findByText("Scout");
  await user.click(screen.getByRole("button", { name: "Turn off" }));
  await screen.findByRole("alert");
  expect(stopped.mock.calls).toEqual([[quill.pubkey]]);
  await waitFor(() => expect(screen.queryByText("Quill")).toBeNull());
  await user.click(screen.getByRole("button", { name: "Turn off" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(new Set(stopped.mock.calls.flat())).toEqual(
    new Set([quill.pubkey, scout.pubkey]),
  );
});

it("signs another machine in there or with a key, with nothing dead to press", async () => {
  const user = userEvent.setup();
  const mini = addMachine("Mac mini", { own: true });
  let status = fresh({ on: true, claude: { installed: true } });
  const pc = computer({
    program: false,
    answer: (method) => {
      if (method === "claude.key.set")
        status = { ...status, signIn: signedIn("api-key") };
      return status;
    },
  });
  const flow = createTurnOn(mini.id, {
    state: pc.state,
    wait: () => Promise.resolve(),
  });
  flow.open("sign-in");
  await flow.turnOn();
  render(
    <TurnOnDialog state={pc.state} window={{ flow }} onClose={() => {}} />,
  );
  expect(
    screen.getByRole("dialog", { name: "Sign in to Claude on Mac mini" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /Claude subscription/ }),
  ).toBeNull();
  expect(screen.getByText(/Sign in on Mac mini itself/)).toBeVisible();

  await user.click(screen.getByRole("button", { name: /API key/ }));
  const field = screen.getByLabelText("Anthropic API key");
  expect(field).toHaveFocus();
  await user.type(field, KEY);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("API key")).toBeVisible();
  expect(document.body.innerHTML).not.toContain(KEY);
});

it("asks for no API key for a machine that isn't known to be yours", async () => {
  const user = userEvent.setup();
  const mini = addMachine("Mac mini");
  let status = fresh({ on: true, claude: { installed: true } });
  const pc = computer({ program: false, answer: () => status });
  const flow = createTurnOn(mini.id, { state: pc.state });
  await flow.turnOn();
  render(
    <TurnOnDialog state={pc.state} window={{ flow }} onClose={() => {}} />,
  );
  expect(screen.getByText(/Sign in on Mac mini itself/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /API key/ })).toBeNull();
  expect(screen.getByText(/Save it in Buzz on Mac mini itself/)).toBeVisible();
  expect(await flow.saveKey(KEY)).toBe(false);
  expect(pc.methods()).not.toContain("claude.key.set");

  // A subscription signed in over there still counts.
  act(flow.back);
  status = { ...status, signIn: signedIn() };
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Claude subscription")).toBeVisible();
  expect(flow.snapshot().step).toBe("done");
});

it("offers to turn Claude on for the computer while it answers only with Buzz open", async () => {
  const pc = computer({
    program: false,
    plugin: true,
    answer: () => fresh(),
  });
  render(
    <ClaudePage
      state={pc.state}
      agents={appAgents("Quill")}
      session={undefined}
      openMachines={() => {}}
    />,
  );
  expect(
    await screen.findByText("Answers only while Buzz is open."),
  ).toBeVisible();
  expect(
    screen.getByRole("switch", { name: "Claude on this computer" }),
  ).toBeChecked();
  expect(screen.getByText("On · 1 agent")).toBeVisible();
  expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
});

it("shows how each machine is signed in, and what an old one needs", async () => {
  addMachine("Studio desktop");
  addMachine("Mac mini");
  addMachine("Attic", { claude: 0 });
  const pc = computer({
    answer: (_method, _params, machine) =>
      machine === "Mac mini"
        ? fresh({ on: true })
        : fresh({
            on: true,
            signIn: signedIn(),
            agents: [agent("a", "Scout"), agent("b", "Mailroom")],
          }),
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  expect(await screen.findByText("Signed in · 2 agents")).toBeVisible();
  expect(screen.getByText("On · 2 agents")).toBeVisible();
  expect(screen.getByText("Claude subscription")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Sign in: Mac mini" }),
  ).toBeEnabled();
  expect(
    screen.getByText("Update this machine to set up Claude there."),
  ).toBeVisible();
});

it("names an agent that didn't start, and tries it again", async () => {
  let failed = true;
  const pc = computer({
    answer: (method) => {
      if (method === "claude.set") failed = false;
      return fresh({
        on: true,
        signIn: signedIn(),
        agents: [
          agent("a", "Scout"),
          {
            ...agent("b", "Mailroom", !failed),
            ...(failed ? { startFailed: true } : {}),
          },
        ],
      });
    },
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  expect(await screen.findByText("Mailroom didn't start")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Try again: Mailroom" }),
  );
  await waitFor(() =>
    expect(screen.queryByText("Mailroom didn't start")).toBeNull(),
  );
  expect(pc.methods()).toContain("claude.set");
});

it("names an agent that is stopped while Claude is on, and starts it", async () => {
  const harbor = agent("a", "Harbor", false);
  let tries = 0;
  const pc = computer({
    answer: (method) => {
      if (method === "restart" && ++tries === 1) throw new Error("No memory");
      return fresh({
        on: true,
        signIn: signedIn(),
        agents: [{ ...harbor, running: tries > 1 }],
      });
    },
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  const start = await screen.findByRole("button", { name: "Start: Harbor" });
  expect(screen.getByText("Harbor isn't running")).toBeVisible();
  await userEvent.click(start);
  await waitFor(() => expect(start).toBeEnabled());
  expect(screen.getByText("Harbor isn't running")).toBeVisible();
  await userEvent.click(start);
  await waitFor(() =>
    expect(screen.queryByText("Harbor isn't running")).toBeNull(),
  );
});

it("keeps an agent that is stopped apart from one that didn't start", async () => {
  const pc = computer({
    answer: () =>
      fresh({
        on: true,
        signIn: signedIn(),
        agents: [
          agent("a", "Harbor", false),
          { ...agent("b", "Mailroom", false), startFailed: true },
        ],
      }),
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  expect(await screen.findByText("Mailroom didn't start")).toBeVisible();
  expect(screen.getByText("Harbor isn't running")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Try again: Mailroom" }),
  );
  await waitFor(() =>
    expect(pc.made.filter(([method]) => method === "restart")).toEqual([
      ["restart", { pubkey: "b".repeat(64) }, "This computer"],
    ]),
  );
});

it("is only on, with nothing left to press, where Claude was signed in", async () => {
  const pc = computer({
    answer: () => fresh({ claude: { installed: true }, signIn: signedIn() }),
  });
  const flow = createTurnOn(undefined, { state: pc.state });
  const onClose = vi.fn();
  void flow.open();
  render(<TurnOnDialog state={pc.state} window={{ flow }} onClose={onClose} />);
  expect(screen.getByText("Getting Claude ready")).toBeVisible();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(screen.queryByText("Signed in")).toBeNull();
  expect(pc.state.plugin.enabled()).toBe(true);
});

it("says so when Claude was signed in with a key that is billed instead of the subscription", async () => {
  const pc = computer({
    answer: () =>
      fresh({
        claude: { installed: true },
        signIn: signedIn("api-key", { subscription: true }),
      }),
  });
  const flow = createTurnOn(undefined, { state: pc.state });
  const onClose = vi.fn();
  void flow.open();
  render(<TurnOnDialog state={pc.state} window={{ flow }} onClose={onClose} />);
  expect(
    await screen.findByText(/This key is used and billed/),
  ).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
});

/** A click beside the window, the `count`th in a row there. */
function clickOutside(count: number) {
  const backdrop = document.querySelector(".buzz-dialog-backdrop") as Element;
  fireEvent.pointerDown(backdrop, { pointerType: "mouse" });
  fireEvent.mouseDown(backdrop, { detail: count });
  fireEvent.pointerUp(backdrop, { pointerType: "mouse" });
  fireEvent.mouseUp(backdrop, { detail: count });
  fireEvent.click(backdrop, { detail: count });
}

it("stays while Claude is got ready, however often is clicked beside it", async () => {
  const pc = computer({
    program: false,
    answer: (method) =>
      method === "claude.status"
        ? fresh()
        : { state: "downloading", percent: 12 },
  });
  const flow = createTurnOn(undefined, {
    state: pc.state,
    wait: () => new Promise(() => {}),
  });
  const onClose = vi.fn();
  void flow.open();
  render(<TurnOnDialog state={pc.state} window={{ flow }} onClose={onClose} />);
  await screen.findByText("Downloading 330 MB · 12%");
  clickOutside(2);
  clickOutside(1);
  expect(onClose).not.toHaveBeenCalled();
  expect(flow.snapshot().step).toBe("working");

  // Cancel still stops it, and Buzz has nothing left running.
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  await waitFor(() => expect(pc.host.snapshot().status?.running).toBe(false));
  expect(pc.methods()).toContain("claude.install.cancel");
  expect(pc.state.plugin.enabled()).toBe(false);
});

it("closes the sign-in on a click beside it, but not on a double click's second", async () => {
  const pc = computer({
    answer: () => fresh({ on: true, claude: { installed: true } }),
  });
  await pc.state.refresh();
  const flow = createTurnOn(undefined, { state: pc.state });
  const onClose = vi.fn();
  void flow.open("sign-in");
  render(<TurnOnDialog state={pc.state} window={{ flow }} onClose={onClose} />);
  await screen.findByRole("dialog", { name: "Sign in to Claude" });
  clickOutside(2);
  expect(onClose).not.toHaveBeenCalled();
  clickOutside(1);
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the technical text of a failed download in the details", async () => {
  const text =
    "Could not write download file: No space left on device (os error 28)";
  const pc = computer({
    program: false,
    install: () => {
      throw new Error(text);
    },
    answer: () => fresh(),
  });
  const flow = createTurnOn(undefined, { state: pc.state });
  void flow.open();
  render(<TurnOnDialog state={pc.state} window={{ flow }} onClose={vi.fn()} />);
  expect(
    await screen.findByText(/Free up about 1 GB, then try again/),
  ).toBeVisible();
  expect(screen.getByText(text).closest("details")).not.toHaveAttribute("open");
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
});

it("says how much it downloads, and what for only once it takes long", async () => {
  const pc = computer({
    answer: (method) =>
      method === "claude.status"
        ? fresh()
        : { state: "downloading", percent: 12 },
  });
  const flow = createTurnOn(undefined, {
    state: pc.state,
    wait: () => new Promise(() => {}),
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    void flow.open();
    render(
      <TurnOnDialog state={pc.state} window={{ flow }} onClose={() => {}} />,
    );
    expect(await screen.findByText("Downloading 330 MB · 12%")).toBeVisible();
    expect(screen.queryByText("From Anthropic")).toBeNull();
    act(() => void vi.advanceTimersByTime(15_000));
    expect(screen.getByText("From Anthropic")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/background program/i);
  } finally {
    vi.useRealTimers();
  }
});

it("says what Claude really uses after a subscription sign-in", async () => {
  let done = false;
  const pc = computer({
    answer: (method) => {
      if (method === "claude.signin.start") {
        done = true;
        return { state: "done" };
      }
      return fresh({
        on: true,
        claude: { installed: true },
        agents: [{ ...agent("a", "Scout", false), startFailed: true }],
        signIn: {
          ...signedIn("api-key", { source: "environment" }),
          subscription: done,
        },
      });
    },
  });
  const flow = createTurnOn(undefined, {
    state: pc.state,
    wait: () => Promise.resolve(),
  });
  await pc.state.refresh();
  await flow.subscription();
  render(
    <TurnOnDialog state={pc.state} window={{ flow }} onClose={() => {}} />,
  );
  expect(
    await screen.findByText(
      "API key set outside Buzz. This key is used and billed, not your subscription.",
    ),
  ).toBeVisible();
  expect(await screen.findByText("Scout didn't start")).toBeVisible();
});

it('never takes "can\'t tell" for no', async () => {
  addMachine("Studio desktop");
  const pc = computer({
    answer: (_method, _params, machine) =>
      fresh({
        on: true,
        claude: { installed: true },
        signIn:
          machine === "Studio desktop"
            ? { signedIn: null, method: null, subscription: null, key: {} }
            : {
                signedIn: true,
                method: "other",
                provider: "bedrock",
                subscription: null,
                key: { set: false },
              },
      }),
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  expect(await screen.findByText("Amazon Bedrock")).toBeVisible();
  // This computer and the one that can't tell.
  await waitFor(() =>
    expect(screen.getAllByText("On · No agents yet")).toHaveLength(2),
  );
  expect(screen.queryByText("Not signed in")).toBeNull();
});

it("shows the key of agents Buzz runs only where something uses it", async () => {
  const pc = computer({
    plugin: true,
    answer: () => fresh({ on: true, signIn: signedIn("api-key") }),
  });
  const page = (names: string[], asked = false) => (
    <ClaudePage
      state={pc.state}
      agents={appAgents(...names)}
      session={undefined}
      credentials={() => <p>Key while Buzz is open</p>}
      keyAsked={asked}
    />
  );
  const { rerender } = render(page([]));
  expect(await screen.findByText("API key")).toBeVisible();
  expect(screen.queryByText("Key while Buzz is open")).toBeNull();
  rerender(page(["Quill"]));
  expect(screen.getByText("Key while Buzz is open")).toBeVisible();
  rerender(page([]));
  expect(screen.queryByText("Key while Buzz is open")).toBeNull();

  // A security review asks Claude with that key.
  const model = { runtime: claudeManifest.id, id: "default" };
  const saved = { defaults: { provider: "p", policy: { model } }, agents: [] };
  const stop = provideReviews({ snapshot: async () => saved } as never);
  expect(await screen.findByText("Key while Buzz is open")).toBeVisible();
  stop();
  await waitFor(() =>
    expect(screen.queryByText("Key while Buzz is open")).toBeNull(),
  );
  // Somebody was sent here to add one.
  rerender(page([], true));
  expect(screen.getByText("Key while Buzz is open")).toBeVisible();
});

it("names who waits for Claude, and who didn't stop", async () => {
  const user = userEvent.setup();
  let on = false;
  const pc = computer({
    answer: (method) => {
      if (method === "claude.set") on = true;
      return fresh({
        on,
        claude: { installed: true },
        signIn: signedIn(),
        agents: [agent("a", "Scout", on), agent("b", "Mailroom")],
      });
    },
  });
  render(
    <ClaudePage state={pc.state} agents={undefined} session={undefined} />,
  );
  expect(await screen.findByText("Mailroom didn't stop")).toBeVisible();
  expect(screen.getByText("1 agent is waiting: Scout.")).toBeVisible();
  await user.click(
    screen.getByRole("switch", { name: "Claude on this computer" }),
  );
  await waitFor(() => expect(turnOnWindow.snapshot()).toBeDefined());
  turnOnWindow.close();
});
