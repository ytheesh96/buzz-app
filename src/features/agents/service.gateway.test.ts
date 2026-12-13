import { appClient } from "../../buzz-mcp/app-client";
import type { AgentToolAuthority, AgentToolProof } from "./tool-operation";
import { callSessionTool } from "../../buzz-mcp/session-tools";
import { callTool } from "../../buzz-mcp/tools";
import { Context } from "@deepseek-ai/cordis";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { Subject } from "./agent-config";
import type { RelayEvent } from "../relay/events";
import type { AgentIdentity } from "./native";
import {
  AgentsService,
  type Delivery,
  type StandaloneTurn,
  type TurnResult,
} from "./service";
import { memoryStorage } from "./test-fakes";
import {
  type EligibleRoute,
  GatewayRoutes,
  gatewayRoutes,
  TURN_READINESS_WAIT_MS,
} from "./gateway/route";
import { VECTOR_PROFILE } from "./gateway/vectors";
import {
  bot,
  channel,
  event,
  fakeCommunities,
  fakeRelay,
  groupDm,
  sibling,
  viewer,
} from "./service-testing";
import { echo, setup } from "./service-setup";
import {
  UNFINISHED,
  runnerGate,
  settle,
  internals,
  deferred,
  everything,
  chat,
  nowSeconds,
  watchCheckpoints,
  hostedKey,
  cloud,
} from "./service.test-helpers";
import { leaveChannels } from "./service.test-mocks";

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

describe("gateway routing", () => {
  const COMMUNITY = "4f1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const route = (key: string) => gatewayRoutes.routeFor(key as never);
  let configured: MockInstance<() => boolean>;
  let set: MockInstance<typeof gatewayRoutes.setMembership>;
  let removed: MockInstance<typeof gatewayRoutes.removeMembership>;
  /** What was fed for `key`, in order. */
  const fed = (key: string = bot) =>
    set.mock.calls.map(([member]) => member).filter((m) => m.key === key);
  beforeEach(() => {
    configured = vi
      .spyOn(gatewayRoutes, "configured", "get")
      .mockReturnValue(true);
    set = vi.spyOn(gatewayRoutes, "setMembership");
    removed = vi.spyOn(gatewayRoutes, "removeMembership");
  });
  afterEach(() => {
    configured.mockRestore();
    set.mockRestore();
    removed.mockRestore();
    // Routing state is a singleton; leave no membership behind.
    gatewayRoutes.removeMembership(bot as never);
  });

  it("feeds a local agent with the live session and the community ID it read", async () => {
    const f = await setup();
    f.readsCommunity(COMMUNITY);
    f.connect(true);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed().at(-1)?.community?.id).toBe(COMMUNITY));
    expect(fed().at(-1)).toMatchObject({
      key: bot,
      origin: "https://relay.example.test",
      owner: viewer,
      pubkey: bot,
    });
    expect(fed().at(-1)?.community?.session).toBe(f.relay.snapshot().session);
  });

  it("keeps the same membership and revision across a live socket reconnect and later updates", async () => {
    const f = await setup();
    f.readsCommunity(COMMUNITY);
    f.connect(true);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed().at(-1)?.community?.id).toBe(COMMUNITY));
    const before = fed().at(-1);
    const revision = route(bot).revision;
    // The socket drops and returns inside the session, as live.ts does, and
    // the service updates for unrelated reasons.
    f.recover();
    await f.service.save(bot, { config: { reply: "hi" } });
    await f.service.refresh();
    await settle();
    for (const member of fed()) {
      expect(member.community).toBeDefined();
      expect(member.community?.id).toBe(COMMUNITY);
      expect(member.community?.session).toBe(before?.community?.session);
    }
    expect(route(bot).revision).toBe(revision);
  });

  it("feeds a replaced session, and no community while that session is not ready", async () => {
    const f = await setup();
    f.readsCommunity(COMMUNITY);
    f.connect(true);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed().at(-1)?.community?.id).toBe(COMMUNITY));
    const old = fed().at(-1)?.community?.session;
    const revision = route(bot).revision;
    // The relay is reconnecting: the old session's ID must not stand in.
    f.reconnecting();
    await vi.waitFor(() => expect(fed().at(-1)?.community).toBeUndefined());
    expect(route(bot).revision).toBeGreaterThan(revision);
    const pending = route(bot).revision;
    // A new session with the same ID is new evidence.
    f.connect(true);
    await vi.waitFor(() => expect(fed().at(-1)?.community).toBeDefined());
    const next = fed().at(-1)?.community;
    expect(next?.id).toBe(COMMUNITY);
    expect(next?.session).toBe(f.relay.snapshot().session);
    expect(next?.session).not.toBe(old);
    expect(route(bot).revision).toBeGreaterThan(pending);
    // Dropping the connection outright feeds none either.
    f.connect(false);
    await vi.waitFor(() => expect(fed().at(-1)?.community).toBeUndefined());
  });

  it("feeds no ID when the replaced session has none, never the old one", async () => {
    const f = await setup();
    f.readsCommunity(COMMUNITY);
    f.connect(true);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed().at(-1)?.community?.id).toBe(COMMUNITY));
    // The next connection's transport read no NIP-11 community ID.
    f.readsCommunity(undefined);
    f.connect(false);
    f.connect(true);
    await vi.waitFor(() => {
      const community = fed().at(-1)?.community;
      expect(community).toBeDefined();
      expect(community?.session).toBe(f.relay.snapshot().session);
    });
    expect(fed().at(-1)?.community?.id).toBeUndefined();
    // Only the old session ever carried the old ID.
    const carried = fed().filter((m) => m.community?.id === COMMUNITY);
    expect(carried.length).toBeGreaterThan(0);
    for (const member of carried)
      expect(member.community?.session).not.toBe(
        fed().at(-1)?.community?.session,
      );
  });

  it("feeds nothing for hosted agents, and nothing at all when the build has no gateway configuration", async () => {
    const f = await setup();
    const { type } = cloud();
    f.plugin.agents.register(type);
    await f.service.create({ type: "example/cloud", name: "Sky" });
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed(bot)).not.toHaveLength(0));
    expect(fed(hostedKey)).toEqual([]);
    expect(set.mock.calls.map(([m]) => m.pubkey)).not.toContain(hostedKey);
    set.mockClear();
    configured.mockReturnValue(false);
    f.connect(false);
    f.connect(true);
    await settle();
    expect(set).not.toHaveBeenCalled();
  });

  it("removes the membership of an agent being deleted, and never feeds one that arrives deleting", async () => {
    const f = await setup();
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(fed()).not.toHaveLength(0));
    expect(removed).not.toHaveBeenCalled();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    leaveChannels.mockRejectedValueOnce(new Error("offline"));
    await expect(f.service.remove(bot)).rejects.toThrow(UNFINISHED);
    warn.mockRestore();
    expect(f.service.find(bot)?.deleting).toBe(true);
    await vi.waitFor(() => expect(removed).toHaveBeenCalledWith(bot));
    // After a relaunch the unfinished Delete is listed but not routed.
    set.mockClear();
    removed.mockClear();
    const identities = await f.native.list();
    const again = await setup({ storage: f.storage, identities });
    expect(again.service.find(bot)?.deleting).toBe(true);
    await settle();
    expect(set.mock.calls.filter(([m]) => m.key === bot)).toEqual([]);
  });
});

