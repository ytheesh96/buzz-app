// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsContext } from "../agents/react";
import type { Agents } from "../agents/service";
import { ACTIVITY_RECORD_LIMIT, createAgentActivity } from "../agents/activity";
import { requestStopRoot } from "../agents/work-stop";
import { requestWork } from "../agents/request-work";
import {
  claimProfileTranscript,
  profileActivityViewTarget,
} from "../profiles/target";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
import {
  ActivityIndicatorPresentation,
  useActivityTypingReplacement,
} from "../conversation/typing-presentation";
import { TypingIndicator } from "./TypingIndicator";
import {
  agent,
  other,
  root,
  secondRoot,
  fixture,
  entry,
} from "./typing-indicator-testing";
stubAvatarBrowserApis();
afterEach(cleanup);
afterEach(() => {
  claimProfileTranscript(profileActivityViewTarget(agent) ?? "");
});
const localWork = (pubkey: string, messageId: string) => ({
  scope: "test",
  agent: pubkey,
  channelId: "channel",
  threadRootId: root,
  messageId,
  startedAt: 1,
  state: "working" as const,
  stoppable: true as const,
});
function stoppableSession(f: ReturnType<typeof fixture>) {
  const interrupt = vi.fn(() => new Promise<void>(() => {}));
  return {
    interrupt,
    session: {
      ...f.session,
      agentActivity: { ...f.session.agentActivity, interrupt },
    },
  };
}

it("puts one stoppable agent's Stop on its bubble, which opens Activity directly", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const open = vi.fn(() => true);
  const { interrupt, session } = stoppableSession(f);
  f.update([], { local: [localWork(agent, "request-to-stop")] });
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      threadRootId={root}
      openActivity={open}
      canOpenActivity={() => true}
    />,
  );
  const bubble = screen.getByRole("button", {
    name: "Activity: Agent working",
  });
  expect(bubble).not.toHaveAttribute("aria-haspopup");
  await user.hover(bubble);
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    "channel",
    "request-to-stop",
  );
  expect(open).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Stop Agent" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(bubble).toHaveAccessibleName("Activity: Agent stopping");
  expect(bubble).toHaveTextContent("Stopping…");
  await user.click(bubble);
  const activity = profileActivityViewTarget(agent);
  expect(open).toHaveBeenCalledExactlyOnceWith(activity, { rootId: root });
  expect(claimProfileTranscript(activity ?? "")).toBeDefined();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(bubble).toHaveFocus();
});

it("keeps each agent's Stop in the chooser while several work, keeping keyboard focus on the bubble", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const { session } = stoppableSession(f);
  const one = { local: [localWork(agent, "first")] };
  const two = {
    local: [localWork(agent, "first"), localWork(other, "second")],
  };
  f.update([], one);
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      threadRootId={root}
      openActivity={() => true}
      canOpenActivity={() => true}
    />,
  );
  await user.tab();
  expect(
    screen.getByRole("button", { name: "View Agent profile" }),
  ).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("button", { name: "Agent" })).toHaveFocus();
  await user.tab();
  await user.tab();
  expect(screen.getByRole("button", { name: "Stop Agent" })).toHaveFocus();
  f.update([], two);
  const bubble = screen.getByRole("button", {
    name: "Activity: 2 agents working",
  });
  // Stop moved into the chooser; focus stays on the bubble, not the page.
  expect(bubble).toHaveFocus();
  expect(screen.queryByRole("button", { name: "Stop Agent" })).toBeNull();
  await user.keyboard("{ArrowDown}");
  const dialog = await screen.findByRole("dialog", { name: "Working now" });
  for (const name of ["Stop Agent", "Stop Other"])
    expect(within(dialog).getByRole("button", { name })).toBeVisible();
  // The open chooser closes once one agent remains, and stays closed after.
  f.update([], one);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(bubble).not.toHaveAttribute("aria-haspopup");
  expect(screen.getByRole("button", { name: "Stop Agent" })).toBeVisible();
  f.update([], two);
  expect(screen.queryByRole("dialog")).toBeNull();
  // A second request in a separate routed session that cannot be stopped keeps the chooser.
  const { stoppable: _stoppable, ...unstoppable } = {
    ...localWork(agent, "second"),
    threadRootId: secondRoot,
    physicalThreadRootId: root,
  };
  f.update([], { local: [localWork(agent, "first"), unstoppable] });
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: "Stop Agent" })).toBeNull();
});

