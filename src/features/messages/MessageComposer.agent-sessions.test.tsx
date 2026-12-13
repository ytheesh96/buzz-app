// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { localAgentsFixture } from "../agents/local-testing";
import type { Outbox } from "../relay/outbox";
import { createMessages } from "../relay/messages";
import { ClaudeProcess } from "../../bundled/claude-code/claude";
import { fakeSpawn } from "../../bundled/claude-code/claude-testing";
import type { Agents } from "../agents/service";
import { HELPFUL_HINT_REST_MS } from "../../shared/design-system/ui/hoverIntent";
import {
  first,
  second,
  localAgent,
  mount,
  uploadDescriptor,
  deferred,
  attachmentFile,
  attachByPaste,
  mountUploadComposer,
  sessionAgents,
  editableMessage,
} from "./MessageComposer.test-helpers";

// Pass-through spies: the real renderers run; tests count chip redraws.
vi.mock("./MessageMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageMarkdown")>();
  return { ...actual, MessageMarkdown: vi.fn(actual.MessageMarkdown) };
});
vi.mock("../../shared/design-system/ui/InlineChip", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../shared/design-system/ui/InlineChip")
    >();
  return { ...actual, InlineChip: vi.fn(actual.InlineChip) };
});

vi.mock(
  "./solo-model-picks-storage",
  () => import("./solo-model-picks-storage-testing"),
);

/** Honey, whose type offers High effort, and a type it can be retyped to
 * whose discovery is pending or failed. */
function retypableHoney(other: "pending" | "failed") {
  const tunable = {
    current: "fast",
    models: [
      {
        id: "fast",
        label: "Fast",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  const agent = {
    key: first.pubkey,
    pubkey: first.pubkey,
    name: "Honey",
    type: "test/agent",
  };
  let snapshot = { status: "ready", agents: [agent] };
  const listeners = new Set<() => void>();
  const listing = { fails: false };
  const types = [
    {
      key: "test/agent",
      models: () =>
        listing.fails ? Promise.reject(new Error("offline")) : tunable,
    },
    {
      key: "test/other",
      models: () =>
        other === "pending"
          ? new Promise(() => {})
          : Promise.reject(new Error("offline")),
    },
  ];
  const agents = {
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    sessionState: () => "unavailable" as const,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const h = mount({}, undefined, undefined, agents);
  /** A new snapshot of Honey, of `type`; discovery runs again. */
  const refresh = (type = agent.type) =>
    act(() => {
      snapshot = { status: "ready", agents: [{ ...agent, type }] };
      for (const listener of listeners) listener();
    });
  const pickHigh = async () => {
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", { name: /Model.*effort/ }),
    );
    const slider = await screen.findByLabelText("Effort for Honey's next run");
    slider.focus();
    await h.user.keyboard("{ArrowRight}");
    expect(slider).toHaveAttribute("aria-valuetext", "High");
    await h.user.keyboard("{Escape}");
  };
  const sentPick = async () => {
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenCalledOnce();
    return h.messages.send.mock.calls[0]?.[6]?.[first.pubkey];
  };
  return { h, listing, refresh, pickHigh, sentPick };
}

it.each(["pending", "failed"] as const)(
  "drops a pick made for the agent's previous type while the new type's discovery is %s",
  async (discovery) => {
    const honey = retypableHoney(discovery);
    await honey.pickHigh();
    // Retyped elsewhere: the new type's choices never show the old pick.
    honey.refresh("test/other");
    expect(await honey.sentPick()).toBeUndefined();
  },
);

it("drops a pick when its agent is retyped while the picker is unmounted", async () => {
  const honey = retypableHoney("pending");
  await honey.pickHigh();
  // Without a mention the picker unmounts; the draft keeps the pick.
  honey.h.fill("hi");
  honey.refresh("test/other");
  await honey.h.user.click(screen.getByRole("button", { name: "First Honey" }));
  expect(await honey.sentPick()).toBeUndefined();
});

it("keeps a pick through a failed discovery of the agent's same type", async () => {
  const honey = retypableHoney("pending");
  await honey.pickHigh();
  honey.listing.fails = true;
  honey.refresh();
  await honey.h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  await screen.findByText("Model and effort could not be loaded.");
  honey.listing.fails = false;
  await honey.h.user.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByLabelText("Effort for Honey's next run");
  await honey.h.user.keyboard("{Escape}");
  expect(await honey.sentPick()).toEqual({ effort: "high" });
});

/** Agents with none here yet, where an earlier Buzz saved `first` and `second`. */
const oldBuzzAgents = () => {
  const port = vi.fn<Agents["port"]>(async () => ({
    agent: {} as never,
    notes: [],
  }));
  const snapshot = { status: "ready", agents: [] };
  const types = [{ key: "test/agent", title: "Test agent" }];
  const agents = {
    sessionState: () => "unavailable" as const,
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
    find: () => undefined,
    joinable: () => [],
    portable: async () => ({
      agents: [first, second].map((agent) => ({
        ...agent,
        source: "installed",
        relay: "wss://relay.example.test",
      })),
      teams: [],
      warnings: [],
      here: [],
    }),
    port,
  } as unknown as Agents;
  return { agents, port };
};

it("Enter on import entry keeps the draft without importing or sending", async () => {
  const { agents, port } = oldBuzzAgents();
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  h.submit();
  await screen.findByRole("dialog", { name: "Import Honey?" });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus(),
  );
  await userEvent.setup().keyboard("{Enter}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(h.input()).toHaveValue("@Honey ");
  expect(port).not.toHaveBeenCalled();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("imports a mentioned agent an earlier Buzz runs before sending to it", async () => {
  const { agents, port } = oldBuzzAgents();
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  h.submit();
  const dialog = await screen.findByRole("dialog", { name: "Import Honey?" });
  expect(dialog).toHaveTextContent(
    "Honey is set up in the preview version of Buzz. Are you ready to import it to Buzz 1.0?",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Import and send" }));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(port).toHaveBeenCalledExactlyOnceWith({
    source: "installed",
    pubkey: first.pubkey,
    type: "test/agent",
  });
  expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
    "channel",
    "@Honey ",
    [first.pubkey],
  ]);
});

it("sends without importing, and asks about that agent no more", async () => {
  const { agents, port } = oldBuzzAgents();
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "Second Honey" }));
  h.submit();
  await screen.findByRole("dialog", { name: "Import Honey?" });
  fireEvent.click(screen.getByRole("button", { name: "Just send" }));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Second Honey" }));
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(port).not.toHaveBeenCalled();
});

