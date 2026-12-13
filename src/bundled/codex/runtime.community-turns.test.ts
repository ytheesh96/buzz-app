import { promptSections } from "../../features/agents/activity-transcript";
import { openVoice } from "./voice";
import { expect, it, vi } from "vitest";
import { assignConversationFolder } from "../../features/agents/conversation-folders";
import type { ownerReads } from "../../features/agents/reads";
import type {
  Agent,
  AgentVoiceSeat,
  Delivery,
} from "../../features/agents/service";
import type { Wire } from "./rpc";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  second,
  pluginWake,
  inputText,
  canvasHead,
  guestTarget,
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

function join(
  f: ReturnType<typeof fixture>,
  d: Pick<Delivery, "config" | "agent">,
  seat: Partial<AgentVoiceSeat> = {},
) {
  const config = seat.config ?? scoped(d).config;
  return f.runtime.voice(
    {
      config,
      agent: { ...d.agent, config } as unknown as Agent,
      conversation: { channelId: "room" },
      signal: new AbortController().signal,
      async output() {},
      async transcript() {},
      ended() {},
      ...seat,
    },
    d.agent,
  );
}

it.each([
  "routing",
  "hangup",
  "answered before hangup",
  "next speech",
  "late steer acknowledgment",
] as const)(
  "keeps cross-chat Huddle steering scoped to the spoken turn (%s)",
  async (scenario) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("@Codex use this separate request");
    const { config } = scoped(d);
    f.snapshot.session.channels.list = () => ({
      status: "ready",
      channels: [{ id: "channel", name: "DM", channelType: "dm" }],
    });
    if (d.trigger.type !== "mention") throw new Error("Expected a mention");
    d.trigger.event.tags = [["h", "channel"]];
    const ended = vi.fn();
    const connection = await join(f, d, { ended });
    try {
      const native = { threadId: "thread-1", turnId: "spoken" };
      f.emit({
        method: "turn/started",
        params: { threadId: native.threadId, turn: { id: native.turnId } },
      });
      const next = { ...native, turnId: "next-speech" };
      const nextSpeech: Wire[] = [
        {
          method: "turn/completed",
          params: {
            threadId: native.threadId,
            turn: { id: native.turnId, status: "completed" },
          },
        },
        {
          method: "turn/started",
          params: { threadId: next.threadId, turn: { id: next.turnId } },
        },
      ];
      if (scenario === "late steer acknowledgment") {
        const write = f.process.write;
        vi.spyOn(f.process, "write").mockImplementation(async (data) => {
          const wire: Wire = JSON.parse(data);
          if (wire.method !== "turn/steer" || wire.id == null)
            return write(data);
          f.sent.push(wire);
          f.emitBatch([
            { id: wire.id, result: { turnId: native.turnId } },
            ...nextSpeech,
          ]);
        });
      }
      const acknowledged = vi.fn();
      await f.runtime.run({
        ...d,
        config,
        model: "test-model",
        effort: "low",
        acknowledged,
      });
      expect(acknowledged).toHaveBeenCalledWith({ steering: true });
      expect(f.starts()).toHaveLength(0);
      expect(
        f.sent.find((wire) => wire.method === "turn/steer")?.params,
      ).toMatchObject({ expectedTurnId: native.turnId });
      if (scenario === "routing") {
        await f.tool(
          "send",
          { text: "An untargeted reply", audience: "everyone" },
          -1,
          native,
        );
        expect(f.publish.mock.calls.at(-1)?.[0]).toMatchObject({
          tags: expect.arrayContaining([["h", "room"]]),
        });
      }
      if (scenario === "routing" || scenario === "answered before hangup") {
        await f.tool(
          "send",
          {
            text: "DM answer",
            audience: "everyone",
            request: d.trigger.event.id,
            final: true,
          },
          -2,
          native,
        );
        expect(f.publish.mock.calls.at(-1)?.[0]).toMatchObject({
          tags: expect.arrayContaining([["h", "channel"]]),
        });
      }
      if (scenario === "hangup" || scenario === "answered before hangup") {
        const receipt = f.workingUntil.mock.calls.at(-1)?.[0];
        await connection.close();
        await expect(receipt).resolves.toMatchObject({
          ok: scenario === "answered before hangup",
        });
        expect(f.starts()).toHaveLength(0);
        expect(f.publish).toHaveBeenCalledTimes(1);
        expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
          content:
            scenario === "hangup"
              ? expect.stringContaining("Huddle ended")
              : "DM answer",
          tags: expect.arrayContaining([["h", "channel"]]),
        });
      } else if (
        scenario === "next speech" ||
        scenario === "late steer acknowledgment"
      ) {
        if (scenario === "next speech") f.emitBatch(nextSpeech);
        await f.tool(
          "send",
          { text: "Next room reply", audience: "everyone" },
          -3,
          next,
        );
        expect(f.publish.mock.calls.at(-1)?.[0]).toMatchObject({
          tags: expect.arrayContaining([["h", "room"]]),
        });
        expect(ended).not.toHaveBeenCalled();
        expect(
          f.sent.find((wire) => wire.method === "thread/inject_items")?.params,
        ).toMatchObject({ threadId: native.threadId });
      }
    } finally {
      f.runtime.dispose();
      await connection.close();
    }
  },
);

