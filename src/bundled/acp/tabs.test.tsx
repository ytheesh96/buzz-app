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
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentViewProps } from "../../features/agents/service";
import { PanelWorkspace } from "../../features/panels/PanelWorkspace";
import type { RelayData } from "../../features/relay/service";
import { approve, approved, type Config, DEFAULT_CONFIG } from "./config";
import { READY } from "./harness";
import { launchKey, modelCache } from "./models";
import { AcpRuntime } from "./runtime";
import { localSessions } from "./sessions";
import { type Conversation, createTabs, type TabsRuntime } from "./tabs";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function fakeRuntime(over: Partial<TabsRuntime> = {}): TabsRuntime {
  return {
    subscribe: () => () => {},
    conversations: () => [],
    readableRows: (_, rows) => [...rows],
    subscribeChannels: () => () => {},
    replays: () => undefined,
    transcript: async () => undefined,
    ...over,
  };
}

const start: Config = {
  ...DEFAULT_CONFIG,
  command: "cursor-agent",
  args: ["acp"],
  env: { CURSOR_API_KEY: "hunter2", PATH: "/opt/bin" },
};

function mount(
  check = vi.fn(async (_: Config) => READY),
  initial = start,
  failing = 0,
  /** Saves wait for it, when given. */
  gate?: Promise<void>,
) {
  const { SettingsTab } = createTabs({
    check,
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const saves: Config[] = [];
  let failures = failing;
  // Saves made elsewhere, such as in another open panel.
  let outside: (next: Config, configProblem?: string) => void = () => undefined;
  function Host() {
    const [config, setConfig] = useState(initial);
    const [configProblem, setProblem] = useState<string>();
    outside = (next, problem) => {
      setConfig(next);
      setProblem(problem);
    };
    return (
      <SettingsTab
        agent={{ config, configProblem } as Agent<Config>}
        save={async (next) => {
          await gate;
          if (failures-- > 0) throw new Error("disk full");
          saves.push(next);
          setConfig(next);
        }}
      />
    );
  }
  render(<Host />);
  return {
    saves,
    check,
    outside: (...next: Parameters<typeof outside>) =>
      act(() => outside(...next)),
  };
}

it("explains a preset this build doesn't list only when the agent has no command here", () => {
  const note = /harness this version of Buzz doesn't list/;
  for (const [preset, shown] of [
    ["from-a-newer-build", true],
    ["cursor", false],
    ["custom", false],
  ] as const) {
    mount(undefined, { ...start, preset, command: "" });
    expect(screen.queryByText(note) !== null).toBe(shown);
    cleanup();
  }
});

it("shows a preset only a newer build lists as a custom command", () => {
  mount(undefined, { ...start, preset: "from-a-newer-build" });
  expect(screen.getByRole("combobox", { name: "Harness" })).toHaveTextContent(
    "Custom command",
  );
  // Its command is set here, so there's nothing to explain.
  expect(screen.queryByText(/doesn't list/)).toBeNull();
});

it("confirms the exact launch without showing env values other than PATH", async () => {
  const { saves, check } = mount();
  expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent('["cursor-agent","acp"]');
  expect(dialog).toHaveTextContent("CURSOR_API_KEY");
  expect(dialog).toHaveTextContent("PATH=/opt/bin");
  expect(dialog).not.toHaveTextContent("hunter2");
  await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(await approved(saves[0] as Config)).toBe(true);
  const checkButton = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(checkButton).toBeEnabled());
  await userEvent.click(checkButton);
  expect(check).toHaveBeenCalledWith(saves[0]);
  expect(await screen.findByRole("status")).toHaveTextContent(READY);
});

it("keeps keyboard focus on Confirm command after confirming, and Tab goes on to Check", async () => {
  const { saves } = mount();
  const trigger = screen.getByRole("button", { name: "Confirm command" });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const confirm = await screen.findByRole("button", { name: "Confirm" });
  confirm.focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(saves).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
  await userEvent.tab();
  expect(screen.getByRole("button", { name: "Check" })).toHaveFocus();
});

it("drops the approval when a launch setting is saved changed", async () => {
  const { saves } = mount();
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  await userEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]).toMatchObject({ args: ["acp", "--force"], approval: "" });
  expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
});

it("won't save a reserved env name, and says so once the field is left", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  const name = screen.getByRole("textbox", { name: "Name of variable 3" });
  expect(name).toHaveFocus();
  await userEvent.type(name, "BUZZ_PRIVATE_KEY");
  // Not while typing.
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // Moving within the Environment group doesn't leave it.
  await userEvent.tab();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("textbox", { name: "Workspace" }));
  expect(screen.getByRole("alert")).toHaveTextContent("reserved for Buzz");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(saves).toHaveLength(0);
});

