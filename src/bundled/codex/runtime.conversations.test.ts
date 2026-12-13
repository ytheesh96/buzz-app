import { expect, it, vi } from "vitest";
import { fileStore } from "../../features/agents/state";
import type { Agent, Delivery } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { Wire } from "./rpc";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  second,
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

it.each([false, true])(
  "keeps steered request delivery independent of an older send failing: %s",
  async (olderFails) => {
    const f = fixture();
    await f.runtime.run(f.delivery("first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const held = deferred<void>();
    const publishing = deferred<void>();
    f.publish.mockImplementationOnce(async (event) => {
      publishing.resolve();
      await held.promise;
      if (olderFails) throw new Error("old delivery denied");
      return { ...(event as object), id: "d".repeat(64) };
    });
    const started = f.starts()[0];
    if (!started) throw new Error("Expected started turn");
    f.emit({
      id: "held-delivery",
      method: "item/tool/call",
      params: {
        threadId: (started.params as { threadId: string }).threadId,
        turnId: "turn-1",
        callId: "held-delivery",
        namespace: "buzz",
        tool: "send",
        arguments: { audience: "everyone", text: "first answer", final: true },
      },
    });
    try {
      await publishing.promise;
      const acknowledged = vi.fn();
      await f.runtime.run({
        ...f.delivery("new request"),
        step: vi.fn(),
        acknowledged,
      });
      await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledOnce());
      if (!olderFails)
        f.publish.mockRejectedValueOnce(new Error("new delivery denied"));
      expect(
        (
          await f.tool("send", {
            audience: "everyone",
            text: "new answer",
            final: true,
          })
        )?.result,
      ).toMatchObject({ success: olderFails });
    } finally {
      held.resolve();
    }
    await vi.waitFor(() =>
      expect(
        f.sent.find((wire) => wire.id === "held-delivery" && !wire.method)
          ?.result,
      ).toMatchObject({ success: !olderFails }),
    );
    await f.complete(0, "");
    await expect(f.workingUntil.mock.calls[1]?.[0]).resolves.toEqual(
      olderFails ? { ok: true } : { ok: false, error: "new delivery denied" },
    );
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe(
        olderFails ? "Idle" : "Needs attention",
      ),
    );
  },
);

it.each(["local", "target"])(
  "delivers %s command notices to activity without rebuilding the session list",
  async (location) => {
    const guest = location === "target" ? fixture() : undefined;
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      guest && (async () => guestTarget(guest)),
    );
    const process = guest ?? f;
    const acknowledged = vi.fn();
    await f.runtime.run({ ...f.delivery("first"), acknowledged });
    await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey).at(-1)?.status).toBe("Working"),
    );
    const started = process.starts()[0];
    if (!started) throw new Error("Expected started turn");
    const threadId = (started.params as { threadId: string }).threadId;
    const step = (command: string) =>
      process.emit({
        method: "item/started",
        params: { threadId, item: { type: "commandExecution", command } },
      });
    const notified = vi.fn(() => f.runtime.sessions(pubkey).at(-1));
    const listed = vi.fn(() => f.runtime.sessions(pubkey).at(-1)?.status);
    f.runtime.subscribe(notified);
    f.runtime.subscribeSessions(listed);
    step("ls");
    // A repeated observation of the newest session notifies no one.
    step("ls");
    expect(notified).toHaveBeenCalledOnce();
    expect(notified).toHaveLastReturnedWith(
      expect.objectContaining({
        status: "Working",
        detail: "ls",
      }),
    );
    step("pwd");
    expect(notified).toHaveBeenCalledTimes(2);
    expect(notified).toHaveLastReturnedWith(
      expect.objectContaining({
        status: "Working",
        detail: "pwd",
      }),
    );
    // A listing shows statuses and saved conversations, not details.
    expect(listed).not.toHaveBeenCalled();
    await process.complete(0, "done");
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey).at(-1)?.status).not.toBe("Working"),
    );
    expect(listed).toHaveLastReturnedWith("Idle");
  },
);

it("publishes matching command notices from different sessions in activity order", async () => {
  const f = fixture();
  const acknowledged = vi.fn();
  await f.runtime.run({ ...f.delivery("first"), acknowledged });
  await f.runtime.run({
    ...f.delivery("second", "e".repeat(64)),
    acknowledged,
  });
  await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => {
    expect(f.runtime.sessions(pubkey).map(({ status }) => status)).toEqual([
      "Working",
      "Working",
    ]);
  });
  const [first, second] = f
    .starts()
    .map(({ params }) => (params as { threadId: string }).threadId);
  const step = (threadId: string | undefined) => {
    if (!threadId) throw new Error("Expected started turn");
    f.emit({
      method: "item/started",
      params: { threadId, item: { type: "commandExecution", command: "ls" } },
    });
  };
  const observed = vi.fn(() =>
    f.runtime.sessions(pubkey).map(({ key, detail }) => ({ key, detail })),
  );
  f.runtime.subscribe(observed);
  const firstKey = JSON.stringify(["channel", root]);
  const secondKey = JSON.stringify(["channel", "e".repeat(64)]);
  step(first);
  step(second);
  expect(observed).toHaveLastReturnedWith([
    { key: firstKey, detail: "ls" },
    { key: secondKey, detail: "ls" },
  ]);
  step(first);
  expect(observed).toHaveBeenCalledTimes(3);
  expect(observed).toHaveLastReturnedWith([
    { key: secondKey, detail: "ls" },
    { key: firstKey, detail: "ls" },
  ]);
  await f.complete(0, "");
  await f.complete(1, "");
});

