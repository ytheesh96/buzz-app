// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsContext } from "../agents/react";
import type { Agents } from "../agents/service";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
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
  render(
    <AgentsContext.Provider value={hosted}>
      <TypingIndicator session={f.session} channelId="channel" />
    </AgentsContext.Provider>,
  );
  await user.click(
    screen.getByRole("button", { name: "Activity: Agent working" }),
  );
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

it("stops a turn confirmed at the channel's top level, and offers nothing for one of unknown scope", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const interrupt = vi.fn(async () => true);
  const remote = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    // Only a stop frame reaches a top level, as of a DM: here "channel".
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