describe("agent gateway gate", () => {
  const GATEWAY_BLOCKED =
    "Buzz couldn't reach the agent gateway. Check your network connection, then try again.";
  const eligible: EligibleRoute = Object.freeze({
    kind: "eligible",
    revision: 3,
    gatewayOrigin: "https://gateway.example.test",
    identity: Object.freeze({
      community_id: "4f1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      human_pubkey: viewer,
      agent_pubkey: bot,
    }),
    profile: VECTOR_PROFILE,
    harnesses: Object.freeze(["relay"]),
  });
  const blockedRoute = Object.freeze({
    kind: "blocked",
    revision: 4,
    gatewayOrigin: "https://gateway.example.test",
    reason: "network",
    message: GATEWAY_BLOCKED,
  } as const);
  const external = Object.freeze({ kind: "external", revision: 1 } as const);
  const mention = event("a1", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  let configured: MockInstance<() => boolean>;
  let ready: MockInstance<typeof gatewayRoutes.routeForTurn>;
  let upstream: MockInstance<typeof gatewayRoutes.upstream>;
  const RELAY_UPSTREAM = Object.freeze({ base: "/upstream/relay" });
  beforeEach(() => {
    configured = vi
      .spyOn(gatewayRoutes, "configured", "get")
      .mockReturnValue(true);
    ready = vi.spyOn(gatewayRoutes, "routeForTurn");
    upstream = vi
      .spyOn(gatewayRoutes, "upstream")
      .mockImplementation((harness) =>
        harness === "relay" ? RELAY_UPSTREAM : undefined,
      );
  });
  afterEach(() => {
    configured.mockRestore();
    ready.mockRestore();
    upstream.mockRestore();
    gatewayRoutes.removeMembership(bot as never);
  });

  /** An agent of `gateway`-capable (or not) type, mentioned once. */
  async function mentioned(
    capable: boolean | "attribution",
    asked = mention,
    channelId = channel,
    prepare?: (f: Awaited<ReturnType<typeof setup>>) => void,
  ) {
    const f = await setup();
    prepare?.(f);
    const run = vi.fn<(delivery: Delivery<Record<string, never>>) => void>();
    const models = vi.fn(async () => ({
      current: "deep",
      models: [{ id: "deep", label: "Deep", efforts: [] }],
    }));
    f.plugin.agents.register({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: {} }),
      run,
      models,
      ...(capable === "attribution"
        ? { gateway: { harness: "relay", mode: "attribution" as const } }
        : capable
          ? { gateway: { harness: "relay" } }
          : {}),
    });
    await f.service.create({ type: "example/relay", name: "Relay" });
    f.emit({ events: [asked], channelId });
    return { ...f, run, models };
  }
  const NOTICE =
    "Ran without the agent gateway: Buzz couldn't reach the gateway.";

  it("runs a blocked membership's harness with its own configuration and notes that on the turn", async () => {
    ready.mockResolvedValue(blockedRoute);
    const f = await mentioned(true);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(ready).toHaveBeenCalledWith(bot, expect.any(AbortSignal));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery).not.toHaveProperty("gateway");
    expect(delivery?.gatewayFallback).toEqual({
      reason: "network",
      notice: NOTICE,
    });
    expect(Object.isFrozen(delivery?.gatewayFallback)).toBe(true);
    expect(f.activity.reader.work()[0]).toMatchObject({
      messageId: mention.id,
      notice: NOTICE,
    });
  });

  /** Live routes for `bot`, probing through a request the test answers.
   * `prepare` runs before the membership is fed, such as to give the routes
   * a plugin's selection; `origin` is the membership's community. */
  function liveRoutes(
    prepare?: (routes: GatewayRoutes) => void,
    origin = "wss://relay.example.test",
  ) {
    const id = "22222222-2222-4222-8222-222222222222";
    const routes = new GatewayRoutes(() => ({
      version: 2,
      gateway: "https://gateway.example.test",
      communities: [{ id, origin: "wss://relay.example.test" }],
      access_path: "/v9/access",
      ...VECTOR_PROFILE,
      upstreams: { pi: { base: "/upstream/pi" } },
    }));
    const answers: ((response: { status: number; body: string }) => void)[] =
      [];
    const request = vi.fn(
      () =>
        new Promise<{
          status: number;
          headers: Record<string, string>;
          body: string;
        }>((resolve) =>
          answers.push(({ status, body }) =>
            resolve({ status, headers: {}, body }),
          ),
        ),
    );
    prepare?.(routes);
    routes.bindRequest(request);
    routes.setMembership({
      key: bot as never,
      origin,
      owner: viewer,
      pubkey: bot,
      community: { id, session: {} },
    });
    ready.mockImplementation((key, wait) => routes.routeForTurn(key, wait));
    const answer = (status: number, body = "") => {
      const next = answers.shift();
      if (!next) throw new Error("No request pending");
      next({ status, body });
    };
    return { routes, request, answer };
  }
  /** Ends the turn's readiness wait at once, as its cap would. */
  function capReached() {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    return vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === TURN_READINESS_WAIT_MS
          ? AbortSignal.abort(new Error("cap"))
          : timeout(ms),
      );
  }
  const AUTH =
    "The agent gateway didn't accept your sign-in or denied this agent. Sign in again, then retry.";

  const PENDING =
    "Buzz is still checking this agent's gateway access. Try again in a moment.";

  /** `liveRoutes` with this launch's plugin selection pending until the
   * test settles it, the runner reading the selection from these routes. */
  function selectedRoutes(origin?: string) {
    const selection = deferred<readonly string[] | undefined>();
    const live = liveRoutes(
      (routes) => routes.selectHarnesses(selection.promise),
      origin,
    );
    const { routes } = live;
    const spies = [
      vi
        .spyOn(gatewayRoutes, "selecting", "get")
        .mockImplementation(() => routes.selecting),
      vi
        .spyOn(gatewayRoutes, "selectionForTurn")
        .mockImplementation((wait) => routes.selectionForTurn(wait)),
      vi
        .spyOn(gatewayRoutes, "excludes")
        .mockImplementation((harness) => routes.excludes(harness)),
      vi
        .spyOn(gatewayRoutes, "routeFor")
        .mockImplementation((key) => routes.routeFor(key)),
    ];
    return {
      ...live,
      select: selection.resolve,
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }
  /** Lets pending promise callbacks run. */
  const flushed = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("waits for the plugin's list first, then runs a harness it leaves out at once, while its access check stalls", async () => {
    const live = selectedRoutes();
    try {
      // No check goes out before the list is known.
      expect(live.request).not.toHaveBeenCalled();
      const f = await mentioned(true);
      await flushed();
      expect(f.run).not.toHaveBeenCalled();
      live.select(["pi"]);
      // The list leaves `relay` out: the turn runs without waiting for the
      // check, which is still unanswered.
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(live.request).toHaveBeenCalledTimes(1);
      expect(ready).not.toHaveBeenCalled();
      const delivery = f.run.mock.calls[0]?.[0];
      expect(delivery).not.toHaveProperty("gateway");
      expect(delivery).not.toHaveProperty("gatewayFallback");
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
    } finally {
      live.restore();
    }
  });

  it("neither waits for nor rechecks an access check after a 403 for a harness the plugin's list leaves out", async () => {
    const live = selectedRoutes();
    try {
      live.select(["pi"]);
      await vi.waitFor(() => expect(live.request).toHaveBeenCalledTimes(1));
      live.answer(403);
      await vi.waitFor(() =>
        expect(live.routes.routeFor(bot as never)).toMatchObject({
          reason: "auth",
        }),
      );
      const f = await mentioned(true);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      await flushed();
      expect(live.request).toHaveBeenCalledTimes(1);
      expect(ready).not.toHaveBeenCalled();
      const delivery = f.run.mock.calls[0]?.[0];
      expect(delivery).not.toHaveProperty("gateway");
      expect(delivery).not.toHaveProperty("gatewayFallback");
      expect(f.activity.reader.work()[0]).not.toHaveProperty("error");
    } finally {
      live.restore();
    }
  });

  it("routes a harness the plugin's list names once the list and then its access check settle, within the turn's wait", async () => {
    const live = selectedRoutes();
    try {
      const f = await mentioned(true);
      await flushed();
      live.select(["relay"]);
      await vi.waitFor(() => expect(live.request).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
      expect(f.run).not.toHaveBeenCalled();
      live.answer(200, "{}");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(f.run.mock.calls[0]?.[0]?.gateway?.route).toMatchObject({
        kind: "eligible",
        harnesses: ["relay"],
      });
    } finally {
      live.restore();
    }
  });

  it("fails a turn whose plugin list is still unknown when the wait ends, without sending an access check", async () => {
    const cap = capReached();
    const live = selectedRoutes();
    try {
      const f = await mentioned(true);
      await vi.waitFor(() =>
        expect(f.activity.reader.work()[0]).toMatchObject({
          state: "error",
          error: PENDING,
        }),
      );
      expect(f.run).not.toHaveBeenCalled();
      expect(live.request).not.toHaveBeenCalled();
    } finally {
      live.restore();
      cap.mockRestore();
    }
  });

  it("doesn't hold an unlisted community's turn for the plugin's list", async () => {
    const live = selectedRoutes("wss://unlisted.example.test");
    try {
      expect(live.routes.routeFor(bot as never).kind).toBe("external");
      const f = await mentioned(true);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(gatewayRoutes.selectionForTurn).not.toHaveBeenCalled();
      expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
    } finally {
      live.restore();
    }
  });

  const SELECTION_PENDING =
    "Ran without gateway attribution: Buzz was still deciding which agents use the gateway.";
  /** Mentions the attribution-only agent again, as `id`. */
  const mentionAgain = (f: Awaited<ReturnType<typeof mentioned>>, id: string) =>
    f.emit({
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

  it("runs an attribution-only turn at once while the plugin's list is unknown, noting that, and quietly once the list enables none", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const live = selectedRoutes();
    try {
      const f = await mentioned("attribution");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(timeout).not.toHaveBeenCalledWith(TURN_READINESS_WAIT_MS);
      expect(ready).not.toHaveBeenCalled();
      const first = f.run.mock.calls[0]?.[0];
      expect(first).not.toHaveProperty("gateway");
      // Says only that the list was unknown: no access check went out.
      expect(first?.gatewayFallback).toEqual({
        reason: "readiness_pending",
        notice: SELECTION_PENDING,
      });
      expect(f.activity.reader.work()[0]).toMatchObject({
        notice: SELECTION_PENDING,
      });
      expect(live.request).not.toHaveBeenCalled();
      // The list, late, enables none: nothing went to the gateway, and the
      // next turn is quiet.
      live.select([]);
      await vi.waitFor(() =>
        expect(live.routes.routeFor(bot as never).kind).toBe("external"),
      );
      expect(live.request).not.toHaveBeenCalled();
      mentionAgain(f, "attr-after-empty");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
      expect(f.run.mock.calls[1]?.[0]).not.toHaveProperty("gatewayFallback");
      expect(
        f.activity.reader
          .work()
          .filter((work) => "notice" in work)
          .map((work) => work.messageId),
      ).toEqual([mention.id]);
    } finally {
      live.restore();
      timeout.mockRestore();
    }
  });

  it("runs an attribution-only turn quietly once the plugin's list leaves its harness out, whatever the access check", async () => {
    const live = selectedRoutes();
    try {
      live.select(["pi"]);
      await vi.waitFor(() => expect(live.request).toHaveBeenCalledTimes(1));
      // The check is still unanswered: the route is pending.
      const f = await mentioned("attribution");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(ready).not.toHaveBeenCalled();
      expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gatewayFallback");
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
    } finally {
      live.restore();
    }
  });

  it("runs an unlisted community's attribution-only turn quietly while the plugin's list is unknown", async () => {
    const live = selectedRoutes("wss://unlisted.example.test");
    try {
      expect(live.routes.selecting).toBe(true);
      const f = await mentioned("attribution");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gatewayFallback");
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
    } finally {
      live.restore();
    }
  });

  it("fails a turn whose access check outlasts the wait, before any type code runs, so a late 403 finds nothing dispatched", async () => {
    const cap = capReached();
    try {
      const { routes, request, answer } = liveRoutes();
      expect(request).toHaveBeenCalledTimes(1);
      const f = await mentioned(true);
      await vi.waitFor(() =>
        expect(f.activity.reader.work()[0]).toMatchObject({
          state: "error",
          error: PENDING,
        }),
      );
      expect(cap).toHaveBeenCalledWith(TURN_READINESS_WAIT_MS);
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
      expect(f.run).not.toHaveBeenCalled();
      answer(403);
      await vi.waitFor(() =>
        expect(routes.routeFor(bot as never)).toMatchObject({
          reason: "auth",
        }),
      );
      expect(f.run).not.toHaveBeenCalled();
    } finally {
      cap.mockRestore();
    }
  });

  /** Live routes for `bot` whose first check failed twice with a 503. */
  async function failedRoutes() {
    const live = liveRoutes();
    live.answer(503);
    await vi.waitFor(() => expect(live.request).toHaveBeenCalledTimes(2));
    live.answer(503);
    await vi.waitFor(() =>
      expect(live.routes.routeFor(bot as never)).toMatchObject({
        reason: "gateway_error",
      }),
    );
    return live;
  }

  it("waits for a turn's recheck after a cached gateway error instead of falling back on it, and fails on its 403", async () => {
    const { request, answer } = await failedRoutes();
    const f = await mentioned(true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(f.run).not.toHaveBeenCalled();
    answer(403);
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: AUTH,
      }),
    );
    expect(f.run).not.toHaveBeenCalled();
  });

  it("falls back on a recheck that fails again inside the wait, with its own notice", async () => {
    const { request, answer } = await failedRoutes();
    const f = await mentioned(true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(f.run).not.toHaveBeenCalled();
    answer(503);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    answer(502);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery).not.toHaveProperty("gateway");
    expect(delivery?.gatewayFallback).toEqual({
      reason: "gateway_error",
      notice:
        "Ran without the agent gateway: the gateway couldn't confirm model access.",
    });
  });

  it("routes a turn through the gateway once a probe in flight settles inside the wait", async () => {
    const { answer } = liveRoutes();
    const f = await mentioned(true);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    expect(f.run).not.toHaveBeenCalled();
    expect(f.models).not.toHaveBeenCalled();
    answer(200, '{"harnesses":["relay"]}');
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery?.gateway?.route).toMatchObject({
      kind: "eligible",
      harnesses: ["relay"],
    });
    expect(delivery).not.toHaveProperty("gatewayFallback");
  });

  it("fails a turn on a 401 or 403, before any type code runs, with no fallback", async () => {
    for (const status of [403]) {
      const { answer } = liveRoutes();
      answer(status);
      const f = await mentioned(
        true,
        event(`auth-${status}`, {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
            ["model", bot, "deep"],
          ],
        }),
      );
      await vi.waitFor(() =>
        expect(f.activity.reader.work()[0]).toMatchObject({
          state: "error",
          error: AUTH,
        }),
      );
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
      expect(f.run).not.toHaveBeenCalled();
      expect(f.models).not.toHaveBeenCalled();
      gatewayRoutes.removeMembership(bot as never);
    }
  });

  it("runs an attribution-only type's turn unattributed on a 401 or 403, with a notice, instead of failing it", async () => {
    for (const status of [403]) {
      const { answer } = liveRoutes();
      answer(status);
      const f = await mentioned(
        "attribution",
        event(`attr-auth-${status}`, {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      );
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      const delivery = f.run.mock.calls[0]?.[0];
      expect(delivery).not.toHaveProperty("gateway");
      const notice =
        "Ran without gateway attribution: the agent gateway didn't accept your sign-in or denied this agent.";
      expect(delivery?.gatewayFallback).toEqual({ reason: "auth", notice });
      expect(f.activity.reader.work()[0]).toMatchObject({ notice });
      expect(f.activity.reader.work()[0]).not.toHaveProperty("error");
      gatewayRoutes.removeMembership(bot as never);
    }
  });

  it("runs an attribution-only type's turn at once while its access check is pending, unattributed, and routes the next once it settles", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const { routes, request, answer } = liveRoutes();
      expect(request).toHaveBeenCalledTimes(1);
      const f = await mentioned("attribution");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(ready).toHaveBeenCalledWith(bot, undefined);
      expect(timeout).not.toHaveBeenCalledWith(TURN_READINESS_WAIT_MS);
      const first = f.run.mock.calls[0]?.[0];
      expect(first).not.toHaveProperty("gateway");
      expect(first?.gatewayFallback).toEqual({
        reason: "readiness_pending",
        notice:
          "Ran without gateway attribution: Buzz was still checking this agent's gateway access.",
      });
      answer(200, '{"harnesses":["relay"]}');
      await vi.waitFor(() =>
        expect(routes.routeFor(bot as never)).toMatchObject({
          kind: "eligible",
        }),
      );
      f.emit({
        events: [
          event("b2", {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
        channelId: channel,
      });
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
      const next = f.run.mock.calls[1]?.[0];
      expect(next?.gateway?.route).toMatchObject({
        kind: "eligible",
        harnesses: ["relay"],
      });
      expect(next).not.toHaveProperty("gatewayFallback");
    } finally {
      timeout.mockRestore();
    }
  });

  it("falls back an attribution-only type's turn on any other blocked route with attribution wording", async () => {
    ready.mockResolvedValue(blockedRoute);
    const f = await mentioned("attribution");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(ready).toHaveBeenCalledWith(bot, undefined);
    expect(f.run.mock.calls[0]?.[0]?.gatewayFallback).toEqual({
      reason: "network",
      notice:
        "Ran without gateway attribution: Buzz couldn't reach the gateway.",
    });
  });

  it("hands an eligible route to an attribution-only type, as to a forwarding one", async () => {
    ready.mockResolvedValue(eligible);
    const f = await mentioned("attribution");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery?.gateway?.route).toBe(eligible);
    expect(delivery?.gateway?.upstream).toBe(RELAY_UPSTREAM);
    expect(delivery).not.toHaveProperty("gatewayFallback");
  });

  it("fails the next turn when a 403 from inference re-probes as 403, instead of falling back while pending", async () => {
    const { routes, answer, request } = liveRoutes();
    answer(200, '{"harnesses":["relay"]}');
    await vi.waitFor(() =>
      expect(routes.routeFor(bot as never).kind).toBe("eligible"),
    );
    // Inference got a 403: the route stays auth-blocked while it re-probes.
    routes.invalidate(bot as never);
    expect(request).toHaveBeenCalledTimes(2);
    const f = await mentioned(true);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    answer(403);
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: AUTH,
      }),
    );
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each([403, "inference"] as const)(
    "keeps consecutive turns out of type code after %s while a recheck exceeds the wait cap",
    async (denial) => {
      const cap = capReached();
      try {
        const { routes, answer, request } = liveRoutes();
        if (denial === "inference") {
          answer(200, '{"harnesses":["relay"]}');
          await vi.waitFor(() =>
            expect(routes.routeFor(bot as never).kind).toBe("eligible"),
          );
          routes.invalidate(bot as never);
        } else {
          answer(denial);
          await vi.waitFor(() =>
            expect(routes.routeFor(bot as never)).toMatchObject({
              reason: "auth",
            }),
          );
        }
        for (let turn = 0; turn < 2; turn++) {
          const f = await mentioned(
            true,
            event(`denied-${denial}-${turn}`, {
              pubkey: viewer,
              tags: [
                ["h", channel],
                ["p", bot],
                ["model", bot, "deep"],
              ],
            }),
          );
          await vi.waitFor(() =>
            expect(f.activity.reader.work()[0]).toMatchObject({
              state: "error",
              error: AUTH,
            }),
          );
          expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
          expect(f.run).not.toHaveBeenCalled();
          expect(f.models).not.toHaveBeenCalled();
        }
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        cap.mockRestore();
      }
    },
  );

  it("hands a blocked watch turn the fallback, keeping its one signed event", async () => {
    ready.mockResolvedValue(blockedRoute);
    const f = await setup();
    f.plugin.agents.register({
      ...f.type,
      id: "watcher",
      gateway: { harness: "relay" },
    });
    await f.service.create({ type: "example/watcher", name: "Watcher" });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: everything,
    });
    const watched = event("fallback-watch", { created_at: nowSeconds() });
    f.emit({ events: [watched] });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery?.trigger).toMatchObject({
      type: "watch",
      event: { id: watched.id },
    });
    expect(delivery).not.toHaveProperty("gateway");
    expect(delivery?.gatewayFallback).toEqual({
      reason: "network",
      notice: NOTICE,
    });
    // No request row: the type shows the notice in its own turn activity.
    expect(f.activity.reader.work()).toEqual([]);
  });

  it("hands a blocked timer turn the fallback without inventing a message", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      ready.mockResolvedValue(blockedRoute);
      const f = await setup();
      f.plugin.agents.register({
        ...f.type,
        id: "timed",
        gateway: { harness: "relay" },
      });
      await f.service.create({ type: "example/timed", name: "Timed" });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/t": {
            type: "timer",
            interest_id: "default",
            prompt: "tick",
            enabled: true,
            interval_secs: 60,
            armed_at: 1_000,
            max_occurrences: 1,
            expires_at: null,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.run).toHaveBeenCalledTimes(1);
      const delivery = f.run.mock.calls[0]?.[0];
      expect(delivery?.trigger.type).toBe("timer");
      expect(delivery).not.toHaveProperty("gateway");
      expect(delivery).not.toHaveProperty("channelId");
      expect(delivery?.gatewayFallback).toEqual({
        reason: "network",
        notice: NOTICE,
      });
      expect(f.activity.reader.work()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks a blocked membership's type for its own models for a model request", async () => {
    ready.mockResolvedValue(blockedRoute);
    const f = await mentioned(
      true,
      event("a2", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
          ["model", bot, "deep"],
        ],
      }),
    );
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(f.models).toHaveBeenCalled();
    expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
    expect(f.activity.reader.work()[0]?.notice).toBe(NOTICE);
  });

  it("notes nothing on a turn that routes through the gateway or keeps its behavior", async () => {
    for (const route of [eligible, external, { ...eligible, harnesses: [] }]) {
      ready.mockResolvedValue(route);
      const f = await mentioned(true);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
      expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gatewayFallback");
      // Only a route that enables its harness hands it the gateway.
      expect(!!f.run.mock.calls[0]?.[0].gateway).toBe(route === eligible);
      gatewayRoutes.removeMembership(bot as never);
    }
  });

  it("runs a type that names no harness unchanged, without waiting on the gateway", async () => {
    ready.mockResolvedValue(blockedRoute);
    const f = await mentioned(false);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
    expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gatewayFallback");
    expect(ready).not.toHaveBeenCalled();
  });

  it("runs a harness this build gives no upstream unchanged, without a notice or asking for a route", async () => {
    ready.mockResolvedValue(blockedRoute);
    upstream.mockReturnValue(undefined);
    const f = await mentioned(true);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
    expect(f.run.mock.calls[0]?.[0]).not.toHaveProperty("gatewayFallback");
    expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
    expect(ready).not.toHaveBeenCalled();
  });

  it("runs a harness the plugin's list leaves out unchanged, even when the access check refused", async () => {
    const excludes = vi.spyOn(gatewayRoutes, "excludes").mockReturnValue(true);
    try {
      for (const capable of [true, "attribution"] as const) {
        ready.mockResolvedValue({ ...blockedRoute, reason: "auth" as const });
        const f = await mentioned(capable);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
        const delivery = f.run.mock.calls[0]?.[0];
        expect(delivery).not.toHaveProperty("gateway");
        expect(delivery).not.toHaveProperty("gatewayFallback");
        expect(f.activity.reader.work()[0]).not.toHaveProperty("notice");
        gatewayRoutes.removeMembership(bot as never);
      }
    } finally {
      excludes.mockRestore();
    }
  });

  it("hands an eligible route and the turn's frozen context to a type that routes through the gateway", async () => {
    ready.mockResolvedValue(eligible);
    const f = await mentioned(true);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const delivery = f.run.mock.calls[0]?.[0];
    expect(delivery?.gateway?.route).toBe(eligible);
    expect(delivery?.gateway?.upstream).toBe(RELAY_UPSTREAM);
    expect(delivery?.gateway?.turn).toEqual({
      channel_id: channel,
      message_id: mention.id,
      thread_id: mention.id,
    });
    expect(Object.isFrozen(delivery)).toBe(true);
    expect(Object.isFrozen(delivery?.gateway)).toBe(true);
    expect(Object.isFrozen(delivery?.gateway?.turn)).toBe(true);
  });

  /** The turn context of the one run `asked` started in `channelId`. */
  const turnOf = async (
    asked: RelayEvent,
    channelId: string,
    prepare?: (f: Awaited<ReturnType<typeof setup>>) => void,
  ) => {
    ready.mockResolvedValue(eligible);
    const f = await mentioned(true, asked, channelId, prepare);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    return f.run.mock.calls[0]?.[0].gateway?.turn;
  };
  const root = "e".repeat(64);
  const reply = (id: string, h: string) =>
    event(id, {
      pubkey: viewer,
      tags: [
        ["h", h],
        ["e", root, "", "root"],
        ["e", "f".repeat(64), "", "reply"],
        ["p", bot],
      ],
    });

  it("gives a group DM mention no thread, though only a two-person DM auto-wakes", async () => {
    const asked = event("b2", {
      pubkey: viewer,
      tags: [
        ["h", groupDm],
        ["p", bot],
      ],
    });
    expect(await turnOf(asked, groupDm)).toEqual({
      channel_id: null,
      message_id: asked.id,
      thread_id: null,
    });
  });

  it("gives a Solo chat mention no thread, even when it names a root", async () => {
    const solo = "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const turn = await turnOf(reply("b3", solo), solo, ({ session }) => {
      const list = session.channels.list();
      vi.spyOn(session.channels, "list").mockReturnValue({
        ...list,
        channels: [
          ...list.channels,
          {
            ...list.channels[0],
            id: solo,
            name: "Solo",
            channelType: "solo",
            members: [viewer, bot],
          },
        ],
      });
    });
    expect(turn).toEqual({
      channel_id: solo,
      message_id: event("b3").id,
      thread_id: null,
    });
  });

  /** A gateway-capable type that answers `run` and, given one, `runOnce`;
   * the agent has attention on with `attention`. */
  async function automated(
    attention: Record<string, unknown>,
    runOnce?: (
      turn: StandaloneTurn<Record<string, never>>,
    ) => Promise<TurnResult>,
  ) {
    ready.mockResolvedValue(eligible);
    const f = await setup();
    const run = vi.fn<(delivery: Delivery<Record<string, never>>) => void>();
    f.plugin.agents.register({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: {} }),
      run,
      ...(runOnce ? { runOnce } : {}),
      gateway: { harness: "relay" },
    });
    await f.service.create({ type: "example/relay", name: "Relay" });
    await f.service.save(bot, { attentionEnabled: true, attention } as never);
    return { ...f, run };
  }
  const timer = (extra: Record<string, unknown> = {}) => ({
    type: "timer",
    interest_id: "default",
    prompt: "check in",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: 1,
    expires_at: null,
    ...extra,
  });

  it("gives a timer that wakes a conversation its channel and no message", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const f = await automated({ "watch/tick": timer({ channel }) });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      const delivery = f.run.mock.calls[0]?.[0];
      // Delivered as its conversation's wake; the context is the timer's.
      expect(delivery?.trigger).toMatchObject({
        type: "attention",
        channel,
        topLevel: true,
      });
      expect(delivery?.gateway?.route).toBe(eligible);
      expect(delivery?.gateway?.turn).toEqual({
        channel_id: channel,
        message_id: null,
        thread_id: null,
      });
      expect(Object.isFrozen(delivery?.gateway?.turn)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a standalone timer turn no channel, message or thread", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const turns: StandaloneTurn<Record<string, never>>[] = [];
      const f = await automated({ "watch/tick": timer() }, async (turn) => {
        turns.push(turn);
        return { ok: true };
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      expect(turns[0]?.key).toMatch(/^timer\//);
      expect(turns[0]?.delivery.trigger.type).toBe("timer");
      expect(turns[0]?.delivery.gateway?.route).toBe(eligible);
      expect(turns[0]?.delivery.gateway?.turn).toEqual({
        channel_id: null,
        message_id: null,
        thread_id: null,
      });
      expect(f.run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a standalone watch turn the watched event as its message, in that event's channel", async () => {
    const turns: StandaloneTurn<Record<string, never>>[] = [];
    const f = await automated(
      {
        "watch/deploys": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [channel],
          kinds: [9],
        },
      },
      async (turn) => {
        turns.push(turn);
        return { ok: true };
      },
    );
    const watched = event("c1", { pubkey: viewer, tags: [["h", channel]] });
    f.emit({ events: [watched] });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.delivery.trigger).toMatchObject({
      type: "watch",
      event: { id: watched.id },
    });
    expect(turns[0]?.delivery.gateway?.turn).toEqual({
      channel_id: channel,
      message_id: watched.id,
      thread_id: null,
    });
    expect(f.run).not.toHaveBeenCalled();
  });
});