it("keeps inline Stop on the active request while a follow-up queues in the same conversation", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const { interrupt, session } = stoppableSession(f);
  const active = {
    ...localWork(agent, "first"),
    sourceRootId: null,
    threadRootId: "first",
  };
  const queued = {
    ...localWork(agent, "second"),
    sourceRootId: null,
    threadRootId: "second",
    state: "waiting" as const,
  };
  f.update([], { local: [active, queued] });
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      inFlow
      openActivity={() => true}
      canOpenActivity={() => true}
    />,
  );
  const bubble = screen.getByRole("button", {
    name: "Activity: Agent working",
  });
  expect(bubble).not.toHaveAttribute("aria-haspopup");
  await user.click(screen.getByRole("button", { name: /^Stop Agent\b/ }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(agent, "channel", "first");
  // If the indicator owner itself cannot be stopped, keep the chooser instead
  // of binding inline Stop to another request.
  const { stoppable: _stoppable, ...unstoppableOwner } = {
    ...queued,
    state: "working" as const,
    step: { tool: "Read", target: "file.ts" },
  };
  f.update([], { local: [active, unstoppableOwner] });
  expect(
    screen.getByRole("button", { name: "Reading file.ts" }),
  ).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: /^Stop Agent\b/ })).toBeNull();
  // Live thread work alongside a queued flat non-owner still keeps the chooser.
  f.update([], {
    local: [active, queued, { ...localWork(agent, "threaded"), thread: true }],
  });
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: /^Stop Agent\b/ })).toBeNull();
});

it("moves focus from inline Stop back to the bubble when a queued flat request promotes while the cue stays mounted", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const open = vi.fn(() => true);
  const { interrupt, session } = stoppableSession(f);
  const active = {
    ...localWork(agent, "first"),
    sourceRootId: null,
    threadRootId: "first",
  };
  const queued = {
    ...localWork(agent, "second"),
    sourceRootId: null,
    threadRootId: "second",
    state: "waiting" as const,
  };
  f.update([], { local: [active, queued] });
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      latestMessageId="plain-c"
      inFlow
      openActivity={open}
      canOpenActivity={() => true}
    />,
  );
  const stop = screen.getByRole("button", { name: /^Stop Agent\b/ });
  act(() => stop.focus());
  expect(stop).toHaveFocus();
  // First request finishes while a later plain message keeps the end cue mounted.
  // Keying the Stop slot by control key unmounts the old button so focus moves
  // back to the bubble and Enter cannot cancel the newly promoted request.
  f.update([], {
    local: [
      { ...active, state: "done" as const },
      { ...queued, state: "working" as const },
    ],
  });
  const bubble = screen.getByRole("button", {
    name: "Activity: Agent working",
  });
  expect(bubble).toHaveFocus();
  expect(
    screen.getByRole("button", { name: /^Stop Agent\b/ }),
  ).not.toHaveFocus();
  await user.keyboard("{Enter}");
  expect(interrupt).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledOnce();
});

