import { describe, expect, it, vi } from "vitest";
import type { AgentStore } from "../../features/agents/state";
import type { Agent, Delivery } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { McpHandler } from "../../features/host/service";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  owner,
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  WAKE_ID,
  pluginWake,
  asSoloChat,
  inputText,
  canvasHead,
  guestTarget,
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

describe("session actions", () => {
  const methods = (f: ReturnType<typeof fixture>) =>
    f.sent.flatMap((wire) => (wire.method ? [wire.method] : []));

  it("compacts immediately, and keeps the session active until an early interrupt ends its turn", async () => {
    const f = fixture();
    const delivery = f.delivery("first");
    const agent = {
      ...delivery.agent,
      config: delivery.config,
    } as unknown as Agent;
    const place = { channelId: "channel", root };
    await f.runtime.run(delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await expect(f.runtime.session(agent, place, "new")).rejects.toThrow(
      "active turn",
    );
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    const compacted = f.runtime
      .session(agent, place, "compact")
      .catch((error) => error);
    await vi.waitFor(() =>
      expect(methods(f)).toContain("thread/compact/start"),
    );
    expect(f.starts()).toHaveLength(1);
    expect(f.runtime.sessionState(agent, place)).toBe("compacting");
    await f.runtime.session(agent, place, "interrupt");
    expect(f.runtime.sessionState(agent, place)).toBe("compacting");
    const later = f.runtime.run(f.delivery("after interrupt"));
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "compact" } },
    });
    expect(await compacted).toBeInstanceOf(Error);
    await later;
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(
      f.sent.find((wire) => wire.method === "turn/interrupt")?.params,
    ).toEqual({ threadId: "thread-1", turnId: "compact" });
    expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-1" });
    await f.complete();
  });

  it("waits for a compact action to release its thread when its agent retires", async () => {
    const f = fixture();
    const delivery = f.delivery("first");
    const agent = {
      ...delivery.agent,
      config: delivery.config,
    } as unknown as Agent;
    const place = { channelId: "channel", root };
    await f.runtime.run(delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    const compacted = f.runtime
      .session(agent, place, "compact")
      .catch((error) => error);
    await vi.waitFor(() =>
      expect(methods(f)).toContain("thread/compact/start"),
    );
    const released = () =>
      f.sent.filter((wire) => wire.method === "thread/unsubscribe");
    const before = released().length;
    const cleanup = deferred<void>();
    f.held.set("thread/unsubscribe", cleanup.promise);
    let retired = false;
    const retirement = f.runtime.retire(pubkey).then(() => {
      retired = true;
    });
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "compact" } },
    });
    try {
      await vi.waitFor(() => expect(released()).toHaveLength(before + 1));
      expect(methods(f)).toContain("turn/interrupt");
      expect(retired).toBe(false);
    } finally {
      cleanup.resolve();
    }
    expect(await compacted).toBeInstanceOf(Error);
    await retirement;
    expect(f.runtime.sessions(pubkey)).toEqual([]);
    await f.runtime.run(f.delivery("after retirement"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    await f.complete();
  });

  it("resets durably without a message or its old status, and preserves the binding if the write fails", async () => {
    const f = fixture();
    const delivery = f.delivery("first");
    const agent = {
      ...delivery.agent,
      config: delivery.config,
    } as unknown as Agent;
    const place = { channelId: "channel", root };
    await f.runtime.run(delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    vi.spyOn(f.storage, "set").mockImplementationOnce(() => {
      throw new Error("Disk full");
    });
    await expect(f.runtime.session(agent, place, "new")).rejects.toThrow(
      "Disk full",
    );
    expect(f.runtime.sessions(pubkey)).toMatchObject([{ status: "Idle" }]);
    await f.runtime.run(f.delivery("still the old session"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-1" });
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    await f.runtime.session(agent, place, "new");
    expect(f.runtime.sessions(pubkey)).toEqual([]);
    expect(f.starts()).toHaveLength(2);
    expect(
      [...f.storage.values()].some((value) =>
        value.includes('"threadId":"thread-1"'),
      ),
    ).toBe(false);
    await f.runtime.run(f.delivery("new session"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(f.starts()[2]?.params).toMatchObject({ threadId: "thread-2" });
    await f.complete();
  });
});

it("updates Codex repository context from the agent’s captured community, including default restoration", async () => {
  let folder = "/code/codex";
  const repositories = vi.fn(
    () => `<community-repositories>${folder}</community-repositories>`,
  );
  const f = fixture([], undefined, false, {}, repositories);
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(repositories).toHaveBeenCalledWith(scope);
  expect(
    JSON.stringify(f.sent.filter((wire) => wire.method === "turn/start")),
  ).toContain("/code/codex");
  folder = "REPOS in your own workspace";
  await f.runtime.run(f.delivery("second", "d".repeat(64)));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const turns = f.sent.filter((wire) => wire.method === "turn/start");
  expect(JSON.stringify(turns.at(-1))).toContain("REPOS in your own workspace");
  expect(JSON.stringify(turns.at(-1))).not.toContain("/code/codex");
});

it.each([false, true])(
  "hands a guarded wake to Codex before completion (active=%s)",
  async (active) => {
    const f = fixture();
    if (active) {
      await f.runtime.run(f.delivery("first"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    }
    const accepted = vi.fn();
    await f.runtime.run({
      ...pluginWake(f, root),
      accepted,
      current: () => true,
    });
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce());
    const method = active ? "turn/steer" : "turn/start";
    expect(f.sent.filter((wire) => wire.method === method)).toHaveLength(1);
    await f.complete();
  },
);

it("does not steer a wake invalidated while active history loads", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const gate = deferred<EventData[]>();
  const reading = deferred<void>();
  f.read.mockImplementationOnce(() => {
    reading.resolve();
    return gate.promise;
  });
  let current = true;
  const accepted = vi.fn();
  const submitted = f.runtime.run({
    ...pluginWake(f, root),
    accepted,
    current: () => current,
  });
  await reading.promise;
  try {
    current = false;
  } finally {
    gate.resolve([]);
  }
  await submitted;
  await f.workingUntil.mock.calls.at(-1)?.[0];
  expect(accepted).not.toHaveBeenCalled();
  expect(f.sent.filter((wire) => wire.method === "turn/steer")).toEqual([]);
  await f.complete();
});

it.each(["stale", "aborted"] as const)(
  "drops a guarded wake %s during pending session save and permits the next request",
  async (change) => {
    let guest = fixture();
    let target = guestTarget(guest);
    guest.failures.set(
      "thread/resume",
      "no rollout found for thread id thread-1",
    );
    const gate = deferred<void>();
    const saving = deferred<void>();
    const saved = deferred<void>();
    const values = new Map<string, string>();
    const store: AgentStore = {
      keys: () => [...values.keys()],
      get: (key) => values.get(key) ?? null,
      read: async (key) => values.get(key) ?? null,
      scan: async () => Object.fromEntries(values),
      add: async (key, value) => {
        values.set(key, value);
        return value;
      },
      set: async (key, value) => {
        if (value?.includes('"pending":true')) {
          saving.resolve();
          await gate.promise;
        }
        if (value === null) values.delete(key);
        else values.set(key, value);
        if (value?.includes('"pending":true')) saved.resolve();
      },
    };
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      async () => target,
      store,
    );
    let current = true;
    const checked = deferred<void>();
    const accepted = vi.fn(() => checked.resolve());
    await f.runtime.run({
      ...pluginWake(f, root),
      accepted,
      current: () => {
        if (!current) checked.resolve();
        return current;
      },
    });
    await saving.promise;
    try {
      if (change === "aborted") {
        await target.dispose();
        guest = fixture();
        guest.failures.set(
          "thread/resume",
          "no rollout found for thread id thread-1",
        );
        target = guestTarget(guest);
      } else current = false;
    } finally {
      gate.resolve();
    }
    await saved.promise;
    if (change === "stale") await checked.promise;
    else
      await vi.waitFor(() =>
        expect(
          [...values.values()].some((value) =>
            value.includes('"pending":true'),
          ),
        ).toBe(false),
      );
    expect(accepted).not.toHaveBeenCalled();
    // This ordinary request is the completion barrier for the canceled job's lane.
    await f.runtime.run(f.delivery("ordinary request"));
    await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
    expect(inputText(guest.starts()[0])).toContain("ordinary request");
    expect(accepted).not.toHaveBeenCalled();
    await guest.complete();
  },
);

it("drops source output invalidated while compaction waits without blocking other work", async () => {
  const f = fixture();
  const first = f.delivery("first");
  const agent = { ...first.agent, config: first.config } as unknown as Agent;
  await f.runtime.run(first);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  const compacted = f.runtime.session(
    agent,
    { channelId: "channel", root },
    "compact",
  );
  await vi.waitFor(() =>
    expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(true),
  );
  let current = true;
  await f.runtime.run({ ...pluginWake(f, root), current: () => current });
  current = false;
  f.emit({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "compact" } },
  });
  f.emit({
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: "compact", status: "completed" },
    },
  });
  await compacted;
  await f.runtime.run(f.delivery("ordinary message"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain("ordinary message");
  expect(f.starts().some((w) => inputText(w).includes("CI failed: lint"))).toBe(
    false,
  );
  await f.complete(1);
});