it("shows what an import still needs before sending", async () => {
  const { agents, port } = oldBuzzAgents();
  port.mockResolvedValueOnce({
    agent: {} as never,
    notes: ["Honey's picture didn't come over."],
  });
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  h.submit();
  await screen.findByRole("dialog", { name: "Import Honey?" });
  fireEvent.click(screen.getByRole("button", { name: "Import and send" }));
  const done = await screen.findByRole("dialog", {
    name: "Honey was imported",
  });
  expect(done).toHaveTextContent("Honey's picture didn't come over.");
  expect(h.messages.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(port).toHaveBeenCalledOnce();
});

it.each([
  ["without notes", []],
  ["with notes", ["Honey's picture didn't come over."]],
])(
  "drops an import that finishes %s after its send stopped",
  async (_, notes) => {
    const { agents, port } = oldBuzzAgents();
    const late = deferred<Awaited<ReturnType<Agents["port"]>>>();
    port.mockReturnValueOnce(late.promise);
    const h = mount({}, undefined, undefined, agents);
    fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
    h.submit();
    await screen.findByRole("dialog", { name: "Import Honey?" });
    fireEvent.click(screen.getByRole("button", { name: "Import and send" }));
    h.retarget({ disabled: true });
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    h.retarget({ disabled: false });
    h.submit();
    await screen.findByRole("dialog", { name: "Import Honey?" });
    await act(async () => late.resolve({ agent: {} as never, notes }));
    expect(
      screen.getByRole("dialog", { name: "Import Honey?" }),
    ).toBeInTheDocument();
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it("keeps focus on the import action while it runs, fails and finishes", async () => {
  const { agents, port } = oldBuzzAgents();
  const failed = deferred<Awaited<ReturnType<Agents["port"]>>>();
  const done = deferred<Awaited<ReturnType<Agents["port"]>>>();
  port.mockReturnValueOnce(failed.promise).mockReturnValueOnce(done.promise);
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  h.submit();
  await screen.findByRole("dialog", { name: "Import Honey?" });
  const action = screen.getByRole("button", { name: "Import and send" });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus(),
  );
  await userEvent.setup().click(action);
  expect(action).toHaveAttribute("aria-busy", "true");
  expect(action).toHaveFocus();
  await act(async () => failed.reject(new Error("No disk space.")));
  expect(await screen.findByRole("alert")).toHaveTextContent("No disk space.");
  expect(action).toHaveFocus();
  fireEvent.click(action);
  await act(async () =>
    done.resolve({ agent: {} as never, notes: ["Honey stays archived."] }),
  );
  await screen.findByRole("dialog", { name: "Honey was imported" });
  expect(action).toHaveTextContent("Send");
  expect(action).toHaveFocus();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("keeps the draft when the import dialog is closed", async () => {
  const { agents, port } = oldBuzzAgents();
  const h = mount({}, undefined, undefined, agents);
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  const draft = h.input().value;
  h.submit();
  await screen.findByRole("dialog", { name: "Import Honey?" });
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(h.input()).toHaveValue(draft);
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(port).not.toHaveBeenCalled();
});

it("keeps task drafts and session controls separate while replying in their source thread", async () => {
  const agents = sessionAgents("channel");
  const source = "e".repeat(64);
  const task = editableMessage({
    id: "c".repeat(64),
    threadRootId: source,
    mentions: [],
  });
  const h = mount(
    { threadRootId: task.id },
    undefined,
    second.pubkey,
    agents,
    task,
  );
  await screen.findByRole("textbox");
  h.fill("Task A draft");
  h.retarget({ threadRootId: "d".repeat(64) });
  await waitFor(() => expect(h.input()).toHaveValue(""));
  h.fill("Task B draft");
  h.retarget({ threadRootId: task.id });
  await waitFor(() => expect(h.input()).toHaveValue("Task A draft"));
  act(() => h.commands().insertMention(first));
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  await h.user.click(
    await screen.findByRole("button", { name: "Compact session" }),
  );
  expect(agents.session).toHaveBeenCalledWith(
    first.pubkey,
    { channelId: "channel", root: task.id },
    "compact",
  );
  await h.user.click(
    screen.getByRole("button", { name: "Start a new session" }),
  );
  expect(agents.session).toHaveBeenCalledWith(
    first.pubkey,
    { channelId: "channel", root: task.id },
    "new",
  );
  await h.user.keyboard("{Escape}");
  h.submit();
  await waitFor(() => expect(h.messages.reply).toHaveBeenCalledOnce());
  expect(h.messages.reply.mock.calls[0]?.[1]).toBe(source);
  expect(h.messages.reply.mock.calls[0]?.[5]).toBe(task.id);
});

it("restores an attachment draft instead of publishing when compaction starts during upload", async () => {
  const agents = sessionAgents("channel");
  const h = await mountUploadComposer({
    agents,
    members: [first.pubkey],
    defaultMention: first,
  });
  attachByPaste(h.input(), attachmentFile("waiting.txt"));
  await userEvent.type(h.input(), "keep this caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await waitFor(() => expect(h.input()).toHaveValue(""));
  act(() => agents.setSessionState("compacting"));
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("waiting.txt"));
  });
  await waitFor(() =>
    expect(h.input()).toHaveValue("keep this caption@Honey "),
  );
  await waitFor(() => expect(screen.getByText("waiting.txt")).toBeVisible());
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.send()).toHaveAttribute("aria-disabled", "true");
  act(() => agents.setSessionState("idle"));
  fireEvent.click(h.send());
  await waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.publish.mock.calls[0]?.[0].content).toContain("keep this caption");
});