it("moves focus off inline Stop when a remote flat turn hands over to the next turn with identical labels", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const open = vi.fn(() => true);
  const interrupt = vi.fn(async () => true);
  const remote = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    interruptible: (_: string, __: unknown, channelLevel?: string) =>
      channelLevel === "channel",
    interrupt,
  } as unknown as Agents;
  const reqA = "1".repeat(64);
  const reqB = "2".repeat(64);
  const reqC = "3".repeat(64);
  const remoteTurn = (
    turnId: string,
    messageId: string | undefined,
    state: "working" | "ended",
  ) => ({
    turn: {
      agent,
      channelId: "channel",
      turnId,
      flat: true,
      state,
      timestamp: 100,
      ...(messageId
        ? {
            triggeringEventIds: [messageId],
            requests: [{ messageId, threadRootId: messageId }],
          }
        : {}),
    },
    records: [
      ...(messageId
        ? [["turn_started", { triggeringEventIds: [messageId] }] as const]
        : []),
      [
        "acp_write",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "session/prompt",
          params: {
            sessionId: turnId,
            prompt: [
              {
                type: "text",
                text: "<context>\nScope: channel\n</context>\n\nHi",
              },
            ],
          },
        },
      ],
      ...(state === "ended" ? [["turn_completed", {}] as const] : []),
    ].map(([kind, payload], seq) => ({
      id: `${turnId}${seq}`,
      agent,
      channelIds: ["channel"],
      createdAt: 1,
      receivedAt: 100 + seq,
      kind: kind as string,
      plaintext: JSON.stringify({
        kind,
        channelId: "channel",
        turnId,
        seq,
        timestamp: "2026-10-29T12:00:00Z",
        payload,
      }),
    })),
  });
  const noTyping: never[] = [];
  const update = (...turns: ReturnType<typeof remoteTurn>[]) =>
    f.update(noTyping, {
      turns: turns.map((item) => item.turn),
      records: turns.flatMap((item) => item.records),
    });
  update(remoteTurn("turn-a", reqA, "working"));
  render(
    <AgentsContext.Provider value={remote}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        latestMessageId="plain-c"
        inFlow
        openActivity={open}
        canOpenActivity={() => true}
      />
    </AgentsContext.Provider>,
  );
  const bubble = () =>
    screen.getByRole("button", { name: "Activity: Agent working" });
  const stop = () => screen.getByRole("button", { name: /^Stop Agent\b/ });
  act(() => stop().focus());
  expect(stop()).toHaveFocus();
  // B starts before A's completion reaches the viewer. Even while A still owns
  // the indicator, the remote Stop now covers B too, so focus returns to the
  // bubble and Enter cannot interrupt B during the overlap.
  update(
    remoteTurn("turn-a", reqA, "working"),
    remoteTurn("turn-b", reqB, "working"),
  );
  expect(bubble()).toHaveFocus();
  expect(stop()).not.toHaveFocus();
  await user.keyboard("{Enter}");
  expect(interrupt).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
  // Focus Stop again during the overlap, then let A complete while B keeps
  // the identical "working" label. Focus returns to the bubble again.
  act(() => stop().focus());
  expect(stop()).toHaveFocus();
  update(
    remoteTurn("turn-a", reqA, "ended"),
    remoteTurn("turn-b", reqB, "working"),
  );
  expect(bubble()).toHaveFocus();
  expect(stop()).not.toHaveFocus();
  await user.keyboard("{Enter}");
  expect(interrupt).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(2);
  // C's prompt arrives before C's turn_started: without triggers, otherWork
  // moves Stop into the chooser. Once C's start arrives (reusing the same
  // empty typing array, turn IDs and labels), inline Stop returns immediately.
  update(
    remoteTurn("turn-b", reqB, "working"),
    remoteTurn("turn-c", undefined, "working"),
  );
  expect(bubble()).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: /^Stop Agent\b/ })).toBeNull();
  update(
    remoteTurn("turn-b", reqB, "working"),
    remoteTurn("turn-c", reqC, "working"),
  );
  expect(bubble()).not.toHaveAttribute("aria-haspopup");
  expect(stop()).toBeVisible();
});

it("keeps the chooser in the channel when the agent also works in a thread", () => {
  const f = fixture();
  const { session } = stoppableSession(f);
  // Its channel work cannot be stopped here; only the thread request can.
  const { stoppable: _stoppable, ...channelWork } = {
    ...localWork(agent, "first"),
    threadRootId: "first",
  };
  f.update([], {
    local: [channelWork, { ...localWork(agent, "second"), thread: true }],
  });
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      inFlow
      openActivity={() => true}
      canOpenActivity={() => true}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: /^Stop Agent/ })).toBeNull();
});
it("keeps the chooser in the channel when a remote agent types in the channel and a thread", () => {
  const f = fixture();
  const roster = { agents: [{ pubkey: agent, place: "elsewhere" }] };
  const elsewhere = {
    subscribe: () => () => {},
    snapshot: () => roster,
    interruptible: () => true,
    interrupt: vi.fn(async () => true),
  } as unknown as Agents;
  f.update([{ pubkey: agent, channelId: "channel" }, entry(agent, root)]);
  render(
    <AgentsContext.Provider value={elsewhere}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        inFlow
        openActivity={() => true}
        canOpenActivity={() => true}
      />
    </AgentsContext.Provider>,
  );
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveAttribute("aria-haspopup");
  expect(screen.queryByRole("button", { name: /^Stop Agent/ })).toBeNull();
});
it("keeps the chooser in the channel when the only stoppable request is in a reply thread", () => {
  const f = fixture();
  const { session } = stoppableSession(f);
  const replied = {
    rows: [{ id: root, content: "First task", replyCount: 2 }],
  };
  const channels = { ...f.session.channels, window: () => replied };
  // Channel typing keeps the cue; the request's root already has replies.
  f.update([{ pubkey: agent, channelId: "channel" }], {
    local: [localWork(agent, "request")],
  });
  render(
    <TypingIndicator
      session={{ ...session, channels } as unknown as typeof session}
      channelId="channel"
      inFlow
      openActivity={() => true}
      canOpenActivity={() => true}
    />,
  );
  expect(screen.queryByRole("button", { name: /^Stop Agent/ })).toBeNull();
});