it("queues an ordinary follow-up when a source is cancelled during startup history", async () => {
  const f = fixture();
  const gate = deferred<void>();
  const reading = deferred<void>();
  f.read.mockImplementationOnce(async () => {
    reading.resolve();
    await gate.promise;
    return [];
  });
  let current = true;
  await f.runtime.run({ ...pluginWake(f, root), current: () => current });
  await reading.promise;
  await f.runtime.run(f.delivery("ordinary follow-up"));
  current = false;
  gate.resolve();
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).toContain("ordinary follow-up");
  expect(f.sent.filter((w) => w.method === "turn/steer")).toHaveLength(0);
  await f.complete(0);
});

it.each(["plugin", "attention"] as const)(
  "delivers a rootless %s wake without publishing its anchor",
  async (type) => {
    const f = fixture();
    if (type === "plugin") f.soloChannels.add("channel");
    const delivery = pluginWake(f);
    const acknowledged = vi.fn();
    if (delivery.trigger.type !== "plugin")
      throw new Error("Expected plugin wake");
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead("Only Solo chats supply this"),
    );
    await f.runtime.run({
      ...delivery,
      acknowledged,
      trigger:
        type === "attention"
          ? { ...delivery.trigger, type: "attention", topLevel: true }
          : { ...delivery.trigger, topLevel: true },
      prepareSession: async (placement) => {
        expect(placement.source.root).toBeUndefined();
        return {
          session: {
            sessionKey: "wake",
            router: "example/tasks",
            association: {},
          },
        };
      },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledOnce());
    const input = JSON.stringify(f.starts()[0]?.params);
    if (type === "attention") {
      expect(input).not.toContain("<plugin-wake");
      expect(input).not.toContain("continuous personal chat");
      expect(input).toContain("unless the Interest instructions");
      expect(input).toContain("top-level");
      expect(input).not.toContain(WAKE_ID);
      expect(f.snapshot.session.canvas.read).not.toHaveBeenCalled();
    }
    f.exits.resolve(3);
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
      tags: expect.not.arrayContaining([expect.arrayContaining(["e"])]),
    });
    expect(JSON.stringify(f.publish.mock.calls)).not.toContain(WAKE_ID);
  },
);