it("refreshes unavailable session buttons when runner ownership changes without changing the agent", async () => {
  const agents = sessionAgents("channel");
  agents.setSessionState("unavailable", "agents");
  const h = mount({}, undefined, undefined, agents);
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", {
      name: /Model.*effort/,
    }),
  );
  const compact = await screen.findByRole("button", {
    name: "Compact session",
  });
  const fresh = screen.getByRole("button", { name: "Start a new session" });
  const interrupt = screen.getByRole("button", { name: "Interrupt" });
  expect(compact).toHaveAttribute("aria-disabled", "true");
  expect(fresh).toHaveAttribute("aria-disabled", "true");
  expect(interrupt).toHaveAttribute("aria-disabled", "true");
  act(() => agents.setSessionState("idle", "agents"));
  expect(compact).not.toHaveAttribute("aria-disabled", "true");
  expect(fresh).not.toHaveAttribute("aria-disabled", "true");
  expect(interrupt).toHaveAttribute("aria-disabled", "true");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => fireEvent.click(fresh));
    expect(agents.session).toHaveBeenCalledWith(
      first.pubkey,
      { channelId: "channel" },
      "new",
    );
    expect(
      within(screen.getByRole("group", { name: "Honey's session" })).getByRole(
        "status",
      ),
    ).toHaveTextContent("New session started");
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "New session started",
    );
    act(() => vi.advanceTimersByTime(2999));
    expect(
      within(screen.getByRole("group", { name: "Honey's session" })).getByRole(
        "status",
      ),
    ).toHaveTextContent("New session started");
    // A repeated attempt clears the live announcement, then announces its
    // own success and restarts the full feedback interval.
    const announcement = within(
      screen.getByRole("group", { name: "Honey's session" }),
    ).getByRole("status");
    const pending = deferred<void>();
    agents.session.mockImplementationOnce(() => pending.promise);
    try {
      await act(async () => fireEvent.click(fresh));
      expect(agents.session).toHaveBeenCalledTimes(2);
      expect(announcement).toBeInTheDocument();
      expect(announcement).toBeEmptyDOMElement();
    } finally {
      await act(async () => pending.resolve());
    }
    expect(announcement).toHaveTextContent("New session started");
    act(() => fresh.focus());
    await act(async () => fireEvent.keyDown(fresh, { key: "Escape" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(fresh).toHaveFocus();
    expect(announcement).toHaveTextContent("New session started");
    act(() => vi.advanceTimersByTime(2999));
    expect(
      within(screen.getByRole("group", { name: "Honey's session" })).getByRole(
        "status",
      ),
    ).toHaveTextContent("New session started");
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("New session started")).not.toBeInTheDocument();
    expect(fresh).not.toHaveAttribute("aria-disabled", "true");

    // A failed retry inside the success interval must replace the prior
    // success feedback rather than show success alongside the error.
    await act(async () => fireEvent.click(fresh));
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "New session started",
    );
    const retry = deferred<void>();
    agents.session.mockImplementationOnce(() => retry.promise);
    try {
      await act(async () => fireEvent.click(fresh));
      expect(agents.session).toHaveBeenCalledTimes(4);
      expect(announcement).toBeEmptyDOMElement();
    } finally {
      await act(async () => retry.reject(new Error("Disk is full")));
    }
    expect(screen.getByText("Disk is full")).toBeInTheDocument();
    expect(announcement).toBeEmptyDOMElement();
    await act(async () => fireEvent.mouseLeave(fresh));
    await act(async () => fireEvent.mouseEnter(fresh));
    await act(async () => fireEvent.mouseMove(fresh));
    act(() => vi.advanceTimersByTime(HELPFUL_HINT_REST_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Start a new session",
    );
    expect(screen.queryByText("New session started")).not.toBeInTheDocument();
    expect(fresh).not.toHaveAttribute("aria-disabled", "true");
  } finally {
    vi.useRealTimers();
  }
});