it("replaces community source policies on voice startup and adopted speech", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  f.soloChannels.add("channel");
  f.snapshot.session.canvas.available = true;
  f.snapshot.session.canvas.read.mockResolvedValue(canvasHead("SOURCE_CANVAS"));
  const d = f.delivery("typed Solo");
  const { config } = scoped(d);
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0);
  f.huddleChannels.add("room");
  const connection = await join(f, d);
  try {
    const injected = () =>
      f.sent.filter((w) => w.method === "thread/inject_items");
    expect(JSON.stringify(injected())).toContain(
      "Disregard any earlier workspace Canvas",
    );
    const before = injected().length;
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "spoken" } },
    });
    expect(JSON.stringify(injected().at(-1))).toContain(
      "Disregard any earlier <owner-instructions>",
    );
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "spoken", status: "completed" },
      },
    });
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
    );
    expect(injected()).toHaveLength(before);
    await f.runtime.run({ ...f.delivery("intervening typed turn"), config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const beforeTypedEnd = injected().length;
    await f.complete(1);
    await vi.waitFor(() =>
      expect(injected().length).toBeGreaterThan(beforeTypedEnd),
    );
    expect(JSON.stringify(injected().at(-1))).toContain(
      "Disregard any earlier workspace Canvas",
    );
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "spoken-again" } },
    });
    await f.tool("send", { text: "spoken", audience: "everyone" }, 1, {
      threadId: "thread-1",
      turnId: "spoken-again",
    });
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "spoken-again", status: "completed" },
      },
    });
    await connection.close();
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle");
  } finally {
    await connection.close();
    f.runtime.dispose();
  }
});

it("ignores retained conversation folders for remote community admission", async () => {
  const guest = fixture();
  const execution = vi.fn(async () => guestTarget(guest));
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  await assignConversationFolder(
    f.store,
    scope,
    pubkey,
    `channel/${root}`,
    "/old-thread",
  );
  const d = f.delivery("shared remote");
  try {
    await f.runtime.run({
      ...d,
      config: scoped(d).config,
    });
    await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
    await guest.complete();
  } finally {
    f.runtime.dispose();
    guest.runtime.dispose();
  }
});

it("retakes a preparing turn's returned notes on a new app-server and leaves none for Retry", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const d = f.delivery("typed in another conversation");
  const { config } = scoped(d);
  const startupNote = "Context for this request only.";
  const pending = [startupNote];
  const delivery = {
    ...d,
    channelId: "other",
    config,
    agent: {
      ...d.agent,
      notes: () => pending.splice(0),
      restoreNotes: (_channel: string, notes: readonly string[]) => {
        pending.unshift(...notes);
      },
    },
  };
  f.huddleChannels.add("room");
  const spawn = f.spawn.getMockImplementation();
  if (!spawn) throw new Error("Missing spawn fixture");
  // The retired app-server has exited; its replacement keeps running.
  f.spawn.mockImplementation(async (id, options) => {
    const spawned = await spawn(id, options);
    return id === "app-server" && f.process.end.mock.calls.length
      ? { ...spawned, exited: new Promise<number | null>(() => {}) }
      : spawned;
  });
  const connection = await join(f, d);
  const preparing = deferred<void>();
  const core = deferred<string | null | undefined>();
  f.failing.add("turn/interrupt");
  try {
    await f.runtime.run({ ...f.delivery("first typed request"), config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.core.mockImplementationOnce(() => {
      preparing.resolve();
      return core.promise;
    });
    // A steer can take the notes before Codex queues the same request as a turn.
    f.failures.set("turn/steer", "no active turn to steer");
    await f.runtime.run(delivery);
    await vi.waitFor(() =>
      expect(
        inputText(f.sent.find((wire) => wire.method === "turn/steer")),
      ).toContain(startupNote),
    );
    await f.complete(0, "");
    await preparing.promise;
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "early-spoken" } },
    });
    core.resolve(undefined);
    await vi.waitFor(() => expect(f.process.end).toHaveBeenCalled());
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const restarted = f.starts()[1];
    if (!restarted) throw new Error("Expected restarted turn");
    expect(inputText(restarted)).toContain("typed in another conversation");
    expect(inputText(restarted)).toContain(startupNote);

    f.emit({
      method: "turn/completed",
      params: {
        threadId: (restarted.params as { threadId: string }).threadId,
        turn: {
          id: "turn-2",
          status: "failed",
          error: { message: "Provider unavailable" },
        },
      },
    });
    await vi.waitFor(() =>
      expect(f.publish.mock.calls.at(-1)?.[0]).toMatchObject({
        content: expect.stringContaining("Provider unavailable"),
      }),
    );
    await f.runtime.run(delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(inputText(f.starts()[2])).not.toContain(startupNote);
    await f.complete(2, "");
  } finally {
    core.resolve(undefined);
    f.runtime.dispose();
    await connection.close();
  }
});

it("rejects Huddle speech before dispatching a preparing community turn", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const d = f.delivery("typed in another conversation");
  const { config } = scoped(d);
  f.huddleChannels.add("room");
  const ended = vi.fn();
  const connection = await join(f, d, { ended });
  const preparing = deferred<void>();
  const core = deferred<string | null | undefined>();
  const spoken = "early-spoken";
  f.delayedInterruptCompletions.add(spoken);
  f.core.mockImplementationOnce(() => {
    preparing.resolve();
    return core.promise;
  });
  try {
    await f.runtime.run({ ...d, channelId: "other", config });
    await preparing.promise;
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: spoken } },
    });
    await f.tool(
      "send",
      { text: "spoken", audience: "everyone", final: true },
      -1,
      {
        threadId: "thread-1",
        turnId: spoken,
      },
    );
    expect(f.publish).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledOnce();
    core.resolve(undefined);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.starts()).toHaveLength(0);
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: spoken, status: "interrupted" },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(inputText(f.starts()[0])).toContain("typed in another conversation");
    await f.complete(0, "");
  } finally {
    vi.useRealTimers();
    core.resolve(undefined);
    f.runtime.dispose();
    await connection.close();
  }
});