it("checks a provider operation and admits one exact proposal from a consumer tool", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Worker" });
  const handle = f.plugin.agents.handle(bot);
  if (!handle) throw new Error("Expected running agent");
  const provider = f.plugin.agents.createToolOperation("proposal");
  const other = f.plugin.agents.createToolOperation("other");
  const consumer = f.ctx
    .extend({ pluginOwner: { id: "consumer", revision: "one" } })
    .plugin(() => {});
  await consumer.await();
  const controller = new AbortController();
  const client = appClient(handle, {
    nativeCall: () => {},
    signal: controller.signal,
    callSignal: controller.signal,
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  const entered = runnerGate<void>();
  const release = runnerGate<void>();
  client.protect = vi.fn(async (action) => {
    if (
      action.kind === "tool" &&
      (action.content as { title: string }).title === "example/proposal"
    ) {
      entered.resolve(undefined);
      await release.promise;
    }
  });
  let authority: AgentToolAuthority | undefined;
  let proof: AgentToolProof | undefined;
  consumer.ctx.agents.addTool({
    name: "consumer_propose",
    description: "Propose a question.",
    inputSchema: { type: "object" },
    operation: provider.operation,
    async call(_client, context, args, issued) {
      if (!issued) throw new Error("Expected operation proof");
      proof = issued;
      expect(context).toEqual({ channel, root: "root" });
      for (const input of [
        { ...args, question: "Different" },
        { ...args, choices: ["B", "A"] },
        { ...args, messageId: "other" },
        { ...args, extra: true },
      ])
        expect(() => provider.resolve(issued, input)).toThrow("No matching");
      expect(() => other.resolve(issued, args)).toThrow("No matching");
      expect(() => provider.resolve({ ...issued }, args)).toThrow(
        "No matching",
      );
      authority = provider.resolve(issued, args);
      expect(authority.client.key).toBe(handle.key);
      expect(authority.client.pubkey).toBe(bot);
      expect(authority.client.owner).toBe(viewer);
      expect(authority.context).toEqual(context);
      expect(authority.signal).toBe(controller.signal);
      authority.check();
      expect(() => provider.resolve(issued, args)).toThrow("No matching");
      args.question = "Changed after resolution";
      expect(() => authority?.check()).toThrow("arguments changed");
      return "accepted";
    },
  });
  const input = {
    question: "Question",
    choices: ["A", "B"],
    messageId: "source",
  };
  const call = callSessionTool(
    client,
    { channel, root: "root" },
    "consumer_propose",
    input,
    f.service.tools(),
  );
  try {
    await entered.promise;
    input.choices.reverse();
    input.question = "Changed during review";
    release.resolve(undefined);
    await expect(call).resolves.toBe("accepted");
    expect(client.protect).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "tool",
        content: {
          title: "example/proposal",
          arguments: {
            question: "Question",
            choices: ["A", "B"],
            messageId: "source",
          },
        },
      }),
    );
    expect(proof).toBeDefined();
    expect(() => authority?.check()).toThrow("call has ended");
  } finally {
    release.resolve(undefined);
    await call.catch(() => {});
  }
});