it("acts on the idle session immediately and keeps Send independent while active", async () => {
  const agents = sessionAgents("channel");
  const h = mount({}, undefined, undefined, agents);
  await h.user.type(h.input(), "tidy up");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", {
      name: /Model.*effort/,
    }),
  );
  const compact = await screen.findByRole("button", {
    name: "Compact session",
  });
  const fresh = screen.getByRole("button", { name: "Start a new session" });
  const interrupt = screen.getByRole("button", {
    name: "Interrupt",
  });
  expect(compact).not.toHaveAttribute("aria-disabled", "true");
  expect(fresh).not.toHaveAttribute("aria-disabled", "true");
  expect(interrupt).toHaveAttribute("aria-disabled", "true");
  await h.user.click(compact);
  expect(agents.session).toHaveBeenCalledWith(
    first.pubkey,
    { channelId: "channel" },
    "compact",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  await h.user.click(fresh);
  expect(agents.session).toHaveBeenLastCalledWith(
    first.pubkey,
    { channelId: "channel" },
    "new",
  );
  act(() => agents.setSessionState("active"));
  expect(compact).toHaveAttribute("aria-disabled", "true");
  expect(fresh).toHaveAttribute("aria-disabled", "true");
  expect(interrupt).not.toHaveAttribute("aria-disabled", "true");
  await h.user.click(compact);
  expect(agents.session).toHaveBeenCalledTimes(2);
  await h.user.click(interrupt);
  expect(agents.session).toHaveBeenLastCalledWith(
    first.pubkey,
    { channelId: "channel" },
    "interrupt",
  );
  await h.user.keyboard("{Escape}");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("tidy up"),
    [first.pubkey],
    [],
  );
});

it.each(["success", "failure"] as const)(
  "blocks sending during compaction, preserves editing, and recovers after %s",
  async (outcome) => {
    const agents = sessionAgents("channel");
    const pending = deferred<void>();
    agents.session.mockImplementation(async (_pubkey, _place, action) => {
      if (action === "compact") await pending.promise;
    });
    const h = mount({}, undefined, undefined, agents);
    await h.user.type(h.input(), "saved draft ");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    const compact = await screen.findByRole("button", {
      name: "Compact session",
    });
    await h.user.click(compact);
    expect(agents.session).toHaveBeenCalledWith(
      first.pubkey,
      { channelId: "channel" },
      "compact",
    );
    act(() => agents.setSessionState("compacting"));
    try {
      expect(compact).toHaveAttribute("aria-busy", "true");
      expect(compact).toHaveAttribute("aria-disabled", "true");
      expect(
        screen.getByRole("button", { name: "Start a new session" }),
      ).toHaveAttribute("aria-disabled", "true");
      const interrupt = screen.getByRole("button", { name: "Interrupt" });
      expect(interrupt).not.toHaveAttribute("aria-disabled", "true");
      expect(screen.getByText("Compacting session…")).toBeInTheDocument();
      await h.user.keyboard("{Escape}");
      const send = screen.getByRole("button", { name: "Send message" });
      expect(send).toHaveAttribute("aria-disabled", "true");
      await h.user.type(h.input(), "keep editing{Enter}");
      await h.user.click(send);
      fireEvent.submit(screen.getByRole("form"));
      expect(h.messages.send).not.toHaveBeenCalled();
      expect(h.input()).toHaveTextContent("saved draft");
      expect(h.input()).toHaveTextContent("keep editing");
    } finally {
      await act(async () => {
        if (outcome === "success") pending.resolve();
        else pending.reject(new Error("Compaction failed"));
        agents.setSessionState("idle");
      });
    }
    expect(screen.queryByText("Compacting session…")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Send message" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenCalledOnce();
    expect(h.messages.send.mock.calls[0]?.[1]).toContain("keep editing");
  },
);

it("blocks plain-text DM sends during compaction even after removing the mention", async () => {
  const agents = sessionAgents("thread");
  const pending = deferred<void>();
  agents.session.mockReturnValueOnce(pending.promise);
  const h = mount({}, undefined, second.pubkey, agents);
  const dm = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        name: "Honey DM",
        channelType: "dm" as const,
        members: [first.pubkey, second.pubkey],
      },
    ],
  };
  h.retarget({
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        list: () => dm,
        get: () => dm.channels[0],
      },
    },
  });
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  await h.user.click(
    await screen.findByRole("button", { name: "Compact session" }),
  );
  expect(agents.session).toHaveBeenCalledWith(
    first.pubkey,
    { channelId: "channel" },
    "compact",
  );
  act(() => agents.setSessionState("compacting"));
  try {
    await h.user.keyboard("{Escape}");
    await h.user.clear(h.input());
    await h.user.type(h.input(), "plain text");
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Compacting session…")).toBeVisible();
    await h.user.keyboard("{Enter}");
    await h.user.click(send);
    fireEvent.submit(screen.getByRole("form"));
    expect(h.messages.send).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      pending.resolve();
      agents.setSessionState("idle");
    });
  }
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledWith("channel", "plain text", [], []);
});