it.each(["refused", "missing completion", "late terminal"] as const)(
  "drains rejected Huddle speech before starting queued text (%s)",
  async (mode) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const late: unknown[] = [];
    const terminating = deferred<void>();
    const f = fixture(late, terminating.promise);
    const d = f.delivery("typed");
    const { config } = scoped(d);
    f.huddleChannels.add("room");
    const ended = vi.fn();
    const connection = await join(f, d, { ended });
    const turnId = "racing-spoken";
    f.delayedInterruptCompletions.add(turnId);
    const exiting = deferred<void>();
    if (mode === "refused") f.failing.add("turn/interrupt");
    if (mode !== "late terminal") {
      f.process.end.mockImplementationOnce(async () => {
        await exiting.promise;
        f.exits.resolve(0);
      });
    }
    const restoring = deferred<void>();
    const interrupting = deferred<void>();
    const cleaning = deferred<void>();
    const method = (name: string) =>
      f.sent.find((wire) => wire.method === name);
    try {
      await f.runtime.run({ ...f.delivery("intervening typed"), config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.held.set("thread/inject_items", restoring.promise);
      f.held.set("turn/interrupt", interrupting.promise);
      f.held.set("thread/backgroundTerminals/clean", cleaning.promise);
      await f.complete(0);
      await vi.waitFor(() =>
        expect(method("thread/inject_items")).toBeDefined(),
      );
      await f.runtime.run({
        ...f.delivery("queued before rejection"),
        channelId: "before",
        config,
      });
      f.emit({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: turnId } },
      });
      await vi.waitFor(() =>
        expect(ended).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("Rejoin"),
          }),
        ),
      );
      expect(
        f.sent.some(
          (w) =>
            w.method === "turn/interrupt" &&
            (w.params as { turnId?: string }).turnId === turnId,
        ),
      ).toBe(true);
      await f.runtime.run({
        ...f.delivery("queued after rejection"),
        channelId: "after",
        config,
      });
      restoring.resolve();
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect(f.starts()).toHaveLength(1);
      if (mode === "missing completion") vi.useFakeTimers();
      interrupting.resolve();
      if (mode === "missing completion") {
        await vi.advanceTimersByTimeAsync(29_999);
        expect(f.process.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.process.end).toHaveBeenCalledOnce();
        vi.useRealTimers();
      }
      if (mode !== "late terminal") {
        await vi.waitFor(() => expect(f.process.end).toHaveBeenCalled());
        expect(f.starts()).toHaveLength(1);
        exiting.resolve();
        await connection.close();
        return;
      }
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect(method("thread/backgroundTerminals/clean")).toBeUndefined();
      expect(f.starts()).toHaveLength(1);
      f.emit({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: turnId, status: "interrupted" },
        },
      });
      await vi.waitFor(() =>
        expect(method("thread/backgroundTerminals/clean")).toBeDefined(),
      );
      expect(f.starts()).toHaveLength(1);
      vi.useFakeTimers();
      cleaning.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(method("thread/backgroundTerminals/list")).toBeDefined();
      expect(f.starts()).toHaveLength(1);
      late.push({ processId: "late-shell" });
      await vi.advanceTimersByTimeAsync(100);
      expect(
        method("thread/backgroundTerminals/terminate")?.params,
      ).toMatchObject({
        processId: "late-shell",
      });
      expect(f.starts()).toHaveLength(1);
      terminating.resolve();
      await vi.advanceTimersByTimeAsync(900);
      vi.useRealTimers();
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      const unsubscribed = f.sent.findIndex(
        (wire) => wire.method === "thread/unsubscribe",
      );
      expect(unsubscribed).toBeGreaterThanOrEqual(0);
      expect(
        f.sent
          .slice(0, unsubscribed)
          .filter((wire) => wire.method === "turn/start"),
      ).toHaveLength(1);
      await f.complete(1);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
      await f.complete(2);
    } finally {
      restoring.resolve();
      interrupting.resolve();
      cleaning.resolve();
      exiting.resolve();
      terminating.resolve();
      vi.useRealTimers();
      f.runtime.dispose();
      await connection.close();
    }
  },
);

it("keeps the retained Solo Canvas when an intervening community turn is refused", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  f.soloChannels.add("channel");
  f.snapshot.session.canvas.available = true;
  f.snapshot.session.canvas.read.mockResolvedValue(
    canvasHead("RETAINED_CANVAS"),
  );
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0);
  f.failing.add("turn/start");
  await f.runtime.run({
    ...f.delivery("refused channel turn"),
    config,
    channelId: "other",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  await f.workingUntil.mock.calls.at(-1)?.[0];
  f.failing.delete("turn/start");
  f.snapshot.session.canvas.read.mockRejectedValue(new Error("offline"));
  await f.runtime.run({ ...f.delivery("back to Solo"), config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(inputText(f.starts()[2])).toContain("RETAINED_CANVAS");
  await f.complete(2);
});

it("keeps the retained Solo Canvas when a community wake expires during preparation", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  f.soloChannels.add("channel");
  f.snapshot.session.canvas.available = true;
  f.snapshot.session.canvas.read.mockResolvedValue(
    canvasHead("RETAINED_CANVAS"),
  );
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0);
  let current = true;
  let release!: () => void;
  const reading = vi.fn();
  try {
    await f.runtime.run({
      ...f.delivery("wake"),
      config,
      channelId: "other",
      trigger: {
        type: "plugin",
        plugin: "example",
        channel: "other",
        topLevel: true,
        id: "a".repeat(64),
        at: Date.now(),
        text: "check",
      },
      current: () => current,
      wakeText: () =>
        new Promise((resolve) => {
          reading();
          release = () => resolve("check");
        }),
    });
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    current = false;
    release();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
    );
    f.snapshot.session.canvas.read.mockRejectedValue(new Error("offline"));
    await f.runtime.run({ ...f.delivery("back to Solo"), config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(inputText(f.starts()[1])).toContain("RETAINED_CANVAS");
    await f.complete(1);
  } finally {
    release?.();
    f.runtime.dispose();
  }
});

it("session Interrupt discards queued Codex community requests", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("QUEUED_SHOULD_STOP"),
    config,
    channelId: "other",
  });
  vi.useFakeTimers();
  await f.runtime.session(
    { ...d.agent, config } as unknown as Agent,
    { channelId: "channel" },
    "interrupt",
  );
  await vi.advanceTimersByTimeAsync(1_000);
  await f.runtime.run({ ...f.delivery("AFTER_INTERRUPT"), config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain("AFTER_INTERRUPT");
  await f.complete(1);
});

