import { watchPulls } from "../../bundled/github/watcher";
import type { PullStates } from "../../bundled/github/pull-states";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import type { BuzzClient } from "../../buzz-mcp/client";
import { appClient } from "../../buzz-mcp/app-client";
import { callAttentionTool } from "../../buzz-mcp/attention";
import { callTool } from "../../buzz-mcp/tools";
import type { LocalWork, WorkOutcome } from "./local-activity";
import type { Context } from "@deepseek-ai/cordis";
import { expect, it, onTestFinished, vi } from "vitest";
import { eventDto, type RelayEvent } from "../relay/events";
import { keypair, message } from "../relay/testing";
import type { Agent, AgentHandle, Delivery } from "./service";
import { readInterrupted } from "./interrupted";
import { bot, channel, event, other, sibling, viewer } from "./service-testing";
import { type Config, echo, setup } from "./service-setup";
import {
  runnerGate,
  settle,
  nowSeconds,
  handleOf,
  refusedChannels,
  watchChannelMetadata,
} from "./service.test-helpers";
import { proven } from "./service.test-mocks";

vi.mock("../relay/events", async (original) => {
  const actual = await original<typeof import("../relay/events")>();
  const { proven } = await import("./service.test-mocks");
  return {
    ...actual,
    hasEventProof: (event: Parameters<typeof actual.hasEventProof>[0]) =>
      proven.has(event) || actual.hasEventProof(event),
  };
});
vi.mock("../solo/default-agent", async (original) => ({
  ...(await original<typeof import("../solo/default-agent")>()),
  clearDeletedDefaultAgent: vi.fn(async () => false),
  forgetDefaultAgent: vi.fn(),
}));
vi.mock("./community-config", async (original) => {
  const actual = await original<typeof import("./community-config")>();
  const { coordinators } = await import("./service.test-mocks");
  return {
    ...actual,
    communityConfig: (
      ...args: Parameters<typeof actual.communityConfig>
    ): ReturnType<typeof actual.communityConfig> =>
      coordinators.make
        ? Promise.resolve(
            coordinators.make(
              args[0].community,
              args[0].store,
              args[0].changed,
            ) as never,
          )
        : actual.communityConfig(...args),
  };
});
// Cleanup's channel step has its own coverage (relay-removal); here only its
// place in the order matters.
vi.mock("./relay-removal", async (actual) => {
  const { leaveChannels, records } = await import("./service.test-mocks");
  return {
    // The real archive step, over the fake community's archives.
    archiveAgent: (await actual<typeof import("./relay-removal")>())
      .archiveAgent,
    removeAgentFromChannels: leaveChannels,
    publishAgentRecord: records.publish,
    deleteAgentRecord: records.remove,
    removeRelayAgent: records.removeAgent,
  };
});
vi.mock("./agent-share", async () => {
  const { records } = await import("./service.test-mocks");
  return { unshare: records.unshare };
});

it("projects accepted queued work and keeps working past handover until the plugin's actual result", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Echo" });
  let releaseHandover!: () => void;
  let finish!: (outcome: WorkOutcome) => void;
  const done = new Promise<WorkOutcome>((resolve) => {
    finish = resolve;
  });
  f.run.mockImplementationOnce((delivery) => {
    delivery.workingUntil?.(done);
    return new Promise<void>((resolve) => {
      releaseHandover = resolve;
    });
  });
  const first = event("1", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  const second = event("2", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  f.emit({ events: [first, second], channelId: channel });
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work().map((row) => row.state)).toEqual([
        "working",
        "waiting",
      ]),
    );
    expect(f.activity.reader.work()[0]).toMatchObject({
      agent: bot,
      messageId: first.id,
      threadRootId: first.id,
      channelId: channel,
    });
    releaseHandover();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(f.activity.reader.work().map((row) => row.state)).toEqual([
        "working",
        "done",
      ]),
    );
    finish({ ok: false, error: "Provider unavailable" });
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: "Provider unavailable",
      }),
    );
  } finally {
    releaseHandover?.();
    finish({ ok: true });
    await f.ctx.fiber.dispose();
  }
});