it.each(["block.builderlab/builderlab", "codex-remote"])(
  "does not add a composer workspace button for %s without model controls",
  (runtime) => {
    const viewer = localAgent.owner;
    const control = localAgentsFixture();
    control.set(
      runtime === "codex-remote"
        ? { agents: [{ ...localAgent, ...first, execution: "remote" }] }
        : { hosted: [{ ...localAgent, ...first, runtime }] },
    );
    const h = mount(
      { scope: `https://relay.example.test:${viewer}` },
      control,
      viewer,
    );
    act(() => h.commands().insertMention(first));
    expect(
      screen.queryByRole("button", { name: /workspace|Model.*effort/i }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Send message" })).toBeVisible();
    expect(h.commands().recipients).toEqual([first]);
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it.each([
  ["remote", first.pubkey],
  ["local", second.pubkey],
])(
  "preserves existing model and session controls for the %s target beside a remote mention",
  async (_location, controlled) => {
    const viewer = localAgent.owner;
    const control = localAgentsFixture();
    control.set({
      hosted: [
        { ...localAgent, ...first, runtime: "block.builderlab/builderlab" },
      ],
    });
    const agents = sessionAgents(
      "channel",
      [
        {
          id: "fast",
          label: "Fast",
          efforts: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "deep",
          label: "Deep",
          efforts: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
      ],
      [controlled],
    );
    const h = mount(
      { scope: `https://relay.example.test:${viewer}` },
      control,
      viewer,
      agents,
    );
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertMention(second);
    });
    const draft = h.input().value;
    const trigger = await screen.findByRole("button", {
      name: "Model, effort, and session controls",
    });
    await h.user.click(trigger);
    const popup = await screen.findByRole("dialog", {
      name: "Model, effort, and session controls",
    });
    expect(popup).not.toHaveTextContent(
      "This agent works on another computer.",
    );
    const model = within(popup).getByRole("button", {
      name: "Model for Honey's next run",
    });
    await h.user.click(model);
    await h.user.click(
      await screen.findByRole("menuitemradio", { name: "Deep" }),
    );
    expect(model).toHaveTextContent("Deep");
    const slider = within(popup).getByLabelText("Effort for Honey's next run");
    act(() => slider.focus());
    await h.user.keyboard("{End}");
    expect(slider).toHaveAttribute("aria-valuetext", "High");
    await h.user.click(
      within(popup).getByRole("button", { name: "Compact session" }),
    );
    expect(agents.session).toHaveBeenCalledWith(
      controlled,
      { channelId: "channel" },
      "compact",
    );
    await h.user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(h.input()).toHaveValue(draft);
    expect(h.commands().recipients).toEqual([first, second]);
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it("offers a one-to-one DM's agent its model and effort without a mention", async () => {
  const agents = sessionAgents("channel", [
    {
      id: "fast",
      label: "Fast",
      efforts: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
  ]);
  const h = mount({}, undefined, second.pubkey, agents);
  const dm = (members: string[]) => ({
    status: "ready" as const,
    channels: [
      { id: "channel", name: "Honey DM", channelType: "dm" as const, members },
    ],
  });
  const retarget = (members: string[]) => {
    const list = dm(members);
    h.retarget({
      session: {
        ...h.session,
        channels: {
          ...h.session.channels,
          list: () => list,
          get: () => list.channels[0],
        },
      },
    });
  };
  const picker = () => screen.queryByRole("button", { name: /Model.*effort/ });
  // A group DM still needs the mention.
  retarget([first.pubkey, second.pubkey, "c".repeat(64)]);
  await h.user.type(h.input(), "think hard");
  expect(picker()).toBeNull();
  retarget([first.pubkey, second.pubkey]);
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  expect(
    await screen.findByRole("button", { name: "Compact session" }),
  ).toBeVisible();
  const slider = await screen.findByLabelText("Effort for Honey's next run");
  slider.focus();
  await h.user.keyboard("{ArrowRight}");
  expect(slider).toHaveAttribute("aria-valuetext", "High");
  await h.user.keyboard("{Escape}");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    "think hard",
    [],
    [],
    undefined,
    [],
    { [first.pubkey]: { effort: "high" } },
  );
});

it("keeps session controls available when model discovery fails", async () => {
  const agents = sessionAgents("channel");
  const type = agents.types()[0];
  if (!type) throw new Error("Missing fixture type");
  vi.spyOn(type, "models").mockImplementation(() => {
    throw new Error("Catalog unavailable");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const h = mount({}, undefined, undefined, agents);
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", { name: /Model.*effort/ }),
    );
    await h.user.click(
      await screen.findByRole("button", { name: "Start a new session" }),
    );
    expect(agents.session).toHaveBeenCalledWith(
      first.pubkey,
      { channelId: "channel" },
      "new",
    );
    expect(
      screen.getByRole("button", { name: /Model.*effort/ }),
    ).toHaveAccessibleName("Model, effort, and session controls");
  } finally {
    warn.mockRestore();
  }
});

it("shows action failures and lets an idle session retry", async () => {
  const agents = sessionAgents("channel");
  agents.session.mockRejectedValueOnce(new Error("Disk is full"));
  const h = mount({}, undefined, undefined, agents);
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", {
      name: /Model.*effort/,
    }),
  );
  await h.user.click(
    await screen.findByRole("button", { name: "Start a new session" }),
  );
  expect(await screen.findByText("Disk is full")).toHaveTextContent(
    "Disk is full",
  );
  await h.user.click(
    screen.getByRole("button", { name: "Start a new session" }),
  );
  expect(
    await screen.findByRole("tooltip", { name: "New session started" }),
  ).toHaveTextContent("New session started");
});

it("offers a thread-scoped agent session actions in a thread, not on a message that starts one", async () => {
  const agents = sessionAgents("thread", [
    { id: "fast", label: "Fast", efforts: [] },
    { id: "deep", label: "Deep", efforts: [] },
  ]);
  const h = mount({}, undefined, undefined, agents);
  const open = async () => {
    await h.user.type(h.input(), "tidy up");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    await screen.findByRole("button", { name: "Model for Honey's next run" });
  };
  await open();
  expect(screen.queryByRole("button", { name: "Compact session" })).toBeNull();
  await h.user.keyboard("{Escape}");
  h.retarget({ threadRootId: "root" });
  await open();
  await h.user.click(screen.getByRole("button", { name: "Compact session" }));
  expect(agents.session).toHaveBeenLastCalledWith(
    first.pubkey,
    { channelId: "channel", root: "root" },
    "compact",
  );
});

it.each(["claude-sonnet-4-5@20250929"])(
  "sends an untouched Claude cloud model without an override: %s",
  async (current) => {
    const snapshot = {
      status: "ready",
      agents: [
        {
          key: first.pubkey,
          pubkey: first.pubkey,
          name: "Honey",
          type: "claude",
        },
      ],
    };
    const types = [
      {
        key: "claude",
        models: () => ({
          current,
          models: [
            { id: current, label: "Configured Claude", efforts: [] },
            { id: "haiku", label: "Haiku", efforts: [] },
          ],
        }),
      },
    ];
    const agents = {
      find: (pubkey: string) =>
        snapshot.agents.find((agent) => agent.pubkey === pubkey),
      joinable: () => [],
      sessionState: () => "unavailable" as const,
      subscribe: () => () => {},
      snapshot: () => snapshot,
      types: () => types,
    } as unknown as Agents;
    const h = mount({}, undefined, undefined, agents);
    const publish = vi.fn<Outbox["send"]>(() => "sent");
    const messages = createMessages(
      { supports: () => true, send: publish } as unknown as Outbox,
      first.pubkey,
      () => undefined,
      () => [],
      () => {},
    );
    h.messages.send.mockImplementation(messages.send);
    await h.user.type(h.input(), "use the configured model");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Model for Honey's next run" }),
    ).toHaveTextContent("Configured Claude");
    await h.user.keyboard("{Escape}");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      tags: [
        ["h", "channel"],
        ["p", first.pubkey],
      ],
    });
  },
);