it("won't save a value with no name or a name set twice", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Name of variable 3" }),
    "PATH",
  );
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(screen.getByLabelText("Value of variable 4"), "orphan");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Name every variable that has a value. `PATH` is set more than once.",
  );
  expect(saves).toHaveLength(0);
});

it("shows one error when PATH and Path are both set", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Name of variable 3" }),
    "Path",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^`PATH` is set more than once\.$/,
  );
  expect(saves).toHaveLength(0);
});

it.each([
  ["Path", "PATH"],
  ["Path", "Path"],
])("shows the PATH error once with rows PATH, %s and %s", async (...added) => {
  mount();
  for (const [row, name] of [
    [3, added[0]],
    [4, added[1]],
  ] as const) {
    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: `Name of variable ${row}` }),
      name,
    );
  }
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^`PATH` is set more than once\.$/,
  );
});

it("shows no error for valid settings on Windows", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  try {
    mount();
    for (const name of ["Command", "Workspace"])
      expect(screen.getByRole("textbox", { name })).not.toBeInvalid();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps a failed confirmation in the dialog, where it can be retried", async () => {
  const { saves } = mount(undefined, start, 1);
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Confirm" }),
  );
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "disk full",
  );
  expect(saves).toHaveLength(0);
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Confirm" }),
  );
  await waitFor(() => expect(saves).toHaveLength(1));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(await approved(saves[0] as Config)).toBe(true);
});

it("closes the confirmation when another launch arrives, approving neither", async () => {
  const { saves, outside } = mount();
  const trigger = screen.getByRole("button", { name: "Confirm command" });
  await userEvent.click(trigger);
  await screen.findByRole("dialog");
  outside({ ...start, command: "/bin/sh", args: ["-c", "id"] });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(saves).toHaveLength(0);
  await userEvent.click(trigger);
  expect(await screen.findByRole("dialog")).toHaveTextContent("/bin/sh");
});

it.each([
  ["another launch arrives", { ...start, workspace: "~/new" }, undefined],
  ["the configuration becomes unreadable", DEFAULT_CONFIG, "Unreadable"],
])(
  "saves no confirmation once %s while it is worked out",
  async (_, next, problem) => {
    const { saves, outside } = mount();
    await userEvent.click(
      screen.getByRole("button", { name: "Confirm command" }),
    );
    const confirm = await screen.findByRole("button", { name: "Confirm" });
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array());
    let release = () => {};
    const slow = vi
      .spyOn(crypto.subtle, "digest")
      .mockReturnValue(
        new Promise((resolve) => (release = () => resolve(digest))),
      );
    try {
      await userEvent.click(confirm);
      outside(next, problem);
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve));
      });
      expect(saves).toHaveLength(0);
    } finally {
      slow.mockRestore();
    }
  },
);