it("stops the exact controllable request from the general popover and permits retry after failure", async () => {
  const f = fixture();
  const user = userEvent.setup();
  let rejectStop!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => {
    rejectStop = reject;
  });
  const interrupt = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValue(undefined);
  const session = {
    ...f.session,
    agentActivity: { ...f.session.agentActivity, interrupt },
  };
  f.update([], {
    local: [
      {
        scope: "test",
        agent,
        channelId: "channel",
        threadRootId: root,
        messageId: "request-to-stop",
        startedAt: 1,
        state: "working",
        stoppable: true,
      },
      {
        scope: "test",
        agent: other,
        channelId: "channel",
        threadRootId: secondRoot,
        messageId: "other-request",
        startedAt: 1,
        state: "working",
        stoppable: true,
      },
    ],
  });
  render(
    <TypingIndicator
      session={session}
      channelId="channel"
      threadRootId={root}
    />,
  );
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  );
  const stop = screen.getByRole("button", { name: "Stop Agent" });
  expect(screen.queryByRole("button", { name: "Stop Other" })).toBeNull();
  try {
    await user.click(stop);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      agent,
      "channel",
      "request-to-stop",
    );
    expect(stop).toHaveAttribute("aria-disabled", "true");
  } finally {
    await act(async () => {
      rejectStop(new Error("Try again"));
    });
  }
  await user.click(stop);
  expect(interrupt).toHaveBeenCalledTimes(2);
  f.update([entry()], { local: [] });
  expect(screen.queryByRole("button", { name: "Stop Agent" })).toBeNull();
});

it("stops hosted work in its known conversation and keeps Stop pending until the work ends", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const hosted = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    interruptible: () => true,
    interrupt,
  } as unknown as Agents;
  f.update([], {
    turns: [
      {
        agent,
        channelId: "channel",
        turnId: "turn",
        state: "working",
        timestamp: 100,
      },
    ],
    records: [
      {
        id: "record",
        agent,
        channelIds: ["channel"],
        createdAt: 1,
        receivedAt: 100,
        kind: "turn_started",
        plaintext: JSON.stringify({
          kind: "turn_started",
          channelId: "channel",
          turnId: "turn",
          seq: 0,
          timestamp: "2026-10-29T12:00:00Z",
          payload: { threadRootEventId: root },
        }),
      },
    ],
  });
  const open = vi.fn(() => true);
  render(
    <AgentsContext.Provider value={hosted}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        openActivity={open}
        canOpenActivity={() => true}
      />
    </AgentsContext.Provider>,
  );
  // One hosted request: its Stop is on the bubble, named for its thread.
  const stop = screen.getByRole("button", {
    name: "Stop Agent in Thread · First task",
  });
  await user.click(stop);
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    {
      channelId: "channel",
      threadRootId: root,
    },
    expect.anything(),
  );
  expect(stop).toHaveAttribute("aria-disabled", "true");
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent stopping" }),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith(
    profileActivityViewTarget(agent),
    { rootId: root },
  );
  f.update([entry()], { turns: [], records: [] });
  expect(
    screen.queryByRole("button", { name: "Stop Agent in Thread · First task" }),
  ).toBeNull();
});