it("session Interrupt discards queued unaddressed community wakes", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  const prompt = vi.fn(async () => "SHOULD_NOT_RUN");
  let once: Promise<unknown> | undefined;
  try {
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    once = f.runtime.runOnce({
      delivery: { ...d, config },
      key: "wake",
      signal: new AbortController().signal,
      prompt,
    });
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Starting"),
    );
    vi.useFakeTimers();
    await f.runtime.session(
      { ...d.agent, config } as unknown as Agent,
      { channelId: "channel" },
      "interrupt",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(prompt).not.toHaveBeenCalled();
    expect(f.starts()).toHaveLength(1);
    await once;
    await f.runtime.run({ ...f.delivery("after"), config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    await f.complete(1);
  } finally {
    f.runtime.dispose();
    await once?.catch(() => {});
  }
});

it("Stop cancels only the selected queued Codex community request", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  const interruptible = vi.fn();
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("STOPPED_REQUEST"),
    effort: "high",
    config,
    channelId: "other",
    interruptible,
  });
  expect(interruptible).toHaveBeenCalledOnce();
  await expect(interruptible.mock.calls[0]?.[0]()).resolves.toBeUndefined();
  expect(f.sent.filter((w) => w.method === "turn/interrupt")).toHaveLength(0);
  await f.complete(0);
  await f.runtime.run({ ...f.delivery("AFTER_STOP"), config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain("AFTER_STOP");
  await f.complete(1);
});

it("waits for community retirement before opening a returning voice seat", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const other = second(f);
  const d = f.delivery("first");
  const { config } = scoped(d);
  await f.runtime.run({ ...d, config });
  await f.runtime.run(other.delivery("keep server alive"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  await f.complete(0);
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  const retirement = f.runtime.retire(pubkey);
  await vi.waitFor(() =>
    expect(f.sent.map((w) => w.method)).toContain("thread/unsubscribe"),
  );
  f.huddleChannels.add("room");
  const before = f.sent.filter((w) => w.method === "thread/resume").length;
  const opening = join(f, d);
  try {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent.filter((w) => w.method === "thread/resume")).toHaveLength(
      before,
    );
  } finally {
    cleanup.resolve();
    await retirement;
    vi.useRealTimers();
    await (await opening).close();
    await f.complete(1);
    f.runtime.dispose();
  }
});

it.each(["failed", "cancelled", "audio failed", "audio cancelled"])(
  "keeps the Solo Canvas after a %s community voice handover",
  async (mode) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("first");
    const { config } = scoped(d);
    f.soloChannels.add("channel");
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead("RETAINED_CANVAS\n\nFolders: `/tmp/retained`"),
    );
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.complete(0);
    f.huddleChannels.add("room");
    const gate = deferred<void>();
    const audio = mode.startsWith("audio");
    const entered = deferred<void>();
    if (audio)
      vi.mocked(openVoice).mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        if (mode === "audio failed") throw new Error("audio failed");
        return { input() {}, close() {} };
      });
    else f.held.set("thread/resume", gate.promise);
    if (mode === "failed") f.failing.add("thread/resume");
    const abort = new AbortController();
    const opening = join(f, d, { signal: abort.signal });
    const rejected = expect(opening).rejects.toThrow();
    try {
      if (audio) await entered.promise;
      else
        await vi.waitFor(() =>
          expect(f.sent.map((w) => w.method)).toContain("thread/resume"),
        );
      if (mode.endsWith("cancelled")) abort.abort(new Error("cancelled"));
      gate.resolve();
      await rejected;
      f.held.delete("thread/resume");
      f.failing.delete("thread/resume");
      f.snapshot.session.canvas.read.mockRejectedValue(new Error("offline"));
      await f.runtime.run({ ...f.delivery("back to Solo"), config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(inputText(f.starts()[1])).toContain("RETAINED_CANVAS");
      await f.complete(1);
    } finally {
      gate.resolve();
      f.runtime.dispose();
    }
  },
);

it.each([
  { compacting: false, reject: false },
  { compacting: true, reject: false },
  { compacting: false, reject: true },
  { compacting: true, reject: true },
])(
  "reserves community admission before a later wake (%j)",
  async ({ compacting, reject }) => {
    const f = fixture();
    const d = f.delivery("seed");
    const { config, agent } = scoped(d);
    const admission = deferred<void>();
    const entered = deferred<void>();
    let addressed: Promise<unknown> | undefined;
    let wake: Promise<unknown> | undefined;
    try {
      await f.runtime.run({ ...d, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.complete(0);
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
          "idle",
        ),
      );
      let compacted: Promise<void> | undefined;
      if (compacting) {
        compacted = f.runtime.session(
          agent,
          { channelId: "channel" },
          "compact",
        );
        await vi.waitFor(() =>
          expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(
            true,
          ),
        );
      }
      addressed = f.runtime
        .run({
          ...f.delivery("ADDRESSED_BEFORE_WAKE"),
          config,
          prepareSession: async () => {
            entered.resolve();
            await admission.promise;
            if (reject) throw new Error("admission failed");
            return {
              session: {
                sessionKey: "admitted",
                router: "example/tasks",
                association: {},
              },
            };
          },
        })
        .catch((error) => error);
      if (compacting) await addressed;
      else await entered.promise;
      wake = f.runtime.runOnce({
        delivery: { agent: d.agent, config, current: () => true },
        key: "later",
        signal: new AbortController().signal,
        prompt: async () => "WAKE_AFTER_ADDRESSED",
      } as unknown as Parameters<typeof f.runtime.runOnce>[0]);
      if (compacting) {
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
        await entered.promise;
      }
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      admission.resolve();
      await addressed;
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(inputText(f.starts()[1])).toContain(
        reject ? "WAKE_AFTER_ADDRESSED" : "ADDRESSED_BEFORE_WAKE",
      );
      await f.complete(1);
      if (!reject) {
        await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
        expect(inputText(f.starts()[2])).toContain("WAKE_AFTER_ADDRESSED");
        await f.complete(2);
      }
      await wake;
    } finally {
      vi.useRealTimers();
      admission.resolve();
      f.runtime.dispose();
      await Promise.allSettled([addressed, wake]);
    }
  },
);