it("refreshes a saved conversation when its remote command notice repeats", async () => {
  vi.setSystemTime(1000);
  const saving = deferred<void>();
  const release = deferred<void>();
  const store = fileStore(new Map(), async (_key, value) => {
    if (value?.includes('"threadId"') && !value.includes('"pending":true')) {
      saving.resolve();
      await release.promise;
    }
  });
  const guest = fixture();
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => guestTarget(guest),
    store,
  );
  const step = (threadId: string) =>
    guest.emit({
      method: "item/started",
      params: { threadId, item: { type: "commandExecution", command: "ls" } },
    });
  const write = guest.process.write;
  guest.process.write = async (data) => {
    const wire: Wire = JSON.parse(data);
    if (wire.method === "turn/start") {
      step((wire.params as { threadId: string }).threadId);
      vi.setSystemTime(2000);
    }
    return write(data);
  };
  const listed = vi.fn(() => f.runtime.conversations(pubkey)[0]?.at);
  f.runtime.subscribeSessions(listed);
  const started = f.runtime.run(f.delivery("start"));
  try {
    await saving.promise;
    expect(listed).toHaveLastReturnedWith(1000);
    const wire = guest.starts()[0];
    if (!wire) throw new Error("Expected started turn");
    step((wire.params as { threadId: string }).threadId);
    expect(listed).toHaveLastReturnedWith(2000);
  } finally {
    release.resolve();
    await started;
    await guest.complete(0, "");
    await f.runtime.retire(pubkey);
    vi.useRealTimers();
  }
});

it.each([
  { outcome: "accepted", dm: false },
  { outcome: "rejected", dm: false },
  { outcome: "accepted", dm: true },
  { outcome: "rejected", dm: true },
])(
  "moves activity only after steering is accepted: $outcome, dm=$dm",
  async ({ outcome, dm }) => {
    const f = fixture();
    if (dm)
      f.snapshot.session.channels.list = () => ({
        status: "ready",
        channels: [{ id: "channel", name: "DM", channelType: "dm" }],
      });
    const delivery = (text: string) => {
      const request = f.delivery(text);
      if (dm && request.trigger.type === "mention")
        request.trigger.event.tags = [["h", "channel"]];
      return request;
    };
    const first = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
    const next = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
    await f.runtime.run({ ...delivery("first"), ...first });
    await vi.waitFor(() => expect(first.acknowledged).toHaveBeenCalledOnce());
    const started = f.starts()[0];
    if (!started) throw new Error("Expected started turn");
    const threadId = (started.params as { threadId: string }).threadId;
    const step = (command: string) =>
      f.emit({
        method: "item/started",
        params: { threadId, item: { type: "commandExecution", command } },
      });
    step("sleep 20");
    expect(first.step).toHaveBeenLastCalledWith("Shell", "sleep", undefined);
    const requested = deferred<void>();
    const response = deferred<void>();
    const write = f.process.write;
    f.process.write = async (data) => {
      const wire: Wire = JSON.parse(data);
      if (wire.method !== "turn/steer") return write(data);
      if (wire.id === undefined) throw new Error("Expected steering RPC id");
      requested.resolve();
      await response.promise;
      if (outcome === "rejected") {
        f.emit({
          id: wire.id,
          error: { code: -32000, message: "Cannot accept follow-up" },
        });
        return;
      }
      await write(data);
    };
    try {
      await f.runtime.run({ ...delivery("follow-up"), ...next });
      await requested.promise;
      step("ls");
      expect(first.step).toHaveBeenLastCalledWith("Shell", "ls", undefined);
      expect(first.superseded).not.toHaveBeenCalled();
      expect(next.acknowledged).not.toHaveBeenCalled();
      expect(next.step).not.toHaveBeenCalled();
      response.resolve();
      if (outcome === "accepted") {
        await vi.waitFor(() =>
          expect(next.acknowledged).toHaveBeenCalledOnce(),
        );
        expect(first.superseded).toHaveBeenCalledOnce();
        step("pwd");
        expect(next.step).toHaveBeenLastCalledWith("Shell", "pwd", undefined);
        expect(first.step).toHaveBeenLastCalledWith("Shell", "ls", undefined);
        await f.tool("send", {
          audience: "everyone",
          text: "Updated answer",
          final: true,
        });
        for (const [done] of f.workingUntil.mock.calls)
          await expect(done).resolves.toEqual({ ok: true });
      } else {
        await expect(f.workingUntil.mock.calls[1]?.[0]).resolves.toMatchObject({
          ok: false,
        });
        expect(first.superseded).not.toHaveBeenCalled();
        expect(next.acknowledged).not.toHaveBeenCalled();
        step("pwd");
        expect(first.step).toHaveBeenLastCalledWith("Shell", "pwd", undefined);
        await f.tool("send", {
          audience: "everyone",
          text: "Original answer",
          final: true,
        });
        await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
          ok: true,
        });
      }
      await f.complete();
      await vi.waitFor(() =>
        expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
      );
    } finally {
      response.resolve();
    }
  },
);