it("shows a request whose run failed before handing anything over as failed, with why", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Echo" });
  f.run.mockRejectedValueOnce(new Error("Couldn't read your Solo chats"));
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: "Couldn't read your Solo chats",
      }),
    );
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("keeps signed task requests retryable without starting an incompatible adapter", async () => {
  const owner = keypair();
  const f = await setup({
    resumes: true,
    identities: [{ ...echo, owner: owner.pubkey }],
  });
  const snapshot = f.communities.snapshot.bind(f.communities);
  vi.spyOn(f.communities, "snapshot").mockImplementation(() => ({
    ...snapshot(),
    viewer: owner.pubkey,
  }));
  f.signIn(owner.pubkey);
  f.confirm(channel, [owner.pubkey, bot]);
  await vi.waitFor(() =>
    expect(f.service.snapshot().running.map((agent) => agent.pubkey)).toContain(
      bot,
    ),
  );
  const root = message(owner, channel, "Discussion", nowSeconds());
  const request = eventDto(
    message(owner, channel, "Take this task", root.created_at + 1, [
      ["e", root.id, "", "reply"],
      ["p", bot],
      ["buzz:invocation-intent", "1", bot],
    ]),
  );
  try {
    f.emit({ events: [request], channelId: channel });
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        messageId: request.id,
        state: "error",
        retryable: true,
        error: expect.stringContaining("Invocation routing is unavailable"),
      }),
    );
    expect(f.run).not.toHaveBeenCalled();
    const failed = f.activity.reader.work()[0];
    if (!failed) throw new Error("Missing task failure");
    f.activity.reader.retry?.(failed);
    expect(f.activity.reader.work()[0]).toMatchObject({
      messageId: request.id,
      state: "waiting",
    });
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        messageId: request.id,
        state: "error",
        retryable: true,
      }),
    );
    expect(f.run).not.toHaveBeenCalled();

    const ordinary = eventDto(
      message(owner, channel, "Ordinary mention", root.created_at + 2, [
        ["e", root.id, "", "reply"],
        ["p", bot],
      ]),
    );
    f.emit({ events: [ordinary], channelId: channel });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
      type: "mention",
      event: { id: ordinary.id },
    });
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("attributes accepted work to the exact invocation across sibling tasks, follow-ups and wakes", async () => {
  const owner = keypair();
  const f = await setup({
    identities: [{ ...echo, owner: owner.pubkey }],
    invocationRouting: true,
    supportsGuardedWake: true,
  });
  const root = message(owner, channel, "Discussion", nowSeconds()).id;
  const hold = runnerGate();
  const firstHandle = runnerGate<AgentHandle>();
  const ancestry = (parent: string) => [
    ["e", root, "", "root"],
    ["e", parent, "", "reply"],
  ];
  const request = (text: string, parent: string, startTask = false) =>
    eventDto(
      message(owner, channel, text, nowSeconds(), [
        ...ancestry(parent),
        ["p", bot],
        ...(startTask ? [["buzz:invocation-intent", "1", bot]] : []),
      ]),
    );
  const first = request("First task", root, true);
  const sibling = request("Sibling task", root, true);
  const followUp = request("Follow-up", first.id);
  const taskReply = eventDto(
    message(owner, channel, "Task message", nowSeconds(), ancestry(first.id)),
  );
  const nestedReply = eventDto(
    message(
      owner,
      channel,
      "Nested task message",
      nowSeconds(),
      ancestry(taskReply.id),
    ),
  );
  const siblingReply = eventDto(
    message(
      owner,
      channel,
      "Sibling message",
      nowSeconds(),
      ancestry(sibling.id),
    ),
  );
  f.native.query.mockImplementation(async (_agent, filters) =>
    [taskReply, nestedReply, siblingReply, sibling].filter((event) =>
      filters.some(
        (filter) =>
          "ids" in filter &&
          Array.isArray(filter.ids) &&
          filter.ids.includes(event.id),
      ),
    ),
  );
  const send = (event: RelayEvent) =>
    f.emit({ channelId: channel, events: [event] });
  const work = (event: RelayEvent) =>
    f.activity.reader.work().find((row) => row.messageId === event.id);
  const visible = (row: LocalWork | undefined) =>
    row?.evidence?.messages.map(({ text }) => text);
  try {
    const snapshot = f.communities.snapshot.bind(f.communities);
    vi.spyOn(f.communities, "snapshot").mockImplementation(() => ({
      ...snapshot(),
      viewer: owner.pubkey,
    }));
    f.signIn(owner.pubkey);
    f.confirm(channel, [owner.pubkey, bot]);
    await f.ctx
      .extend({ pluginOwner: { id: "tasks", revision: "one" } })
      .plugin((plugin) =>
        plugin.agents.registerSessionRouter({
          id: "tasks",
          ready: async () => {},
          matches: ({ source }) => source.channelId === channel,
          invocationIntent: () => true,
          route: async ({ invocationId, savedRoute }) =>
            savedRoute ??
            (invocationId === first.id || invocationId === sibling.id
              ? { root, parent: invocationId }
              : invocationId === followUp.id
                ? { root, parent: first.id }
                : undefined),
          prepare: async () => undefined,
        }),
      )
      .await();
    f.run.mockImplementation(async (delivery) => {
      const { trigger, agent, acknowledged, routeConversation } = delivery;
      if (trigger.type !== "mention" && trigger.type !== "plugin") return;
      const sourceRoot = trigger.type === "mention" ? root : trigger.root;
      if (!sourceRoot) throw new Error("Expected a rooted wake");
      const source = { channelId: channel, root: sourceRoot };
      const route = await routeConversation?.({ source, conversation: source });
      if (!delivery.current()) return;
      delivery.accepted?.();
      acknowledged?.();
      if (trigger.type === "mention" && trigger.event.id === first.id) {
        firstHandle.resolve(agent);
        delivery.workingUntil(hold.promise);
        const client = appClient(agent, {
          read: vi.fn(),
          memories: async () => ({ entries: [], partial: false }),
        });
        const context = { channel, root: first.id, sourceRoot: root };
        await callTool(client, context, "reply_in_subthread", {
          parent: nestedReply.id,
          text: "Reply under a task descendant",
          audience: "everyone",
        });
        await callTool(client, context, "reply_in_subthread", {
          parent: siblingReply.id,
          text: "Reply under a sibling task",
          audience: "everyone",
        });
      }
      await agent.publish({
        kind: 9,
        content: "Task reply",
        tags: [["h", channel], ...ancestry(route?.parent ?? root)],
      });
    });
    await vi.waitFor(() =>
      expect(
        f.service.snapshot().running.map((agent) => agent.pubkey),
      ).toContain(bot),
    );
    send(first);
    await vi.waitFor(() =>
      expect(work(first)).toMatchObject({
        state: "working",
        threadRootId: first.id,
        sourceRootId: first.id,
        evidence: { lifecycle: { phase: "wake" } },
      }),
    );
    hold.resolve();
    await vi.waitFor(() => expect(work(first)?.state).toBe("done"));
    expect(visible(work(first))).toEqual([
      "First task",
      "Reply under a task descendant",
      "Task reply",
    ]);

    send(sibling);
    await vi.waitFor(() =>
      expect(work(sibling)).toMatchObject({
        state: "done",
        sourceRootId: sibling.id,
      }),
    );
    expect(visible(work(sibling))).toEqual(["Sibling task", "Task reply"]);

    const beforeLate = work(first)?.evidence;
    if (!beforeLate) throw new Error("Expected captured handoff evidence");
    const lateClient = appClient(await firstHandle.promise, {
      read: vi.fn(),
      memories: async () => ({ entries: [], partial: false }),
    });
    await callTool(
      lateClient,
      { channel, root: first.id, sourceRoot: root },
      "reply_in_subthread",
      {
        parent: nestedReply.id,
        text: "Late background result",
        audience: "everyone",
      },
    );
    expect(work(first)).toMatchObject({
      state: "done",
      evidence: {
        lifecycle: { id: beforeLate.lifecycle.id, phase: "handoff" },
        messages: [
          ...beforeLate.messages,
          expect.objectContaining({
            text: "Late background result",
            delivery: "published",
          }),
        ],
      },
    });
    expect(work(first)?.evidence?.lifecycle.revision).toBeGreaterThan(
      beforeLate.lifecycle.revision,
    );
    expect(visible(work(sibling))).toEqual(["Sibling task", "Task reply"]);

    send(followUp);
    await vi.waitFor(() =>
      expect(work(followUp)).toMatchObject({
        state: "done",
        sourceRootId: first.id,
      }),
    );
    expect(visible(work(followUp))).toEqual([
      "First task",
      "Reply under a task descendant",
      "Task reply",
      "Late background result",
      "Follow-up",
      "Task reply",
    ]);

    await expect(
      f.plugin.agents.wake(
        bot,
        { channel, root: first.id, text: "Guarded wake" },
        { current: () => true },
      ),
    ).resolves.toEqual({ status: "delivered" });
    const wake = () =>
      f.activity.reader
        .work()
        .find((row) => row.requestText === "Guarded wake");
    await vi.waitFor(() =>
      expect(wake()).toMatchObject({ state: "done", sourceRootId: first.id }),
    );
    expect(visible(wake())?.slice(-2)).toEqual(["Guarded wake", "Task reply"]);
  } finally {
    hold.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  "before reading startup context",
  "after reading startup context",
  "after returning unsent startup context",
  "after retaking returned startup context",
] as const)("retries the same mention after a failure %s", async (failure) => {
  const f = await setup({ resumes: true });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const asked = event("1", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  proven.add(asked);
  f.plugin.agents.registerMentionContext?.({
    id: "opening",
    note: () => "Context for the first attempt.",
  });
  let finish!: () => void;
  let firstNotes: readonly string[] | undefined;
  let retakenNotes: readonly string[] | undefined;
  let retryNotes: readonly string[] | undefined;
  f.run.mockImplementationOnce(async ({ agent }) => {
    if (failure !== "before reading startup context")
      firstNotes = agent.notes?.(channel);
    if (
      firstNotes &&
      (failure === "after returning unsent startup context" ||
        failure === "after retaking returned startup context")
    )
      agent.restoreNotes?.(channel, firstNotes);
    if (failure === "after retaking returned startup context")
      retakenNotes = agent.notes?.(channel);
    throw new Error("Provider unavailable");
  });
  f.run.mockImplementationOnce(
    async ({ agent, routeConversation, workingUntil }) => {
      const source = { channelId: channel, root: asked.id };
      await routeConversation?.({ source, conversation: source });
      workingUntil(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      retryNotes = agent.notes?.(channel);
    },
  );
  f.emit({ events: [asked], channelId: channel });
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        retryable: true,
      }),
    );
    expect(readInterrupted(f.storage)).toEqual({});
    f.activity.reader.retry?.(f.activity.reader.work()[0] as LocalWork);
    expect(f.activity.reader.work()).toEqual([
      expect.objectContaining({ messageId: asked.id, state: "waiting" }),
    ]);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    expect(f.run.mock.calls[1]?.[0]).toMatchObject({
      trigger: { type: "mention", event: asked },
      channelId: channel,
    });
    expect(f.run.mock.calls[1]?.[0].trigger).not.toHaveProperty("resumed");
    await vi.waitFor(() =>
      expect(retryNotes).toEqual(
        failure === "before reading startup context" ||
          failure === "after returning unsent startup context"
          ? ["Context for the first attempt."]
          : [],
      ),
    );
    expect(firstNotes).toEqual(
      failure === "before reading startup context"
        ? undefined
        : ["Context for the first attempt."],
    );
    if (failure === "after retaking returned startup context")
      expect(retakenNotes).toEqual(["Context for the first attempt."]);
    expect(f.activity.reader.work()[0]?.state).toBe("working");
    expect(readInterrupted(f.storage)).toEqual({
      [bot]: { [asked.id]: channel },
    });
    // Still seen: heard again, it is not given a third time.
    f.emit({ events: [asked], channelId: channel });
    await settle();
    expect(f.run).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("done"),
    );
    expect(readInterrupted(f.storage)).toEqual({});
  } finally {
    finish?.();
    await f.ctx.fiber.dispose();
  }
});