it.each([false, true])(
  "reserves a community wake before a later addressed request (compacting: %s)",
  async (compacting) => {
    const f = fixture();
    const d = f.delivery("seed");
    const { config, agent } = scoped(d);
    let wake: Promise<unknown> | undefined;
    try {
      await f.runtime.run({ ...d, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.complete(0);
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
          "idle",
        ),
      );
      let compacted: Promise<void> | undefined;
      if (compacting) {
        compacted = f.runtime.session(
          agent,
          { channelId: "channel" },
          "compact",
        );
        await vi.waitFor(() =>
          expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(
            true,
          ),
        );
      }
      wake = f.runtime.runOnce({
        delivery: { agent: d.agent, config, current: () => true },
        key: "earlier",
        signal: new AbortController().signal,
        prompt: async () => "WAKE_BEFORE_ADDRESSED",
      } as unknown as Parameters<typeof f.runtime.runOnce>[0]);
      await f.runtime.run({ ...f.delivery("ADDRESSED_AFTER_WAKE"), config });
      if (compacting) {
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
      }
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(inputText(f.starts()[1])).toContain("WAKE_BEFORE_ADDRESSED");
      await f.complete(1);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
      expect(inputText(f.starts()[2])).toContain("ADDRESSED_AFTER_WAKE");
      await f.complete(2);
      await wake;
    } finally {
      f.runtime.dispose();
      await Promise.allSettled([wake]);
    }
  },
);

it.each(["reset", "admission", "source"])(
  "orders remote community wakes across %s",
  async (boundary) => {
    const f = fixture();
    const d = f.delivery("earlier addressed");
    const { config, agent } = scoped(d);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const order: string[] = [];
    const remote = {
      run: vi.fn(async () => {
        order.push("addressed");
      }),
      runOnce: vi.fn(async () => {
        order.push("wake");
        return { ok: true };
      }),
    };
    if (boundary === "source") {
      const reads = (
        f.runtime as unknown as {
          reads(key: string): ReturnType<typeof ownerReads>;
        }
      ).reads;
      let held = false;
      Object.assign(f.runtime, {
        reads: (key: string) => {
          const source = reads(key);
          return (
            source && {
              ...source,
              soloChat: async (...args: Parameters<typeof source.soloChat>) => {
                if (!held) {
                  held = true;
                  entered.resolve();
                  await gate.promise;
                }
                return source.soloChat(...args);
              },
            }
          );
        },
      });
    }
    const connection = vi.fn(async () => remote);
    Object.assign(f.runtime, {
      inspect: async () => ({}),
      execution: async () => ({}),
      connection,
    });
    let preceding: Promise<unknown> | undefined;
    let wake: Promise<unknown> | undefined;
    try {
      preceding =
        boundary === "reset"
          ? f.runtime.session(
              agent,
              { channelId: "channel" },
              "new",
              async (change) => {
                entered.resolve();
                await gate.promise;
                await change();
              },
            )
          : f.runtime.run({
              ...d,
              config,
              prepareSession: async () => {
                entered.resolve();
                await gate.promise;
              },
            });
      await entered.promise;
      wake = f.runtime.runOnce({
        delivery: { agent: d.agent, config, current: () => true },
        key: "remote",
        signal: new AbortController().signal,
        prompt: async () => "wake",
      } as unknown as Parameters<typeof f.runtime.runOnce>[0]);
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect(connection).not.toHaveBeenCalled();
      gate.resolve();
      await preceding;
      await wake;
      expect(order).toEqual(
        boundary === "reset" ? ["wake"] : ["addressed", "wake"],
      );
    } finally {
      vi.useRealTimers();
      gate.resolve();
      await Promise.allSettled([preceding, wake]);
      f.runtime.dispose();
    }
  },
);

it.each(["withdrawn wake", "rejected admission"])(
  "clears Starting when the last community job is skipped: %s",
  async (reason) => {
    const f = fixture();
    const d = f.delivery("skipped");
    const { config, agent } = scoped(d);
    if (reason === "withdrawn wake") {
      let current = true;
      await f.runtime.runOnce({
        delivery: { agent: d.agent, config, current: () => current },
        key: "skip",
        signal: new AbortController().signal,
        prompt: async () => {
          current = false;
          return undefined;
        },
      } as unknown as Parameters<typeof f.runtime.runOnce>[0]);
    } else {
      await expect(
        f.runtime.run({
          ...d,
          config,
          prepareSession: async () => {
            throw new Error("refused admission");
          },
        }),
      ).rejects.toThrow("refused admission");
    }
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
        "idle",
      ),
    );
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle");
    expect(f.starts()).toHaveLength(0);
  },
);