it.each(["stream", "dm"])(
  "keeps each thread's activity in a shared %s session and does not move it to watches",
  async (channelType) => {
    const f = fixture();
    f.snapshot.session.channels.list = () => ({
      status: "ready",
      channels: [{ id: "channel", name: "test", channelType }],
    });
    const first = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
    const second = {
      step: vi.fn(),
      acknowledged: vi.fn(),
      superseded: vi.fn(),
    };
    const delivery = (text: string, threadRoot: string) => {
      const d = f.delivery(text, threadRoot);
      return { ...d, config: { ...(d.config as object), scope: "channel" } };
    };
    await f.runtime.run({ ...delivery("first thread", root), ...first });
    await vi.waitFor(() => expect(first.acknowledged).toHaveBeenCalledOnce());
    await f.runtime.run({
      ...delivery("second thread", "e".repeat(64)),
      ...second,
    });
    await vi.waitFor(() => expect(second.acknowledged).toHaveBeenCalledOnce());
    expect(first.superseded).not.toHaveBeenCalled();
    const watch = delivery("watched message", root);
    if (watch.trigger.type !== "mention") throw new Error("Expected mention");
    const watched = {
      step: vi.fn(),
      acknowledged: vi.fn(),
      superseded: vi.fn(),
    };
    f.wake({
      ...watch,
      ...watched,
      trigger: {
        type: "watch",
        event: watch.trigger.event,
        slug: "watch/test",
        watch: {
          type: "event",
          enabled: true,
          interest_id: "test",
          since: 0,
          channels: "all",
          kinds: [9],
        },
      },
    });
    // The watch runs as a one-off turn of its own, never steered into a
    // conversation; this one has no saved watch, so it does not run at all.
    const wakeDone = f.workingUntil.mock.calls.at(-1)?.[0];
    await expect(wakeDone).resolves.toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(f.sent.filter((w) => w.method === "turn/steer")).toHaveLength(1),
    );
    expect(f.sent.filter((w) => w.method === "thread/start")).toHaveLength(1);
    // A tool call waits for the steering chain, establishing that it was taken.
    await f.tool("send", {
      audience: "everyone",
      text: "Progress",
      final: false,
    });
    const started = f.starts()[0];
    if (!started) throw new Error("Expected started turn");
    const threadId = (started.params as { threadId: string }).threadId;
    f.emit({
      method: "item/started",
      params: { threadId, item: { type: "reasoning" } },
    });
    expect(first.step).toHaveBeenLastCalledWith(
      "Thinking",
      undefined,
      undefined,
    );
    expect(second.step).toHaveBeenLastCalledWith(
      "Thinking",
      undefined,
      undefined,
    );
    expect(first.superseded).not.toHaveBeenCalled();
    expect(second.superseded).not.toHaveBeenCalled();
    expect(watched.acknowledged).not.toHaveBeenCalled();
    expect(watched.step).not.toHaveBeenCalled();
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
    );
  },
);

it("delivers pending owner steering after a final send and posts its own answer", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const gate = deferred<EventData[]>();
  f.read.mockImplementationOnce(() => gate.promise);
  await f.runtime.run(f.delivery("new request"));
  try {
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
    await f.tool("send", {
      audience: "everyone",
      text: "prior answer",
      final: true,
    });
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(false);
  } finally {
    gate.resolve([]);
  }
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "turn/steer")).toBe(true),
  );
  // The prior answer settles only the first request.
  let steered = false;
  void Promise.resolve(f.workingUntil.mock.calls[1]?.[0]).then(() => {
    steered = true;
  });
  await f.workingUntil.mock.calls[0]?.[0];
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(steered).toBe(false);
  await f.complete(0, "NEW ANSWER");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  expect(
    f.publish.mock.calls.map(
      ([event]) => (event as { content: string }).content,
    ),
  ).toEqual(["prior answer", "NEW ANSWER"]);
});

it("lets go of a rejected steering mention without ending the running turn", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const write = f.process.write;
  vi.spyOn(f.process, "write").mockImplementation(async (data) => {
    const wire: Wire = JSON.parse(data);
    if (wire.method !== "turn/steer" || wire.id == null) return write(data);
    f.sent.push(wire);
    f.emit({ id: wire.id, error: { code: -32600, message: "model busy" } });
  });
  await f.runtime.run(f.delivery("new request"));
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: expect.stringContaining("Steering was not accepted: model busy"),
  });
  // The rejection answers the mention; the turn it could not join works on.
  let working = false;
  let rejected = false;
  void Promise.resolve(f.workingUntil.mock.calls[0]?.[0]).then(() => {
    working = true;
  });
  void Promise.resolve(f.workingUntil.mock.calls[1]?.[0]).then(() => {
    rejected = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.workingUntil).toHaveBeenCalledTimes(2);
  expect(rejected).toBe(true);
  expect(working).toBe(false);
  expect(f.starts()).toHaveLength(1);
  await f.complete(0, "FIRST ANSWER");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  expect(working).toBe(true);
  expect(
    f.publish.mock.calls.map(
      ([event]) => (event as { content: string }).content,
    ),
  ).toEqual([
    expect.stringContaining("Steering was not accepted"),
    "FIRST ANSWER",
  ]);
});