it("identifies each hosted thread and stops only the selected work", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const hosted = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    interruptible: () => true,
    interrupt,
  } as unknown as Agents;
  const tasks = [
    { root, title: "First task", file: "first.txt" },
    { root: secondRoot, title: "Second task", file: "second.txt" },
  ];
  f.update([], {
    turns: tasks.map((task) => ({
      agent,
      channelId: "channel",
      turnId: task.root,
      state: "working",
      timestamp: 100,
    })),
    records: tasks.flatMap((task) =>
      [
        { kind: "turn_started", payload: { threadRootEventId: task.root } },
        {
          kind: "acp_read",
          payload: {
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: task.file,
                title: "Read file",
                kind: "read",
                status: "in_progress",
                locations: [{ path: task.file }],
              },
            },
          },
        },
      ].map((event, index) => ({
        id: task.root + index,
        agent,
        channelIds: ["channel"],
        createdAt: 1,
        receivedAt: 100,
        kind: event.kind,
        plaintext: JSON.stringify({
          ...event,
          channelId: "channel",
          turnId: task.root,
          seq: index,
          timestamp: "2026-10-29T12:00:00Z",
        }),
      })),
    ),
  });
  render(
    <AgentsContext.Provider value={hosted}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        openActivity={() => true}
      />
    </AgentsContext.Provider>,
  );
  await user.click(screen.getByRole("button", { name: "Running 2 tools" }));
  const rows = screen.getAllByRole("button", { name: "Open thread for Agent" });
  for (const [index, task] of tasks.entries()) {
    expect(rows[index]).toHaveTextContent("Thread · " + task.title);
    expect(rows[index]).toHaveTextContent("Reading " + task.file);
    expect(rows[index]).not.toHaveTextContent(
      index === 0 ? "Second task" : "First task",
    );
    await user.click(
      screen.getByRole("button", {
        name: "Stop Agent in Thread · " + task.title,
      }),
    );
    expect(interrupt).toHaveBeenNthCalledWith(
      index + 1,
      agent,
      {
        channelId: "channel",
        threadRootId: task.root,
      },
      expect.anything(),
    );
  }
});

it("stops an agent typing in a thread when it can be stopped from here, without its telemetry", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  let interruptible = false;
  const roster = { agents: [{ pubkey: agent, place: "elsewhere" }] };
  const elsewhere = {
    subscribe: () => () => {},
    snapshot: () => roster,
    interruptible: () => interruptible,
    interrupt,
  } as unknown as Agents;
  f.update([entry(agent, root)]);
  const view = (
    <AgentsContext.Provider value={elsewhere}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        threadRootId={root}
      />
    </AgentsContext.Provider>
  );
  const { rerender } = render(view);
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  );
  // Typing alone is no proof the viewer may stop it.
  expect(screen.queryByRole("button", { name: /^Stop Agent/ })).toBeNull();
  interruptible = true;
  rerender(view);
  f.update([entry(agent, root)]);
  await user.click(screen.getByRole("button", { name: /^Stop Agent/ }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    { channelId: "channel", threadRootId: root },
    expect.anything(),
  );
});

it("stops an agent typing at the channel's top level, naming no thread, without its telemetry", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const roster = { agents: [{ pubkey: agent, place: "elsewhere" }] };
  const elsewhere = {
    subscribe: () => () => {},
    snapshot: () => roster,
    interruptible: () => true,
    interrupt,
  } as unknown as Agents;
  f.update([{ pubkey: agent, channelId: "channel" }]);
  render(
    <AgentsContext.Provider value={elsewhere}>
      <TypingIndicator session={f.session} channelId="channel" />
    </AgentsContext.Provider>,
  );
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  );
  await user.click(screen.getByRole("button", { name: /^Stop Agent/ }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    { channelId: "channel", threadRootId: null },
    expect.anything(),
  );
});

it("stops a turn confirmed at the channel's top level, and offers nothing for one of unknown scope", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const remote = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    // Stop at a top level asks for it by the channel: here "channel".
    interruptible: (_: string, __: unknown, channelLevel?: string) =>
      channelLevel === "channel",
    interrupt,
  } as unknown as Agents;
  const turn = (turnId: string, context?: string) => ({
    turn: {
      agent,
      channelId: "channel",
      turnId,
      state: "working" as const,
      timestamp: 100,
    },
    records: [
      ["turn_started", {}],
      ...(context
        ? [
            [
              "acp_write",
              {
                jsonrpc: "2.0",
                id: 1,
                method: "session/prompt",
                params: {
                  sessionId: turnId,
                  prompt: [
                    {
                      type: "text",
                      text: `<context>\n${context}\n</context>\n\nStop?`,
                    },
                  ],
                },
              },
            ] as const,
          ]
        : []),
    ].map(([kind, payload], seq) => ({
      id: `${turnId}${seq}`,
      agent,
      channelIds: ["channel"],
      createdAt: 1,
      receivedAt: 100,
      kind: kind as string,
      plaintext: JSON.stringify({
        kind,
        channelId: "channel",
        turnId,
        seq,
        timestamp: "2026-10-29T12:00:00Z",
        payload,
      }),
    })),
  });
  const update = (...turns: ReturnType<typeof turn>[]) =>
    f.update([], {
      turns: turns.map((entry) => entry.turn),
      records: turns.flatMap((entry) => entry.records),
    });
  update(turn("unknown"));
  render(
    <AgentsContext.Provider value={remote}>
      <TypingIndicator session={f.session} channelId="channel" />
    </AgentsContext.Provider>,
  );
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  );
  expect(screen.queryByRole("button", { name: /^Stop Agent/ })).toBeNull();
  act(() => update(turn("unknown"), turn("channel", "Scope: channel")));
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    agent,
    { channelId: "channel", threadRootId: null },
    expect.anything(),
  );
});

