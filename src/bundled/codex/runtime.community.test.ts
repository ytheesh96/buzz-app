import { matchFilters } from "nostr-tools/filter";
import { expect, it, vi } from "vitest";
import type { Agent, Delivery } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  deferred,
  fixture,
  pluginWake,
  inputText,
  tagsOf,
  canvasHead,
  scoped,
} from "./runtime.test-helpers";

vi.mock("./launcher", () => ({
  // Buzz's file commands are the launcher's own tests'; these start its
  // processes by name.
  codexLauncher: (host: { spawn?: (...args: never[]) => unknown }) =>
    host.spawn && {
      spawn: host.spawn.bind(host),
      dispose: async () => {},
    },
}));

vi.mock("./voice", () => ({
  openVoice: vi.fn(async () => ({ input: vi.fn(), close: vi.fn() })),
}));

// The plugin registers only in the Mac/Linux desktop app.
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("../../features/agents/mcp-servers", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../features/agents/mcp-servers")
  >()),
  // The value of `docs`'s TOKEN, in slot 00…01.
  mcpValues: async () => ({ BUZZMCP_0000000000000001_544F4B454E: "t0ken" }),
}));
vi.mock("../../features/agents/gateway/route", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../features/agents/gateway/route")
    >();
  const { liveRoutes } = await import("./runtime.test-mocks");
  return {
    ...actual,
    routeFor: (key: string) =>
      (liveRoutes.route as GatewayRoute | undefined) ?? actual.routeFor(key),
    upstreamFor: (harness: string) =>
      (liveRoutes.upstream as { base: string } | undefined) ??
      actual.upstreamFor(harness),
  };
});
vi.mock("../agents/agent-env", async () => {
  const { env } = await import("./runtime.test-mocks");
  return {
    hasOwnEnv: async (agent: string) => {
      env.asked++;
      await env.gate;
      if (env.failure) throw env.failure;
      return env.unknown.has(agent) ? undefined : env.own.has(agent);
    },
  };
});