it("keeps a rejected steering mention's notes for the next turn, ahead of newer ones", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const write = f.process.write;
  vi.spyOn(f.process, "write").mockImplementation(async (data) => {
    const wire: Wire = JSON.parse(data);
    if (wire.method !== "turn/steer" || wire.id == null) return write(data);
    pending.channel = [...(pending.channel ?? []), "(newer)"];
    f.emit({ id: wire.id, error: { code: -32600, message: "model busy" } });
  });
  const pending: Record<string, string[]> = {
    channel: ["(I interrupted your reply)"],
  };
  const notes = vi.fn((at: string) => (pending[at] ?? []).splice(0));
  const restoreNotes = vi.fn((at: string, kept: readonly string[]) => {
    pending[at] = [...kept, ...(pending[at] ?? [])];
  });
  const delivery = f.delivery("new request");
  await f.runtime.run({
    ...delivery,
    agent: { ...delivery.agent, notes, restoreNotes },
  });
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(pending.channel).toEqual(["(I interrupted your reply)", "(newer)"]);
});

it("keeps the notes of a turn Codex refused to start for the next", async () => {
  const f = fixture();
  const write = f.process.write;
  vi.spyOn(f.process, "write").mockImplementation(async (data) => {
    const wire: Wire = JSON.parse(data);
    if (wire.method !== "turn/start" || wire.id == null) return write(data);
    f.sent.push(wire);
    f.emit({ id: wire.id, error: { code: -32600, message: "model busy" } });
  });
  const pending: Record<string, string[]> = {
    channel: ["(I interrupted your reply)"],
  };
  const notes = vi.fn((at: string) => (pending[at] ?? []).splice(0));
  const restoreNotes = vi.fn((at: string, kept: readonly string[]) => {
    pending[at] = [...kept, ...(pending[at] ?? [])];
  });
  const delivery = f.delivery("work");
  await f.runtime.run({
    ...delivery,
    agent: { ...delivery.agent, notes, restoreNotes },
  });
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: expect.stringContaining("model busy"),
  });
  expect(pending.channel).toEqual(["(I interrupted your reply)"]);
});

it.each([
  ["send", {}],
  ["reply_in_subthread", { parent: root }],
])(
  "finishes a final %s normally and preserves the agent's background terminals",
  async (name, extra) => {
    const f = fixture([{ processId: "dev-server" }]);
    await f.runtime.run(f.delivery("start server"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const reply = await f.tool(name, {
      ...extra,
      audience: "everyone",
      text: "http://localhost:3000",
      final: true,
    });
    expect(reply?.result).toMatchObject({ success: true });
    expect(f.publish).toHaveBeenCalledTimes(1);
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Working");
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(false);
    // The request is answered, so it stops counting as working before Codex's
    // closing model call ends the turn.
    await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
      ok: true,
    });
    const threadId = (f.starts()[0]?.params as { threadId: string } | undefined)
      ?.threadId;
    f.emit({
      method: "turn/completed",
      params: { threadId, turn: { id: "turn-1", status: "completed" } },
    });
    await vi.waitFor(() =>
      expect(f.sent.some((wire) => wire.method === "thread/unsubscribe")).toBe(
        true,
      ),
    );
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle");
    expect(
      f.sent.some((wire) =>
        wire.method?.startsWith("thread/backgroundTerminals/"),
      ),
    ).toBe(false);
    expect(f.process.end).not.toHaveBeenCalled();
    expect(f.publish).toHaveBeenCalledTimes(1);
  },
);

it("ends a file read still in flight at turn end without sending it", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const started = deferred<void>();
  const gate = deferred<Uint8Array<ArrayBuffer>>();
  f.launcher.readFile.mockImplementationOnce(async () => {
    started.resolve();
    return gate.promise;
  });
  const reading = f.tool("send", {
    audience: "everyone",
    path: "answer.txt",
    final: true,
  });
  await started.promise;
  f.interrupt();
  try {
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Interrupted"),
    );
  } finally {
    gate.resolve(new TextEncoder().encode("late"));
  }
  expect((await reading)?.result).toMatchObject({ success: false });
  expect(f.publish).toHaveBeenCalledTimes(1);
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: expect.stringContaining("turn was interrupted"),
  });
});

