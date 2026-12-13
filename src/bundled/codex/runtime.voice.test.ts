import { openVoice } from "./voice";
import { CodexSetup } from "./setup";
import { describe, expect, it, vi } from "vitest";
import { localStore, type AgentStore } from "../../features/agents/state";
import type {
  Agent,
  AgentVoiceSeat,
  Delivery,
} from "../../features/agents/service";
import type { Wire } from "./rpc";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  scope,
  deferred,
  fixture,
  AUDIO_REFUSED,
  FRESH_SESSION,
  failTurn,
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

describe("voice seats", () => {
  async function seated(
    overrides: Partial<AgentVoiceSeat> = {},
    configure: (f: ReturnType<typeof fixture>) => void = () => {},
    persisted?: AgentStore,
  ) {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      undefined,
      persisted,
    );
    configure(f);
    f.huddleChannels.add("channel");
    const delivery = f.delivery("hello");
    const abort = new AbortController();
    const ended = vi.fn();
    const seat = {
      config: delivery.config,
      transcript: vi.fn(async () => {}),
      agent: { ...delivery.agent, config: delivery.config } as unknown as Agent,
      conversation: { channelId: "channel" },
      signal: abort.signal,
      output: vi.fn(async () => {}),
      ended,
      ...overrides,
    };
    const connection = await f.runtime.voice(seat, delivery.agent);
    return { ...f, initial: delivery, abort, ended, connection, seat };
  }
  it("reports thinking for a huddle work turn and clears it on completion", async () => {
    const thinking = vi.fn();
    const f = await seated({ thinking });
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "voice-thinking" } },
    });
    expect(thinking).toHaveBeenLastCalledWith(true);
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "voice-thinking", status: "completed" },
      },
    });
    expect(thinking).toHaveBeenLastCalledWith(false);
    await f.connection.close();
    thinking.mockClear();
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "late" } },
    });
    expect(thinking).not.toHaveBeenCalled();
  });
  it.each([
    { state: "unsupported", synced: true },
    { state: "unsupported", synced: false },
    { state: "missing", synced: true },
    { state: "failed", synced: false },
  ])(
    "refuses an unchecked saved voice: $state, synced=$synced",
    async ({ state, synced }) => {
      const before = vi.mocked(openVoice).mock.calls.length;
      const started = seated(
        {
          config: { workspace: "/tmp/voices", voice: "maple" },
          ...(synced ? { synced: { voice: "maple" } } : {}),
        },
        (f) => {
          if (state === "unsupported") f.voiceCatalog.v3 = ["cove"];
          if (state === "missing") f.voiceCatalog.v3 = undefined;
          if (state === "failed") f.failing.add("thread/realtime/listVoices");
        },
      );
      try {
        await expect(started).rejects.toThrow(
          state === "unsupported"
            ? /voice "maple".*Settings/
            : /Couldn't check.*voice "maple".*Try again/,
        );
        await expect(started).rejects.toThrow(
          synced ? /synced voice/ : /^(?!.*synced)/,
        );
        expect(vi.mocked(openVoice).mock.calls.length).toBe(before);
      } finally {
        await started.then(
          (f) => f.connection.close(),
          () => {},
        );
      }
    },
  );
  it("releases a cancelled seat while voice verification is pending", async () => {
    const f = fixture();
    vi.stubGlobal("RTCPeerConnection", class {});
    f.huddleChannels.add("channel");
    const gate = deferred<void>();
    f.held.set("thread/realtime/listVoices", gate.promise);
    const delivery = f.delivery("hello");
    const abort = new AbortController();
    const seat = {
      config: { workspace: "/tmp/voices", voice: "maple" },
      agent: { ...delivery.agent, config: delivery.config } as unknown as Agent,
      conversation: { channelId: "channel" },
      signal: abort.signal,
      async output() {},
      async transcript() {},
      ended() {},
    };
    const opening = f.runtime.voice(seat, delivery.agent);
    let cancelled = false;
    const rejected = expect(opening)
      .rejects.toThrow()
      .then(() => {
        cancelled = true;
      });
    try {
      await vi.waitFor(() =>
        expect(
          f.sent.some((wire) => wire.method === "thread/realtime/listVoices"),
        ).toBe(true),
      );
      abort.abort();
      await vi.waitFor(() => expect(cancelled).toBe(true));
      await rejected;
      const connection = await f.runtime.voice(
        {
          ...seat,
          config: { workspace: "/tmp/voices" },
          signal: new AbortController().signal,
        },
        delivery.agent,
      );
      await connection.close();
    } finally {
      gate.resolve();
      await rejected;
    }
  });
  it("opens media after verifying an offered synced voice", async () => {
    const f = await seated({
      config: { workspace: "/tmp/voices", voice: "maple" },
      synced: { voice: "maple" },
    });
    expect(
      f.sent.some((wire) => wire.method === "thread/realtime/listVoices"),
    ).toBe(true);
    expect(vi.mocked(openVoice).mock.calls.at(-1)?.[7]).toBe("maple");
    await f.connection.close();
  });
  it("uses resolved seat config and team instead of the local agent config", async () => {
    const f = await seated({
      config: { workspace: "/tmp/resolved-voice", model: "test-model" },
      team: "<team>Resolved voice crew</team>",
    });
    const started = f.sent.find(
      (wire) => wire.method === "thread/start",
    )?.params;
    expect(started).toMatchObject({
      cwd: "/tmp/resolved-voice",
      model: "test-model",
    });
    expect((started as Record<string, unknown>).developerInstructions).toEqual(
      expect.stringContaining("Resolved voice crew"),
    );
    expect(vi.mocked(openVoice).mock.calls.at(-1)?.[5]).toContain(
      "Resolved voice crew",
    );
    // A fresh thread already has the context as its developer message.
    expect(f.sent.some((wire) => wire.method === "thread/inject_items")).toBe(
      false,
    );
    await f.connection.close();
  });
  it("gives a resumed room thread the seat's current context", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    f.huddleChannels.add("channel");
    await f.runtime.run(f.delivery("@Codex typed first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.complete(0, "DONE");
    f.core.mockResolvedValueOnce("NEW CORE");
    const d = f.delivery("unused");
    const connection = await f.runtime.voice(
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
    );
    const methods = f.sent.map((wire) => wire.method);
    const injected = methods.indexOf("thread/inject_items");
    expect(injected).toBeGreaterThan(methods.lastIndexOf("thread/resume"));
    // Codex keeps a resumed thread's first developer message, so the
    // seat's context reaches the model only as an injected item.
    expect(f.sent[injected]?.params).toMatchObject({
      threadId: "thread-1",
      items: [
        {
          type: "message",
          role: "developer",
          content: [
            { type: "input_text", text: expect.stringContaining("NEW CORE") },
          ],
        },
      ],
    });
    expect(vi.mocked(openVoice).mock.calls.at(-1)?.[5]).toContain("NEW CORE");
    await connection.close();
  });
  it("refuses a protected agent before setup, server or media", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture([], undefined, true);
    const d = f.delivery("hello");
    vi.mocked(openVoice).mockClear();
    const installed = vi.spyOn(CodexSetup.prototype, "installed");
    const seat = {
      config: d.config,
      agent: {
        ...d.agent,
        protection: {},
        config: d.config,
      } as unknown as Agent,
      conversation: { channelId: "channel" },
      signal: new AbortController().signal,
      async output() {},
      async transcript() {},
      ended() {},
    };
    await expect(f.voicePlugin(seat)).rejects.toThrow("protected agents");
    // The runtime refuses on its own too, for any other caller.
    await expect(f.runtime.voice(seat, d.agent)).rejects.toThrow(
      "protected agents",
    );
    // Nothing was started for the seat: no setup, thread or media.
    expect(installed).not.toHaveBeenCalled();
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
    expect(openVoice).not.toHaveBeenCalled();
  });
  it("preserves the mention path's synced-effort refusal", async () => {
    await expect(
      seated({
        config: {
          workspace: "/tmp/resolved-voice",
          model: "test-model",
          effort: "xhigh",
        },
        synced: { effort: "xhigh" },
      }),
    ).rejects.toThrow('synced effort "xhigh"');
  });
  it("adopts voice tools with owner mention authority and steers room mentions", async () => {
    const f = await seated();
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "voice-1" } },
    });
    const result = await f.tool(
      "send",
      { text: "voice work", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "voice-1" },
    );
    expect(result?.result).toMatchObject({ success: true });
    expect(f.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ tags: [["h", "channel"]] }),
      expect.any(Function),
    );
    await f.runtime.run(f.delivery("change that"));
    await vi.waitFor(() =>
      expect(f.sent.some((w) => w.method === "turn/steer")).toBe(true),
    );
    expect(f.starts()).toHaveLength(0);
    const steer = f.sent.find((w) => w.method === "turn/steer");
    expect(steer?.params).toMatchObject({
      threadId: "thread-1",
      expectedTurnId: "voice-1",
    });
    f.abort.abort();
    await f.connection.close();
    expect(f.sent.some((w) => w.method === "turn/interrupt")).toBe(true);
    expect(f.sent.some((w) => w.method === "thread/unsubscribe")).toBe(true);
    expect(f.process.end).not.toHaveBeenCalled();
    const late = await f.tool(
      "send",
      { text: "late", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "voice-1" },
    );
    expect(late?.result).toMatchObject({ success: false });
  });
  it("posts only nonempty final transcripts without notifying or replying", async () => {
    const f = await seated();
    for (const [method, text] of [
      ["thread/realtime/transcript/done", "hello @someone"],
      ["thread/realtime/transcript/done", "  "],
      ["item/completed", "duplicate"],
    ] as const)
      f.emit({ method, params: { threadId: "thread-1", role: "user", text } });
    await vi.waitFor(() => expect(f.seat.transcript).toHaveBeenCalledTimes(1));
    expect(f.seat.transcript).toHaveBeenCalledWith("owner", "hello @someone");
    await f.connection.close();
    f.emit({
      method: "thread/realtime/transcript/done",
      params: { threadId: "thread-1", role: "assistant", text: "late" },
    });
    expect(f.seat.transcript).toHaveBeenCalledTimes(1);
  });
  it("rejects unsupported devices at registration before opening media", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    const f = fixture([], undefined, true);
    const d = f.delivery("hello");
    vi.mocked(openVoice).mockClear();
    await expect(
      f.voicePlugin({
        config: d.config,
        transcript: vi.fn(async () => {}),
        agent: { ...d.agent, config: d.config } as unknown as Agent,
        conversation: { channelId: "channel" },
        signal: new AbortController().signal,
        output: async () => {},
        ended() {},
      }),
    ).rejects.toThrow("Voice is unsupported");
    expect(openVoice).not.toHaveBeenCalled();
  });
  it("runs a mention arriving while the aborted seat is still closing", async () => {
    const stopped = deferred<void>();
    const closing = deferred<void>();
    vi.mocked(openVoice).mockResolvedValueOnce({
      input() {},
      close: () => {
        closing.resolve();
        return stopped.promise;
      },
    });
    const f = await seated();
    f.abort.abort();
    await closing.promise;
    await f.runtime.run(f.delivery("after hangup"));
    expect(f.starts()).toHaveLength(0);
    stopped.resolve();
    await f.connection.close();
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalled());
  });
  it("ends the seat on a thread the provider refused, so the next mention starts fresh", async () => {
    const f = await seated();
    await f.runtime.run(f.delivery("typed work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.starts()[0]?.params).toMatchObject({ threadId: "thread-1" });
    failTurn(f, AUDIO_REFUSED, "other");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
    expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
      content: `Codex could not finish: ${AUDIO_REFUSED}. ${FRESH_SESSION}`,
    });
    await vi.waitFor(() => expect(f.ended).toHaveBeenCalledOnce());
    await f.runtime.run(f.delivery("follow-up"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]?.params).not.toMatchObject({ threadId: "thread-1" });
    expect(
      f.sent.filter((wire) => wire.method === "thread/start"),
    ).toHaveLength(2);
  });
  it("starts a mention queued behind the refused turn fresh, not on the ending seat", async () => {
    // Hold the refused turn while it forgets its thread, so the mention
    // queues behind it before the seat ends.
    const saved = new Map<string, string>();
    const base = localStore({
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    } as unknown as Storage);
    let forgetting: Promise<void> | undefined;
    const held = vi.fn();
    const store: AgentStore = {
      ...base,
      async set(key, value) {
        if (forgetting) {
          held();
          await forgetting;
        }
        return base.set(key, value);
      },
    };
    const f = await seated({}, () => {}, store);
    await f.runtime.run(f.delivery("typed work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const gate = deferred<void>();
    forgetting = gate.promise;
    failTurn(f, AUDIO_REFUSED, "other");
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    forgetting = undefined;
    await f.runtime.run(f.delivery("queued follow-up"));
    expect(f.starts()).toHaveLength(1);
    gate.resolve();
    await vi.waitFor(() => expect(f.ended).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]?.params).not.toMatchObject({ threadId: "thread-1" });
    expect(
      f.sent.filter((wire) => wire.method === "thread/start"),
    ).toHaveLength(2);
    const [, bindings = "{}"] =
      [...saved].find(([key]) => key.startsWith("buzz.codex.sessions.")) ?? [];
    expect(
      Object.values(JSON.parse(bindings)).map(
        (binding) => (binding as { threadId: string }).threadId,
      ),
    ).toEqual(["thread-2"]);
  });
  /** A seat ending on refused thread-1, with a queued mention running on
   * thread-2 before the seat's close can finish. */
  async function queuedBehindRefusal() {
    const base = localStore({
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    } as unknown as Storage);
    let forgetting: Promise<void> | undefined;
    const held = vi.fn();
    const store: AgentStore = {
      ...base,
      async set(key, value) {
        if (forgetting) {
          held();
          await forgetting;
        }
        return base.set(key, value);
      },
    };
    const f = await seated({}, () => {}, store);
    await f.runtime.run(f.delivery("typed work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const gate = deferred<void>();
    forgetting = gate.promise;
    failTurn(f, AUDIO_REFUSED, "other");
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    forgetting = undefined;
    await f.runtime.run(f.delivery("queued follow-up"));
    gate.resolve();
    await vi.waitFor(() => expect(f.ended).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-2" });
    return f;
  }
  it("lets a rejoin wait for the ending seat to close instead of refusing it", async () => {
    const f = await queuedBehindRefusal();
    let settled = false;
    const rejoining = f.runtime
      .voice(
        { ...f.seat, signal: new AbortController().signal, ended: vi.fn() },
        f.initial.agent,
      )
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    f.complete(1, "DONE");
    const connection = await rejoining;
    await connection.close();
  });
  it("runs the seat guard, not the close error, when an ending seat fails to close", async () => {
    vi.mocked(openVoice).mockResolvedValueOnce({
      input() {},
      close: async () => {
        throw new Error("media stuck");
      },
    });
    const f = await queuedBehindRefusal();
    const rejoining = f.runtime.voice(
      { ...f.seat, signal: new AbortController().signal, ended: vi.fn() },
      f.initial.agent,
    );
    f.complete(1, "DONE");
    await expect(rejoining).rejects.toThrow(
      "This conversation already has a voice seat",
    );
  });
  it("ends a seat once when a queued turn on another thread is refused too", async () => {
    const f = await queuedBehindRefusal();
    failTurn(f, AUDIO_REFUSED, "other");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
    expect(f.ended).toHaveBeenCalledOnce();
  });
  it("leaves a seat on another Codex thread when the provider refuses a thread", async () => {
    const f = await seated({ conversation: { channelId: "other" } }, (f) =>
      f.huddleChannels.add("other"),
    );
    await f.runtime.run(f.delivery("typed work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.starts()[0]?.params).toMatchObject({ threadId: "thread-2" });
    failTurn(f, AUDIO_REFUSED, "other");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
    expect(f.ended).not.toHaveBeenCalled();
    expect(f.abort.signal.aborted).toBe(false);
    await f.connection.close();
  });
  it("keeps a running typed turn alive when its seat aborts", async () => {
    vi.mocked(openVoice).mockImplementationOnce(async (rpc, threadId) => ({
      input() {},
      close: async () => {
        await rpc.request("thread/realtime/stop", { threadId });
      },
    }));
    const f = await seated();
    await f.runtime.run(f.delivery("typed work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.abort.abort();
    expect(f.sent.some((wire) => wire.method === "thread/realtime/stop")).toBe(
      true,
    );
    await expect(
      f.runtime.voice(
        { ...f.seat, signal: new AbortController().signal },
        f.initial.agent,
      ),
    ).rejects.toThrow("already has a voice seat");
    const result = await f.tool(
      "send",
      { text: "still working", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "turn-1" },
    );
    expect(result?.result).toMatchObject({ success: true });
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(false);
    f.complete(0, "DONE");
    await f.connection.close();
  });
  it("runs a typed turn on its own picks while a seat is open, idle or queued", async () => {
    const f = await seated();
    const settings = () =>
      f.starts().map((wire) => {
        const { threadId, model, effort } = wire.params as Record<
          string,
          string
        >;
        return { threadId, model, effort };
      });
    // Idle: the seat's thread, the pick's model and effort.
    await f.runtime.run({
      ...f.delivery("@Codex deeper"),
      model: "deep-model",
      effort: "xhigh",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    // Queued behind adopted voice work: still its own pick once it drains.
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "voice-1" } },
    });
    // The voice turn is adopted (its tools run) before the typed one queues.
    const adopted = await f.tool(
      "send",
      { text: "voice work", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "voice-1" },
    );
    expect(adopted?.result).toMatchObject({ success: true });
    await f.runtime.run({ ...f.delivery("@Codex harder"), effort: "high" });
    expect(f.starts()).toHaveLength(1);
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "voice-1", status: "completed" },
      },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(settings()).toEqual([
      { threadId: "thread-1", model: "deep-model", effort: "xhigh" },
      { threadId: "thread-1", model: "test-model", effort: "high" },
    ]);
    f.complete(1, "DONE");
    await f.connection.close();
  });
  it("sends a typed turn on an open seat the sections the owner changed since", async () => {
    const f = await seated();
    const context = (wire: Wire | undefined) =>
      Object.values(
        (
          wire?.params as
            | { additionalContext?: Record<string, { value: string }> }
            | undefined
        )?.additionalContext ?? {},
      )
        .map(({ value }) => value)
        .join("");
    await f.runtime.run(f.delivery("@Codex first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(context(f.starts()[0])).not.toContain("<base-section-updates>");
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    // The owner turns a section off while the seat stays open.
    const d = f.delivery("@Codex again");
    await f.runtime.run({
      ...d,
      agent: {
        ...d.agent,
        promptSections: () => ({ owner: { progress: { mode: "off" } } }),
      },
    } as Delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(context(f.starts()[1])).toContain(
      "\n\n## Progress\n</base-section-updates>",
    );
    f.complete(1, "DONE");
    await f.connection.close();
  });
  it("sends a typed turn on an open seat the session-model section of the owner's current scope", async () => {
    const f = await seated();
    const context = (wire: Wire | undefined) =>
      Object.values(
        (
          wire?.params as
            | { additionalContext?: Record<string, { value: string }> }
            | undefined
        )?.additionalContext ?? {},
      )
        .map(({ value }) => value)
        .join("");
    await f.runtime.run(f.delivery("@Codex first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(context(f.starts()[0])).not.toContain("<base-section-updates>");
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    // The owner gives the agent one session per channel while the seat
    // stays open.
    const d = f.delivery("@Codex again");
    await f.runtime.run({
      ...d,
      config: { ...(d.config as object), scope: "channel" },
    } as Delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const updated = context(f.starts()[1]);
    expect(updated).toContain("<base-section-updates>");
    expect(updated).toContain("one per-channel session");
    f.complete(1, "DONE");
    await f.connection.close();
  });
  it("ends a seat on a thread from before sections were kept once the owner changes one, and goes on in a fresh thread", async () => {
    const f = await seated({}, (f) =>
      f.storage.set(
        `buzz.codex.sessions.v22:${scope}:${pubkey}`,
        JSON.stringify({
          [JSON.stringify(["channel", "channel"])]: {
            threadId: "kept",
            workspace: "/tmp/codex-test",
          },
        }),
      ),
    );
    expect(
      f.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject({ threadId: "kept" });
    // The owner turns a section off while the seat stays open.
    const d = f.delivery("@Codex again");
    await f.runtime.run({
      ...d,
      agent: {
        ...d.agent,
        promptSections: () => ({ owner: { progress: { mode: "off" } } }),
      },
    } as Delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.ended).toHaveBeenCalledWith(
      new Error(
        "The base instructions changed, so voice stopped. Wait for the reply to your typed message before you leave, since a Huddle closes when its only person leaves",
      ),
    );
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(true);
    expect(
      (f.starts()[0]?.params as { threadId?: string } | undefined)?.threadId,
    ).not.toBe("kept");
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    await f.connection.close();
  });
  it("does not let queued text overwrite a backend turn arriving during media open", async () => {
    const pending = deferred<Awaited<ReturnType<typeof openVoice>>>();
    const entered = deferred<void>();
    vi.mocked(openVoice).mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const f = fixture();
    f.huddleChannels.add("channel");
    const d = f.delivery("hello");
    const opening = f.runtime.voice(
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
    );
    await entered.promise;
    await f.runtime.run(f.delivery("queued text"));
    f.emit({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "voice-1" } },
    });
    pending.resolve({ input() {}, close() {} });
    const connection = await opening;
    const result = await f.tool(
      "send",
      { text: "voice result", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "voice-1" },
    );
    expect(result?.result).toMatchObject({ success: true });
    expect(f.starts()).toHaveLength(0);
    f.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "voice-1", status: "completed" },
      },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.complete(0, "DONE");
    await connection.close();
  });
  it("closes a late media open after the seat was aborted", async () => {
    const pending = deferred<Awaited<ReturnType<typeof openVoice>>>();
    const entered = deferred<void>();
    vi.mocked(openVoice).mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    vi.stubGlobal("RTCPeerConnection", class {});
    const f = fixture();
    const d = f.delivery("hello");
    const abort = new AbortController();
    const opening = f.runtime.voice(
      {
        config: d.config,
        transcript: vi.fn(async () => {}),
        agent: { ...d.agent, config: d.config } as unknown as Agent,
        conversation: { channelId: "channel" },
        signal: abort.signal,
        output: async () => {},
        ended() {},
      },
      d.agent,
    );
    await entered.promise;
    abort.abort();
    const close = vi.fn();
    pending.resolve({ close, input() {} });
    await expect(opening).rejects.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("rejects foreign turns and adopts consecutive backend turns before cleanup yields", async () => {
    const f = await seated();
    const notify = (method: string, id: string) =>
      f.emit({
        method,
        params: { threadId: "thread-1", turn: { id, status: "completed" } },
      });
    notify("turn/started", "voice-1");
    const wrong = await f.tool(
      "send",
      { text: "wrong", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "foreign" },
    );
    expect(wrong?.result).toMatchObject({ success: false });
    notify("turn/completed", "voice-1");
    notify("turn/started", "voice-2");
    const right = await f.tool(
      "send",
      { text: "second", audience: "everyone" },
      0,
      { threadId: "thread-1", turnId: "voice-2" },
    );
    expect(right?.result).toMatchObject({ success: true });
    notify("turn/completed", "voice-2");
    await f.connection.close();
    expect(f.publish).toHaveBeenCalledTimes(1);
  });
});