it.each([
  "cancel",
  "session",
  "reconnect",
  "access",
  "viewer-access",
  "agent",
  "provider",
  "consumer",
])(
  "refuses journal admission after %s changes during a source read",
  async (change) => {
    let enabled = true;
    const f = await setup({ pluginActive: () => enabled });
    await f.service.create({ type: "example/echo", name: "Worker" });
    const handle = f.plugin.agents.handle(bot);
    if (!handle) throw new Error("Expected running agent");
    const provider = f.plugin.agents.createToolOperation("proposal");
    const consumer = f.ctx
      .extend({ pluginOwner: { id: "consumer", revision: "one" } })
      .plugin(() => {});
    await consumer.await();
    const controller = new AbortController();
    const client = appClient(handle, {
      nativeCall: () => {},
      signal: controller.signal,
      callSignal: controller.signal,
      read: vi.fn(),
      memories: async () => ({ entries: [], partial: false }),
    });
    const entered = runnerGate<void>();
    const release = runnerGate<void>();
    const saved = vi.fn();
    consumer.ctx.agents.addTool({
      name: "consumer_propose",
      description: "Propose a question.",
      inputSchema: { type: "object" },
      operation: provider.operation,
      async call(_client, _context, args, proof) {
        if (!proof) throw new Error("Expected operation proof");
        const authority = provider.resolve(proof, args);
        entered.resolve(undefined);
        await release.promise;
        authority.check();
        saved();
        return "accepted";
      },
    });
    const call = callSessionTool(
      client,
      { channel },
      "consumer_propose",
      { question: "Question" },
      f.service.tools(),
    );
    const denied = expect(call).rejects.toThrow();
    try {
      await entered.promise;
      if (change === "cancel") controller.abort();
      if (change === "session") f.connect(false);
      if (change === "reconnect") f.recover();
      if (change === "access") {
        f.confirm(channel, [viewer]);
        f.confirm(channel, [viewer, bot]);
      }
      if (change === "viewer-access") {
        f.confirm(channel, [bot]);
        f.confirm(channel, [viewer, bot]);
      }
      if (change === "agent") await f.service.remove(bot);
      if (change === "provider") enabled = false;
      if (change === "consumer") {
        // A stopped scope removes its registered tools.
        await consumer.dispose();
      }
      release.resolve(undefined);
      await denied;
      expect(saved).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await call.catch(() => {});
    }
  },
);