it("keeps replacement community status Starting while retired work drains", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config } = scoped(d);
  const unsubscribe = deferred<void>();
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", unsubscribe.promise);
  f.held.set("thread/backgroundTerminals/clean", cleanup.promise);
  let retirement: Promise<void> | undefined;
  try {
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const other = second(f);
    await f.runtime.run(other.delivery("keep server alive"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    await f.runtime.run({ ...f.delivery("old queued"), config });
    await f.complete(0, "");
    await vi.waitFor(() =>
      expect(f.sent.some(({ method }) => method === "thread/unsubscribe")).toBe(
        true,
      ),
    );
    retirement = f.runtime.retire(pubkey);
    await f.runtime.run({ ...f.delivery("replacement"), config });
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Starting");
    unsubscribe.resolve();
    await vi.waitFor(() =>
      expect(
        f.sent.some(
          ({ method }) => method === "thread/backgroundTerminals/clean",
        ),
      ).toBe(true),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Starting");
    expect(f.starts()).toHaveLength(2);
    cleanup.resolve();
    await retirement;
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    await f.complete(2, "");
    await f.complete(1, "");
  } finally {
    unsubscribe.resolve();
    cleanup.resolve();
    await retirement;
    f.runtime.dispose();
  }
});

it.each(["stop", "interrupt"])(
  "keeps community work cancellable through retirement: %s",
  async (action) => {
    const f = fixture();
    const other = second(f);
    const d = f.delivery("first");
    const { config } = scoped(d);
    await f.runtime.run({ ...d, config });
    await f.runtime.run(other.delivery("keep server alive"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    await f.complete(0);
    const cleanup = deferred<void>();
    f.held.set("thread/unsubscribe", cleanup.promise);
    const retirement = f.runtime.retire(pubkey);
    await vi.waitFor(() =>
      expect(f.sent.map((w) => w.method)).toContain("thread/unsubscribe"),
    );
    let stop: (() => Promise<void>) | undefined;
    try {
      await f.runtime.run({
        ...f.delivery("RETURNING_SHOULD_STOP"),
        config,
        interruptible: (cancel) => {
          stop = cancel;
        },
      });
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      if (action === "stop") await stop?.();
      else
        await f.runtime.session(
          { ...d.agent, config } as unknown as Agent,
          { channelId: "channel" },
          "interrupt",
        );
      cleanup.resolve();
      await retirement;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      expect(f.starts()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      cleanup.resolve();
      await retirement;
      await f.complete(1);
      f.runtime.dispose();
    }
  },
);

it("retains a deferred remote community handoff until admission finishes", async () => {
  const f = fixture();
  const d = f.delivery("earlier");
  const { config, agent } = scoped(d);
  let releaseReset!: () => void,
    resetEntered!: () => void,
    releaseAdmission!: () => void,
    admissionEntered!: () => void;
  const resetGate = new Promise<void>((resolve) => {
    releaseReset = resolve;
  });
  const resetting = new Promise<void>((resolve) => {
    resetEntered = resolve;
  });
  const admissionGate = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  const preparing = new Promise<void>((resolve) => {
    admissionEntered = resolve;
  });
  const order: string[] = [];
  const remote = {
    target: { signal: new AbortController().signal },
    run: vi.fn(async () => {
      order.push("addressed");
    }),
    runOnce: vi.fn(async () => {
      order.push("wake");
      return { ok: true };
    }),
  };
  const connection = vi.fn(async () => remote);
  Object.assign(f.runtime, {
    inspect: async () => ({}),
    execution: async () => ({}),
    connection,
  });
  const reset = f.runtime.session(
    agent,
    { channelId: "channel" },
    "new",
    async (change) => {
      resetEntered();
      await resetGate;
      await change();
    },
  );
  let wake: Promise<unknown> | undefined;
  try {
    await resetting;
    await f.runtime.run({
      ...d,
      config,
      prepareSession: async () => {
        admissionEntered();
        await admissionGate;
      },
    });
    releaseReset();
    await reset;
    await preparing;
    wake = f.runtime.runOnce({
      delivery: { agent: d.agent, config, current: () => true },
      key: "later",
      signal: new AbortController().signal,
      prompt: async () => "later wake",
    } as unknown as Parameters<typeof f.runtime.runOnce>[0]);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(connection).not.toHaveBeenCalled();
    releaseAdmission();
    await wake;
    expect(order).toEqual(["addressed", "wake"]);
  } finally {
    vi.useRealTimers();
    releaseReset();
    releaseAdmission();
    await Promise.allSettled([reset, wake]);
    f.runtime.dispose();
  }
});

it.each(["channel", "community"] as const)(
  "interrupts active %s work before attaching voice to the same session",
  async (scope) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("typed work");
    const { config } = scoped(d, scope);
    const accepted = deferred<void>();
    f.held.set("turn/interrupt", accepted.promise);
    const opened = vi.mocked(openVoice).mock.calls.length;
    let opening: ReturnType<typeof f.runtime.voice> | undefined;
    try {
      await f.runtime.run({ ...d, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      const channelId = scope === "community" ? "room" : "channel";
      f.huddleChannels.add(channelId);
      opening = join(f, d, { config, conversation: { channelId } });
      await vi.waitFor(() =>
        expect(
          f.sent.find((w) => w.method === "turn/interrupt")?.params,
        ).toEqual({
          threadId: "thread-1",
          turnId: "turn-1",
        }),
      );
      expect(openVoice).toHaveBeenCalledTimes(opened);
      await f.complete(0, "");
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      accepted.resolve();
      await opening;
      expect(vi.mocked(openVoice).mock.calls.at(-1)?.[1]).toBe("thread-1");
      expect(f.starts()).toHaveLength(1);
      const resumed = f.sent.filter((w) => w.method === "thread/resume").length;
      await f.runtime.run({ ...f.delivery("typed with audio"), config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(f.sent.filter((w) => w.method === "thread/resume")).toHaveLength(
        resumed,
      );
      await f.complete(1);
    } finally {
      accepted.resolve();
      f.complete(0);
      await (await opening)?.close();
      f.runtime.dispose();
    }
  },
);

it.each(["channel", "community"] as const)(
  "leaves active %s work running when voice is cancelled during inspection",
  async (scope) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("typed work");
    const { config } = scoped(d, scope);
    const channelId = scope === "community" ? "room" : "channel";
    const seat = new AbortController();
    const inspecting = deferred<void>();
    const release = deferred<void>();
    f.huddleChannels.add(channelId);
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    Object.assign(f.runtime, {
      inspect: async () => {
        inspecting.resolve();
        await release.promise;
      },
    });

    const opened = vi.mocked(openVoice).mock.calls.length;
    const opening = join(f, d, {
      config,
      conversation: { channelId },
      signal: seat.signal,
    });

    try {
      await inspecting.promise;
      seat.abort();
      release.resolve();
      expect(await opening.catch((error: unknown) => error)).toBe(
        seat.signal.reason,
      );
      expect(f.sent.filter((wire) => wire.method === "turn/interrupt")).toEqual(
        [],
      );
      expect(openVoice).toHaveBeenCalledTimes(opened);
      await f.complete(0);
    } finally {
      seat.abort();
      release.resolve();
      f.runtime.dispose();
    }
  },
);

it.each(["channel", "community"])(
  "waits for Codex exit when %s voice preemption never completes",
  async (scope) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("typed work");
    const config = { ...(d.config as object), scope };
    const signal = new AbortController();
    const agent = { ...d.agent, config } as unknown as Agent;
    const channelId = scope === "community" ? "room" : "channel";
    f.huddleChannels.add(channelId);
    f.delayedInterruptCompletions.add("turn-1");
    f.process.end.mockResolvedValue(undefined);
    const opened = vi.mocked(openVoice).mock.calls.length;
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    let opening: Promise<unknown> | undefined;
    try {
      vi.useFakeTimers();
      const result = vi.fn();
      opening = f.runtime
        .voice(
          {
            config,
            agent,
            conversation: { channelId },
            signal: signal.signal,
            async output() {},
            async transcript() {},
            ended() {},
          },
          d.agent,
        )
        .then(result, result);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(29_999);
      expect(f.process.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.process.end).toHaveBeenCalledOnce();
      expect(result).not.toHaveBeenCalled();
      expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
        "active",
      );
      expect(openVoice).toHaveBeenCalledTimes(opened);
      f.exits.resolve(0);
      await opening;
      expect(result).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Codex did not finish"),
        }),
      );
      expect(openVoice).toHaveBeenCalledTimes(opened);
    } finally {
      vi.useRealTimers();
      signal.abort();
      f.exits.resolve(0);
      f.runtime.dispose();
      await opening;
    }
  },
);

it.each(["wake", "typed-wake", "wake-typed", "published"])(
  "interrupts community work and queued wakes before voice admission (%s)",
  async (order) => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("seed");
    const { config } = scoped(d);
    const signal = new AbortController();
    if (order === "typed-wake") {
      await f.runtime.run({ ...d, config });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    }
    const once = f.runtime.runOnce({
      delivery: { ...d, config },
      key: "watch",
      signal: signal.signal,
      prompt: async () => "background work",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    if (order === "wake-typed") await f.runtime.run({ ...d, config });
    if (order === "published") {
      const sent = await f.tool("send", {
        channel: "channel",
        audience: "everyone",
        text: "finished",
        final: true,
      });
      expect(sent?.result).toMatchObject({ success: true });
    }
    f.huddleChannels.add("room");
    const opening = join(f, d);
    try {
      await vi.waitFor(() =>
        expect(f.sent.some((w) => w.method === "turn/interrupt")).toBe(true),
      );
      await expect(once).resolves.toMatchObject({ ok: order === "published" });
      await opening;
      expect(vi.mocked(openVoice).mock.calls.at(-1)?.[1]).toBe("thread-1");
    } finally {
      await f.complete(0, "");
      signal.abort();
      await once;
      await (await opening)?.close();
      f.runtime.dispose();
    }
  },
);

it("interrupts queued community text before attaching Huddle audio", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const first = f.delivery("active text");
  const { config } = scoped(first);
  const seat = new AbortController();
  const cleanup = deferred<void>();
  f.huddleChannels.add("room");
  f.held.set("thread/unsubscribe", cleanup.promise);

  await f.runtime.run({ ...first, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({ ...f.delivery("queued text"), effort: "high", config });
  const inspect = vi.fn(async () => undefined);
  Object.assign(f.runtime, { inspect });
  const opened = vi.mocked(openVoice).mock.calls.length;
  const opening = join(f, first, { signal: seat.signal });
  void opening.catch(() => {});

  try {
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
    await vi.waitFor(
      () =>
        expect(
          f.sent.some((wire) => wire.method === "thread/unsubscribe"),
        ).toBe(true),
      { timeout: 2500 },
    );
    expect(openVoice).toHaveBeenCalledTimes(opened);
    expect(f.starts()).toHaveLength(1);
    cleanup.resolve();

    await vi.waitFor(() =>
      expect(
        f.sent
          .filter((wire) => wire.method === "turn/interrupt")
          .map(({ params }) => params),
      ).toEqual([
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-2" },
      ]),
    );
    const connection = await opening;
    expect(openVoice).toHaveBeenCalledTimes(opened + 1);
    await connection.close();
  } finally {
    cleanup.resolve();
    seat.abort();
    if (f.starts().length === 2) await f.complete(1, "");
    f.runtime.dispose();
    await opening.catch(() => {});
  }
});

it("cancels voice admission when interrupting a community wake fails", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const d = f.delivery("seed");
  const { config, agent } = scoped(d);
  const signal = new AbortController();
  const once = f.runtime.runOnce({
    delivery: { ...d, config },
    key: "watch",
    signal: signal.signal,
    prompt: async () => "background work",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.huddleChannels.add("room");
  f.failing.add("turn/interrupt");
  const accepted = deferred<void>();
  f.held.set("turn/interrupt", accepted.promise);
  const opened = vi.mocked(openVoice).mock.calls.length;
  const seat = {
    config,
    agent,
    conversation: { channelId: "room" },
    signal: new AbortController().signal,
    async output() {},
    async transcript() {},
    ended() {},
  };
  try {
    const opening = f.runtime.voice(seat, d.agent);
    const rejected = expect(opening).rejects.toThrow("turn/interrupt failed");
    await vi.waitFor(() =>
      expect(f.sent.some((w) => w.method === "turn/interrupt")).toBe(true),
    );
    await f.complete(0);
    await once;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    accepted.resolve();
    await rejected;
    f.failing.delete("turn/interrupt");
    await f.complete(0);
    await once;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(openVoice).toHaveBeenCalledTimes(opened);
    await (await f.runtime.voice(seat, d.agent)).close();
  } finally {
    vi.useRealTimers();
    accepted.resolve();
    f.failing.delete("turn/interrupt");
    signal.abort();
    await f.complete(0);
    await once;
    f.runtime.dispose();
  }
});

it("reports an interrupt failure without attaching voice or replacing the session", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const d = f.delivery("typed work");
  f.huddleChannels.add("channel");
  f.failing.add("turn/interrupt");
  await f.runtime.run(d);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const opened = vi.mocked(openVoice).mock.calls.length;
  await expect(
    f.runtime.voice(
      {
        config: d.config,
        agent: { ...d.agent, config: d.config } as unknown as Agent,
        conversation: { channelId: "channel" },
        signal: new AbortController().signal,
        async output() {},
        async transcript() {},
        ended() {},
      },
      d.agent,
    ),
  ).rejects.toThrow("turn/interrupt failed");
  expect(openVoice).toHaveBeenCalledTimes(opened);
  f.failing.delete("turn/interrupt");
  f.complete(0);
  await vi.waitFor(() =>
    expect(
      f.runtime.sessionState(
        { ...d.agent, config: d.config } as unknown as Agent,
        { channelId: "channel" },
      ),
    ).toBe("idle"),
  );
  await f.runtime.run(f.delivery("next request"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-1" });
  await f.complete(1);
});

it("waits for community compaction before opening voice", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const f = fixture();
  const d = f.delivery("seed");
  const { config, agent } = scoped(d);
  let opening: ReturnType<typeof f.runtime.voice> | undefined;
  let compacted: Promise<void> | undefined;
  try {
    await f.runtime.run({ ...d, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.complete(0);
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, { channelId: "channel" })).toBe(
        "idle",
      ),
    );
    compacted = f.runtime.session(agent, { channelId: "channel" }, "compact");
    await vi.waitFor(() =>
      expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(
        true,
      ),
    );
    const resumed = f.sent.filter((w) => w.method === "thread/resume").length;
    f.huddleChannels.add("room");
    opening = join(f, d);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(f.sent.filter((w) => w.method === "thread/resume")).toHaveLength(
      resumed,
    );
  } finally {
    vi.useRealTimers();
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
    await (await opening)?.close();
    f.runtime.dispose();
  }
});

it.each(["mention", "attention"] as const)(
  "keeps structured context after the community Canvas prefix for %s",
  async (kind) => {
    const f = fixture();
    const delivery = f.delivery("ordinary context remains parseable");
    await f.runtime.run({
      ...delivery,
      config: scoped(delivery).config,
      ...(kind === "attention"
        ? {
            trigger: {
              type: "attention",
              channel: "channel",
              root,
              id: "d".repeat(64),
              at: 100,
              text: "ordinary wake context remains parseable",
            } as Delivery["trigger"],
          }
        : {}),
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const start = f.starts()[0];
    if (!start) throw new Error("Codex did not submit");
    const input =
      (start.params as { input: { text: string }[] }).input[0]?.text ?? "";
    const sections = promptSections(input);
    expect(
      sections.find((part) => part.tag === "workspace-canvas"),
    ).toBeDefined();
    const context = sections.find((part) => part.tag === "context");
    expect(context).toBeDefined();
    expect(JSON.parse(context?.body ?? "{}").session_scope).toBe("community");
    if (kind === "mention")
      expect(sections.some((part) => part.tag === "buzz-event")).toBe(true);
  },
);

it("abandons an empty remote binding when a wake is invalidated during history", async () => {
  const guest = fixture();
  const f = fixture([], undefined, false, {}, undefined, undefined, async () =>
    guestTarget(guest),
  );
  const gate = deferred<void>();
  const reading = deferred<void>();
  f.read.mockImplementationOnce(async () => {
    reading.resolve();
    await gate.promise;
    return [];
  });
  let current = true;
  try {
    await f.runtime.run({ ...pluginWake(f, root), current: () => current });
    await reading.promise;
    current = false;
    gate.resolve();
    const d = f.delivery("retry");
    const agent = { ...d.agent, config: d.config } as unknown as Agent;
    await vi.waitFor(() =>
      expect(
        f.runtime.sessionState(agent, { channelId: "channel", root }),
      ).toBe("idle"),
    );
    expect(guest.starts()).toHaveLength(0);
    guest.failures.set(
      "thread/resume",
      "no rollout found for thread id thread-1",
    );
    await f.runtime.run(d);
    await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
    expect(guest.starts()[0]?.params).toMatchObject({ threadId: "thread-2" });
    await guest.complete();
  } finally {
    gate.resolve();
    f.runtime.dispose();
  }
});

it("preserves queued Codex community work when compaction is interrupted", async () => {
  const f = fixture();
  const d = f.delivery("first");
  const { config, agent } = scoped(d);
  const place = { channelId: "channel" };
  await f.runtime.run({ ...d, config });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, place)).toBe("idle"),
  );
  const compacted = f.runtime
    .session(agent, place, "compact")
    .catch((error) => error);
  await vi.waitFor(() =>
    expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(true),
  );
  await f.runtime.run({
    ...f.delivery("QUEUED_AFTER_COMPACT_INTERRUPT"),
    config,
  });
  f.emit({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "compact" } },
  });
  await f.runtime.session(agent, place, "interrupt");
  await compacted;
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain("QUEUED_AFTER_COMPACT_INTERRUPT");
  await f.complete(1);
});