/** A hosted turn at the channel's top level, or of the given scope. */
const hostedTurn = (
  turnId: string,
  {
    file,
    pubkey = agent,
    request,
    context = "Scope: channel",
  }: {
    file?: string;
    pubkey?: string;
    request?: string;
    context?: string | null;
  } = {},
) => ({
  turn: {
    agent: pubkey,
    channelId: "channel",
    turnId,
    state: "working" as const,
    timestamp: 100,
    ...(request ? { triggeringEventIds: [request] } : {}),
  },
  records: [
    ["turn_started", {}] as const,
    ...(context
      ? [
          [
            "acp_write",
            {
              jsonrpc: "2.0",
              id: 1,
              method: "session/prompt",
              params: {
                sessionId: turnId,
                prompt: [
                  {
                    type: "text",
                    text: `<context>\n${context}\n</context>\n\nHi`,
                  },
                ],
              },
            },
          ] as const,
        ]
      : []),
    ...(file
      ? [
          [
            "acp_read",
            {
              method: "session/update",
              params: {
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: file,
                  title: "Read file",
                  kind: "read",
                  status: "in_progress",
                  locations: [{ path: file }],
                },
              },
            },
          ] as const,
        ]
      : []),
  ].map(([kind, payload], seq) => ({
    id: `${turnId}${seq}`,
    agent: pubkey,
    channelIds: ["channel"],
    createdAt: 1,
    receivedAt: 100 + seq,
    kind: kind as string,
    plaintext: JSON.stringify({
      kind,
      channelId: "channel",
      turnId,
      seq,
      timestamp: "2026-10-29T12:00:00Z",
      payload,
    }),
  })),
});
const hostedWork = (...turns: ReturnType<typeof hostedTurn>[]) => ({
  turns: turns.map((item) => item.turn),
  records: turns.flatMap((item) => item.records),
});
const noTyping: never[] = [];
function hostedAgents() {
  const interrupt = vi.fn(async () => true);
  return {
    interrupt,
    agents: {
      subscribe: () => () => {},
      snapshot: () => undefined,
      interruptible: () => true,
      interrupt,
    } as unknown as Agents,
  };
}

const handovers = [
  [
    "the same agent's next turn",
    { local: [localWork(agent, "first")] },
    { local: [localWork(agent, "second")] },
  ],
  [
    "a hosted agent's next turn",
    hostedWork(hostedTurn("turn-a")),
    hostedWork(hostedTurn("turn-b")),
  ],
  [
    "another agent's turn",
    { local: [localWork(agent, "first")] },
    { local: [localWork(other, "second")] },
  ],
] as const;
it.each(
  handovers.flatMap(([next, before, after]) =>
    (["mouse", "keyboard"] as const).map(
      (input) => [input, next, before, after] as const,
    ),
  ),
)(
  "never stops, by %s, %s when it takes the bubble over from the one Stop was aimed at",
  async (input, _next, before, after) => {
    const f = fixture();
    const user = userEvent.setup();
    const { interrupt, session } = stoppableSession(f);
    const hosted = hostedAgents();
    const open = vi.fn(() => true);
    f.update(noTyping, before);
    render(
      <AgentsContext.Provider value={hosted.agents}>
        <TypingIndicator
          session={session}
          channelId="channel"
          openActivity={open}
          canOpenActivity={() => true}
        />
      </AgentsContext.Provider>,
    );
    const stop = () => screen.getByRole("button", { name: /^Stop / });
    if (input === "mouse")
      await user.pointer({ keys: "[MouseLeft>]", target: stop() });
    else act(() => stop().focus());
    f.update(noTyping, after);
    if (input === "mouse")
      await user.pointer({ keys: "[/MouseLeft]", target: stop() });
    else {
      expect(
        screen.getByRole("button", { name: /^Activity: .* working$/ }),
      ).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(open).toHaveBeenCalledOnce();
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(hosted.interrupt).not.toHaveBeenCalled();
    // Stop still ends the turn it now shows.
    await user.click(stop());
    expect(
      interrupt.mock.calls.length + hosted.interrupt.mock.calls.length,
    ).toBe(1);
  },
);

it("does not carry Stopping… over to a hosted agent's next turn", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const { agents, interrupt } = hostedAgents();
  f.update(noTyping, hostedWork(hostedTurn("turn-a")));
  render(
    <AgentsContext.Provider value={agents}>
      <TypingIndicator
        session={f.session}
        channelId="channel"
        openActivity={() => true}
        canOpenActivity={() => true}
      />
    </AgentsContext.Provider>,
  );
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(
    screen.getByRole("button", { name: "Activity: Agent stopping" }),
  ).toBeVisible();
  f.update(noTyping, hostedWork(hostedTurn("turn-b")));
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Stop Agent" }));
  expect(interrupt).toHaveBeenCalledTimes(2);
});

