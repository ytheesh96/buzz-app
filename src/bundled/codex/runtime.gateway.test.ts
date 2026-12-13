import type { AgentExecution } from "../../features/agents/execution";
import { describe, expect, it, vi } from "vitest";
import { createLocalAgentActivity } from "../../features/agents/local-activity";
import { fileStore, type AgentStore } from "../../features/agents/state";
import type { Agent, Delivery } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { CodexRuntime } from "./runtime";
import type { Wire } from "./rpc";
import { ELSEWHERE, REMOTE_UNATTRIBUTED, type ProviderConfig } from "./gateway";
import {
  unattributedNotice,
  type EligibleRoute,
  type GatewayRoute,
} from "../../features/agents/gateway/route";
import {
  VECTOR_IDENTITY,
  VECTOR_PROFILE,
} from "../../features/agents/gateway/vectors";
import {
  pubkey,
  root,
  scope,
  ownServers,
  fixture,
  pluginWake,
  asSoloChat,
  inputText,
  guestTarget,
  scoped,
} from "./runtime.test-helpers";
import { liveRoutes } from "./runtime.test-mocks";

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

describe("gateway turns", () => {
  const upstream = { base: "/upstream/codex/v1" };
  const GATEWAY_ORIGIN = "https://gateway.example.org";
  const baseUrl = `${GATEWAY_ORIGIN}${upstream.base}`;
  const CHANNEL = "33333333-3333-4333-8333-333333333333";
  const PROVIDER = "example-codex";
  const HEADERS = `model_providers.${PROVIDER}.http_headers`;
  const eligible = (revision = 1): EligibleRoute => ({
    kind: "eligible",
    revision,
    gatewayOrigin: GATEWAY_ORIGIN,
    identity: VECTOR_IDENTITY,
    profile: VECTOR_PROFILE,
    harnesses: ["codex"],
  });
  /** A fixture whose agent's route is eligible, with Codex's configuration
   * as the gateway's setup leaves it, or `providers`. */
  function routed(
    providers: ProviderConfig = {
      model_provider: PROVIDER,
      model_providers: {
        [PROVIDER]: {
          base_url: baseUrl,
          http_headers: { "x-team": "t", "x-gw-ctx-message-id": "stale" },
        },
      },
    },
    execution?: ConstructorParameters<typeof CodexRuntime>[8],
    persisted?: AgentStore,
  ) {
    let route: GatewayRoute = eligible();
    const routes = { routeFor: () => route, upstreamFor: () => upstream };
    const f = fixture(
      [],
      undefined,
      false,
      providers,
      undefined,
      undefined,
      execution,
      persisted,
      undefined,
      undefined,
      undefined,
      routes,
    );
    const move = (next: GatewayRoute) => {
      route = next;
    };
    /** A mention routed through the gateway, as the runner freezes it; with
     * `thread`, from another Buzz thread of the same native session, as a
     * channel-scoped session takes them. */
    const gatewayed = (
      content: string,
      message?: null,
      thread = root,
    ): Delivery => {
      const delivery = f.delivery(content);
      const event = (delivery.trigger as { event: { id: string } }).event;
      return {
        ...delivery,
        gateway: {
          route: route as EligibleRoute,
          turn: {
            channel_id: CHANNEL,
            message_id: message === null ? null : event.id,
            thread_id: thread,
          },
          upstream,
        },
      };
    };
    const agent = {
      key: pubkey,
      pubkey,
      config: f.delivery("config").config,
    } as unknown as Agent;
    return { f, move, gatewayed, agent };
  }
  const configOf = (wire: Wire | undefined) =>
    (wire?.params as { config?: Record<string, unknown> } | undefined)
      ?.config ?? {};
  const methods = (f: ReturnType<typeof fixture>, method: string) =>
    f.sent.filter((wire) => wire.method === method);
  const headersOf = (wire: Wire | undefined) =>
    configOf(wire)[HEADERS] as Record<string, string> | undefined;
  /** Completes turn `index` and waits for its thread's release. */
  const finish = async (f: ReturnType<typeof fixture>, index?: number) => {
    const released = methods(f, "thread/unsubscribe").length;
    await f.complete(index);
    await vi.waitFor(() =>
      expect(methods(f, "thread/unsubscribe").length).toBeGreaterThan(released),
    );
  };
  const identity = {
    "x-gw-launcher-client": "client-a",
    "x-gw-ctx-human-pubkey": "a".repeat(64),
    "x-gw-ctx-agent-pubkey": "b".repeat(64),
    "x-gw-ctx-community-id": "22222222-2222-4222-8222-222222222222",
  };

  it.each(["plugin", "typed"] as const)(
    "steers across gateway conversations during a %s turn with other work queued",
    async (start) => {
      const { f, gatewayed } = routed();
      f.soloChannels.add("channel");
      const otherChannel = "44444444-4444-4444-8444-444444444444";
      const lastChannel = "55555555-5555-4555-8555-555555555555";
      const followChannel = "66666666-6666-4666-8666-666666666666";
      const { config } = scoped(gatewayed("Call started", null));
      const deliveryFor = (text: string, channel = CHANNEL) => {
        const delivery = gatewayed(text);
        const gateway = delivery.gateway;
        if (!gateway) throw new Error("Expected gateway delivery");
        return {
          ...delivery,
          config,
          channelId: channel === CHANNEL ? "channel" : channel,
          gateway: {
            ...gateway,
            turn: { ...gateway.turn, channel_id: channel, thread_id: null },
          },
        };
      };
      const initial = deliveryFor("Call started");
      await f.runtime.run(
        start === "typed"
          ? initial
          : {
              ...initial,
              trigger: pluginWake(f).trigger,
              gateway: {
                ...initial.gateway,
                turn: { ...initial.gateway.turn, message_id: null },
              },
            },
      );
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      const first = {
        ...deliveryFor("Close the diagnostics draft", otherChannel),
        model: "deep-model",
      };
      await f.runtime.run(first);
      const last = {
        ...deliveryFor("Update the release draft", lastChannel),
        model: "deep-model",
      };
      const lastQueued = f.runtime.run(last);
      const firstFollow = f.runtime.run(
        deliveryFor("Keep the diagnostics branch", otherChannel),
      );
      const cue = pluginWake(f).trigger;
      if (cue.type !== "plugin") throw new Error("Expected plugin wake");
      const cueDelivery = deliveryFor("A second cue");
      const cueFollow = f.runtime.run({
        ...cueDelivery,
        trigger: { ...cue, id: "e".repeat(64), text: "A second cue" },
        gateway: {
          ...cueDelivery.gateway,
          turn: { ...cueDelivery.gateway.turn, message_id: null },
        },
      });

      const follow = deliveryFor(
        "Are you receiving these messages?",
        followChannel,
      );
      const followed = f.runtime.run(follow);
      await vi.waitFor(() =>
        expect(methods(f, "turn/steer").map(inputText)).toEqual([
          expect.stringContaining("A second cue"),
          expect.stringContaining("Are you receiving these messages?"),
        ]),
      );
      await Promise.all([cueFollow, followed]);
      if (follow.trigger.type !== "mention")
        throw new Error("Expected mention");
      await f.tool("send", {
        audience: "everyone",
        request: follow.trigger.event.id,
        text: "Yes, I received this.",
        final: true,
      });
      expect(
        (f.publish.mock.calls[0]?.[0] as EventData | undefined)?.tags,
      ).toEqual(
        expect.arrayContaining([
          ["h", followChannel],
          ["buzz:request", follow.trigger.event.id],
        ]),
      );
      expect(f.starts()).toHaveLength(1);
      expect(
        headersOf(methods(f, "thread/start")[0])?.["x-gw-ctx-channel-id"],
      ).toBe(CHANNEL);

      const newCallTurn = deliveryFor("Use a different model");
      await f.runtime.run({ ...newCallTurn, model: "deep-model" });
      const laterCallInput = f.runtime.run(
        deliveryFor("Keep the model choice"),
      );

      await f.complete(0);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(inputText(f.starts()[1])).toContain("Close the diagnostics draft");
      expect(headersOf(methods(f, "thread/resume")[0])).toMatchObject({
        "x-gw-ctx-channel-id": otherChannel,
        "x-gw-ctx-message-id": first.gateway.turn.message_id,
      });
      await firstFollow;
      await vi.waitFor(() => {
        const queuedSteer = methods(f, "turn/steer").at(-1);
        expect(inputText(queuedSteer)).toContain("Keep the diagnostics branch");
        expect(queuedSteer?.params).toMatchObject({ expectedTurnId: "turn-2" });
      });
      await f.complete(1);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
      expect(inputText(f.starts()[2])).toContain("Update the release draft");
      expect(headersOf(methods(f, "thread/resume")[1])).toMatchObject({
        "x-gw-ctx-channel-id": lastChannel,
        "x-gw-ctx-message-id": last.gateway.turn.message_id,
      });
      await lastQueued;
      await f.complete(2);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(4));
      expect(inputText(f.starts()[3])).toContain("Use a different model");
      await laterCallInput;
      await vi.waitFor(() => {
        const steers = methods(f, "turn/steer");
        expect(steers).toHaveLength(4);
        expect(inputText(steers.at(-1))).toContain("Keep the model choice");
        expect(steers.at(-1)?.params).toMatchObject({
          expectedTurnId: "turn-4",
        });
      });
      await f.complete(3);
    },
  );

  it("replaces the AI Gateway provider's headers with its own plus each turn's bundle, on start and resume", async () => {
    const { f, gatewayed } = routed();
    const first = gatewayed("@Codex one");
    await f.runtime.run(first);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const started = headersOf(methods(f, "thread/start")[0]);
    expect(started).toEqual({
      "x-team": "t",
      ...identity,
      "x-gw-launcher-session": expect.stringMatching(/^[0-9a-f-]{36}$/),
      "x-gw-ctx-channel-id": CHANNEL,
      "x-gw-ctx-message-id": first.gateway?.turn.message_id,
      "x-gw-ctx-thread-id": root,
    });
    await finish(f);
    // The next turn has no message: its role is absent, never empty.
    await f.runtime.run(gatewayed("@Codex two", null));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const resumed = methods(f, "thread/resume")[0];
    expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
    expect(headersOf(resumed)).toEqual({
      "x-team": "t",
      ...identity,
      "x-gw-launcher-session": started?.["x-gw-launcher-session"],
      "x-gw-ctx-channel-id": CHANNEL,
      "x-gw-ctx-thread-id": root,
    });
    await f.complete();
  });

  it("keeps a voice seat's setup and Buzz session through a gateway text delivery", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const { f, gatewayed } = routed();
    f.huddleChannels.add("channel");
    await f.runtime.run(gatewayed("@Codex before voice"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const session = headersOf(methods(f, "thread/start")[0])?.[
      "x-gw-launcher-session"
    ];
    await finish(f);
    const delivery = f.delivery("seat");
    const connection = await f.runtime.voice(
      {
        config: delivery.config,
        agent: {
          ...delivery.agent,
          config: delivery.config,
        } as unknown as Agent,
        conversation: { channelId: "channel" },
        signal: new AbortController().signal,
        output: vi.fn(async () => {}),
        transcript: vi.fn(async () => {}),
        ended: vi.fn(),
      },
      delivery.agent,
    );
    try {
      expect([...f.storage.values()].join()).toContain(session);
      expect(headersOf(methods(f, "thread/resume").at(-1))).toBeUndefined();
      const resumes = methods(f, "thread/resume").length;
      const releases = methods(f, "thread/unsubscribe").length;
      await f.runtime.run(gatewayed("@Codex during voice"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(f.starts()[1]?.params).toMatchObject({ threadId: "thread-1" });
      await f.complete();
      await vi.waitFor(() =>
        expect(f.runtime.sessions(pubkey)[0]?.detail).toContain(
          "active voice session",
        ),
      );
      expect(methods(f, "thread/resume")).toHaveLength(resumes);
      expect(methods(f, "thread/unsubscribe")).toHaveLength(releases);
    } finally {
      await connection.close();
    }
    await f.runtime.run(gatewayed("@Codex after voice"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(
      headersOf(methods(f, "thread/resume").at(-1))?.["x-gw-launcher-session"],
    ).toBe(session);
    await finish(f);
  });

  it.each([
    ["Codex's built-in provider, which takes no headers", {}],
    [
      "a provider that isn't on the agent gateway",
      {
        model_provider: "corp",
        model_providers: { corp: { http_headers: { "x-team": "t" } } },
      },
    ],
  ])("adds nothing, and says so, with %s", async (_name, providers) => {
    const { f, gatewayed } = routed(providers);
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(JSON.stringify(methods(f, "thread/start"))).not.toContain(
      "http_headers",
    );
    await finish(f);
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.detail).toBe(ELSEWHERE),
    );
    expect(JSON.stringify(f.sent)).not.toContain("x-gw-");
    expect([...f.storage.values()].join()).not.toContain("client_session_id");
  });

  it("says a watch or timer ran without the context when Codex runs its built-in provider", async () => {
    const { f, gatewayed } = routed({});
    const done = f.runtime.runOnce({
      delivery: gatewayed("@Codex wake", null),
      key: "interest/x",
      signal: new AbortController().signal,
      prompt: async () => "check",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(configOf(methods(f, "thread/start")[0])).not.toHaveProperty(HEADERS);
    await f.complete(0, "");
    await expect(done).resolves.toEqual({ ok: true });
    expect(
      f.runtime.sessions(pubkey).find((s) => s.detail === ELSEWHERE),
    ).toBeDefined();
  });

  it("sends nothing from a remote agent, and says so", async () => {
    const lifetime = new AbortController();
    let f!: ReturnType<typeof fixture>;
    const target: AgentExecution = {
      workspace: "/guest/project",
      signal: lifetime.signal,
      spawn: vi.fn(async (_program, options) => {
        options?.onStdout?.(
          `${JSON.stringify({ buzzCodexHook: "ready", url: "http://127.0.0.1:1234" })}\n`,
        );
        return f.spawn("app-server", options);
      }),
      resolveDirectory: vi.fn(async (path) => path),
      readFile: vi.fn(async () => new TextEncoder().encode("")),
      dispose: vi.fn(async () => lifetime.abort(new Error("unloaded"))),
    };
    const routing = routed(undefined, async () => target);
    f = routing.f;
    await f.runtime.run(routing.gatewayed("@Codex remote"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const started = methods(f, "thread/start")[0];
    expect(started?.params).toMatchObject({ cwd: "/guest/project" });
    expect(configOf(started)).not.toHaveProperty(HEADERS);
    expect(JSON.stringify(f.sent)).not.toContain("x-gw-");
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.detail).toBe(REMOTE_UNATTRIBUTED),
    );
    await target.dispose();
  });

  it("steers a later message of the same Buzz thread into the turn, under its frozen headers", async () => {
    const { f, gatewayed } = routed();
    const first = gatewayed("@Codex one");
    await f.runtime.run(first);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run(gatewayed("@Codex two"));
    await vi.waitFor(() => expect(methods(f, "turn/steer")).toHaveLength(1));
    expect(f.starts()).toHaveLength(1);
    // Nothing re-heads the thread: it keeps naming the turn's first message.
    expect(methods(f, "thread/resume")).toHaveLength(0);
    expect(headersOf(methods(f, "thread/start")[0])).toMatchObject({
      "x-gw-ctx-message-id": first.gateway?.turn.message_id,
    });
    await f.complete();
  });

  it("runs another Buzz thread of a channel-scoped session as its own turn", async () => {
    const { f, gatewayed } = routed();
    const other = "d".repeat(64);
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const second = gatewayed("@Codex two", undefined, other);
    await f.runtime.run(second);
    await finish(f, 0);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(methods(f, "turn/steer")).toHaveLength(0);
    // The same native thread and Buzz session, under that thread's IDs.
    const [started] = methods(f, "thread/start");
    const resumed = methods(f, "thread/resume")[0];
    expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
    expect(headersOf(resumed)).toMatchObject({
      "x-gw-launcher-session": headersOf(started)?.["x-gw-launcher-session"],
      "x-gw-ctx-message-id": second.gateway?.turn.message_id,
      "x-gw-ctx-thread-id": other,
    });
    await f.complete(1);
  });

  it.each([
    ["a gateway delivery into an ordinary turn", true],
    ["an ordinary delivery into a gateway turn", false],
  ])("runs %s as its own turn on the same thread", async (_name, headed) => {
    const { f, gatewayed } = routed();
    await f.runtime.run(
      headed ? f.delivery("@Codex ordinary") : gatewayed("@Codex routed"),
    );
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run(
      headed ? gatewayed("@Codex routed") : f.delivery("@Codex ordinary"),
    );
    await finish(f, 0);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(methods(f, "turn/steer")).toHaveLength(0);
    expect(methods(f, "thread/start")).toHaveLength(1);
    // Released, so the resume sets the Buzz headers, or drops them.
    const resumed = methods(f, "thread/resume")[0];
    expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
    if (headed) expect(configOf(resumed)).toHaveProperty(HEADERS);
    else expect(configOf(resumed)).not.toHaveProperty(HEADERS);
    expect(f.runtime.sessions(pubkey)[0]?.detail ?? "").not.toContain(
      "new session",
    );
    await f.complete(1);
  });

  it("keeps a thread's Buzz session through an ordinary turn", async () => {
    const { f, gatewayed } = routed();
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f);
    await f.runtime.run(f.delivery("@Codex ordinary"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    await finish(f);
    await f.runtime.run(gatewayed("@Codex three"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    const [ordinary, resumed] = methods(f, "thread/resume");
    expect(configOf(ordinary)).not.toHaveProperty(HEADERS);
    expect(headersOf(resumed)?.["x-gw-launcher-session"]).toBe(
      headersOf(methods(f, "thread/start")[0])?.["x-gw-launcher-session"],
    );
    await f.complete();
  });

  it("lets a turn finish under its route when the route moves on, and applies the change from the next turn", async () => {
    const { f, gatewayed, move } = routed();
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    move(eligible(2));
    // At the new revision, the next message waits for the turn.
    await f.runtime.run(gatewayed("@Codex two"));
    await finish(f, 0);
    await vi.waitFor(() =>
      expect(f.publish.mock.calls.length).toBeGreaterThan(0),
    );
    expect(methods(f, "turn/interrupt")).toHaveLength(0);
    expect(methods(f, "turn/steer")).toHaveLength(0);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(methods(f, "thread/resume")[0]?.params).toMatchObject({
      threadId: "thread-1",
    });
    expect(configOf(methods(f, "thread/resume")[0])).toHaveProperty(HEADERS);
    await f.complete(1);
  });

  it("continues a thread whose release Codex didn't confirm", async () => {
    const { f, gatewayed } = routed();
    f.release.status = "notSubscribed";
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f);
    await f.runtime.run(gatewayed("@Codex two"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(methods(f, "thread/resume")[0]?.params).toMatchObject({
      threadId: "thread-1",
    });
    await f.complete();
  });

  it("starts a new Buzz session, and keeps the conversation, when the saved one belongs to another identity", async () => {
    const { f, gatewayed, move } = routed();
    await f.runtime.run(gatewayed("@Codex one"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f);
    const before = headersOf(methods(f, "thread/start")[0])?.[
      "x-gw-launcher-session"
    ];
    move({
      ...eligible(2),
      identity: {
        ...VECTOR_IDENTITY,
        community_id: "44444444-4444-4444-8444-444444444444",
      },
    });
    await f.runtime.run(gatewayed("@Codex two"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const resumed = methods(f, "thread/resume")[0];
    expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
    const after = headersOf(resumed)?.["x-gw-launcher-session"];
    expect(after).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(after).not.toBe(before);
    expect(headersOf(resumed)?.["x-gw-ctx-community-id"]).toBe(
      "44444444-4444-4444-8444-444444444444",
    );
    await f.complete();
  });

  it("titles a new Solo chat with its turn's frozen context", async () => {
    const { f, gatewayed } = routed();
    asSoloChat(f);
    const named = vi.fn();
    const first = gatewayed("@Codex fix the login bug");
    await f.runtime.run({ ...first, named });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const [main, title] = methods(f, "thread/start");
    expect(title?.params).toMatchObject({
      ephemeral: true,
      sandbox: "read-only",
    });
    // The very bundle the turn's own thread carries, session and all.
    expect(headersOf(title)).toEqual(headersOf(main));
    expect(headersOf(title)).toMatchObject({
      "x-gw-ctx-message-id": first.gateway?.turn.message_id,
    });
  });

  it.each([
    ["an eligible route, with the gateway's provider", () => eligible()],
  ])(
    "compacts as ever with gateway mode off, under %s",
    async (_name, route) => {
      // The gateway's own routes say Codex routes there, but a runtime given
      // none, as with gateway mode off, never reads them.
      liveRoutes.route = route();
      liveRoutes.upstream = upstream;
      try {
        const f = fixture([], undefined, false, {
          model_provider: PROVIDER,
          model_providers: {
            [PROVIDER]: { base_url: baseUrl, http_headers: { "x-team": "t" } },
          },
        });
        const delivery = f.delivery("@Codex ordinary");
        const agent = {
          key: pubkey,
          pubkey,
          config: delivery.config,
        } as unknown as Agent;
        const place = { channelId: "channel", root };
        await f.runtime.run(delivery);
        await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
        await f.complete();
        await vi.waitFor(() =>
          expect(f.runtime.sessionState(agent, place)).toBe("idle"),
        );
        const compacted = f.runtime.session(agent, place, "compact");
        await vi.waitFor(() =>
          expect(methods(f, "thread/compact/start")).toHaveLength(1),
        );
        expect(configOf(methods(f, "thread/resume").at(-1))).not.toHaveProperty(
          HEADERS,
        );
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
        await expect(compacted).resolves.toBeUndefined();
        expect(JSON.stringify(f.sent)).not.toContain("x-gw-");
      } finally {
        liveRoutes.route = undefined;
        liveRoutes.upstream = undefined;
      }
    },
  );

  it("runs a gateway delivery without the context on the same thread when Codex's provider changes", async () => {
    const providers: ProviderConfig & {
      model_provider?: string;
    } = {
      model_provider: PROVIDER,
      model_providers: { [PROVIDER]: { base_url: baseUrl } },
    };
    const { f, gatewayed } = routed(providers);
    await f.runtime.run(gatewayed("@Codex routed"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f);
    // Codex now runs its built-in provider.
    delete providers.model_provider;
    await f.runtime.run(gatewayed("@Codex again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(methods(f, "thread/start")).toHaveLength(1);
    expect(configOf(methods(f, "thread/resume")[0])).not.toHaveProperty(
      HEADERS,
    );
    expect(inputText(f.starts()[1])).not.toContain(ELSEWHERE);
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.detail).toBe(ELSEWHERE),
    );
  });

  it.each([
    ["saved", false],
    ["initially unsaved", true],
  ])(
    "compacts through the gateway under the control's context and the %s Buzz session",
    async (_, failFirstWrite) => {
      const durable = new Map<string, string>();
      let failed = false;
      const store = fileStore(new Map(), async (key, value) => {
        if (!value) return;
        if (failFirstWrite && !failed && value.includes('"gateway"')) {
          failed = true;
          throw new Error("disk full");
        }
        durable.set(key, value);
      });
      if (failFirstWrite)
        vi.spyOn(console, "error").mockImplementation(() => {});
      const { f, gatewayed, agent } = routed(undefined, undefined, store);
      const place = { channelId: "channel", root };
      await f.runtime.run(f.delivery("@Codex ordinary"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.complete();
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, place)).toBe("idle"),
      );
      // A thread that ran without the gateway compacts through it too.
      const compacted = f.runtime.session(agent, place, "compact");
      void compacted.catch(() => {});
      await vi.waitFor(() =>
        expect(methods(f, "thread/compact/start")).toHaveLength(1),
      );
      const resumed = methods(f, "thread/resume").at(-1);
      expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
      expect(headersOf(resumed)).toEqual({
        "x-team": "t",
        ...identity,
        "x-gw-launcher-session": expect.any(String),
        "x-gw-ctx-thread-id": root,
      });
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
      expect(f.runtime.sessions(pubkey)[0]?.detail).toBe(
        failFirstWrite ? "Codex's Buzz session could not be saved." : "",
      );
      expect(failed).toBe(failFirstWrite);
      // Its next gateway turn continues the session compaction began.
      await f.runtime.run(gatewayed("@Codex routed"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(
        headersOf(methods(f, "thread/resume").at(-1))?.[
          "x-gw-launcher-session"
        ],
      ).toBe(headersOf(resumed)?.["x-gw-launcher-session"]);
      await finish(f, 1);
      await vi.waitFor(() =>
        expect([...durable.values()].join()).toContain(
          headersOf(resumed)?.["x-gw-launcher-session"],
        ),
      );
    },
  );

  it("compacts without the context, and says so, when Codex's provider isn't on the agent gateway", async () => {
    const providers: ProviderConfig & { model_provider?: string } = {
      model_provider: PROVIDER,
      model_providers: { [PROVIDER]: { base_url: baseUrl } },
    };
    const { f, gatewayed, agent } = routed(providers);
    const place = { channelId: "channel", root };
    await f.runtime.run(gatewayed("@Codex routed"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f);
    await vi.waitFor(() =>
      expect(f.runtime.sessionState(agent, place)).toBe("idle"),
    );
    providers.model_provider = "openai";
    const compacted = f.runtime.session(agent, place, "compact");
    await vi.waitFor(() =>
      expect(methods(f, "thread/compact/start")).toHaveLength(1),
    );
    expect(configOf(methods(f, "thread/resume").at(-1))).not.toHaveProperty(
      HEADERS,
    );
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
    await expect(compacted).resolves.toBeUndefined();
    expect(f.runtime.sessions(pubkey).at(-1)?.detail).toBe(ELSEWHERE);
  });

  it.each([["denying access", "auth"]] as const)(
    "compacts as configured, without the context, while the gateway is %s",
    async (_name, reason) => {
      const { f, gatewayed, agent, move } = routed();
      const place = { channelId: "channel", root };
      await f.runtime.run(gatewayed("@Codex routed"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await finish(f);
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, place)).toBe("idle"),
      );
      const blocked: GatewayRoute = {
        kind: "blocked",
        revision: 2,
        gatewayOrigin: "https://gateway.example.org",
        reason,
        message: "unavailable",
      };
      move(blocked);
      const compacted = f.runtime.session(agent, place, "compact");
      await vi.waitFor(() =>
        expect(methods(f, "thread/compact/start")).toHaveLength(1),
      );
      const resumed = methods(f, "thread/resume").at(-1);
      expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
      expect(configOf(resumed)).not.toHaveProperty(HEADERS);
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
      await expect(compacted).resolves.toBeUndefined();
      const view = f.runtime.sessions(pubkey).at(-1);
      expect(view?.status).toBe("Idle");
      expect(view?.detail).toBe(unattributedNotice(reason));
      // Its Buzz session is kept for the next gateway turn.
      expect([...f.storage.values()].join()).toContain("client_session_id");
    },
  );

  it("runs a watch or timer in a Buzz session of its own", async () => {
    const { f, gatewayed } = routed();
    const delivery = gatewayed("@Codex wake", null);
    const done = f.runtime.runOnce({
      delivery,
      key: "interest/x",
      signal: new AbortController().signal,
      prompt: async () => "check",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const started = methods(f, "thread/start")[0];
    expect(started?.params).toMatchObject({ ephemeral: true });
    expect(headersOf(started)).toEqual({
      "x-team": "t",
      ...identity,
      "x-gw-launcher-session": expect.any(String),
      "x-gw-ctx-channel-id": CHANNEL,
      "x-gw-ctx-thread-id": root,
    });
    await f.complete(0, "");
    await expect(done).resolves.toEqual({ ok: true });
    expect([...f.storage.values()].join()).not.toContain("client_session_id");
  });

  it("attributes an unaddressed timer on the shared Codex thread without replacing its Buzz session", async () => {
    const { f, gatewayed } = routed();
    const first = gatewayed("@Codex first");
    const { config } = scoped(first);
    await f.runtime.run({ ...first, config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f, 0);
    const previous = headersOf(methods(f, "thread/start")[0])?.[
      "x-gw-launcher-session"
    ];

    const timer = f.runtime.runOnce({
      delivery: {
        ...first,
        config,
        gateway: {
          route: eligible(),
          turn: { channel_id: null, message_id: null, thread_id: null },
          upstream,
        },
      },
      key: "interest/timer",
      signal: new AbortController().signal,
      prompt: async () => "check",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    const resumed = methods(f, "thread/resume")[0];
    expect(resumed?.params).toMatchObject({ threadId: "thread-1" });
    expect(headersOf(resumed)).toEqual({
      "x-team": "t",
      ...identity,
      "x-gw-launcher-session": expect.any(String),
    });
    expect(headersOf(resumed)?.["x-gw-launcher-session"]).not.toBe(previous);
    await f.complete(1, "");
    await expect(timer).resolves.toEqual({ ok: true });

    await f.runtime.run({ ...gatewayed("@Codex next"), config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(
      headersOf(methods(f, "thread/resume")[1])?.["x-gw-launcher-session"],
    ).toBe(previous);
    await f.complete(2);
  });

  it("populates launcherSessionId on SessionUsage from saved gateway bindings and omits absent or malformed ones", async () => {
    const { f, gatewayed } = routed();
    await f.runtime.run(gatewayed("@Codex bound"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await finish(f, 0);
    const launcherId = headersOf(methods(f, "thread/start")[0])?.[
      "x-gw-launcher-session"
    ];
    expect(launcherId).toBeTruthy();
    // Add an invalid gateway binding alongside the valid saved thread.
    const key = [...f.storage.keys()].find((k) =>
      /^buzz\.codex\.sessions\.v\d+:/.test(k),
    );
    expect(key).toBeTruthy();
    const raw = JSON.parse(f.storage.get(key ?? "") ?? "{}") as Record<
      string,
      unknown
    >;
    raw[JSON.stringify(["bad-channel", "channel"])] = {
      threadId: "thread-bad",
      workspace: "~/.buzz",
      gateway: { v: 1, client_session_id: "invalid" },
    };
    f.storage.set(key ?? "", JSON.stringify(raw));
    // Re-read from storage by checking a fresh usage list via withLauncherSessionIds
    // (update in-memory entry to match storage as well).
    const entries = (
      f.runtime as unknown as {
        entries: Map<string, { saved: Record<string, unknown> }>;
      }
    ).entries;
    const entry = entries.get(pubkey);
    if (entry)
      entry.saved[JSON.stringify(["bad-channel", "channel"])] =
        raw[JSON.stringify(["bad-channel", "channel"])];

    const usage = (id: string) => ({
      id,
      revision: id,
      gaps: [],
      startedAt: 1,
      lastAt: 2,
      observations: [],
    });
    const decorated = await f.runtime.withLauncherSessionIds(pubkey, [
      usage("thread-1"),
      usage("thread-unbound"),
      usage("thread-bad"),
    ]);
    expect(decorated).toEqual([
      {
        ...usage("thread-1"),
        launcherSessionId: launcherId,
        revision: expect.any(String),
      },
      usage("thread-unbound"),
      usage("thread-bad"),
    ]);
    expect(decorated[1]).not.toHaveProperty("launcherSessionId");
    expect(decorated[2]).not.toHaveProperty("launcherSessionId");
  });
});

it("reports identified items from the exact native turn without replay freshness", async () => {
  const f = fixture();
  const local = createLocalAgentActivity();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const send = async (id: string) => {
    const work = local.begin({
      scope: "s",
      agent: pubkey,
      channelId: "channel",
      messageId: id,
      threadRootId: id,
    });
    await f.runtime.run({
      ...f.delivery(id),
      step: work.step,
      action: work.action,
      acknowledged: work.started,
      superseded: work.supersede,
    });
    return work;
  };
  const row = (id: string) =>
    local.reader.work().find((work) => work.messageId === id);
  try {
    await send("first");
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const started = f.starts()[0];
    if (!started) throw new Error("Expected started turn");
    const threadId = (started.params as { threadId: string }).threadId;
    const item = (id: string, turnId = "turn-1", type = "commandExecution") =>
      f.emit({
        method: "item/started",
        params: { threadId, turnId, item: { id, type, command: "echo hello" } },
      });
    item("one");
    expect(row("first")?.lastAction?.sequence).toBe(1);
    now.mockReturnValue(1_001_000);
    item("two");
    const action = row("first")?.lastAction;
    expect(action).toEqual({
      turnId: expect.any(String),
      sequence: 2,
      occurredAt: 1_001_000,
    });
    now.mockReturnValue(4_661_000);
    item("two");
    item("foreign", "turn-other");
    item("human", "turn-1", "userMessage");
    f.emit({
      method: "item/started",
      params: { threadId, item: { id: "unbound", type: "reasoning" } },
    });
    expect(row("first")?.lastAction).toBe(action);
    await send("second");
    await vi.waitFor(() => expect(row("second")?.state).toBe("working"));
    item("two");
    expect(row("second")?.lastAction).toBeUndefined();
    item("three");
    expect(row("second")?.lastAction).toBeUndefined();
    expect(row("first")?.lastAction).toBe(action);
    await f.complete(0, "");
    await send("third");
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    item("next-turn", "turn-2");
    expect(row("third")?.lastAction).toMatchObject({
      sequence: 1,
      occurredAt: 4_661_000,
    });
    await f.complete(1, "");
  } finally {
    now.mockRestore();
    await f.runtime.dispose();
  }
});

it("keeps the first observation of an item batched with the native start reply", async () => {
  const f = fixture();
  const local = createLocalAgentActivity();
  const work = local.begin({
    scope: "s",
    agent: pubkey,
    channelId: "channel",
    messageId: "first",
    threadRootId: "first",
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const write = f.process.write;
  f.process.write = async (data) => {
    const wire: Wire = JSON.parse(data);
    if (wire.method !== "turn/start" || wire.id === undefined)
      return write(data);
    f.sent.push(wire);
    // Real stdout reads dispatch every JSONL frame before promise continuations.
    const { threadId } = wire.params as { threadId: string };
    const item = (turnId: string): Wire => ({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          id: "first-item",
          type: "commandExecution",
          command: "sleep 60",
        },
      },
    });
    f.emitBatch([
      { id: wire.id, result: { turn: { id: "turn-1" } } },
      item("foreign-turn"),
      item("turn-1"),
      item("turn-1"),
    ]);
    now.mockReturnValue(1_001_000);
  };
  try {
    await f.runtime.run({
      ...f.delivery("first"),
      step: work.step,
      action: work.action,
      acknowledged: work.started,
    });
    await vi.waitFor(() =>
      expect(local.reader.work()[0]?.lastAction).toEqual({
        turnId: expect.any(String),
        sequence: 1,
        occurredAt: 1_000_000,
      }),
    );
    await f.complete(0, "");
  } finally {
    now.mockRestore();
    await f.runtime.dispose();
  }
});

it("lists an execution agent's conversations from one storage scan until agent storage changes", async () => {
  const conversation = JSON.stringify(["channel", root]);
  const pointer = `buzz.codex.sessions.execution.v1:${scope}:${pubkey}:${conversation}`;
  const savedKey = `buzz.codex.sessions.v22:${scope}:${pubkey}:session:durable-session`;
  const thread = (threadId: string) =>
    JSON.stringify({
      [conversation]: { threadId, workspace: "/guest/project" },
    });
  const store = fileStore(
    new Map([
      [pointer, JSON.stringify({ key: "durable-session", intent: "existing" })],
      [savedKey, thread("kept")],
    ]),
    async () => {},
  );
  let scans = 0;
  const counted = Object.freeze({
    ...store,
    keys: () => {
      scans++;
      return store.keys();
    },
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
    counted,
  );
  const threads = () =>
    f.runtime.conversations(pubkey).map(({ threadId }) => threadId);
  expect(threads()).toEqual(["kept"]);
  expect(threads()).toEqual(["kept"]);
  expect(threads()).toEqual(["kept"]);
  expect(scans).toBe(1);
  await counted.set(savedKey, thread("changed"));
  expect(threads()).toEqual(["changed"]);
  expect(scans).toBe(2);
  await counted.set(pointer, null);
  expect(threads()).toEqual([]);
  await counted.add(
    pointer,
    JSON.stringify({ key: "durable-session", intent: "existing" }),
  );
  expect(threads()).toEqual(["changed"]);
  expect(threads()).toEqual(["changed"]);
  expect(scans).toBe(4);
});

it("lists the owner's servers for Settings as a launch reads them, keeping the names of the ones turned off", async () => {
  const f = fixture();
  ownServers["off-tools"] = { command: "off-tool", enabled: false, url: null };
  const { servers, taken } = await f.runtime.inheritedMcp({
    config: { workspace: "/work/space" },
  });
  expect(servers.map((server) => server.name)).toEqual(["company.tools"]);
  expect(taken).toEqual(["company.tools", "off-tools"]);
  expect(f.sent.find((wire) => wire.method === "config/read")?.params).toEqual({
    cwd: "/work/space",
  });
});