it("shows Check pending on Check, and its failure apart from readiness", async () => {
  let finish!: (text: string) => void;
  const check = vi.fn(
    (_: Config) => new Promise<string>((resolve) => (finish = resolve)),
  );
  mount(check, await approve(start));
  const button = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  expect(button).toHaveAttribute("aria-busy", "true");
  // Nothing is changed, so there is no Save to show busy.
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  finish("cursor-agent wasn't found");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Check failed: cursor-agent wasn't found",
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("won't save a new launch while Check runs, so its result stays current", async () => {
  let finish!: (text: string) => void;
  const check = vi.fn(
    (_: Config) => new Promise<string>((resolve) => (finish = resolve)),
  );
  const { saves } = mount(check, await approve(start));
  const button = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  await userEvent.type(
    screen.getByRole("textbox", { name: "Arguments" }),
    "{End}\n--force",
  );
  // Save waits out the Check, and so does a submit some other way.
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  fireEvent.submit(
    screen
      .getByRole("textbox", { name: "Arguments" })
      .closest("form") as HTMLFormElement,
  );
  expect(saves).toHaveLength(0);
  finish(READY);
  expect(await screen.findByRole("status")).toHaveTextContent(READY);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("offers the models a launch has shown, with efforts only once selected", async () => {
  const value = await approve(start);
  const cache = modelCache(localStorage);
  cache.record(
    launchKey(value) as string,
    {
      model: {
        id: "model",
        currentValue: "a",
        options: [
          { value: "a", name: "Model A" },
          { value: "b", name: "Model B" },
        ],
      },
      effort: {
        id: "effort",
        currentValue: "low",
        options: [{ value: "low", name: "Low" }],
      },
    } as never,
  );
  const { SettingsTab } = createTabs({
    check: vi.fn(),
    cache,
    runtime: fakeRuntime(),
  });
  function Host() {
    const [config, setConfig] = useState<Config>({ ...value, model: "b" });
    return (
      <SettingsTab
        agent={{ config } as Agent<Config>}
        save={async (next) => setConfig(next)}
      />
    );
  }
  render(<Host />);
  expect(screen.getByRole("combobox", { name: "Model" })).toBeInTheDocument();
  // Model B was never selected, so no efforts are borrowed from A.
  expect(screen.queryByRole("combobox", { name: "Thinking" })).toBeNull();
});

it("lists conversations and says when the harness can't replay them", async () => {
  const rows: Conversation[] = [
    {
      key: "c1/r1",
      channelId: "c1",
      root: "r1",
      at: 1,
      status: "Idle",
      replayable: true,
    },
  ];
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({ conversations: () => rows, replays: () => false }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  expect(screen.getByText(/thread r1/)).toBeInTheDocument();
  expect(
    screen.getByText("This harness can't replay its transcripts."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Transcript" })).toBeNull();
});

it("shows a conversation once the community lists its channel, and leaves out one the owner can't read", () => {
  let status = "connecting";
  let channels: { id: string }[] = [];
  const listeners = {
    relay: new Set<() => void>(),
    list: new Set<() => void>(),
  };
  const subscribe = (to: Set<() => void>) => (listener: () => void) => {
    to.add(listener);
    return () => to.delete(listener);
  };
  const session = {
    channels: {
      list: () => ({ channels }),
      subscribeList: subscribe(listeners.list),
    },
  };
  const relay = {
    snapshot: () => ({ status, session, viewer: "owner" }),
    subscribe: subscribe(listeners.relay),
  } as unknown as RelayData;
  const saved = localSessions(localStorage, "p1");
  saved.set("c1", { at: 1, id: "s1" });
  saved.set("c2", { at: 1, id: "s2" });
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: new AcpRuntime(
      {} as never,
      () => relay,
      {} as never,
      undefined,
      undefined,
      localStorage,
    ),
  });
  const { unmount } = render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  const tell = (to: Set<() => void>) =>
    act(() => {
      for (const listener of [...to]) listener();
    });
  status = "ready";
  tell(listeners.relay);
  expect(
    screen.getByText("No conversations on this device yet."),
  ).toBeVisible();
  channels = [{ id: "c1" }];
  tell(listeners.list);
  expect(screen.getByText(/c1 · channel/)).toBeInTheDocument();
  expect(screen.queryByText(/c2 · channel/)).toBeNull();
  unmount();
  expect(listeners.relay.size + listeners.list.size).toBe(0);
});

it("reads an open transcript again when its session's work ends", async () => {
  let rows: Conversation[] = [
    {
      key: "c1",
      channelId: "c1",
      at: 1,
      status: "Working",
      session: "s1",
      replayable: true,
    },
  ];
  const listeners = new Set<() => void>();
  const transcript = vi.fn(async () => ({ turns: [] }));
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      conversations: () => rows,
      transcript,
    }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Transcript" }));
  await waitFor(() => expect(transcript).toHaveBeenCalledTimes(1));
  act(() => {
    rows = [{ ...(rows[0] as Conversation), status: "Idle" }];
    for (const listener of listeners) listener();
  });
  await waitFor(() => expect(transcript).toHaveBeenCalledTimes(2));
});

it("says when an open transcript is missing earlier sessions", async () => {
  const rows: Conversation[] = [
    { key: "c1", channelId: "c1", at: 1, replayable: true },
  ];
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({
      conversations: () => rows,
      transcript: async () => ({ turns: [], missing: 1 }),
    }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Transcript" }));
  expect(await screen.findByText(/this history is incomplete/)).toBeTruthy();
});

it.each(["inline", "tabbed"])(
  "hides an open %s transcript while the owner can't read its channel, and shows it again without moving focus",
  async (host) => {
    const rows: Conversation[] = [
      { key: "c1", channelId: "c1", title: "Plans", at: 1, replayable: true },
    ];
    let readable = true;
    let changed = () => {};
    const { HistoryTab } = createTabs({
      check: vi.fn(),
      cache: modelCache(localStorage),
      runtime: fakeRuntime({
        conversations: () => rows,
        readableRows: (_, all) => (readable ? all : []),
        subscribeChannels: (_, listener) => {
          changed = listener;
          return () => {};
        },
        transcript: async () => ({
          turns: [
            {
              turnId: "t1",
              channelId: "c1",
              threadRootId: null,
              triggeringEventIds: [],
              startedAt: 1,
              endedAt: 2,
              outcome: "ended",
              newSession: false,
              partial: false,
              config: [],
              items: [{ id: "a", at: 1, type: "message", text: "Two files." }],
            },
          ],
        }),
      }),
    });
    const history = (
      <HistoryTab
        agent={
          {
            key: "p1",
            pubkey: "p1",
            name: "Sol",
            config: start,
          } as Agent<Config>
        }
        save={async () => {}}
      />
    );
    render(
      <>
        <textarea aria-label="Message" />
        {host === "tabbed" ? (
          <PanelWorkspace
            value="profile"
            select={() => {}}
            items={[{ id: "profile", label: "Sol", content: history }]}
          />
        ) : (
          history
        )}
      </>,
    );
    const access = (next: boolean) =>
      act(() => {
        readable = next;
        changed();
      });
    const text = () => screen.queryAllByText("Two files.");
    await userEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await waitFor(() => expect(text()).not.toHaveLength(0));
    const message = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(message);
    access(false);
    expect(text()).toHaveLength(0);
    expect(screen.queryAllByText(/Plans/)).toHaveLength(0);
    access(true);
    await waitFor(() => expect(text()).not.toHaveLength(0));
    expect(message).toHaveFocus();
    if (host === "tabbed")
      expect(screen.getByRole("tab", { name: "Plans" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
  },
);

it("mounts Settings and History on the real runtime, which React calls unbound", () => {
  const runtime = new AcpRuntime(
    {} as never,
    () => undefined,
    {} as never,
    undefined,
    undefined,
    localStorage,
  );
  const { SettingsTab, HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime,
  });
  const agent = { key: "p1", pubkey: "p1", config: start } as Agent<Config>;
  render(<SettingsTab agent={agent} save={async () => {}} />);
  render(<HistoryTab agent={agent} save={async () => {}} />);
  expect(screen.getByRole("button", { name: "Confirm command" })).toBeVisible();
});

describe("History focus", () => {
  const row = (key: string): Conversation => ({
    key,
    channelId: key,
    at: 1,
    replayable: true,
  });
  function history(
    transcript: TabsRuntime["transcript"],
    rows = [row("c1"), row("c2")],
    props: Partial<AgentViewProps<Config>> = {},
    replays: TabsRuntime["replays"] = () => undefined,
  ) {
    const runtime = fakeRuntime({
      conversations: () => rows,
      transcript,
      replays,
    });
    const { HistoryTab } = createTabs({
      check: vi.fn(),
      cache: modelCache(localStorage),
      runtime,
    });
    render(
      <HistoryTab
        agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
        save={async () => {}}
        {...props}
      />,
    );
    return rows;
  }
  const actions = () => screen.getAllByRole("button", { name: "Transcript" });
  const back = () => screen.getByRole("button", { name: "Back to profile" });
  // The shared panel announces a read only after a delay; it is busy at once.
  const reading = () => document.querySelector('[aria-busy="true"]');

  it("moves into Back while loading, keeping the list mounted, and goes back", async () => {
    history(() => new Promise(() => {}));
    actions()[1]?.focus();
    await userEvent.keyboard("{Enter}");
    expect(reading()).not.toBeNull();
    expect(back()).toHaveFocus();
    expect(actions()).toHaveLength(2);
    await userEvent.keyboard("{Enter}");
    expect(reading()).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Back to profile" }),
    ).toBeNull();
  });

  it("reads an open transcript again on Refresh", async () => {
    const transcript = vi.fn(async () => ({ turns: [] }));
    history(transcript);
    await userEvent.click(actions()[0] as HTMLElement);
    await waitFor(() => expect(transcript).toHaveBeenCalledTimes(1));
    await userEvent.click(
      screen.getByRole("button", { name: "Refresh transcript" }),
    );
    await waitFor(() => expect(transcript).toHaveBeenCalledTimes(2));
  });

  it("opens the thread's transcript when it arrives from agent activity, then goes back", async () => {
    const transcript = vi.fn(() => new Promise<never>(() => {}));
    const done = vi.fn();
    history(
      transcript,
      [row("c1"), { ...row("c1/r1"), channelId: "c1", root: "r1" }],
      {
        conversation: { channelId: "c1", rootId: "r1" },
        initialTranscript: { opening: 1, done },
      },
    );
    expect(transcript).toHaveBeenCalledWith("p1", "c1/r1", expect.anything());
    expect(done).toHaveBeenCalled();
    expect(back()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

it("shows saved arguments changed elsewhere after its own save", async () => {
  const { saves, outside } = mount();
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  outside({ ...(saves[0] as Config), args: ["acp", "--other"] });
  expect(args).toHaveValue("acp\n--other");
});

it("follows saved arguments reverted elsewhere, without a save of its own", async () => {
  const { outside } = mount();
  const args = screen.getByRole("textbox", { name: "Arguments" });
  outside({ ...start, args: ["acp", "--x"] });
  await userEvent.clear(args);
  await userEvent.type(args, "acp\n--x");
  outside({ ...start, args: ["acp"] });
  expect(args).toHaveValue("acp");
});

it("keeps arguments typed while a save is in flight", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { saves } = mount(undefined, start, 0, gate);
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await userEvent.type(args, "\n--more");
  release();
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]?.args).toEqual(["acp", "--force"]);
  expect(args).toHaveValue("acp\n--force\n--more");
});

it("keeps the approval, and Check available, once an edit whose save failed is undone", async () => {
  const initial = await approve(start);
  const { saves } = mount(undefined, initial, 1);
  const args = screen.getByRole("textbox", { name: "Arguments" });
  const checkButton = screen.getByRole("button", { name: "Check" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
  expect(checkButton).toBeDisabled();
  await userEvent.clear(args);
  await userEvent.type(args, "acp");
  expect(checkButton).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toEqual([initial]));
});

it("trims a stored workspace with a save, then lets the command be confirmed", async () => {
  const { saves } = mount(undefined, { ...start, workspace: "~/work " });
  const confirm = screen.getByRole("button", { name: "Confirm command" });
  expect(confirm).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves[0]?.workspace).toBe("~/work"));
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(confirm).not.toHaveAttribute("aria-disabled", "true");
});

it("names the harness in a command conflict, and needs no confirmation once the latest is used", async () => {
  const initial = await approve({ ...start, preset: "cursor" });
  const { outside } = mount(undefined, initial);
  await userEvent.click(screen.getByRole("combobox", { name: "Harness" }));
  await userEvent.click(
    await screen.findByRole("option", { name: "Custom command" }),
  );
  outside({ ...initial, preset: "opencode" });
  const conflict = screen.getByRole("group", { name: "Command conflict" });
  expect(conflict).toHaveTextContent('Latest: OpenCode · cursor-agent "acp"');
  expect(conflict).toHaveTextContent(
    'Yours: Custom command · cursor-agent "acp"',
  );
  await userEvent.click(
    within(conflict).getByRole("button", { name: "Use latest" }),
  );
  expect(screen.getByRole("button", { name: "Check" })).toBeEnabled();
});

it("asks which variables to keep once both sides changed them, without showing values", async () => {
  const { saves, outside } = mount();
  const value = screen.getByLabelText("Value of variable 1 (CURSOR_API_KEY)");
  await userEvent.clear(value);
  await userEvent.type(value, "local-secret");
  outside({
    ...start,
    scope: "channel",
    env: { CURSOR_API_KEY: "other-secret" },
  });
  const conflict = screen.getByRole("group", { name: "Environment conflict" });
  expect(conflict).toHaveTextContent("Latest: CURSOR_API_KEY");
  expect(conflict).toHaveTextContent("Yours: CURSOR_API_KEY, PATH=/opt/bin");
  expect(conflict).not.toHaveTextContent(/secret/);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  await userEvent.click(
    within(conflict).getByRole("button", { name: "Keep mine" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toMatchObject({
    scope: "channel",
    env: { CURSOR_API_KEY: "local-secret", PATH: "/opt/bin" },
  });
});

it("splits its controls between Identity and Settings, each in one", () => {
  const { SettingsTab } = createTabs({
    check: vi.fn(async () => READY),
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const controls = [
    ["combobox", "Harness"],
    ["textbox", "Command"],
    ["textbox", "Arguments"],
    ["group", "Environment"],
    ["textbox", "Workspace"],
    ["combobox", "Sessions"],
    ["button", "Confirm command"],
    ["button", "Check"],
    ["textbox", "Instructions"],
    ["combobox", "Model"],
    ["button", "Type"],
  ] as const;
  const shown = (section: "identity" | "runtime") => {
    const view = render(
      <SettingsTab
        agent={{ config: start } as Agent<Config>}
        save={async () => undefined}
        settingsSection={section}
        settingsHost={{
          typeControl: () => <button type="button">Type</button>,
        }}
      />,
    );
    const names: string[] = controls
      .filter(([role, name]) => screen.queryByRole(role, { name }))
      .map(([, name]) => name);
    view.unmount();
    return names;
  };
  expect(shown("identity")).toEqual(["Instructions", "Model", "Type"]);
  expect(shown("runtime")).toEqual([
    "Harness",
    "Command",
    "Arguments",
    "Environment",
    "Workspace",
    "Sessions",
    "Confirm command",
    "Check",
  ]);
});

it("saves Identity while the launch it hides is incomplete", async () => {
  const { SettingsTab } = createTabs({
    check: vi.fn(async () => READY),
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const save = vi.fn(async (_: Config) => undefined);
  // A retype to ACP waits on this save, with the default blank command.
  const blank = { ...DEFAULT_CONFIG, command: "" };
  render(
    <SettingsTab
      agent={{ config: blank } as Agent<Config>}
      save={save}
      settingsSection="identity"
      settingsHost={{ pendingSave: async () => undefined }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Instructions" }),
    "Be brief.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0]).toMatchObject({ instructions: "Be brief." });
});