it("shows the step of the turn its Stop ends, never one already shown under a message", () => {
  const f = fixture();
  const { agents } = hostedAgents();
  function Presented() {
    useActivityTypingReplacement(
      {
        session: f.session,
        channelId: "channel",
        threadRootId: undefined,
        pubkey: agent,
        requestId: "shown",
        presence: true,
      },
      true,
    );
    return null;
  }
  const shown = hostedTurn("turn-a", { file: "shown.ts", request: "shown" });
  const next = (file?: string) =>
    hostedTurn("turn-b", { ...(file ? { file } : {}), request: "next" });
  f.update(noTyping, hostedWork(shown, next()));
  render(
    <AgentsContext.Provider value={agents}>
      <ActivityIndicatorPresentation>
        <Presented />
        <TypingIndicator
          session={f.session}
          channelId="channel"
          inFlow
          openActivity={() => true}
          canOpenActivity={() => true}
        />
      </ActivityIndicatorPresentation>
    </AgentsContext.Provider>,
  );
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveTextContent("Thinking");
  expect(screen.getByRole("button", { name: "Stop Agent" })).toBeVisible();
  // Both now run a tool: the bubble names its own turn's, in full on hover.
  f.update(noTyping, hostedWork(shown, next("next.ts")));
  expect(
    screen.getByRole("button", { name: "Reading next.ts" }),
  ).toHaveAttribute("title", "Reading next.ts");
  // The shown turn is the only stoppable one: its Stop is not this bubble's.
  f.update(
    noTyping,
    hostedWork(shown, hostedTurn("turn-b", { request: "next", context: null })),
  );
  expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
});

/** The session's own evidence, fed frame by frame, so old records drop. */
function liveActivity(f: ReturnType<typeof fixture>) {
  let generation = 0;
  let serial = 0;
  const activity = createAgentActivity(
    true,
    (value) => {
      generation = value ?? generation;
    },
    () => true,
  );
  activity.queries.activate();
  activity.state({
    status: "connected",
    routes: [{ id: "observer", status: "live", replay: "unknown" }],
  });
  const send = (
    pubkey: string,
    turnId: string,
    kind: string,
    payload: object = {},
    channelId = "channel",
  ) =>
    activity.receive(
      {
        id: (++serial).toString(16).padStart(64, "0"),
        agent: pubkey,
        createdAt: Math.floor(Date.now() / 1000),
        plaintext: JSON.stringify({
          kind,
          turnId,
          channelId,
          seq: serial,
          timestamp: new Date().toISOString(),
          payload,
        }),
      },
      generation,
    );
  return {
    activity,
    session: { ...f.session, agentActivity: activity.queries },
    send,
    prompt: (turnId: string, context: string) =>
      send(agent, turnId, "acp_write", {
        method: "session/prompt",
        params: {
          prompt: [
            { type: "text", text: `<context>\n${context}\n</context>\n\nHi` },
          ],
        },
      }),
    read: (turnId: string, file: string) =>
      send(agent, turnId, "acp_read", {
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: file,
            title: "Read file",
            kind: "read",
            status: "in_progress",
            locations: [{ path: file }],
          },
        },
      }),
    /** Other agents' records, here and elsewhere, among this turn's own. */
    flood(turnId: string) {
      for (let i = 0; i < ACTIVITY_RECORD_LIMIT + 10; i++)
        if (i % 3 === 0) send(agent, turnId, "turn_liveness");
        else
          send(
            i % 3 === 1 ? other : "f".repeat(64),
            `busy-${i % 3}`,
            "turn_liveness",
            {},
            i % 3 === 1 ? "channel" : "elsewhere",
          );
    },
  };
}