it("lists readable saved conversations newest first from storage, and moves a started one to the front", async () => {
  const f = fixture();
  const thread = JSON.stringify(["channel", root]);
  const channel = JSON.stringify(["channel", "channel"]);
  const elsewhere = JSON.stringify(["unlisted", root]);
  f.storage.set(
    `buzz.codex.sessions.v22:${scope}:${pubkey}`,
    JSON.stringify({
      [channel]: { threadId: "before-timestamps", workspace: "/w" },
      [thread]: { threadId: "older", workspace: "/w", at: 1 },
      [elsewhere]: { threadId: "newer", workspace: "/w", at: 2 },
      "not a key": { threadId: "ignored", workspace: "/w", at: 3 },
    }),
  );
  expect(f.runtime.conversations(pubkey)).toEqual([
    {
      key: thread,
      channelId: "channel",
      name: "test",
      channelType: "stream",
      root,
      threadId: "older",
      at: 1,
    },
    {
      key: channel,
      channelId: "channel",
      name: "test",
      channelType: "stream",
      threadId: "before-timestamps",
    },
  ]);
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const [latest] = f.runtime.conversations(pubkey);
  expect(latest?.at).toBeGreaterThan(2);
  const stored = Object.keys(
    JSON.parse(
      f.storage.get(`buzz.codex.sessions.v22:${scope}:${pubkey}`) ?? "{}",
    ),
  );
  expect(stored.at(-1)).toBe(latest?.key);
  await f.complete();
});

it("updates subscribed sessions for channel access changes and ignores message activity", () => {
  const f = fixture([], undefined, true);
  const sessions = f.pluginSessions;
  if (!sessions) throw new Error("Expected Codex session registration");
  f.storage.set(
    `buzz.codex.sessions.v22:${scope}:${pubkey}`,
    JSON.stringify({
      [JSON.stringify(["channel", root])]: {
        threadId: "saved",
        workspace: "/w",
      },
    }),
  );
  const visible = [{ channelId: "channel", root }];
  try {
    expect(sessions.list(pubkey)).toEqual(visible);
    const observed = vi.fn(() => sessions.list(pubkey));
    sessions.subscribe(observed);
    const channelList = vi.spyOn(f.snapshot.session.channels, "list");
    const channelSummary = vi.fn(() => undefined);
    Object.assign(f.snapshot.session.channels, { get: channelSummary });
    f.recordChannelActivity();
    expect(observed).not.toHaveBeenCalled();
    expect(channelList).not.toHaveBeenCalled();
    expect(channelSummary).not.toHaveBeenCalled();
    f.hiddenChannels.add("channel");
    f.notifyChannels();
    expect(observed).toHaveReturnedWith([]);
    observed.mockClear();
    channelList.mockClear();
    channelSummary.mockClear();
    f.recordChannelActivity();
    expect(observed).not.toHaveBeenCalled();
    expect(channelList).not.toHaveBeenCalled();
    expect(channelSummary).not.toHaveBeenCalled();
    f.hiddenChannels.delete("channel");
    f.notifyChannels();
    expect(observed).toHaveReturnedWith(visible);
    observed.mockClear();
    f.hiddenChannels.add("channel");
    f.notifyChannels();
    expect(observed).toHaveReturnedWith([]);
    observed.mockClear();
    f.hiddenChannels.delete("channel");
    const notifyOldSession = f.replaceChannelSession();
    expect(observed).toHaveReturnedWith(visible);
    observed.mockClear();
    f.hiddenChannels.add("channel");
    notifyOldSession();
    expect(observed).not.toHaveBeenCalled();
    f.notifyChannels();
    expect(observed).toHaveReturnedWith([]);
  } finally {
    f.pluginDispose();
  }
});