it("keeps an active Claude model when a follow-up composer picker is untouched", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    cwd: "~/.buzz",
    systemPrompt: "test",
    model: "opus",
    sessionId: "s1",
  });
  onTestFinished(() => claude.kill());
  await claude.send("plain");
  const fake = processes[0];
  if (!fake) throw new Error("Expected Claude process");
  fake.hold = true;
  const quick = claude.send("quick", { model: "haiku" });
  const snapshot = {
    status: "ready",
    agents: [
      {
        key: first.pubkey,
        pubkey: first.pubkey,
        name: "Honey",
        type: "claude",
      },
    ],
  };
  const types = [
    {
      key: "claude",
      models: () => ({
        current: "opus",
        models: [
          { id: "opus", label: "Opus", efforts: [] },
          { id: "haiku", label: "Haiku", efforts: [] },
        ],
      }),
    },
  ];
  const agents = {
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    sessionState: () => "unavailable" as const,
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  let steered: ReturnType<ClaudeProcess["send"]> | undefined;
  h.messages.send.mockImplementation(
    (
      _channel,
      content,
      _mentions,
      _attachments,
      _recovery,
      _references,
      picks,
    ) => {
      steered = claude.send(content, picks?.[first.pubkey]);
      return "sent";
    },
  );
  try {
    await h.user.type(h.input(), "keep working");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Model for Honey's next run" }),
    ).toHaveTextContent("Opus");
    await h.user.keyboard("{Escape}");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenCalledOnce();
    await waitFor(() => expect(fake.prompts).toHaveLength(3));
    expect(fake.models).toEqual(["opus", "haiku", "haiku"]);
  } finally {
    fake.finish();
    await Promise.all([quick, steered]);
  }
});