it("refuses an operation from a fabricated native client", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Worker" });
  const handle = f.plugin.agents.handle(bot);
  if (!handle) throw new Error("Expected running agent");
  const provider = f.plugin.agents.createToolOperation("proposal");
  const called = vi.fn(async () => "accepted");
  f.plugin.agents.addTool({
    name: "example_propose",
    description: "Propose a question.",
    inputSchema: { type: "object" },
    operation: provider.operation,
    call: called,
  });
  const client = appClient(handle, {
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  await expect(
    callSessionTool(
      { ...client },
      { channel },
      "example_propose",
      {},
      f.service.tools(),
    ),
  ).rejects.toThrow("active native agent call");
  expect(called).not.toHaveBeenCalled();
});

it("does not call a consumer when protection denies its provider operation", async () => {
  const f = await setup();
  await f.service.create({ type: "example/echo", name: "Worker" });
  const handle = f.plugin.agents.handle(bot);
  if (!handle) throw new Error("Expected running agent");
  const provider = f.plugin.agents.createToolOperation("proposal");
  const called = vi.fn(async () => "accepted");
  f.plugin.agents.addTool({
    name: "example_propose",
    description: "Propose a question.",
    inputSchema: { type: "object" },
    operation: provider.operation,
    call: called,
  });
  const controller = new AbortController();
  const client = appClient(handle, {
    nativeCall: () => {},
    callSignal: controller.signal,
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  client.protect = vi.fn(async (action) => {
    if (
      action.kind === "tool" &&
      (action.content as { title: string }).title === "example/proposal"
    )
      throw new Error("Provider operation denied");
  });
  await expect(
    callSessionTool(
      client,
      { channel },
      "example_propose",
      {},
      f.service.tools(),
    ),
  ).rejects.toThrow("Provider operation denied");
  expect(called).not.toHaveBeenCalled();
});

it("keeps self and sibling settings proposals out of agent state until the owner approves them", async () => {
  const { service, native, plugin, type } = await setup();
  plugin.agents.register({
    ...type,
    id: "settings",
    settingsProposal: { voice: true, apps: true, compactAt: true },
  });
  const kind = "example/settings";
  await service.create({ type: kind, name: "Proposer" });
  await service.create({ type: kind, name: "Sibling" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle) throw new Error("Missing handle");
  const client = appClient(handle, {
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  const siblingOpened = service.find(sibling);
  if (!siblingOpened) throw new Error("Missing sibling");
  const proposerConfig = service.find(bot)?.config;
  await expect(
    callTool(client, {}, "agent_update", {
      agent: sibling,
      scope: "thread",
      workspace: "~/.buzz",
      apps: false,
      compactAt: "",
    }),
  ).rejects.toThrow("The proposed settings match the saved settings");
  expect(service.updateRequests()).toEqual([]);
  await callTool(client, {}, "agent_update", {
    agent: sibling,
    name: "Reviewer",
    scope: "thread",
  });
  const [rename] = service.updateRequests();
  expect(rename).toMatchObject({ name: "Reviewer" });
  expect(rename?.settings).toBeUndefined();
  if (rename) service.dismissUpdate(rename.id);
  const siblingConfig = { scope: "community", compactAt: "150000" };
  await callTool(client, {}, "agent_update", {
    agent: sibling,
    ...siblingConfig,
  });
  const [siblingReview] = service.updateRequests();
  if (!siblingReview) throw new Error("Missing sibling review");
  expect(siblingReview).toMatchObject({
    requester: bot,
    agent: sibling,
    settings: siblingConfig,
  });
  expect(service.find(sibling)?.config).toEqual(siblingOpened.config);
  await service.approveUpdate(
    siblingReview.id,
    { type: kind, name: "Sibling", config: siblingConfig },
    siblingOpened,
  );
  expect(service.find(sibling)?.config).toEqual(siblingConfig);
  expect(service.find(bot)?.config).toEqual(proposerConfig);
  expect(service.updateRequests()).toEqual([]);
  const settings = { scope: "community", voice: "maple", apps: false };
  const propose = () =>
    callTool(client, {}, "agent_update", { agent: bot, ...settings });
  const opened = service.find(bot);
  if (!opened) throw new Error("Missing agent");
  const savedConfig = opened.config;
  await propose();
  const [draft] = service.updateRequests();
  if (!draft) throw new Error("Missing draft");
  expect(draft.settings).toEqual(settings);
  expect(service.find(bot)?.config).toEqual(savedConfig);
  expect(native.setType).not.toHaveBeenCalled();
  service.dismissUpdate(draft.id);
  expect(service.find(bot)?.config).toEqual(savedConfig);

  await propose();
  const [review] = service.updateRequests();
  if (!review) throw new Error("Missing review");
  const approved = {
    type: kind,
    name: "Proposer",
    config: { ...settings, voice: "cove" },
  };
  await service.save(bot, { config: { scope: "channel" } });
  await expect(
    service.approveUpdate(review.id, approved, opened),
  ).rejects.toThrow("changed while this review was open");
  expect(service.find(bot)?.config).toEqual({ scope: "channel" });
  service.dismissUpdate(review.id);

  await propose();
  const [fresh] = service.updateRequests();
  if (!fresh) throw new Error("Missing new review");
  const freshOpened = service.find(bot);
  const renamed = { ...approved, name: "Reviewer" };
  native.rename.mockRejectedValueOnce(new Error("Cannot rename right now"));
  await expect(
    service.approveUpdate(fresh.id, renamed, freshOpened),
  ).rejects.toThrow("Cannot rename right now");
  expect(service.find(bot)?.config).toEqual(approved.config);
  await service.approveUpdate(fresh.id, renamed, freshOpened);
  expect(service.find(bot)?.config).toEqual(approved.config);
  expect(service.updateRequests()).toEqual([]);

  await propose();
  const [beforeRetype] = service.updateRequests();
  if (!beforeRetype) throw new Error("Missing pre-retype review");
  await service.retype(bot, "example/echo");
  const afterRetype = service.find(bot);
  if (!afterRetype) throw new Error("Missing retyped agent");
  await expect(
    service.approveUpdate(
      beforeRetype.id,
      { type: afterRetype.type, name: afterRetype.name },
      afterRetype,
    ),
  ).rejects.toThrow("changed harnesses after this proposal");
  expect(service.updateRequests()[0]?.id).toBe(beforeRetype.id);
});

it("retries a proposal after saving a synced settings revision and failing to rename", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  const { service, native, plugin, type, ctx } = await setup({
    binding: () => ({ settings: { mode: "synced", subject } }),
  });
  const kind = "example/settings";
  plugin.agents.register({
    ...type,
    id: "settings",
    settingsProposal: {},
    syncedSettings: {
      schema: { effort: ["low", "max"] },
      withSynced: (config, settings) => ({ ...config, ...settings }),
    },
  });
  try {
    await service.create({ type: kind, name: "Before" });
    const { configStore, communityConfigs } = internals(service);
    const secret = generateSecretKey();
    const revision = (effort: string, created_at: number) =>
      finalizeEvent(
        {
          kind: 45010,
          created_at,
          content: JSON.stringify({
            version: 1,
            agentType: kind,
            settings: { effort },
          }),
          tags: [["op", "create"]],
        },
        secret,
      ) as RelayEvent;
    const openedHead = revision("low", 1);
    const savedHead = revision("max", 2);
    configStore.applyRead(subject, configStore.capture(subject), {
      kind: "head",
      event: openedHead,
    });
    const save = vi.fn(
      async (_agent: unknown, _config: unknown, base: unknown) => {
        expect(base).toEqual({ settings: openedHead.id });
        configStore.applyRead(subject, configStore.capture(subject), {
          kind: "head",
          event: savedHead,
        });
        return { settings: { status: "saved", head: savedHead } };
      },
    );
    communityConfigs.set(subject.community, {
      attach: vi.fn(),
      dispose: vi.fn(),
      save,
    });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    const handle = plugin.agents.handle(bot);
    if (!handle) throw new Error("Missing handle");
    const client = appClient(handle, {
      read: vi.fn(),
      memories: async () => ({ entries: [], partial: false }),
    });
    await callTool(client, {}, "agent_update", {
      agent: bot,
      name: "After",
      effort: "max",
    });
    const [review] = service.updateRequests();
    const opened = service.find(bot);
    if (!review || !opened) throw new Error("Missing settings review");
    expect(opened.configBase?.settings).toBe(openedHead.id);

    const approved = {
      type: kind,
      name: "After",
      config: { reply: "ok", effort: "max" },
    };
    native.rename.mockRejectedValueOnce(new Error("Cannot rename right now"));
    await expect(
      service.approveUpdate(review.id, approved, opened),
    ).rejects.toThrow(
      "Saved so far: Settings. Cannot rename right now. You can retry Save.",
    );
    expect(service.find(bot)).toMatchObject({
      name: "Before",
      config: approved.config,
      configBase: { settings: savedHead.id },
    });
    await service.approveUpdate(review.id, approved, opened);
    expect(save).toHaveBeenCalledOnce();
    expect(service.find(bot)?.name).toBe("After");
    expect(service.updateRequests()).toEqual([]);
  } finally {
    await ctx.fiber.dispose();
  }
});

describe("reload in place", () => {
  it("keeps custody and the working turn through a reload that times out, retries and is ready", async () => {
    const { service, run, emit, native, reload, connect } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    let finish: () => void = () => {};
    run.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    emit({
      events: [
        event("1", { pubkey: viewer, tags: [["p", bot]] }),
        event("2", { pubkey: viewer, tags: [["p", bot]] }),
      ],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    reload();
    await settle();
    // Its attempt timed out, and its automatic retry is still the reload.
    reload({ retrying: true });
    await settle();
    reload();
    await settle();
    expect(native.release).not.toHaveBeenCalled();
    connect(true);
    await settle();
    expect(native.release).not.toHaveBeenCalled();
    finish();
    // The queued mention starts once the community is ready again.
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(native.release).not.toHaveBeenCalled();
  });

  it("cancels the working turn, then releases custody, when a reload settles in a refusal", async () => {
    const { service, run, emit, native, reload } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
    let signal: AbortSignal | undefined;
    let handle: Delivery["agent"] | undefined;
    run.mockImplementationOnce((delivery) => {
      signal = delivery.signal;
      handle = delivery.agent;
      return new Promise<void>(() => {});
    });
    emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    let abortedAtRelease: boolean | undefined;
    native.release.mockImplementation(async () => {
      abortedAtRelease = signal?.aborted;
    });
    reload();
    await settle();
    expect(signal?.aborted).toBe(false);
    reload({ denied: true });
    await vi.waitFor(() => expect(native.release).toHaveBeenCalledWith(bot));
    expect(abortedAtRelease).toBe(true);
    if (!handle) throw new Error("Expected the turn's handle");
    await expect(
      handle.publish({ kind: 9, content: "late", tags: [["h", channel]] }),
    ).rejects.toThrow();
    await settle();
    expect(native.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["its protection", { protectionRevision: 1 }],
    ["its type", { type: "other/relay" }],
  ])(
    "releases custody held by a retrying reload when %s changes",
    async (_label, change) => {
      const identities: AgentIdentity[] = [];
      const { ctx, service, native, reload } = await setup({ identities });
      ctx
        .extend({
          pluginOwner: Object.freeze({ id: "other", revision: "one" }),
        })
        .agents.register({
          id: "relay",
          title: "Relay",
          defaults: () => ({ config: {} }),
          run: vi.fn(),
        });
      await service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
      reload();
      reload({ retrying: true });
      await settle();
      expect(native.release).not.toHaveBeenCalled();
      const identity = identities[0];
      if (!identity) throw new Error("Missing native identity");
      identities[0] = { ...identity, ...change };
      await service.refresh();
      await vi.waitFor(() => expect(native.release).toHaveBeenCalledWith(bot));
    },
  );

  it("answers a mention posted while a reload reconnects, once", async () => {
    const { service, run, emit, reload, connect } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await settle();
    const before = Math.floor(Date.now() / 1000);
    reload();
    await settle();
    const gap = event("gap", {
      pubkey: viewer,
      created_at: before + 5,
      tags: [["p", bot]],
    });
    // The reload is ready well after the mention was posted.
    const now = vi.spyOn(Date, "now").mockReturnValue((before + 60) * 1000);
    try {
      connect(true);
      await settle();
      // Replay sends it again, as each resubscription does; it runs once.
      emit({ events: [gap], replay: true });
      emit({ events: [gap], replay: true });
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await settle();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it("releases custody when a reload is disconnected", async () => {
    const { service, native, reload, connect } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
    reload();
    await settle();
    connect(false);
    await vi.waitFor(() => expect(native.release).toHaveBeenCalledWith(bot));
  });

  it("holds a request made after a reload is ready until its new gateway check answers", async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const checked = vi
      .spyOn(gatewayRoutes, "routeForTurn")
      .mockImplementation(async () => {
        await answered;
        return { kind: "external", revision: 2 } as never;
      });
    try {
      const { service, plugin, reload, connect } = await setup();
      await service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
      const handle = plugin.agents.handle(bot);
      if (!handle?.settle) throw new Error("Expected a handle that settles");
      const signal = new AbortController().signal;
      // Outside a reload nothing waits on the gateway.
      await expect(handle.settle(signal)).resolves.toBe(false);
      expect(checked).not.toHaveBeenCalled();
      reload();
      await settle();
      connect(true);
      await settle();
      // Only a gateway turn waits for the check; other harnesses go on.
      await expect(handle.settle(signal)).resolves.toBe(false);
      expect(checked).not.toHaveBeenCalled();
      // A fresh gateway request after relay-ready waits for the new check.
      let waited: boolean | undefined;
      const call = handle
        .settle(signal, true)
        .then((result) => (waited = result));
      await vi.waitFor(() => expect(checked).toHaveBeenCalledOnce());
      await settle();
      expect(waited).toBeUndefined();
      answer();
      await call;
      expect(waited).toBe(true);
      // Once answered, the marker is gone.
      await expect(handle.settle(signal)).resolves.toBe(false);
      expect(checked).toHaveBeenCalledOnce();
    } finally {
      checked.mockRestore();
    }
  });

  it("holds a mem_get during a reload and answers it from the new session", async () => {
    const { service, plugin, relay, reload, connect } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    const handle = plugin.agents.handle(bot);
    if (!handle) throw new Error("Expected active handle");
    const before = relay.snapshot().session;
    const build = () => {
      // What a harness reads when it builds its client.
      const session = relay.snapshot().session;
      return appClient(handle, {
        read: vi.fn(),
        memories: async () => ({
          entries: [
            {
              slug: session === before ? "old" : "new",
              body: "",
              createdAt: 1,
            },
          ],
          partial: false,
        }),
      });
    };
    reload();
    let answered: unknown;
    const call = callSessionTool(build, {}, "mem_get", {}).then(
      (reply) => (answered = reply),
    );
    await settle();
    expect(answered).toBeUndefined();
    connect(true);
    await call;
    expect(String(answered)).toMatch(/^new /);
  });

  it("rejects a mem_get waiting on a reload when its call is canceled", async () => {
    const { service, plugin, reload } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    const handle = plugin.agents.handle(bot);
    if (!handle) throw new Error("Expected active handle");
    const canceled = new AbortController();
    reload();
    const call = callSessionTool(
      () =>
        appClient(handle, {
          read: vi.fn(),
          callSignal: canceled.signal,
          memories: async () => ({ entries: [], partial: false }),
        }),
      {},
      "mem_get",
      {},
    );
    canceled.abort(new Error("canceled"));
    await expect(call).rejects.toThrow("canceled");
  });
});

it("gives channel templates a fresh local list when a team changes", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(service.local().status).toBe("ready"));
  const before = service.local();
  expect(service.local()).toBe(before);
  const team = await service.saveTeam({
    name: "Crew",
    instructions: "",
    members: [bot],
  });
  const after = service.local();
  expect(after).not.toBe(before);
  expect(after.teams).toContainEqual({ id: team.id, members: [bot] });
});

it("gives channel templates saved teams on a host without native agents", async () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const storage = memoryStorage();
  const crew = { id: "crew", name: "Crew", instructions: "", members: [bot] };
  storage.set(
    "buzz.agents.teams.v1",
    JSON.stringify({ version: 1, teams: [crew] }),
  );
  const service = new AgentsService(
    ctx,
    fakeCommunities(fakeRelay()).communities,
    undefined,
    storage,
  );
  expect(service.local()).toMatchObject({
    status: "unavailable",
    teams: [{ id: "crew", members: [bot] }],
  });
  await service.removeTeam("crew");
  expect(service.local()).toMatchObject({ status: "unavailable", teams: [] });
});

it("moves the progress of every stream of an agent with many watches on a tick without delay", async () => {
  // The clock that times the tick stays real.
  vi.useFakeTimers({
    now: 1_700_000_000_000,
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  try {
    // A watch names at most a hundred channels: twenty watches, 2000 streams.
    const channels = Array.from(
      { length: 2000 },
      (_, index) =>
        `0b8e2a3c-1d4f-4a5b-8c6d-${index.toString(16).padStart(12, "0")}`,
    );
    const watches = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `watch/chat${index}`,
        {
          ...chat["watch/chat"],
          channels: channels.slice(index * 100, (index + 1) * 100),
        },
      ]),
    );
    const storage = memoryStorage();
    const { service } = await setup({
      storage,
      identities: [echo],
      extend: ({ session }) => {
        // Every channel of the watch is live, so a tick moves its progress.
        vi.spyOn(session.live, "snapshot").mockReturnValue({
          status: "connected",
          routes: channels.map((id) => ({
            id: `channel:${id}`,
            channelId: id,
            status: "live",
            replay: "unknown",
          })),
        } as unknown as ReturnType<typeof session.live.snapshot>);
      },
    });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        ...watches,
        "watch/channel": null,
      },
    });
    const through = () =>
      Object.values(watchCheckpoints(storage)).map(({ through }) => through);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    const first = through();
    expect(first).toHaveLength(channels.length);
    await vi.advanceTimersByTimeAsync(5_000);
    const started = performance.now();
    await vi.advanceTimersByTimeAsync(5_000);
    const elapsed = performance.now() - started;
    // Each stream moved on, and the tick took a small part of a second: it
    // took about a second when each stream copied every other's progress.
    expect(through().every((value, index) => value > (first[index] ?? 0))).toBe(
      true,
    );
    expect(elapsed).toBeLessThan(500);
  } finally {
    vi.useRealTimers();
  }
});