it("always offers the attention tools, on search, keeps the thread when attention goes off, and says so in the turn", async () => {
  const f = fixture();
  f.attention.on = true;
  f.objects.set("interest/ops", {
    type: "interest",
    instructions: "Watch ops",
  });
  await f.runtime.run(f.delivery("@Codex with attention"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const thread = (index: number) =>
    f.sent.filter((wire) => wire.method === "thread/start")[index]?.params as {
      developerInstructions: string;
      dynamicTools: {
        description: string;
        tools: { name: string; deferLoading?: boolean }[];
      }[];
    };
  const names = (index: number) =>
    thread(index)?.dynamicTools[0]?.tools.map((tool) => tool.name) ?? [];
  expect(names(0)).toEqual(expect.arrayContaining(["send", "interest_show"]));
  // The Buzz tools are listed up front, and the attention tools, with their
  // guidance, once the model searches for them.
  const deferred = (name: string) =>
    thread(0)?.dynamicTools[0]?.tools.find((tool) => tool.name === name)
      ?.deferLoading;
  expect(deferred("send")).toBe(undefined);
  expect(deferred("interest_show")).toBe(true);
  expect(thread(0)?.dynamicTools[0]?.description).toContain("attention");
  expect(thread(0)?.developerInstructions).not.toContain("## Attention");
  const start = f.starts()[0]?.params as { input: { text: string }[] };
  expect(start.input[0]?.text).toMatch(
    /<attention>\nHandle the work that caused this turn/,
  );
  // An attention call goes to the agent's attention, through the shared tools.
  const shown = await f.tool("interest_show", { id: "ops" });
  expect(JSON.stringify(shown?.result)).toContain("Watch ops");
  // Turned off mid-turn, the listed tools refuse rather than write.
  f.attention.on = false;
  const refused = await f.tool("interest_remove", {
    id: "ops",
    expected_state: "object-v1:test",
  });
  expect(JSON.stringify(refused?.result)).toContain("Attention is off");
  expect(f.attentionWrite).not.toHaveBeenCalled();
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // Off, the thread is resumed with the same tools and instructions; only
  // the turn says that attention is off.
  await f.runtime.run(f.delivery("@Codex without attention"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.sent.filter((wire) => wire.method === "thread/start")).toHaveLength(
    1,
  );
  expect(f.sent.filter((wire) => wire.method === "thread/resume")).toHaveLength(
    1,
  );
  const next = f.starts()[1]?.params as { input: { text: string }[] };
  expect(next.input[0]?.text).toMatch(
    /<attention>\nAttention is off on this device/,
  );
  expect(next.input[0]?.text).not.toContain("Handle the work");
  const off = await f.tool("interest_show", { id: "ops" }, 1);
  expect(JSON.stringify(off)).toContain("Attention is off");
  await f.complete(1);
});

it("starts a turn with many plugin tools and can call the last tool", async () => {
  const f = fixture();
  const call = vi.fn(async () => "done");
  for (let index = 0; index < 100; index++) {
    f.added.push({
      name: `example_plugin_action_${index}`,
      description: "Run a plugin action.",
      inputSchema: { type: "object" },
      call,
    });
  }
  await f.runtime.run(f.delivery("Run a plugin action"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const thread = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as {
    dynamicTools: {
      description: string;
      tools: { name: string; deferLoading?: boolean }[];
    }[];
  };
  const namespace = thread.dynamicTools[0];
  expect(namespace?.description.length).toBeLessThanOrEqual(1024);
  expect(
    namespace?.tools.filter(({ name }) => name.startsWith("example_plugin_")),
  ).toHaveLength(100);
  expect(namespace?.tools.at(-1)).toMatchObject({
    name: "example_plugin_action_99",
    deferLoading: true,
  });
  const reply = await f.tool("example_plugin_action_99", {});
  expect(JSON.stringify(reply?.result)).toContain("done");
  expect(call).toHaveBeenCalledOnce();
  await f.complete();
});

it.each(["complete", "stop-external", "stop-publish"])(
  "keeps an added tool bound to its request across a wait: %s",
  async (outcome) => {
    vi.useFakeTimers();
    const stop = outcome !== "complete";
    const f = fixture();
    const entered = deferred<void>();
    const release = deferred<void>();
    const signals: AbortSignal[] = [];
    f.added.push({
      name: "notes_write",
      description: "Write a note.",
      inputSchema: { type: "object" },
      async call(client, _context, args) {
        if (args.wait) entered.resolve();
        if (!client.signal) throw new Error("No request cancellation signal");
        const signal = client.signal;
        signals.push(signal);
        if (args.wait) {
          await release.promise;
        }
        if (outcome !== "stop-publish") signal.throwIfAborted();
        await client.publish({ kind: 1, content: String(args.text), tags: [] });
        return "saved";
      },
    });
    const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
    await f.runtime.run({ ...f.delivery("write"), interruptible });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.emit({
      id: "held-note",
      method: "item/tool/call",
      params: {
        threadId: (f.starts()[0]?.params as { threadId: string } | undefined)
          ?.threadId,
        turnId: "turn-1",
        namespace: "buzz",
        callId: "held-note",
        tool: "notes_write",
        arguments: { wait: true, text: "first" },
      },
    });
    try {
      await entered.promise;
      expect(signals[0]?.aborted).toBe(false);
      if (stop) {
        const accepted = deferred<void>();
        f.held.set("turn/interrupt", accepted.promise);
        const stopping = interruptible.mock.calls[0]?.[0]();
        try {
          // Stop fences the callback before the process answers it.
          expect(signals[0]?.aborted).toBe(true);
        } finally {
          accepted.resolve();
        }
        await stopping;
        await vi.waitFor(() =>
          expect(
            f.sent.some(
              (wire) => wire.method === "thread/backgroundTerminals/list",
            ),
          ).toBe(true),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await f.runtime.run(f.delivery("write again"));
        await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
        expect(
          JSON.stringify(await f.tool("notes_write", { text: "next" })),
        ).toContain("saved");
        expect(signals[1]?.aborted).toBe(false);
      }
    } finally {
      release.resolve();
    }
    await vi.waitFor(() =>
      expect(
        f.sent.some((wire) => wire.id === "held-note" && !wire.method),
      ).toBe(true),
    );
    const reply = JSON.stringify(
      f.sent.find((wire) => wire.id === "held-note" && !wire.method),
    );
    expect(reply).toContain(stop ? "The owner stopped the turn" : "saved");
    expect(
      f.publish.mock.calls.map(
        ([event]) => (event as { content: string }).content,
      ),
    ).toEqual(stop ? ["next"] : ["first"]);
    await f.complete(undefined, "");
  },
);

it("offers the tools plugins add, runs them as the agent here, and starts a new thread when they change", async () => {
  const f = fixture();
  const call = vi.fn(async () => "created");
  f.added.push({
    name: "tasks_create",
    description: "Create a task.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
    call,
  });
  await f.runtime.run(f.delivery("@Codex make a task"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const names = (index: number) =>
    (
      f.sent.filter((wire) => wire.method === "thread/start")[index]?.params as
        | {
            dynamicTools: {
              tools: { name: string; deferLoading?: boolean }[];
            }[];
          }
        | undefined
    )?.dynamicTools[0]?.tools;
  expect(names(0)?.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(["send", "tasks_create"]),
  );
  // A plugin's tool loads on search.
  expect(
    names(0)?.find((tool) => tool.name === "tasks_create")?.deferLoading,
  ).toBe(true);
  const reply = await f.tool("tasks_create", { title: "Ship it" });
  expect(JSON.stringify(reply?.result)).toContain("created");
  expect(call).toHaveBeenCalledWith(
    expect.objectContaining({ pubkey }),
    { channel: "channel", root },
    { title: "Ship it" },
  );
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // Unchanged, the thread resumes with the tools it has.
  await f.runtime.run(f.delivery("@Codex again"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.sent.filter((wire) => wire.method === "thread/resume")).toHaveLength(
    1,
  );
  const saved = JSON.parse(
    f.storage.get(`buzz.codex.sessions.v22:${scope}:${pubkey}`) ?? "{}",
  );
  expect(Object.values(saved)).toEqual([
    expect.objectContaining({ tools: expect.any(String) }),
  ]);
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // Removed, resuming would keep the old tool, so a new thread starts.
  f.added.length = 0;
  await f.runtime.run(f.delivery("@Codex once more"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(f.sent.filter((wire) => wire.method === "thread/resume")).toHaveLength(
    1,
  );
  expect(names(1)?.map((tool) => tool.name)).not.toContain("tasks_create");
  const gone = await f.tool("tasks_create", { title: "Late" });
  expect(JSON.stringify(gone)).toContain("No active Buzz tool");
  expect(call).toHaveBeenCalledTimes(1);
  await f.complete();
});

it("runs a watch or timer as a one-off ephemeral turn with the attention tools, and saves nothing", async () => {
  const f = fixture();
  f.attention.on = true;
  f.objects.set("interest/ops", {
    type: "interest",
    instructions: "Watch ops",
  });
  const watch = {
    type: "event",
    enabled: true,
    interest_id: "ops",
    since: 0,
    channels: "all",
    kinds: [9],
  } as const;
  f.objects.set("watch/deploys", watch);
  const base = f.delivery("someone else's message");
  if (base.trigger.type !== "mention") throw new Error("Expected mention");
  const event = { ...base.trigger.event, pubkey: "f".repeat(64) };
  const acknowledged = vi.fn();
  f.wake({
    ...base,
    acknowledged,
    trigger: { type: "watch", event, slug: "watch/deploys", watch },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const started = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as {
    ephemeral?: boolean;
    dynamicTools: { tools: { name: string }[] }[];
  };
  expect(started.ephemeral).toBe(true);
  expect(started.dynamicTools[0]?.tools.map((tool) => tool.name)).toContain(
    "watch_update",
  );
  const text = (
    f.starts()[0]?.params as { input: { text: string }[] } | undefined
  )?.input[0]?.text;
  expect(text).toContain(
    '<watch-task>\nThis turn was started by watch "deploys"',
  );
  expect(text).toContain('<interest id="ops">\nWatch ops\n</interest>');
  expect(text).toContain("<observed-message>");
  expect(text).toMatch(/<attention>\nHandle the work/);
  // The observed author is not the owner, and the watch still runs; it
  // answers no one, so `send` has no default destination.
  const send = await f.tool("send", { audience: "everyone", text: "x" });
  expect(send?.result).toMatchObject({
    success: false,
    contentItems: [{ text: "channel is required here." }],
  });
  expect(f.publish).not.toHaveBeenCalled();
  const shown = await f.tool("interest_show", { id: "ops" });
  expect(JSON.stringify(shown?.result)).toContain("Watch ops");
  await f.complete(0, "");
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: true,
  });
  expect(acknowledged).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "thread/unsubscribe")).toBe(
      true,
    ),
  );
  expect(f.runtime.sessions(pubkey)).toEqual([]);
  expect([...f.storage.values()].join()).not.toContain("thread-1");
  // After the turn, its tools no longer answer.
  const late = await f.tool("interest_show", { id: "ops" }, 0);
  expect(JSON.stringify(late)).toContain("No active Buzz tool");
  // A timer runs the same way, on a thread of its own.
  const timer = {
    type: "timer",
    enabled: true,
    interest_id: "ops",
    prompt: "Check the deploys",
  };
  // Timers live with watches, under `watch/`.
  f.objects.set("watch/daily", timer);
  f.wake({
    ...base,
    trigger: {
      type: "timer",
      slug: "watch/daily",
      timer,
      spent: false,
    } as unknown as Delivery["trigger"],
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const timed = (
    f.starts()[1]?.params as { input: { text: string }[] } | undefined
  )?.input[0]?.text;
  expect(timed).toContain("Timer: daily");
  expect(timed).toContain("Prompt: Check the deploys");
  expect(
    (f.starts()[1]?.params as { threadId: string } | undefined)?.threadId,
  ).toBe("thread-2");
  await f.complete(1, "");
  await expect(f.workingUntil.mock.calls[1]?.[0]).resolves.toEqual({
    ok: true,
  });
});

it("drops a wake that is no longer current", async () => {
  const f = fixture();
  f.attention.on = true;
  const watch = {
    type: "event",
    enabled: true,
    interest_id: "ops",
    since: 0,
    channels: "all",
    kinds: [9],
  } as const;
  f.objects.set("interest/ops", {
    type: "interest",
    instructions: "Watch ops",
  });
  f.objects.set("watch/deploys", watch);
  const deliver = (current: () => boolean) => {
    const base = f.delivery("watched");
    if (base.trigger.type !== "mention") throw new Error("Expected mention");
    return f.wake({
      ...base,
      current,
      trigger: {
        type: "watch",
        event: base.trigger.event,
        slug: "watch/deploys",
        watch,
      },
    });
  };
  await deliver(() => true);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "");
  // One whose watch is no longer wanted does not run.
  await deliver(() => false);
  await expect(f.workingUntil.mock.calls[1]?.[0]).resolves.toEqual({
    ok: true,
  });
  expect(f.sent.filter((wire) => wire.method === "thread/start")).toHaveLength(
    1,
  );
  // A watch that was removed does not run either.
  f.objects.delete("watch/deploys");
  await deliver(() => true);
  await expect(f.workingUntil.mock.calls[2]?.[0]).resolves.toEqual({
    ok: true,
  });
  expect(f.sent.filter((wire) => wire.method === "thread/start")).toHaveLength(
    1,
  );
});

const wakeWatch = {
  type: "event",
  enabled: true,
  interest_id: "ops",
  since: 0,
  channels: "all",
  kinds: [9],
} as const;
function watchDelivery(
  f: ReturnType<typeof fixture>,
  extra: Partial<Delivery> = {},
): Delivery {
  f.attention.on = true;
  f.objects.set("interest/ops", { type: "interest", instructions: "Ops" });
  f.objects.set("watch/deploys", wakeWatch);
  const base = f.delivery("watched");
  if (base.trigger.type !== "mention") throw new Error("Expected mention");
  return {
    ...base,
    ...extra,
    trigger: {
      type: "watch",
      event: base.trigger.event,
      slug: "watch/deploys",
      watch: wakeWatch,
    },
  };
}

it("ends a queued mention with the attention note current when it starts", async () => {
  const f = fixture();
  f.attention.on = true;
  await f.runtime.run(f.delivery("@Codex first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  // A different model cannot steer, so this one waits for the first turn.
  await f.runtime.run({ ...f.delivery("@Codex second"), model: "deep-model" });
  f.attention.on = false;
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const text = (
    f.starts()[1]?.params as { input: { text: string }[] } | undefined
  )?.input[0]?.text;
  expect(text).toMatch(/<attention>\nAttention is off on this device/);
  await f.complete(1, "SECOND");
});

it("stops a wake when its turn signal aborts, and lists it as needing attention", async () => {
  const f = fixture();
  const turn = new AbortController();
  f.wake(watchDelivery(f, { signal: turn.signal }));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  turn.abort(new Error("The turn ran past its deadline"));
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: false,
    error: "The turn ran past its deadline",
  });
  expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true);
  expect(f.runtime.sessions(pubkey)).toEqual([
    {
      key: "watch/deploys",
      status: "Needs attention",
      detail: "The turn ran past its deadline",
    },
  ]);
});

it("ends a removed agent's wake shells before letting go of its thread", async () => {
  const f = fixture();
  const b = second(f);
  f.wake(watchDelivery(f));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const thread = (f.starts()[0]?.params as { threadId: string } | undefined)
    ?.threadId;
  // Removing the agent aborts its wake; the other agent keeps the server.
  f.runtime.sync([{ key: b.agent.key, pubkey: b.agent.pubkey } as Agent]);
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toMatchObject({
    ok: false,
  });
  const methods = f.sent
    .filter(
      (wire) =>
        (wire.params as { threadId?: string } | undefined)?.threadId === thread,
    )
    .map((wire) => wire.method);
  expect(methods).toEqual(
    expect.arrayContaining([
      "turn/interrupt",
      "thread/backgroundTerminals/clean",
      "thread/backgroundTerminals/list",
      "thread/unsubscribe",
    ]),
  );
  expect(methods.indexOf("thread/backgroundTerminals/list")).toBeLessThan(
    methods.indexOf("thread/unsubscribe"),
  );
  expect(f.process.end).not.toHaveBeenCalled();
});