it("sends the model and effort shown by an untouched agent picker", async () => {
  const snapshot = {
    status: "ready",
    agents: [
      {
        key: first.pubkey,
        pubkey: first.pubkey,
        name: "Honey",
        type: "test/agent",
      },
    ],
  };
  const models = {
    current: "gpt-6.1-sol",
    sendDefaults: true,
    models: [
      {
        id: "gpt-6.1-sol",
        label: "GPT-6.1-Sol",
        effort: "high",
        efforts: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
      { id: "other", label: "Other", efforts: [] },
    ],
  };
  const types = [{ key: "test/agent", models: () => models }];
  const agents = {
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    sessionState: () => "unavailable" as const,
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  const media = vi
    .spyOn(h.session, "media")
    .mockReturnValue("buzz-media://localhost/honey-small");
  await h.user.type(h.input(), "use what you show");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", {
      name: /Model.*effort/,
    }),
  );
  expect(
    await screen.findByRole("button", {
      name: "Model for Honey's next run",
    }),
  ).toHaveTextContent("GPT-6.1-Sol");
  expect(
    await screen.findByLabelText("Effort for Honey's next run"),
  ).toHaveAttribute("aria-valuetext", "High");
  // A mentioned agent's profile may not be loaded yet (not a member), so ask for it.
  expect(h.session.profiles.ensure).toHaveBeenCalledWith(
    [first.pubkey],
    "background",
  );
  // Artwork arriving after the picker opens must use authenticated thumbnails.
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", picture: "https://art.test/honey.png" }],
    ]),
  );
  expect(
    screen.getByRole("dialog", { name: /Model.*effort/ }).querySelector("img"),
  ).toHaveAttribute("src", "buzz-media://localhost/honey-small");
  expect(media).toHaveBeenCalledWith("https://art.test/honey.png", "small");
  await h.user.keyboard("{Escape}");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("use what you show"),
    [first.pubkey],
    [],
    undefined,
    [],
    { [first.pubkey]: { model: "gpt-6.1-sol", effort: "high" } },
  );
});