it("keeps a handed-off request and its original scope through reconnect, without reviving it from old callbacks", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Echo" });
  let finish!: (result: WorkOutcome) => void;
  const done = new Promise<WorkOutcome>((resolve) => {
    finish = resolve;
  });
  f.run.mockImplementationOnce((delivery) => delivery.workingUntil?.(done));
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("working"),
    );
    const scope = f.activity.reader.work()[0]?.scope;
    f.reconnecting();
    f.connect(true);
    expect(f.activity.reader.work()[0]).toMatchObject({
      state: "working",
      scope,
    });
    finish({ ok: true });
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("done"),
    );
    expect(f.run).toHaveBeenCalledTimes(1);
  } finally {
    finish({ ok: true });
    await f.ctx.fiber.dispose();
  }
});

it("does not label still-running work failed when only its handover deadline expires", async () => {
  const f = await setup({ timeoutMs: 100 });
  await f.service.create({ type: "example/echo", name: "Echo" });
  let release!: () => void;
  let expired!: () => void;
  const deadline = new Promise<void>((resolve) => {
    expired = resolve;
  });
  f.run.mockImplementationOnce((delivery) => {
    delivery.signal.addEventListener("abort", expired, { once: true });
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("working"),
    );
    await deadline;
    await settle();
    expect(f.activity.reader.work()[0]?.state).toBe("working");
    release();
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("done"),
    );
  } finally {
    release?.();
    log.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("submits both draft kinds after the run's handover deadline expires", async () => {
  const f = await setup({ timeoutMs: 100 });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await f.service.create({ type: "example/echo", name: "Child" });
  let delivery!: Delivery<Config>;
  const expired = new Promise<void>((resolve) =>
    f.run.mockImplementationOnce((accepted) => {
      delivery = accepted;
      accepted.signal.addEventListener("abort", () => resolve(), {
        once: true,
      });
      return new Promise<void>(() => {});
    }),
  );
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  try {
    await expired;
    await expect(
      delivery.agent.createAgent?.({ type: "example/echo", name: "Kid" }),
    ).resolves.toMatchObject({ requestId: expect.any(String) });
    await expect(
      delivery.agent.updateAgent?.({ agent: sibling, name: "Kid" }),
    ).resolves.toMatchObject({ requestId: expect.any(String) });
    expect(f.service.creationRequests()).toHaveLength(1);
    expect(f.service.updateRequests()).toHaveLength(1);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("refuses drafts through a delivery handle its replaced type kept", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Echo" });
  await f.service.create({ type: "example/echo", name: "Child" });
  f.ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register<{ prompt: string }>({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: { prompt: "" } }),
      adopt: (carry, saved) => ({ prompt: carry.instructions ?? saved.prompt }),
      run: vi.fn(),
    });
  let delivery!: Delivery<Config>;
  const delivered = new Promise<void>((resolve) =>
    f.run.mockImplementationOnce((accepted) => {
      delivery = accepted;
      resolve();
    }),
  );
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  try {
    await delivered;
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("done"),
    );
    await f.service.retype(bot, "other/relay");
    await expect(
      delivery.agent.createAgent?.({ type: "example/echo", name: "Kid" }),
    ).rejects.toThrow();
    await expect(
      delivery.agent.updateAgent?.({ agent: sibling, name: "Kid" }),
    ).rejects.toThrow();
    expect(f.service.creationRequests()).toEqual([]);
    expect(f.service.updateRequests()).toEqual([]);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("clears declined requests and removed agents without late outcomes reviving activity", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Echo" });
  const request = (id: string) => ({
    events: [
      event(id, {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  let finish!: (result: WorkOutcome) => void;
  const done = new Promise<WorkOutcome>((resolve) => {
    finish = resolve;
  });
  try {
    f.native.claim.mockResolvedValue(false);
    f.emit(request("unclaimed"));
    await settle();
    expect(f.activity.reader.work()).toEqual([]);
    expect(f.run).not.toHaveBeenCalled();
    f.native.claim.mockResolvedValue(true);
    f.run.mockImplementationOnce((delivery) => delivery.ignored?.());
    f.emit(request("declined"));
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    await settle();
    expect(f.activity.reader.work()).toEqual([]);
    f.run.mockImplementationOnce((delivery) => delivery.workingUntil(done));
    f.emit(request("active"));
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.state).toBe("working"),
    );
    await f.service.remove(bot);
    finish({ ok: false, error: "Late failure" });
    await settle();
    expect(f.activity.reader.work()).toEqual([]);
  } finally {
    finish({ ok: true });
    await f.ctx.fiber.dispose();
  }
});

it("routes effective edit lookups through the running agent's custody", async () => {
  const { service, native, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(run, emit);
  const head = event("head", { kind: 40003, tags: [["h", channel]] });
  native.effectiveEdit.mockResolvedValueOnce(head);
  expect(await handle.effectiveEdit("target", channel)).toBe(head);
  expect(native.effectiveEdit).toHaveBeenCalledWith(
    expect.objectContaining({ pubkey: bot, relay: expect.any(String) }),
    "target",
    channel,
  );
});

it("lets a run read and write its attention with expected-state tokens", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  expect(attention.enabled()).toBe(true);
  expect(attention.classifier()).toBe("unavailable");
  expect(attention.interests()).toEqual(["default"]);
  const shown = await attention.show("interest/default");
  expect(shown).toMatchObject({
    result: "found",
    object: { id: "default", instructions: "Be brief." },
    expected_state: expect.stringMatching(/^object-v1:[0-9a-f]{64}$/),
  });
  const written = await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: shown.expected_state },
  );
  expect(written.object).toMatchObject({ instructions: "Be briefer." });
  // The owner sees the agent's write, and the old token no longer works.
  expect(service.find(bot)?.attention["interest/default"]?.value).toEqual({
    type: "interest",
    instructions: "Be briefer.",
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Stale." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
});

it("says whether a remove found an object, from the record it applied to", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  const shown = await attention.write(
    "interest/spare",
    { type: "interest", instructions: "Nothing." },
    { expected: "object-v1:absent" },
  );
  const removed = await attention.write("interest/spare", null, {
    expected: shown.expected_state,
  });
  expect(removed).toMatchObject({ result: "not-found", existed: true });
  // A retry with the same token finds nothing there and still succeeds.
  await expect(
    attention.write("interest/spare", null, {
      expected: shown.expected_state,
    }),
  ).resolves.toMatchObject({ result: "not-found", existed: false });
});

it("refuses watch channels delivery cannot receive, without saving add or update", async () => {
  const { service, run, emit, session } = await setup();
  watchChannelMetadata(session);
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  for (const target of refusedChannels) {
    await expect(
      callAttentionTool(attention, "watch_add", {
        id: "unreachable",
        interest: "default",
        expected_state: "object-v1:absent",
        type: "event",
        channels: [channel, target],
        kinds: [9],
        since: "now",
      }),
    ).rejects.toThrow(/cannot receive events.*channel/i);
    expect((await attention.show("watch/unreachable")).object).toBeNull();
  }
  await callAttentionTool(attention, "watch_add", {
    id: "reachable",
    interest: "default",
    expected_state: "object-v1:absent",
    type: "event",
    channels: [channel],
    kinds: [9],
    since: "now",
  });
  const before = await attention.show("watch/reachable");
  await expect(
    callAttentionTool(attention, "watch_update", {
      id: "reachable",
      interest: "default",
      expected_state: before.expected_state,
      channels: [refusedChannels[0]],
      since: "now",
    }),
  ).rejects.toThrow(/cannot receive events.*channel/i);
  expect(await attention.show("watch/reachable")).toEqual(before);
});

it.each(["event", "timer", "source"] as const)(
  "refuses an unreachable %s delivery channel",
  async (type) => {
    const { service, run, emit, session } = await setup();
    watchChannelMetadata(session);
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const { attention } = await handleOf(run, emit);
    await expect(
      callAttentionTool(attention, "watch_add", {
        id: "unreachable",
        interest: "default",
        expected_state: "object-v1:absent",
        type,
        channel: refusedChannels[0],
        ...(type === "event"
          ? { channels: [channel], since: "now" }
          : type === "timer"
            ? { interval_secs: 60, prompt: "Check" }
            : { provider: "attention/command", config: { command: ["true"] } }),
      }),
    ).rejects.toThrow(
      /(?:not a member.*delivery channel|membership of delivery channel.*unconfirmed)/i,
    );
    expect((await attention.show("watch/unreachable")).object).toBeNull();
  },
);

it.each([refusedChannels[0]])(
  "preserves a GitHub watch when a move to %s is refused",
  async (target) => {
    const { service, run, emit, session } = await setup();
    watchChannelMetadata(session);
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const { attention } = await handleOf(run, emit);
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const tools: AddedTool[] = [];
    watchPulls(
      {
        agents: {
          addAttentionSource: () => {},
          addTool: (tool: AddedTool) => tools.push(tool),
        },
        effect: () => {},
      } as unknown as Context,
      {
        read: async () => ({
          state: {
            state: "open",
            head: "1111111111",
            feedback: { viewer: "alice", ids: [], items: [] },
          },
        }),
      } as unknown as PullStates,
      undefined,
    );
    const tool = tools[0];
    if (!tool) throw new Error("Missing GitHub watch tool");
    const client = { key: bot, pubkey: bot, attention } as BuzzClient;
    const url = "https://github.com/block/buzz-app/pull/2311";
    await tool.call(
      client,
      { channel, topLevel: true },
      { url, interest: "default" },
    );
    const watch = attention.watches({ interest: "default", type: "source" })[0];
    if (!watch) throw new Error("Missing GitHub watch");
    const slug = `watch/${watch.id}`;
    const before = await attention.show(slug);
    await attention.write(
      "interest/moved",
      { type: "interest", instructions: "Follow the PR here" },
      { expected: "object-v1:absent" },
    );
    await expect(
      tool.call(
        client,
        { channel: target, topLevel: true },
        { url, interest: "moved" },
      ),
    ).rejects.toThrow(
      /(?:not a member.*delivery channel|membership of delivery channel.*unconfirmed)/i,
    );
    expect(await attention.show(slug)).toEqual(before);
    // Retry after returning to a confirmed destination, using the same watch.
    await tool.call(
      client,
      { channel, topLevel: true },
      { url, interest: "moved" },
    );
    expect((await attention.show(slug)).object).toMatchObject({
      interest_id: "moved",
      channel,
    });
    expect(attention.watches({ type: "source" })).toHaveLength(1);
  },
);

it("resolves an unopened public listening channel before admission and delivers its events", async () => {
  const { service, run, emit, session } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  const target = refusedChannels[2];
  let resolved = false;
  const get = session.channels.get?.bind(session.channels);
  vi.spyOn(session.channels, "get").mockImplementation((id) =>
    id === target
      ? resolved
        ? { id, name: id, visibility: "public", members: [other] }
        : undefined
      : get?.(id),
  );
  const resolve = vi.fn(async (ids: readonly string[]) => {
    expect(ids).toEqual([target]);
    resolved = true;
  });
  Object.assign(session.channels, { resolve });
  await callAttentionTool(attention, "watch_add", {
    id: "unopened",
    interest: "default",
    expected_state: "object-v1:absent",
    type: "event",
    channels: [target],
    kinds: [9],
    since: 1,
  });
  expect(resolve).toHaveBeenCalledWith(
    [target],
    expect.objectContaining({ viewerLookup: false }),
  );
  const called = run.mock.calls.length;
  emit({ events: [event("unopened-event", { tags: [["h", target]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(called + 1));
  expect(run.mock.calls.at(-1)?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/unopened",
  });
  await expect(
    callAttentionTool(attention, "watch_update", {
      id: "unopened",
      interest: "default",
      expected_state: (await attention.show("watch/unopened")).expected_state,
      channel: target,
    }),
  ).rejects.toThrow(
    /(?:not a member.*delivery channel|membership of delivery channel.*unconfirmed)/i,
  );
});

it.each(["private", "empty", "failed"] as const)(
  "preserves a watch when listening metadata resolves %s",
  async (result) => {
    const { service, run, emit, session } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const { attention } = await handleOf(run, emit);
    await callAttentionTool(attention, "watch_add", {
      id: "kept",
      interest: "default",
      expected_state: "object-v1:absent",
      type: "event",
      channels: [channel],
      kinds: [9],
      since: 1,
    });
    const before = await attention.show("watch/kept");
    const target = refusedChannels[2];
    let resolved = false;
    const get = session.channels.get?.bind(session.channels);
    vi.spyOn(session.channels, "get").mockImplementation((id) =>
      id === target && resolved && result === "private"
        ? { id, name: id, visibility: "private", members: [other] }
        : get?.(id),
    );
    const resolve = vi.fn(async () => {
      if (result === "failed") throw new Error("Metadata read failed");
      resolved = true;
    });
    Object.assign(session.channels, { resolve });
    await expect(
      callAttentionTool(attention, "watch_update", {
        id: "kept",
        interest: "default",
        expected_state: before.expected_state,
        channels: [target],
      }),
    ).rejects.toThrow(
      result === "failed"
        ? /Metadata read failed/
        : /cannot receive events.*channel/i,
    );
    expect(resolve).toHaveBeenCalledOnce();
    expect(await attention.show("watch/kept")).toEqual(before);
  },
);

it.each(["cached", "private"] as const)(
  "allows unchanged destinations to be edited, rearmed and disabled after becoming %s",
  async (state) => {
    const { service, run, emit, session } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const { attention } = await handleOf(run, emit);
    for (const type of ["event", "timer"] as const) {
      await callAttentionTool(attention, "watch_add", {
        id: type,
        interest: "default",
        expected_state: "object-v1:absent",
        type,
        channel,
        ...(type === "event"
          ? { channels: [channel], since: "now" }
          : { interval_secs: 600, prompt: "Check" }),
      });
    }
    const list = session.channels.list();
    vi.spyOn(session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel
          ? {
              ...row,
              ...(state === "cached"
                ? { cached: true as const }
                : { members: [], visibility: "private" as const }),
            }
          : row,
      ),
    });
    for (const type of ["event", "timer"] as const) {
      const shown = await attention.show(`watch/${type}`);
      await callAttentionTool(attention, "watch_update", {
        id: type,
        interest: "default",
        expected_state: shown.expected_state,
        ...(type === "timer" ? { prompt: "Updated" } : { name: "Renamed" }),
      });
      const renamed = await attention.show(`watch/${type}`);
      expect(renamed.object).toMatchObject({
        enabled: true,
        ...(type === "timer" ? { prompt: "Updated" } : { name: "Renamed" }),
      });
      if (type === "timer") {
        await callAttentionTool(attention, "watch_rearm", {
          id: type,
          interest: "default",
          expected_state: renamed.expected_state,
        });
      }
      const enabled = await attention.show(`watch/${type}`);
      await callAttentionTool(attention, "watch_disable", {
        id: type,
        interest: "default",
        expected_state: enabled.expected_state,
      });
      const disabled = await attention.show(`watch/${type}`);
      expect(disabled.object).toMatchObject({ enabled: false });
      await expect(
        callAttentionTool(
          attention,
          type === "timer" ? "watch_rearm" : "watch_enable",
          {
            id: type,
            interest: "default",
            expected_state: disabled.expected_state,
          },
        ),
      ).rejects.toThrow(/channel/i);
      expect(await attention.show(`watch/${type}`)).toEqual(disabled);
    }
  },
);

it.each([false, undefined])(
  "admits only added listening channels while existing access is %s",
  async (access) => {
    const { service, run, emit, session } = await setup();
    const added = refusedChannels[0];
    const refused = refusedChannels[1];
    const reads = vi
      .spyOn(
        service as unknown as {
          reads(
            agent: Agent,
            event: Pick<RelayEvent, "tags">,
          ): boolean | undefined;
        },
        "reads",
      )
      .mockReturnValue(true);
    Object.assign(session.channels, { resolve: vi.fn(async () => {}) });
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const { attention } = await handleOf(run, emit);
    for (const id of ["explicit", "all"]) {
      await callAttentionTool(attention, "watch_add", {
        id,
        interest: "default",
        expected_state: "object-v1:absent",
        type: "event",
        channels: id === "all" ? "all" : [channel, added],
        since: "now",
      });
    }
    reads.mockImplementation((_agent, event) =>
      event.tags.some(([name, id]) => name === "h" && id === added)
        ? true
        : access,
    );
    for (const channels of [[added, channel], [channel], [channel, added]]) {
      await callAttentionTool(attention, "watch_update", {
        id: "explicit",
        interest: "default",
        expected_state: (await attention.show("watch/explicit")).expected_state,
        channels,
      });
      expect((await attention.show("watch/explicit")).object).toMatchObject({
        channels,
      });
    }
    const before = await attention.show("watch/explicit");
    await expect(
      callAttentionTool(attention, "watch_update", {
        id: "explicit",
        interest: "default",
        expected_state: before.expected_state,
        channels: [channel, added, refused],
      }),
    ).rejects.toThrow(/cannot receive/i);
    expect(await attention.show("watch/explicit")).toEqual(before);
    await expect(
      callAttentionTool(attention, "watch_update", {
        id: "all",
        interest: "default",
        expected_state: (await attention.show("watch/all")).expected_state,
        channels: [channel, added],
      }),
    ).rejects.toThrow(/cannot receive/i);
    await callAttentionTool(attention, "watch_disable", {
      id: "explicit",
      interest: "default",
      expected_state: before.expected_state,
    });
    await expect(
      callAttentionTool(attention, "watch_enable", {
        id: "explicit",
        interest: "default",
        expected_state: (await attention.show("watch/explicit")).expected_state,
      }),
    ).rejects.toThrow(/cannot receive/i);
  },
);