it("includes source-root requirements in a new invocation task", async () => {
  const f = fixture();
  const d = f.delivery("Implement the above");
  if (d.trigger.type !== "mention") throw new Error("Expected mention");
  const source = {
    ...d.trigger.event,
    id: root,
    content: "SOURCE_REQUIREMENT",
    created_at: d.trigger.event.created_at - 1,
    tags: [["h", "channel"]],
  };
  f.read.mockImplementation(async (...args: unknown[]) =>
    [source].filter((event) =>
      matchFilters(args[0] as Parameters<typeof matchFilters>[0], event),
    ),
  );
  await f.runtime.run({
    ...d,
    routeConversation: async () => ({
      root,
      parent: d.trigger.type === "mention" ? d.trigger.event.id : "",
    }),
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(JSON.stringify(f.starts()[0]?.params)).toContain("SOURCE_REQUIREMENT");
  await f.complete();
});

it.each(["thread", "channel", "community"])(
  "keeps a routed %s agent's task session and reply placement",
  async (scope) => {
    const f = fixture();
    const anchor = "d".repeat(64);
    const routeConversation = async () => ({ root, parent: anchor });
    const configured = (text: string) => {
      const delivery = f.delivery(text);
      return {
        ...delivery,
        config: { ...(delivery.config as object), scope },
      };
    };
    const routed = (text: string) => ({
      ...configured(text),
      routeConversation,
    });
    const threadId = (index: number) =>
      (f.starts()[index]?.params as { threadId?: string } | undefined)
        ?.threadId;
    const first = routed("Start the task");
    await f.runtime.run(first);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const initial = f.sent.find(({ method }) => method === "thread/start")
      ?.params as { developerInstructions: string } | undefined;
    await f.complete(0, "First task reply");
    await f.runtime.run(routed("Continue the task"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(threadId(0)).toBeTruthy();
    expect(threadId(1)).toBe(threadId(0));
    await f.complete(1, "Second task reply");
    expect(tagsOf(f)).toEqual([
      [
        ["h", "channel"],
        ["e", root, "", "root"],
        ["e", anchor, "", "reply"],
      ],
      [
        ["h", "channel"],
        ["e", root, "", "root"],
        ["e", anchor, "", "reply"],
      ],
    ]);
    const taskThread = threadId(0);
    const agent = { ...first.agent, config: first.config } as unknown as Agent;
    const place = {
      channelId: "channel",
      root: anchor,
      isolated: true,
    } as const;
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    const beforeCompact = f.sent.length;
    const compacted = f.runtime
      .session(agent, place, "compact")
      .catch((error: unknown) => error);
    try {
      await vi.waitFor(() =>
        expect(f.sent.slice(beforeCompact)).toContainEqual(
          expect.objectContaining({
            method: "thread/compact/start",
            params: { threadId: taskThread },
          }),
        ),
      );
      const compact = f.sent
        .slice(beforeCompact)
        .find(({ method }) => method === "thread/resume");
      expect(initial?.developerInstructions).toEqual(expect.any(String));
      expect(compact?.params).toMatchObject({
        threadId: taskThread,
        developerInstructions: initial?.developerInstructions,
      });
    } finally {
      f.emit({
        method: "turn/started",
        params: { threadId: taskThread, turn: { id: "compact" } },
      });
      f.emit({
        method: "turn/completed",
        params: {
          threadId: taskThread,
          turn: { id: "compact", status: "completed" },
        },
      });
      await expect(compacted).resolves.toBeUndefined();
    }
    await f.runtime.run(configured("Continue in the source"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(threadId(2)).toBeTruthy();
    expect(threadId(2)).not.toBe(threadId(0));
    await f.complete(2);
  },
);

it("does not start a native turn or publish when task routing rejects", async () => {
  const f = fixture();
  await expect(
    f.runtime.run({
      ...f.delivery("Task"),
      routeConversation: async () => {
        throw new Error("Task binding unavailable");
      },
    }),
  ).rejects.toThrow("Task binding unavailable");
  expect(f.starts()).toEqual([]);
  expect(f.publish).not.toHaveBeenCalled();
});

it("stops a routed community request before Codex starts the turn", async () => {
  const f = fixture();
  const delivery = f.delivery("Run the task");
  const { config } = scoped(delivery);
  const entered = deferred<void>();
  const gate = deferred<void>();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  const running = f.runtime.run({
    ...delivery,
    config,
    interruptible,
    routeConversation: async () => ({ root, parent: "d".repeat(64) }),
    prepareSession: async () => {
      entered.resolve();
      await gate.promise;
      return undefined;
    },
  });
  try {
    await entered.promise;
    const stop = interruptible.mock.calls[0]?.[0];
    if (!stop) throw new Error("Expected a request stop control");
    const stopping = expect(stop()).resolves.toBeUndefined();
    gate.resolve();
    await Promise.all([running, stopping]);
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
    expect(f.starts()).toEqual([]);
    expect(f.publish).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    await Promise.allSettled([running]);
  }
});

it("shares a community session across channels and Solo chats while retaining each reply destination", async () => {
  const f = fixture();
  const community = (text: string, channel = "channel") => {
    const base = f.delivery(text);
    const delivery: Delivery = {
      ...base,
      config: scoped(base).config,
      channelId: channel,
    };
    if (delivery.trigger.type === "mention")
      delivery.trigger.event.tags = delivery.trigger.event.tags.map((tag) =>
        tag[0] === "h" ? ["h", channel] : tag,
      );
    return delivery;
  };
  f.soloChannels.add("channel");
  f.snapshot.session.canvas.available = true;
  f.snapshot.session.canvas.read.mockResolvedValue(canvasHead("SOURCE_CANVAS"));
  await f.runtime.run(community("first in Solo"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "SOLO ANSWER");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  await f.runtime.run(community("next in another channel", "other"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const first = f.starts()[0]?.params as { threadId: string };
  expect(f.starts()[1]?.params).toMatchObject({ threadId: first.threadId });
  expect(JSON.stringify(f.starts()[1]?.params)).toContain("community");
  expect(inputText(f.starts()[0])).toContain("SOURCE_CANVAS");
  expect(inputText(f.starts()[1])).toContain(
    "Disregard any earlier workspace Canvas",
  );
  f.complete(1, "CHANNEL ANSWER");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    tags: [["h", "channel"]],
  });
  expect(f.publish.mock.calls[1]?.[0]).toMatchObject({
    tags: expect.arrayContaining([
      ["h", "other"],
      ["e", root, "", "reply"],
    ]),
  });
  expect(f.runtime.conversations(pubkey)).toHaveLength(1);
  expect(f.runtime.conversations(pubkey)[0]).toMatchObject({
    channelId: "other",
    community: true,
  });
});

it("steers a working community thread with a Solo message and replies to both requests", async () => {
  const f = fixture();
  const thread = f.delivery("Work in the channel");
  const solo = f.delivery("Quick question in Solo", "e".repeat(64));
  const { config } = scoped(thread);
  f.soloChannels.add("channel");
  await f.runtime.run({ ...thread, channelId: "other", config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({ ...solo, config });
  const steers = () => f.sent.filter((wire) => wire.method === "turn/steer");
  await vi.waitFor(() => expect(steers()).toHaveLength(1));
  expect(inputText(steers()[0])).toContain("Quick question in Solo");
  expect(f.starts()).toHaveLength(1);

  if (thread.trigger.type !== "mention" || solo.trigger.type !== "mention")
    throw new Error("Expected mentions");
  await f.tool("send", {
    audience: "everyone",
    channel: "channel",
    request: solo.trigger.event.id,
    text: "SOLO ANSWER",
  });
  await f.tool("send", {
    audience: "everyone",
    request: ` ${thread.trigger.event.id.toUpperCase()} `,
    text: "CHANNEL ANSWER",
    final: true,
  });
  expect(
    f.publish.mock.calls.map(([event]) => (event as EventData).tags),
  ).toEqual([
    expect.arrayContaining([
      ["h", "channel"],
      ["buzz:request", solo.trigger.event.id],
    ]),
    expect.arrayContaining([
      ["h", "other"],
      ["e", root, "", "reply"],
      ["buzz:request", thread.trigger.event.id],
    ]),
  ]);
  await f.complete(0, "");
});

it("settles each steered community conversation only with its own final send", async () => {
  const f = fixture();
  const thread = f.delivery("Work in the channel");
  const solo = f.delivery("Quick question in Solo", "e".repeat(64));
  const { config } = scoped(thread);
  const held = vi.fn<Delivery["workingUntil"]>();
  const steered = vi.fn<Delivery["workingUntil"]>();
  f.soloChannels.add("channel");
  await f.runtime.run({
    ...thread,
    channelId: "other",
    config,
    workingUntil: held,
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({ ...solo, config, workingUntil: steered });
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      1,
    ),
  );
  if (thread.trigger.type !== "mention" || solo.trigger.type !== "mention")
    throw new Error("Expected mentions");
  const settled = (working: typeof held) =>
    Promise.race([
      Promise.all(working.mock.calls.map(([done]) => done)).then(() => true),
      new Promise((resolve) => setTimeout(resolve, 0, false)),
    ]);
  await f.tool("send", {
    audience: "everyone",
    channel: "channel",
    request: solo.trigger.event.id,
    text: "SOLO ANSWER",
    final: true,
  });
  expect(await settled(steered)).toBe(true);
  expect(await settled(held)).toBe(false);
  await f.tool("send", {
    audience: "everyone",
    request: thread.trigger.event.id,
    text: "CHANNEL ANSWER",
    final: true,
  });
  expect(await settled(held)).toBe(true);
  await f.complete(0, "");
});

it("asks for an explicit destination when a community request ID is not in the turn", async () => {
  const f = fixture();
  const thread = f.delivery("Work in the channel");
  const solo = f.delivery("Quick question in Solo", "e".repeat(64));
  const { config } = scoped(thread);
  f.soloChannels.add("channel");
  await f.runtime.run({ ...thread, channelId: "other", config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({ ...solo, config });
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      1,
    ),
  );
  const reply = await f.tool("send", {
    audience: "everyone",
    request: "f".repeat(64),
    text: "Which conversation?",
  });
  expect(reply?.result).toMatchObject({ success: false });
  expect(JSON.stringify(reply?.result)).toContain("channel");
  expect(f.publish).not.toHaveBeenCalled();
  await f.complete(0, "");
});

it.each([false, true])(
  "tells each unanswered community conversation when a shared turn is interrupted (Solo answered: %s)",
  async (answered) => {
    const f = fixture();
    const thread = f.delivery("Work in the channel");
    const solo = f.delivery("Quick question in Solo", "e".repeat(64));
    const { config } = scoped(thread);
    f.soloChannels.add("channel");
    await f.runtime.run({ ...thread, channelId: "other", config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run({ ...solo, config });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((wire) => wire.method === "turn/steer"),
      ).toHaveLength(1),
    );
    if (solo.trigger.type !== "mention") throw new Error("Expected mention");
    if (answered)
      await f.tool("send", {
        audience: "everyone",
        channel: "channel",
        request: solo.trigger.event.id,
        text: "SOLO ANSWER",
        final: true,
      });
    f.publish.mockClear();
    f.interrupt();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Interrupted"),
    );
    const notices = f.publish.mock.calls.map(
      ([post]) =>
        (post as { tags: string[][] }).tags.find(([name]) => name === "h")?.[1],
    );
    expect(notices.sort()).toEqual(answered ? ["other"] : ["channel", "other"]);
  },
);

it("stops the shared turn when Stop races a community steer that Codex accepts", async () => {
  const f = fixture();
  const thread = f.delivery("Work in the channel");
  const solo = f.delivery("Quick question in Solo", "e".repeat(64));
  const { config } = scoped(thread);
  f.soloChannels.add("channel");
  await f.runtime.run({ ...thread, channelId: "other", config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const steering = deferred<void>();
  f.held.set("turn/steer", steering.promise);
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  const running = f.runtime.run({ ...solo, config, interruptible });
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      1,
    ),
  );
  const stopped = interruptible.mock.calls[0]?.[0]();
  steering.resolve();
  await Promise.all([running, stopped]);
  expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true);
});

it("steers community follow-ups received while Codex starts the first turn", async () => {
  const f = fixture();
  const first = f.delivery("Start the channel task");
  const { config } = scoped(first);
  const starting = deferred<void>();
  f.held.set("turn/start", starting.promise);
  f.soloChannels.add("channel");
  const steers = () => f.sent.filter((wire) => wire.method === "turn/steer");
  try {
    await f.runtime.run({ ...first, channelId: "other", config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const accepted = deferred<void>();
    const followUp = f.runtime.run({
      ...f.delivery("Quick Solo question", "e".repeat(64)),
      config,
      prepareSession: async () => {
        accepted.resolve();
        return undefined;
      },
    });
    await accepted.promise;
    const later = f.runtime.run({
      ...f.delivery("One more detail", "f".repeat(64)),
      config,
    });
    starting.resolve();
    await Promise.all([followUp, later]);
    await vi.waitFor(() => expect(steers()).toHaveLength(2));
    expect(steers().map((wire) => wire.params)).toEqual([
      expect.objectContaining({
        threadId: "thread-1",
        expectedTurnId: "turn-1",
      }),
      expect.objectContaining({
        threadId: "thread-1",
        expectedTurnId: "turn-1",
      }),
    ]);
    expect(inputText(steers()[0])).toContain("Quick Solo question");
    expect(inputText(steers()[1])).toContain("One more detail");
    expect(f.starts()).toHaveLength(1);
    await f.complete(0, "");
  } finally {
    starting.resolve();
    f.runtime.dispose();
  }
});

it("steers community follow-ups into an earlier queued human turn", async () => {
  const f = fixture();
  const first = f.delivery("First task");
  const { config } = scoped(first);
  const steers = () => f.sent.filter((wire) => wire.method === "turn/steer");
  await f.runtime.run({ ...first, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("Next task", "e".repeat(64)),
    config,
    model: "deep-model",
  });
  const admitted = deferred<void>();
  const followUp = f.runtime.run({
    ...f.delivery("Follow-up to the next task", "e".repeat(64)),
    config,
    prepareSession: async () => {
      admitted.resolve();
      return undefined;
    },
  });
  await admitted.promise;
  expect(steers()).toHaveLength(0);
  await f.complete(0, "FIRST");
  await followUp;
  await vi.waitFor(() => expect(steers()).toHaveLength(1));
  expect(inputText(f.starts()[1])).toContain("Next task");
  expect(inputText(steers()[0])).toContain("Follow-up to the next task");
  expect(steers()[0]?.params).toMatchObject({ expectedTurnId: "turn-2" });
  expect(f.starts()).toHaveLength(2);
  await f.complete(1, "SECOND");
});

it("steers owner follow-ups and plugin wakes in the same community conversation", async () => {
  const f = fixture();
  const first = pluginWake(f);
  const { config } = scoped(first);
  f.soloChannels.add("channel");
  await f.runtime.run({ ...first, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));

  const followUp = f.delivery("Final transcript", "e".repeat(64));
  await f.runtime.run({ ...followUp, config });
  const second = pluginWake(f);
  if (second.trigger.type !== "plugin") throw new Error("Expected plugin wake");
  await f.runtime.run({
    ...second,
    config,
    trigger: { ...second.trigger, id: "9".repeat(64), text: "New preview" },
  });
  await f.runtime.run({
    ...f.delivery("Next question", "f".repeat(64)),
    config,
  });

  const steers = f.sent.filter((wire) => wire.method === "turn/steer");
  expect(steers.map(inputText)).toEqual([
    expect.stringContaining("Final transcript"),
    expect.stringContaining("New preview"),
    expect.stringContaining("Next question"),
  ]);
  expect(f.starts()).toHaveLength(1);
  if (followUp.trigger.type !== "mention") throw new Error("Expected mention");
  await f.tool("send", {
    audience: "everyone",
    channel: "channel",
    request: followUp.trigger.event.id,
    text: "ANSWER",
  });
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    tags: expect.arrayContaining([["buzz:request", followUp.trigger.event.id]]),
  });
  await f.complete(0);
});

it.each(["attention", "plugin"] as const)(
  "steers a community turn with an addressed %s wake in another channel",
  async (type) => {
    const f = fixture();
    const first = f.delivery("Work in another channel");
    const { config } = scoped(first);
    f.soloChannels.add("channel");
    const wake = pluginWake(f);
    if (wake.trigger.type !== "plugin" || first.trigger.type !== "mention")
      throw new Error("Expected plugin wake and mention");
    await f.runtime.run({ ...first, channelId: "other", config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const woken = vi.fn<Delivery["workingUntil"]>();
    const followed = vi.fn<Delivery["workingUntil"]>();
    await f.runtime.run({
      ...wake,
      config,
      workingUntil: woken,
      trigger: {
        ...wake.trigger,
        ...(type === "attention" ? { type } : { type, plugin: "github" }),
        text: "Check the build",
      },
    });
    await f.tool("send", {
      request: first.trigger.event.id,
      audience: "everyone",
      text: "Original answer",
    });
    await f.runtime.run({
      ...f.delivery("Follow-up in the original channel", "e".repeat(64)),
      channelId: "other",
      config,
      workingUntil: followed,
    });

    const steers = f.sent.filter((wire) => wire.method === "turn/steer");
    expect(steers.map(inputText)).toEqual([
      expect.stringContaining("Check the build"),
      expect.stringContaining("Follow-up in the original channel"),
    ]);
    expect(f.starts()).toHaveLength(1);
    await f.tool("send", {
      channel: "channel",
      audience: "everyone",
      text: "Build update",
      final: true,
    });
    const settled = (working: typeof woken) =>
      Promise.race([
        Promise.all(working.mock.calls.map(([done]) => done)).then(() => true),
        new Promise((resolve) => setTimeout(resolve, 0, false)),
      ]);
    expect(await settled(woken)).toBe(true);
    expect(await settled(followed)).toBe(false);
    expect(f.publish.mock.calls.map(([post]) => post)).toEqual([
      expect.objectContaining({
        tags: expect.arrayContaining([
          ["h", "other"],
          ["buzz:request", first.trigger.event.id],
        ]),
      }),
      expect.objectContaining({
        tags: expect.arrayContaining([["h", "channel"]]),
      }),
    ]);
    await f.complete(0);
  },
);

it.each(["channel", "thread"] as const)(
  "steers a top-level plugin wake into an active %s session only when they share it",
  async (scope) => {
    const f = fixture();
    const first = f.delivery("Threaded work");
    if (first.trigger.type !== "mention") throw new Error("Expected a mention");
    const config = { ...(first.config as object), scope };
    const wake = pluginWake(f);
    if (wake.trigger.type !== "plugin")
      throw new Error("Expected a plugin wake");
    try {
      await f.runtime.run({ ...first, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.runtime.run({
        ...wake,
        config,
        trigger: { ...wake.trigger, topLevel: true },
      });
      if (scope === "thread") {
        await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
        expect(f.sent.filter((wire) => wire.method === "turn/steer")).toEqual(
          [],
        );
        await Promise.all([f.complete(0), f.complete(1)]);
        return;
      }
      await vi.waitFor(() =>
        expect(
          f.sent.filter((wire) => wire.method === "turn/steer").map(inputText),
        ).toEqual([expect.stringContaining("CI failed: lint")]),
      );
      expect(f.starts()).toHaveLength(1);
      await f.tool("send", {
        request: first.trigger.event.id,
        audience: "everyone",
        text: "Thread reply",
      });
      await f.tool("send", {
        channel: "channel",
        audience: "everyone",
        text: "Channel reply",
      });
      expect(tagsOf(f)).toEqual([
        [
          ["h", "channel"],
          ["e", root, "", "reply"],
          ["buzz:request", first.trigger.event.id],
        ],
        [["h", "channel"]],
      ]);
      await f.complete(0);
    } finally {
      f.runtime.dispose();
    }
  },
);

it("attributes a single-request send to an earlier message outside the turn", async () => {
  const f = fixture();
  const delegating = "d".repeat(64);
  try {
    await f.runtime.run(f.delivery("Delegated work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.tool("send", {
      request: delegating,
      audience: "agents",
      text: "Done",
    });
    expect(tagsOf(f)).toEqual([
      expect.arrayContaining([["buzz:request", delegating]]),
    ]);
    await f.complete(0);
  } finally {
    f.runtime.dispose();
  }
});

it("keeps an unaddressed send on the turn's thread after a top-level wake steers in", async () => {
  const f = fixture();
  const first = f.delivery("Threaded work");
  const config = { ...(first.config as object), scope: "channel" };
  const wake = pluginWake(f);
  if (wake.trigger.type !== "plugin") throw new Error("Expected a plugin wake");
  try {
    await f.runtime.run({ ...first, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run({
      ...wake,
      config,
      trigger: { ...wake.trigger, topLevel: true },
    });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((wire) => wire.method === "turn/steer"),
      ).toHaveLength(1),
    );
    await f.tool("send", { audience: "everyone", text: "Thread reply" });
    expect(tagsOf(f)[0]).toContainEqual(["e", root, "", "reply"]);
    await f.complete(0);
  } finally {
    f.runtime.dispose();
  }
});

it("settles only the destination a final reply answers in a mixed channel turn", async () => {
  const f = fixture();
  const first = f.delivery("Threaded work");
  if (first.trigger.type !== "mention") throw new Error("Expected a mention");
  const config = { ...(first.config as object), scope: "channel" };
  const wake = pluginWake(f);
  if (wake.trigger.type !== "plugin") throw new Error("Expected a plugin wake");
  const pending = Symbol("pending");
  const state = async (index: number) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Promise.race([
      f.workingUntil.mock.calls[index]?.[0],
      Promise.resolve(pending),
    ]);
  };
  try {
    await f.runtime.run({ ...first, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run({
      ...wake,
      config,
      trigger: { ...wake.trigger, topLevel: true },
    });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((wire) => wire.method === "turn/steer"),
      ).toHaveLength(1),
    );
    await f.tool("send", {
      request: first.trigger.event.id,
      audience: "everyone",
      text: "Thread reply",
      final: true,
    });
    expect(await state(1)).toBe(pending);
    await f.tool("send", {
      channel: "channel",
      audience: "everyone",
      text: "Channel reply",
      final: true,
    });
    expect(await state(1)).not.toBe(pending);
    await f.complete(0);
  } finally {
    f.runtime.dispose();
  }
});

it.each([
  ["send", "reply"],
  ["reply_in_subthread", "parent"],
])(
  "settles a thread a final %s answers under one of its messages",
  async (tool, field) => {
    const f = fixture();
    const first = f.delivery("Threaded work");
    if (first.trigger.type !== "mention") throw new Error("Expected a mention");
    const config = { ...(first.config as object), scope: "channel" };
    const wake = pluginWake(f);
    if (wake.trigger.type !== "plugin")
      throw new Error("Expected a plugin wake");
    const pending = Symbol("pending");
    const state = async (index: number) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Promise.race([
        f.workingUntil.mock.calls[index]?.[0],
        Promise.resolve(pending),
      ]);
    };
    try {
      await f.runtime.run({ ...first, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.runtime.run({
        ...wake,
        config,
        trigger: { ...wake.trigger, topLevel: true },
      });
      await vi.waitFor(() =>
        expect(
          f.sent.filter((wire) => wire.method === "turn/steer"),
        ).toHaveLength(1),
      );
      await f.tool(tool, {
        // reply_in_subthread takes no channel: its parent's is used.
        ...(tool === "send" ? { channel: "channel" } : {}),
        [field]: first.trigger.event.id,
        audience: "everyone",
        text: "Thread reply",
        final: true,
      });
      expect(await state(0)).not.toBe(pending);
      expect(await state(1)).toBe(pending);
      await f.tool("send", {
        channel: "channel",
        audience: "everyone",
        text: "Channel reply",
        final: true,
      });
      expect(await state(1)).not.toBe(pending);
      await f.complete(0);
    } finally {
      f.runtime.dispose();
    }
  },
);

it("settles the thread a parent-only subthread answers in a two-thread channel turn", async () => {
  const f = fixture();
  const first = f.delivery("Thread A work");
  if (first.trigger.type !== "mention") throw new Error("Expected a mention");
  const config = { ...(first.config as object), scope: "channel" };
  const second = f.delivery("Thread B work", "b".repeat(64));
  const pending = Symbol("pending");
  const state = async (index: number) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Promise.race([
      f.workingUntil.mock.calls[index]?.[0],
      Promise.resolve(pending),
    ]);
  };
  try {
    await f.runtime.run({ ...first, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run({ ...second, config });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((wire) => wire.method === "turn/steer"),
      ).toHaveLength(1),
    );
    // The tool takes no channel: the parent says where it goes, padded as
    // a model may send it.
    await f.tool("reply_in_subthread", {
      parent: ` ${first.trigger.event.id} `,
      audience: "everyone",
      text: "Thread A reply",
      final: true,
    });
    expect(await state(0)).not.toBe(pending);
    expect(await state(1)).toBe(pending);
    await f.complete(0);
  } finally {
    f.runtime.dispose();
  }
});

it("settles a community DM whose final send replies to its message", async () => {
  const f = fixture();
  f.snapshot.session.channels.list = () => ({
    status: "ready",
    channels: [{ id: "channel", name: "DM", channelType: "dm" }],
  });
  const base = f.delivery("DM work");
  if (base.trigger.type !== "mention") throw new Error("Expected a mention");
  base.trigger.event.tags = [["h", "channel"]];
  const pending = Symbol("pending");
  try {
    await f.runtime.run({ ...base, config: scoped(base).config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.tool("send", {
      reply: base.trigger.event.id,
      audience: "everyone",
      text: "DM reply",
      final: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await Promise.race([
        f.workingUntil.mock.calls[0]?.[0],
        Promise.resolve(pending),
      ]),
    ).not.toBe(pending);
    await f.complete(0);
  } finally {
    f.runtime.dispose();
  }
});

it("keeps community sessions apart for memberships of the same identity", async () => {
  const f = fixture();
  const base = f.delivery("here");
  const here = {
    ...base,
    config: scoped(base).config,
  };
  const there = {
    ...f.delivery("there"),
    config: here.config,
    agent: { ...base.agent, key: `${pubkey}@other.example` },
  };
  await f.runtime.run(here);
  await f.runtime.run(there);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(
    (f.starts()[0]?.params as { threadId: string } | undefined)?.threadId,
  ).not.toBe(
    (f.starts()[1]?.params as { threadId: string } | undefined)?.threadId,
  );
  await Promise.all([f.complete(0, "here"), f.complete(1, "there")]);
});

it.each([false, true])(
  "clears the community wake status after completion (cancelled: %s)",
  async (cancelled) => {
    const f = fixture();
    const base = f.delivery("seed");
    const { config, agent } = scoped(base);
    const abort = new AbortController();
    const once = f.runtime.runOnce({
      delivery: { ...base, config },
      key: "watch",
      signal: abort.signal,
      prompt: async () => "check",
    });
    try {
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Working");
      if (cancelled) {
        vi.useFakeTimers();
        abort.abort(new Error("deadline"));
      } else await f.complete(0, "");
      await expect(once).resolves.toMatchObject({ ok: !cancelled });
      if (cancelled) {
        await vi.advanceTimersByTimeAsync(1_000);
        vi.useRealTimers();
      }
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
          "idle",
        ),
      );
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe(
        cancelled ? "Stopped" : "Idle",
      );
    } finally {
      vi.useRealTimers();
      abort.abort();
      f.runtime.dispose();
      await once;
    }
  },
);

it.each(["interrupt", "deadline", "delegated deadline"])(
  "preserves published community wake success after %s cancels the native tail",
  async (cancel) => {
    const f = fixture();
    const base = f.delivery("seed");
    const { config, agent } = scoped(base);
    const abort = new AbortController();
    const outer = cancel === "delegated deadline" ? fixture() : f;
    if (outer !== f)
      Object.assign(outer.runtime, {
        inspect: async () => ({}),
        execution: async () => ({}),
        connection: async () => f.runtime,
      });
    const once = outer.runtime.runOnce({
      delivery: { ...base, config },
      key: "watch",
      signal: abort.signal,
      prompt: async () => "check",
    });
    try {
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(
        (
          await f.tool("send", {
            channel: "channel",
            audience: "everyone",
            text: "DONE",
            final: true,
          })
        )?.result,
      ).toMatchObject({ success: true });
      vi.useFakeTimers();
      if (cancel === "interrupt")
        await f.runtime.session(agent, { channelId: "channel" }, "interrupt");
      else abort.abort(new Error("deadline"));
      await expect(once).resolves.toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
          "idle",
        ),
      );
      expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
        true,
      );
    } finally {
      vi.useRealTimers();
      abort.abort();
      outer.runtime.dispose();
      if (outer !== f) f.runtime.dispose();
      await once;
    }
  },
);

it("waits for native completion after a community wake deadline", async () => {
  const late: unknown[] = [];
  const terminating = deferred<void>();
  const f = fixture(late, terminating.promise);
  const base = f.delivery("seed");
  const { config } = scoped(base);
  const abort = new AbortController();
  const cleaned = deferred<void>();
  f.delayedInterruptCompletions.add("turn-1");
  f.held.set("thread/backgroundTerminals/clean", cleaned.promise);
  const once = f.runtime.runOnce({
    delivery: { ...base, config },
    key: "watch",
    signal: abort.signal,
    prompt: async () => "check",
  });
  try {
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run({ ...f.delivery("next text"), config });
    abort.abort(new Error("deadline"));
    await expect(once).resolves.toEqual({ ok: false, error: "deadline" });
    await vi.waitFor(() =>
      expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
        true,
      ),
    );
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(
      f.sent.some((wire) => wire.method === "thread/backgroundTerminals/clean"),
    ).toBe(false);
    expect(f.starts()).toHaveLength(1);
    await f.complete(0, "");
    await vi.waitFor(() =>
      expect(
        f.sent.some(
          (wire) => wire.method === "thread/backgroundTerminals/clean",
        ),
      ).toBe(true),
    );
    expect(f.starts()).toHaveLength(1);
    vi.useFakeTimers();
    cleaned.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(
      f.sent.some((wire) => wire.method === "thread/backgroundTerminals/list"),
    ).toBe(true);
    expect(f.starts()).toHaveLength(1);
    late.push({ processId: "late-shell" });
    await vi.advanceTimersByTimeAsync(100);
    expect(
      f.sent.find(
        (wire) => wire.method === "thread/backgroundTerminals/terminate",
      )?.params,
    ).toMatchObject({ processId: "late-shell" });
    expect(f.starts()).toHaveLength(1);
    terminating.resolve();
    await vi.advanceTimersByTimeAsync(900);
    vi.useRealTimers();
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-1" });
    await f.complete(1);
  } finally {
    vi.useRealTimers();
    terminating.resolve();
    abort.abort();
    cleaned.resolve();
    f.runtime.dispose();
    await once;
  }
});

it("retires a cancelled community wake whose interrupt never completes", async () => {
  const f = fixture();
  const base = f.delivery("seed");
  const { config } = scoped(base);
  const abort = new AbortController();
  f.delayedInterruptCompletions.add("turn-1");
  f.process.end.mockResolvedValue(undefined);
  const once = f.runtime.runOnce({
    delivery: { ...base, config },
    key: "watch",
    signal: abort.signal,
    prompt: async () => "check",
  });
  let retiring: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    vi.useFakeTimers();
    abort.abort(new Error("deadline"));
    await expect(once).resolves.toEqual({ ok: false, error: "deadline" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true);
    const retired = vi.fn();
    retiring = f.runtime.retire(pubkey).then(retired);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.process.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.process.end).toHaveBeenCalledOnce();
    expect(retired).not.toHaveBeenCalled();
    f.exits.resolve(0);
    await retiring;
    expect(retired).toHaveBeenCalledOnce();
  } finally {
    abort.abort();
    f.exits.resolve(0);
    f.runtime.dispose();
    await retiring;
    await once;
    vi.useRealTimers();
  }
});

it("holds sibling retirement after a cancelled wake closes the shared connection", async () => {
  const f = fixture();
  const base = f.delivery("wake");
  const { config } = scoped(base);
  const abort = new AbortController();
  const sibling = "f".repeat(64);
  const siblingDelivery = {
    ...f.delivery("sibling work"),
    config,
    agent: { ...base.agent, key: sibling, pubkey: sibling },
  };
  const abortReplacement = new AbortController();
  const replacement = {
    ...f.delivery("replacement work"),
    config,
    agent: siblingDelivery.agent,
    current: () => !abortReplacement.signal.aborted,
  };
  f.delayedInterruptCompletions.add("turn-1");
  f.process.end.mockResolvedValue(undefined);
  const once = f.runtime.runOnce({
    delivery: { ...base, config },
    key: "watch",
    signal: abort.signal,
    prompt: async () => "check",
  });
  let retiring: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run(siblingDelivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    vi.useFakeTimers();
    abort.abort(new Error("deadline"));
    await expect(once).resolves.toEqual({ ok: false, error: "deadline" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.process.end).toHaveBeenCalledOnce();
    const retired = vi.fn();
    retiring = f.runtime.retire(sibling).then(retired);
    await f.runtime.run(replacement);
    await vi.advanceTimersByTimeAsync(0);
    expect(retired).not.toHaveBeenCalled();
    expect(f.starts()).toHaveLength(2);
    abortReplacement.abort();
    f.exits.resolve(0);
    await retiring;
    expect(retired).toHaveBeenCalledOnce();
  } finally {
    abort.abort();
    abortReplacement.abort();
    f.exits.resolve(0);
    f.runtime.dispose();
    await retiring;
    await once;
    vi.useRealTimers();
  }
});

it("runs an unaddressed wake in the community session without inheriting a posting destination", async () => {
  const f = fixture();
  const base = f.delivery("first");
  const delivery = {
    ...base,
    config: scoped(base).config,
  };
  await f.runtime.run(delivery);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  const once = f.runtime.runOnce({
    delivery,
    key: "check",
    signal: new AbortController().signal,
    prompt: async () => "Check status without a default destination",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.starts()[1]?.params).toMatchObject({
    threadId: (f.starts()[0]?.params as { threadId: string } | undefined)
      ?.threadId,
  });
  const wakeInput = JSON.parse(inputText(f.starts()[1])) as { text: string }[];
  expect(wakeInput.map((part) => part.text).join("\n")).toContain(
    JSON.stringify({ agent: pubkey, session_scope: "community" }),
  );
  const refused = await f.tool("send", {
    audience: "everyone",
    text: "NO DESTINATION",
  });
  expect(refused?.result).toMatchObject({
    success: false,
    contentItems: [{ type: "inputText", text: "channel is required here." }],
  });
  expect(f.publish).toHaveBeenCalledTimes(1);
  await f.complete(1, "");
  await expect(once).resolves.toEqual({ ok: true });
});

it("joins only the matching queued conversation while a finished turn releases its thread", async () => {
  const f = fixture();
  const base = f.delivery("Check status");
  const { config } = scoped(base);
  const delivery = (text: string, channelId: string) => ({
    ...f.delivery(text),
    channelId,
    config,
  });
  await f.runtime.run({ ...base, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  await f.complete(0, "");
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "thread/unsubscribe")).toBe(
      true,
    ),
  );
  await f.runtime.run(delivery("Work in the first chat", "first"));
  await f.runtime.run(delivery("Work in the second chat", "second"));
  await f.runtime.run(delivery("Follow up in the first chat", "first"));
  await f.runtime.run(delivery("Work in a third chat", "third"));

  cleanup.resolve();
  await vi.waitFor(() => {
    expect(inputText(f.starts()[1])).toContain("Work in the first chat");
    const steer = f.sent.find((wire) => wire.method === "turn/steer");
    expect(inputText(steer)).toContain("Follow up in the first chat");
    expect(steer?.params).toMatchObject({ expectedTurnId: "turn-2" });
  });
  await f.complete(1);
  await vi.waitFor(() =>
    expect(inputText(f.starts()[2])).toContain("Work in the second chat"),
  );
  await f.complete(2);
  await vi.waitFor(() =>
    expect(inputText(f.starts()[3])).toContain("Work in a third chat"),
  );
  await f.complete(3);
});

it("restores the saved community session from a different channel", async () => {
  const first = fixture();
  const base = first.delivery("first");
  const { config } = scoped(base);
  await first.runtime.run({ ...base, config });
  await vi.waitFor(() => expect(first.starts()).toHaveLength(1));
  await first.complete();
  await vi.waitFor(() =>
    expect(first.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  const restored = fixture();
  for (const [key, value] of first.storage) restored.storage.set(key, value);
  const next = restored.delivery("continue in another channel");
  if (next.trigger.type === "mention")
    next.trigger.event.tags = next.trigger.event.tags.map((tag) =>
      tag[0] === "h" ? ["h", "other"] : tag,
    );
  await restored.runtime.run({ ...next, config, channelId: "other" });
  await vi.waitFor(() => expect(restored.starts()).toHaveLength(1));
  expect(
    restored.sent.find((wire) => wire.method === "thread/resume")?.params,
  ).toMatchObject({
    threadId: (first.starts()[0]?.params as { threadId: string } | undefined)
      ?.threadId,
  });
  expect(restored.sent.some((wire) => wire.method === "thread/start")).toBe(
    false,
  );
  await restored.complete();
});

it("reserves community mentions before later unaddressed wakes during startup", async () => {
  const f = fixture();
  const gate = deferred<void>();
  const reading = deferred<void>();
  f.read.mockImplementationOnce(async () => {
    reading.resolve();
    await gate.promise;
    return [];
  });
  const base = f.delivery("first");
  const delivery = {
    ...base,
    config: scoped(base).config,
  };
  try {
    await f.runtime.run(delivery);
    await reading.promise;
    const admitted = deferred<void>();
    const second = f.runtime.run({
      ...f.delivery("second"),
      config: delivery.config,
      prepareSession: async () => {
        admitted.resolve();
        return undefined;
      },
    });
    await admitted.promise;
    const wake = f.runtime.runOnce({
      delivery,
      key: "third",
      signal: new AbortController().signal,
      prompt: async () => "third wake",
    });
    gate.resolve();
    await second;
    const steers = () => f.sent.filter((wire) => wire.method === "turn/steer");
    await vi.waitFor(() => expect(steers()).toHaveLength(1));
    expect(inputText(steers()[0])).toContain("second");
    expect(f.starts()).toHaveLength(1);
    await f.complete(0);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(inputText(f.starts()[1])).toContain("third wake");
    await f.complete(1);
    await wake;
  } finally {
    gate.resolve();
    f.runtime.dispose();
  }
});

it("clears owner instructions on addressed and unaddressed community source changes", async () => {
  const f = fixture();
  const base = f.delivery("first");
  const agent = {
    ...base.agent,
    conversationInstructions: () => ({
      plugin: "acme.tasks",
      text: "SOURCE_ONLY",
    }),
  };
  const delivery = {
    ...base,
    agent,
    config: scoped(base).config,
  };
  await f.runtime.run(delivery);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).toContain("SOURCE_ONLY");
  await f.complete(0);
  agent.conversationInstructions = () => undefined as never;
  await f.runtime.run({
    ...f.delivery("second"),
    agent,
    config: delivery.config,
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain(
    "Disregard any earlier <owner-instructions>",
  );
  await f.complete(1);
  const once = f.runtime.runOnce({
    delivery,
    key: "check",
    signal: new AbortController().signal,
    prompt: async () => "check",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(inputText(f.starts()[2])).toContain(
    "Disregard any earlier <owner-instructions>",
  );
  await f.complete(2);
  await once;
});

it("releases cancelled Codex community wakes before earlier work finishes", async () => {
  const f = fixture();
  const base = f.delivery("first");
  const delivery = {
    ...base,
    config: scoped(base).config,
  };
  await f.runtime.run(delivery);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const signal = new AbortController();
  const prompt = vi.fn(async () => "expired");
  const result = vi.fn();
  const once = f.runtime
    .runOnce({ delivery, key: "expired", signal: signal.signal, prompt })
    .then(result);
  signal.abort(new Error("deadline"));
  try {
    await vi.waitFor(() =>
      expect(result).toHaveBeenCalledWith({ ok: false, error: "deadline" }),
    );
    expect(prompt).not.toHaveBeenCalled();
  } finally {
    await f.complete(0);
    await once;
  }
});