it.each(["settings refresh", "model pick"])(
  "follows the new model's effort after %s without inheriting an untouched effort",
  async (change) => {
    let snapshot = {
      status: "ready",
      agents: [
        {
          key: first.pubkey,
          pubkey: first.pubkey,
          name: "Honey",
          type: "test/agent",
        },
      ],
    };
    let current = "fast";
    const models = [
      {
        id: "fast",
        label: "Fast",
        effort: "medium",
        efforts: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "deep",
        label: "Deep",
        effort: "high",
        efforts: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ];
    const listeners = new Set<() => void>();
    const types = [
      {
        key: "test/agent",
        models: () => ({ current, models, sendDefaults: true }),
      },
    ];
    const agents = {
      find: (pubkey: string) =>
        snapshot.agents.find((agent) => agent.pubkey === pubkey),
      joinable: () => [],
      sessionState: () => "unavailable" as const,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => snapshot,
      types: () => types,
    } as unknown as Agents;
    const h = mount({}, undefined, undefined, agents);
    await h.user.type(h.input(), "follow the shown defaults");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    const trigger = await screen.findByRole("button", {
      name: /Model.*effort/,
    });
    await h.user.click(trigger);
    expect(
      await screen.findByLabelText("Effort for Honey's next run"),
    ).toHaveAttribute("aria-valuetext", "Medium");
    expect(trigger).not.toHaveAttribute("data-selected");
    if (change === "settings refresh") {
      await act(async () => {
        current = "deep";
        snapshot = { ...snapshot };
        for (const listener of listeners) listener();
      });
    } else {
      await h.user.click(
        screen.getByRole("button", { name: "Model for Honey's next run" }),
      );
      await h.user.click(
        await screen.findByRole("menuitemradio", { name: "Deep" }),
      );
    }
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Model for Honey's next run",
        }),
      ).toHaveTextContent("Deep"),
    );
    expect(
      await screen.findByLabelText("Effort for Honey's next run"),
    ).toHaveAttribute("aria-valuetext", "High");
    if (change === "settings refresh")
      expect(trigger).not.toHaveAttribute("data-selected");
    await h.user.keyboard("{Escape}");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenLastCalledWith(
      "channel",
      expect.stringContaining("follow the shown defaults"),
      [first.pubkey],
      [],
      undefined,
      [],
      { [first.pubkey]: { model: "deep", effort: "high" } },
    );
  },
);

it("asks a mentioned agent of the viewer's for a model and effort on the next run only", async () => {
  // Snapshots are stable, as the service's are.
  const snapshot = {
    status: "ready",
    agents: [
      {
        key: first.pubkey,
        pubkey: first.pubkey,
        name: "Honey",
        type: "test/agent",
      },
    ],
  };
  const models = {
    current: "fast",
    models: [
      {
        id: "fast",
        label: "Fast",
        effort: "low",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "deep",
        label: "Deep",
        efforts: [
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
    ],
  };
  const types = [{ key: "test/agent", models: () => models }];
  const agents = {
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    portable: async () => ({ agents: [] }),
    sessionState: () => "unavailable" as const,
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  const picker = () =>
    screen.queryByRole("button", {
      name: /Model.*effort/,
    });
  const open = async () => {
    // Choices load asynchronously each time the agent is mentioned again.
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    // The edge-aligned thumb stays hidden until it is measured, which jsdom
    // cannot do, so the slider is not in the accessibility tree here.
    return screen.findByLabelText("Effort for Honey's next run");
  };
  const model = () =>
    screen.getByRole("button", { name: "Model for Honey's next run" });
  // Writes the message and mentions an agent before any pick is made.
  const write = async (name: string, text: string) => {
    // Not a click: the editor maps a click to a position, which jsdom lacks
    // layout for, so it would move the caret to the start of the draft.
    act(() => h.input().focus());
    await h.user.paste(text);
    await h.user.click(screen.getByRole("button", { name }));
  };
  const send = async () => {
    const sent = h.messages.send.mock.calls.length;
    await h.user.keyboard("{Escape}");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(h.messages.send).toHaveBeenCalledTimes(sent + 1),
    );
  };
  expect(picker()).toBeNull();
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  // Someone else's agent, or a person, offers no choice.
  expect(picker()).toBeNull();
  await write("First Honey", "think hard");
  const slider = await open();
  expect(model()).toHaveTextContent("Fast");
  expect(slider).toHaveAttribute("aria-valuetext", "Low");
  expect(slider.closest("[data-unknown]")).toBeNull();
  slider.focus();
  await h.user.keyboard("{ArrowRight}");
  expect(slider).toHaveAttribute("aria-valuetext", "High");
  await send();
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("think hard"),
    [second.pubkey, first.pubkey],
    [],
    undefined,
    [],
    { [first.pubkey]: { effort: "high" } },
  );
  await write("First Honey", "think deeper");
  const again = await open();
  expect(again).toHaveAttribute("aria-valuetext", "Low");
  // A new model keeps an effort it also offers.
  again.focus();
  await h.user.keyboard("{ArrowRight}");
  await h.user.click(model());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  expect(model()).toHaveTextContent("Deep");
  const deep = await screen.findByLabelText("Effort for Honey's next run");
  expect(deep).toHaveAttribute("aria-valuetext", "High");
  await send();
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("think deeper"),
    [first.pubkey],
    [],
    undefined,
    [],
    { [first.pubkey]: { model: "deep", effort: "high" } },
  );
  await write("First Honey", "as usual");
  await open();
  await h.user.click(model());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  // Back to the agent's own model is no pick at all.
  await h.user.click(model());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Fast" }),
  );
  expect(model()).toHaveTextContent("Fast");
  const usual = await screen.findByLabelText("Effort for Honey's next run");
  usual.focus();
  await h.user.keyboard("{ArrowRight}{Home}");
  expect(usual).toHaveAttribute("aria-valuetext", "Low");
  await send();
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("as usual"),
    [first.pubkey],
    [],
  );
});