it.each(["dm", "channel"])(
  "keeps the step and Stop of a top-level %s turn once its prompt's record is dropped",
  async (scope) => {
    const f = fixture();
    const user = userEvent.setup();
    const { agents, interrupt } = hostedAgents();
    const live = liveActivity(f);
    const request = "1".repeat(64);
    live.send(agent, "turn", "turn_started", {
      triggeringEventIds: [request],
    });
    live.prompt("turn", `Scope: ${scope}`);
    live.flood("turn");
    live.read("turn", "late.ts");
    render(
      <AgentsContext.Provider value={agents}>
        <TypingIndicator
          session={live.session}
          channelId="channel"
          audience="agents"
          inFlow
          openActivity={() => true}
          canOpenActivity={() => true}
        />
      </AgentsContext.Provider>,
    );
    const snapshot = live.activity.queries.snapshot("channel");
    expect(snapshot.records.some((record) => record.kind === "acp_write")).toBe(
      false,
    );
    act(() => live.send(other, "busy-1", "turn_completed"));
    expect(
      screen.getByRole("button", { name: "Reading late.ts" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Stop Agent" }));
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      agent,
      { channelId: "channel", threadRootId: null },
      expect.anything(),
    );
    // The row under the request stops the same place.
    const [work] = requestWork(snapshot, "channel", request).filter(
      (entry) => entry.agent === agent,
    );
    expect(
      work && requestStopRoot(work, snapshot.records, "channel", request),
    ).toBeNull();
    act(() => live.send(agent, "turn", "turn_completed"));
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
    // Only a running turn remembers its place.
    expect(
      live.activity.queries
        .snapshot("channel")
        .turns.find((turn) => turn.turnId === "turn"),
    ).not.toHaveProperty("topLevel");
    live.activity.dispose();
  },
);

it.each(["dm", "channel"])(
  "keeps a %s turn's long step until it ends, once its own record is dropped",
  (scope) => {
    const f = fixture();
    const live = liveActivity(f);
    live.send(agent, "turn", "turn_started");
    live.prompt("turn", `Scope: ${scope}`);
    live.read("turn", "long.ts");
    live.flood("turn");
    render(
      <TypingIndicator
        session={live.session}
        channelId="channel"
        audience="agents"
        inFlow
        openActivity={() => true}
        canOpenActivity={() => true}
      />,
    );
    act(() => live.send(other, "busy-1", "turn_completed"));
    expect(
      live.activity.queries
        .snapshot("channel")
        .records.some((record) => record.kind === "acp_read"),
    ).toBe(false);
    expect(screen.getByText("Reading long.ts")).toBeVisible();
    act(() =>
      live.send(agent, "turn", "acp_read", {
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "long.ts",
            status: "completed",
          },
        },
      }),
    );
    expect(screen.queryByText("Reading long.ts")).toBeNull();
    expect(screen.getByText("Thinking")).toBeVisible();
    live.activity.dispose();
  },
);

it("keeps a thread's step and Stop in the thread, and an unknown turn's nowhere, once their records are dropped", () => {
  const f = fixture();
  const { agents } = hostedAgents();
  const live = liveActivity(f);
  const view = (threadRootId?: string) => (
    <AgentsContext.Provider value={agents}>
      <TypingIndicator
        key={threadRootId}
        session={live.session}
        channelId="channel"
        threadRootId={threadRootId}
        inFlow
        openActivity={() => true}
        canOpenActivity={() => true}
      />
    </AgentsContext.Provider>
  );
  live.send(agent, "turn", "turn_started");
  live.prompt("turn", `Scope: thread\nThread root: ${root}`);
  live.flood("turn");
  live.read("turn", "thread.ts");
  live.send(other, "busy-1", "turn_completed");
  const { rerender } = render(view());
  expect(screen.queryByRole("button")).toBeNull();
  rerender(view(root));
  expect(
    screen.getByRole("button", { name: "Reading thread.ts" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Stop Agent" })).toBeVisible();
  act(() => {
    live.send(agent, "turn", "turn_completed");
    live.send(agent, "unknown", "turn_started");
    live.read("unknown", "unknown.ts");
  });
  rerender(view());
  expect(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  ).toHaveTextContent("Thinking");
  expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
  live.activity.dispose();
});