it("drops standalone output invalidated while core memory loads", async () => {
  const f = fixture();
  let current = true;
  f.core.mockImplementationOnce(async () => {
    current = false;
    return null;
  });
  let finished = false;
  const running = f.runtime
    .runOnce({
      delivery: { ...f.delivery("output"), current: () => current },
      key: "source/check",
      signal: new AbortController().signal,
      prompt: async () => "cancelled output",
    })
    .finally(() => {
      finished = true;
    });
  await vi.waitFor(() => expect(finished || f.starts().length > 0).toBe(true));
  if (f.starts().length) await f.complete(0, "");
  await running;
  expect(f.starts()).toEqual([]);
  f.runtime.dispose();
});

it("allows an addressed channel turn to reply in an existing thread", async () => {
  const f = fixture();
  const delivery = pluginWake(f);
  if (delivery.trigger.type !== "plugin") throw new Error("fixture");
  await f.runtime.run({
    ...delivery,
    trigger: { ...delivery.trigger, type: "attention", topLevel: true },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.query.mockResolvedValue([
    {
      id: root,
      pubkey: owner,
      kind: 9,
      created_at: 1,
      tags: [["h", "channel"]],
      content: "Release thread",
    },
  ]);
  const reply = await f.tool("send", {
    audience: "everyone",
    text: "Release status",
    reply: root,
  });
  expect(reply?.result).toMatchObject({ success: true });
  expect(f.publish).toHaveBeenCalledWith(
    expect.objectContaining({
      tags: expect.arrayContaining([["e", root, "", "reply"]]),
    }),
    expect.any(Function),
  );
  await f.complete(0);
});

it("refuses a handoff from a channel-scoped Codex session to another of its channel's threads", async () => {
  const f = fixture();
  const handoff = vi.fn();
  f.events.push({
    id: "d".repeat(64),
    pubkey: owner,
    kind: 39000,
    content: "",
    created_at: 1,
    tags: [["d", "channel"]],
  } as EventData);
  const other = f.delivery("other thread", "e".repeat(64));
  if (other.trigger.type !== "mention") throw new Error("Expected mention");
  const first = f.delivery("@Codex hi");
  await f.runtime.run({
    ...first,
    agent: { ...first.agent, handoff } as Delivery["agent"],
    config: { ...(first.config as object), scope: "channel" },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const result = await f.tool("self_handoff", {
    channel: "channel",
    thread: other.trigger.event.id,
    text: "carry on",
  });
  expect(JSON.stringify(result?.result)).toContain(
    "That is this conversation.",
  );
  expect(handoff).not.toHaveBeenCalled();
});

it.each([true, false])(
  "hands a channel-level Codex wake into a thread only where the host says threads are apart (%s)",
  async (apart) => {
    const f = fixture();
    const handoff = vi.fn();
    f.events.push({
      id: "d".repeat(64),
      pubkey: owner,
      kind: 39000,
      content: "",
      created_at: 1,
      tags: [["d", "channel"]],
    } as EventData);
    const other = f.delivery("other thread", "e".repeat(64));
    if (other.trigger.type !== "mention") throw new Error("Expected mention");
    const delivery = pluginWake(f);
    if (delivery.trigger.type !== "plugin") throw new Error("fixture");
    await f.runtime.run({
      ...delivery,
      trigger: { ...delivery.trigger, type: "attention", topLevel: true },
      agent: {
        ...delivery.agent,
        handoff,
        threadsApart: () => apart,
      } as Delivery["agent"],
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const result = await f.tool("self_handoff", {
      channel: "channel",
      thread: other.trigger.event.id,
      text: "carry on",
    });
    if (apart) {
      expect(JSON.stringify(result?.result)).toContain("Queued self-handoff");
      expect(handoff).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "channel", root: "e".repeat(64) }),
      );
    } else {
      expect(JSON.stringify(result?.result)).toContain(
        "That is this conversation.",
      );
      expect(handoff).not.toHaveBeenCalled();
    }
  },
);

it("refuses a handoff from a thread-scoped Codex huddle turn into the same room", async () => {
  const f = fixture();
  f.huddleChannels.add("channel");
  const handoff = vi.fn();
  // Agents says a huddle room is one conversation.
  const threadsApart = vi.fn(() => false);
  f.events.push({
    id: "d".repeat(64),
    pubkey: owner,
    kind: 39000,
    content: "",
    created_at: 1,
    tags: [["d", "channel"]],
  } as EventData);
  const other = f.delivery("another message in the room", "e".repeat(64));
  if (other.trigger.type !== "mention") throw new Error("Expected mention");
  const first = f.delivery("@Codex hi", root);
  await f.runtime.run({
    ...first,
    agent: { ...first.agent, handoff, threadsApart } as Delivery["agent"],
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const result = await f.tool("self_handoff", {
    channel: "channel",
    thread: other.trigger.event.id,
    text: "carry on",
  });
  // The room's one session has no thread, so the host decides, and says no.
  expect(threadsApart).toHaveBeenCalledWith("channel");
  expect(JSON.stringify(result?.result)).toContain(
    "That is this conversation.",
  );
  expect(handoff).not.toHaveBeenCalled();
});

it("keeps callbacks live beside terminals and lets a title finish after its admission closes", async () => {
  let handler!: McpHandler;
  let enabled = true;
  const close = vi.fn(async () => {});
  const f = fixture([{}], undefined, false, {}, undefined, {
    serve: async (run) => {
      handler = run;
      return {
        url: "http://127.0.0.1:1/mcp",
        headers: [],
        close,
        closed: new Promise(() => {}),
      };
    },
    run: async () => (enabled ? { decision: "block", reason: "policy" } : {}),
  });
  asSoloChat(f);
  const named = vi.fn();
  await f.runtime.run({ ...f.delivery("@Codex title this"), named });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const title = f.sent.filter((wire) => wire.method === "thread/start")[1];
  expect(title?.params).toMatchObject({
    config: {
      mcp_servers: { buzz_native_hooks: { enabled: false } },
      "hooks.state": { dispatcher: { enabled: false } },
    },
  });
  const call = () =>
    handler({
      id: 1,
      method: "tools/call",
      params: { name: "PreToolUse", arguments: { session_id: "thread-1" } },
    });
  expect(await call()).toMatchObject({
    result: { content: [{ text: '{"decision":"block","reason":"policy"}' }] },
  });
  enabled = false;
  expect(await call()).toMatchObject({ result: { content: [{ text: "{}" }] } });
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(
    f.sent.some(
      (wire) => wire.method === "thread/backgroundTerminals/terminate",
    ),
  ).toBe(false);
  f.emit({
    method: "item/completed",
    params: {
      threadId: "thread-2",
      item: { type: "agentMessage", text: '{"title":"Still running"}' },
    },
  });
  f.emit({
    method: "turn/completed",
    params: {
      threadId: "thread-2",
      turn: { id: "turn-2", status: "completed" },
    },
  });
  await vi.waitFor(() => expect(named).toHaveBeenCalledWith("Still running"));
});

it.each([
  { features: { codex_hooks: false }, disabled: true },
  { features: { hooks: false, codex_hooks: true }, disabled: true },
  { features: { hooks: true, codex_hooks: false }, disabled: false },
])(
  "honors native hook flags $features before opening the bridge",
  async ({ features, disabled }) => {
    const serve = vi.fn(async () => ({
      url: "http://127.0.0.1:1/mcp",
      headers: [],
      close: async () => {},
      closed: new Promise<void>(() => {}),
    }));
    const f = fixture([], undefined, false, { features }, undefined, {
      serve,
      run: async () => ({}),
    });
    await f.runtime.run(f.delivery("@Codex hi"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(serve).toHaveBeenCalledTimes(disabled ? 0 : 1);
    const started = f.sent.find((wire) => wire.method === "thread/start");
    if (!started) throw new Error("No thread start");
    const config = (started.params as { config: Record<string, unknown> })
      .config;
    expect(config).not.toHaveProperty("features.hooks");
    expect(
      Object.hasOwn(config.mcp_servers as object, "buzz_native_hooks"),
    ).toBe(!disabled);
    expect(f.sent.some((wire) => wire.method === "hooks/list")).toBe(!disabled);
    await f.complete(0);
    await f.runtime.run(f.delivery("@Codex again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const resumed = f.sent.find((wire) => wire.method === "thread/resume")
      ?.params as { config: Record<string, unknown> };
    expect(resumed.config).not.toHaveProperty("features.hooks");
    expect(serve).toHaveBeenCalledTimes(disabled ? 0 : 2);
    await f.complete(1);
  },
);

it("keeps interrupting an idle existing conversation a no-op", async () => {
  const f = fixture();
  const delivery = f.delivery("first");
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  await f.runtime.run(delivery);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  await expect(
    f.runtime.session(agent, { channelId: "channel", root }, "interrupt"),
  ).resolves.toBeUndefined();
});
