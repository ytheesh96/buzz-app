import { bundledOwner } from "../../plugins/provenance";
import type { ModelRouteRequest } from "./model-routes";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Agent,
  AgentsService,
  type AgentType,
  type Delivery,
} from "./service";
import { memoryStorage } from "./test-fakes";
import { gatewayRoutes } from "./gateway/route";
import {
  bot,
  channel,
  dm,
  event,
  fakeCommunities,
  fakeNative,
  fakeRelay,
  other,
  sibling,
  viewer,
} from "./service-testing";
import {
  CHECK_MS,
  onRecommended,
  recommendationReady,
  recommendedSetup,
  setRuntimeRecommendation,
  SOURCE_MS,
} from "./recommended";
import { type Config, echo, setup } from "./service-setup";
import {
  runnerGate,
  settle,
  member,
  deferred,
  chat,
  forgedAuth,
  turns,
  cloud,
} from "./service.test-helpers";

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

it("keeps room for mentions however much watch work waits", async () => {
  const { service, run, emit } = await setup({ identities: [echo] });
  await service.save(bot, {
    attentionEnabled: true,
    attention: { ...chat, "watch/channel": null },
  });
  await settle();
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  run.mockImplementationOnce(() => blocked);
  emit({ events: [event("first")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  // More watch work than its Interest holds, then a mention.
  emit({
    events: Array.from({ length: 40 }, (_, i) =>
      event(`w${i}x`, { created_at: 101 + i }),
    ),
  });
  emit({
    events: [
      event("named", {
        pubkey: viewer,
        created_at: 200,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await settle();
  unblock();
  // The mention is heard next; the watch's Interest kept its own 8.
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(10));
  await settle();
  expect(run).toHaveBeenCalledTimes(10);
  expect(turns(run).slice(0, 3)).toEqual(["watch", "mention", "watch"]);
});

it("runs one turn at a time for an Interest, Interests and mentions beside each other, and frees a lane to the oldest waiting job", async () => {
  const { service, run, emit } = await setup({ identities: [echo] });
  const watch = (interest: string, kind: number) => ({
    type: "event" as const,
    interest_id: interest,
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [kind],
  });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/a": watch("a", 9),
      "watch/b": watch("b", 40100),
    },
  });
  await settle();
  const pending = new Map<string, () => void>();
  run.mockImplementation(
    ({ trigger }) =>
      new Promise<void>((resolve) => {
        pending.set(
          trigger.type === "timer" || trigger.type === "catch-up"
            ? trigger.slug
            : trigger.type === "plugin" ||
                trigger.type === "attention" ||
                trigger.type === "source"
              ? trigger.text
              : trigger.event.content,
          resolve,
        );
      }),
  );
  const working = () => [...pending.keys()].sort();
  const finish = async (content: string) => {
    pending.get(content)?.();
    pending.delete(content);
    await settle();
  };
  emit({
    events: [
      event("a1", { content: "a1", created_at: 101 }),
      event("a2", { content: "a2", created_at: 102 }),
      event("b1", { content: "b1", kind: 40100, created_at: 103 }),
      event("b2", { content: "b2", kind: 40100, created_at: 104 }),
    ],
  });
  await vi.waitFor(() => expect(working()).toEqual(["a1", "b1"]));
  // A mention runs beside the busy Interests.
  emit({
    events: [
      event("named", {
        pubkey: viewer,
        content: "named",
        created_at: 105,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(working()).toEqual(["a1", "b1", "named"]));
  await finish("b1");
  expect(working()).toEqual(["a1", "b2", "named"]);
  await finish("a1");
  expect(working()).toEqual(["a2", "b2", "named"]);
  await finish("a2");
  await finish("b2");
  await finish("named");
  expect(run).toHaveBeenCalledTimes(5);
});

it("runs at most eight Interests at once, and the oldest waiting one next", async () => {
  const { service, run, emit } = await setup({ identities: [echo] });
  const attention: Record<string, object | null> = { "watch/channel": null };
  for (let i = 0; i < 10; i++)
    attention[`watch/w${i}`] = {
      type: "event",
      interest_id: `i${i}`,
      enabled: true,
      since: 1,
      channels: [channel],
      kinds: [9],
      tags: { t: [String(i)] },
    };
  await service.save(bot, {
    attentionEnabled: true,
    attention: attention as never,
  });
  await settle();
  const pending = new Map<string, () => void>();
  run.mockImplementation(
    ({ trigger }) =>
      new Promise<void>((resolve) => {
        if (trigger.type === "watch")
          pending.set(trigger.event.content, resolve);
      }),
  );
  emit({
    events: Array.from({ length: 10 }, (_, i) =>
      event(`e${i}`, {
        content: `e${i}`,
        created_at: 101 + i,
        tags: [
          ["h", channel],
          ["t", String(i)],
        ],
      }),
    ),
  });
  await vi.waitFor(() => expect(pending.size).toBe(8));
  await settle();
  expect(run).toHaveBeenCalledTimes(8);
  pending.get("e3")?.();
  pending.delete("e3");
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(9));
  expect(pending.has("e8")).toBe(true);
  expect(pending.has("e9")).toBe(false);
});

it("passes the model and effort its owner asked for, and no other", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const asked = (id: string, pubkey: string, ...tags: string[][]) =>
    event(id, { pubkey, tags: [["h", channel], ["p", bot], ...tags] });
  emit({
    events: [
      // A legacy-looking session tag has no effect on a run.
      asked("owner", viewer, ["effort", bot, "high"], ["session", bot, "new"]),
      asked(
        "stranger",
        other,
        ["effort", bot, "high"],
        ["model", bot, "deep"],
        forgedAuth,
      ),
      asked("unlisted", viewer, ["effort", bot, "max"]),
      asked("elsewhere", viewer, ["effort", sibling, "high"]),
      asked("model", viewer, ["model", bot, "deep"], ["effort", bot, "max"]),
      asked("mismatch", viewer, ["model", bot, "deep"], ["effort", bot, "low"]),
      asked("unknown", viewer, ["model", bot, "gone"], ["effort", bot, "low"]),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(7));
  expect(run.mock.calls[0]?.[0]).not.toHaveProperty("session");
  expect(
    run.mock.calls.map(([{ model, effort }]) => ({ model, effort })),
  ).toEqual([
    { model: undefined, effort: "high" },
    { model: undefined, effort: undefined },
    { model: undefined, effort: undefined },
    { model: undefined, effort: undefined },
    // An effort counts only for the model the run uses.
    { model: "deep", effort: "max" },
    { model: "deep", effort: undefined },
    { model: undefined, effort: "low" },
  ]);
});

it("lets the harness ask a model route as its turn starts, once", async () => {
  const { service, run, emit, ctx } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const select = vi.fn(async () => ({
    model: "deep",
    effort: "max",
    rationale: "Hard task",
  }));
  ctx
    .extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "org.example", revision: "bundled" }),
      ),
    })
    .agents.registerModelRouter({
      id: "router",
      routes: (harness) =>
        harness === "echo"
          ? { routes: [{ id: "auto", label: "Auto" }] }
          : undefined,
      select,
    });
  const asked = (id: string, pubkey: string, ...tags: string[][]) =>
    event(id, {
      pubkey,
      tags: [["h", channel], ["p", bot], ["model", bot, "route:auto"], ...tags],
    });
  emit({ events: [asked("1d1e", viewer)] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const delivery = run.mock.calls[0]?.[0];
  // Nothing is chosen until the harness starts a turn: a steer never asks.
  expect(delivery?.model).toBeUndefined();
  expect(delivery?.effort).toBeUndefined();
  expect(select).not.toHaveBeenCalled();
  await expect(delivery?.route?.()).resolves.toEqual({
    model: "deep",
    effort: "max",
  });
  await expect(delivery?.route?.()).resolves.toEqual({
    model: "deep",
    effort: "max",
  });
  expect(select).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenCalledWith(
    expect.objectContaining({
      harness: "echo",
      route: "auto",
      models: [
        expect.objectContaining({ id: "fast" }),
        expect.objectContaining({ id: "deep" }),
      ],
    }),
  );
  // Anyone else's mention never reaches the router.
  emit({ events: [asked("57ee", "f".repeat(64), forgedAuth)] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0]?.route).toBeUndefined();
});

it("lets the owner stop a model route while it chooses, running nothing", async () => {
  const { service, run, emit, ctx, activity } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let asked: AbortSignal | undefined;
  const select = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<undefined>((_, reject) => {
        asked = signal;
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  ctx
    .extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "org.example", revision: "bundled" }),
      ),
    })
    .agents.registerModelRouter({
      id: "router",
      routes: (harness) =>
        harness === "echo"
          ? { routes: [{ id: "auto", label: "Auto" }] }
          : undefined,
      select,
    });
  // As a harness does, it asks the route as its turn starts.
  let choosing: Promise<unknown> | undefined;
  run.mockImplementationOnce(async ({ route }) => {
    choosing = route?.();
    await choosing;
  });
  emit({
    events: [
      event("1d1e", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
          ["model", bot, "route:auto"],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(select).toHaveBeenCalled());
  const work = activity.reader.work()[0];
  if (!work) throw new Error("no work");
  expect(work.stoppable).toBe(true);
  await activity.reader.interrupt?.(work);
  await expect(choosing).resolves.toBeUndefined();
  expect(asked?.aborted).toBe(true);
});

it("gives a model route the turn's context and its conversation's last routed turn", async () => {
  const earlier = (
    id: string,
    at: number,
    pubkey: string,
    tags: string[][] = [["h", dm]],
  ) => event(id, { pubkey, created_at: at, tags });
  const thread = "a1".padEnd(64, "0");
  const { service, run, emit, ctx, session } = await setup({
    history: [earlier("e1", 50, viewer), earlier("e2", 60, bot)],
  });
  await service.create({ type: "example/echo", name: "Echo" });
  const seen: unknown[] = [];
  const select = vi.fn(async (request: ModelRouteRequest) => {
    seen.push({
      context: await request.context(),
      history: await request.history(),
    });
    return { model: "deep", effort: "max" };
  });
  ctx
    .extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "org.example", revision: "bundled" }),
      ),
    })
    .agents.registerModelRouter({
      id: "router",
      routes: (harness) =>
        harness === "echo"
          ? { routes: [{ id: "auto", label: "Auto" }] }
          : undefined,
      select,
    });
  const asked = (id: string, at: number, tags: string[][] = []) =>
    event(id, {
      pubkey: viewer,
      created_at: at,
      tags: [["h", dm], ["p", bot], ["model", bot, "route:auto"], ...tags],
    });
  emit({
    events: [
      asked("1d1e", 70, [
        [
          "imeta",
          "url https://x.test/a.png",
          "m image/png",
          "size 12",
          "filename a.png",
        ],
      ]),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await run.mock.calls[0]?.[0]?.route?.();
  // A DM's top-level message reads the DM's earlier messages.
  expect(seen[0]).toEqual({
    context: {
      trigger: "mention",
      conversation: "dm",
      channelHistory: true,
      skills: [],
      attachments: [{ name: "a.png", type: "image/png", size: 12 }],
    },
    history: [
      { pubkey: viewer, content: "hello e1", createdAt: 50 },
      { pubkey: bot, content: "hello e2", createdAt: 60 },
    ],
  });
  // The next turn in the DM knows what the route chose last, and when.
  emit({ events: [asked("2d2e", 80)] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await run.mock.calls[1]?.[0]?.route?.();
  expect(seen[1]).toMatchObject({
    context: {
      attachments: [],
      previous: {
        route: "auto",
        model: "deep",
        effort: "max",
        chosenAt: expect.any(Number),
        endedAt: expect.any(Number),
      },
    },
  });
  // A reply in a thread reads the thread up to its own message.
  emit({
    events: [
      event("3d3e", {
        pubkey: viewer,
        created_at: 90,
        tags: [
          ["h", channel],
          ["p", bot],
          ["e", thread, "", "reply"],
          ["model", bot, "route:auto"],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  const reply = (id: string, at: number) =>
    earlier(id, at, bot, [
      ["h", channel],
      ["e", thread, "", "reply"],
    ]);
  // The thread as the relay has it now: a reply came after the message.
  vi.mocked(session.read).mockResolvedValueOnce([
    earlier("a1", 50, viewer, [["h", channel]]),
    reply("a2", 85),
    reply("a3", 95),
  ]);
  await run.mock.calls[2]?.[0]?.route?.();
  expect(seen[2]).toMatchObject({
    context: { thread: true },
    history: [
      { pubkey: viewer, content: "hello a1", createdAt: 50 },
      { pubkey: bot, content: "hello a2", createdAt: 85 },
    ],
  });
});

it("offers model routes only to agents whose turns can run on them", async () => {
  const { service, ctx } = await setup();
  const agent = await service.create({ type: "example/echo", name: "Echo" });
  ctx
    .extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "org.example", revision: "bundled" }),
      ),
    })
    .agents.registerModelRouter({
      id: "router",
      routes: (harness) =>
        harness === "echo"
          ? { routes: [{ id: "auto", label: "Auto" }] }
          : undefined,
      select: async () => undefined,
    });
  const type = service.types().find((item) => item.key === "example/echo");
  const ids = async (listed: Agent) =>
    (await type?.models?.(listed))?.models.map(({ id }) => id);
  expect(await ids(agent)).toContain("route:auto");
  // On another execution target it runs on that one's models.
  expect(
    await ids({ ...agent, executionBinding: { provider: "example.vm" } }),
  ).not.toContain("route:auto");
});

it("lists model routes only from bundled plugins", async () => {
  const { plugin } = await setup();
  expect(() =>
    plugin.agents.registerModelRouter({
      id: "router",
      routes: () => undefined,
      select: async () => undefined,
    }),
  ).toThrow();
});

it("ignores the model and effort asked of an agent on Automatic", async () => {
  // A synthetic recommendation for the example type.
  setRuntimeRecommendation({
    candidates: [
      { harness: "codex", model: "deep", effort: "max", label: "Deep" },
    ],
  });
  try {
    const { service, run, emit } = await setup({ typeId: "codex" });
    await service.create({
      type: "example/codex",
      name: "Echo",
      config: { preset: "recommended" },
    });
    // As a Solo chat's pick saved before the agent switched to Automatic.
    emit({
      events: [
        event("picked", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
            ["model", bot, "deep"],
            ["effort", bot, "max"],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const [delivery] = run.mock.calls[0] ?? [];
    expect(delivery?.config).toMatchObject({ preset: "recommended" });
    expect(delivery?.model).toBeUndefined();
    expect(delivery?.effort).toBeUndefined();
  } finally {
    setRuntimeRecommendation(undefined);
  }
});

it("asks the first plugin that recommends, and waits for plugins to start before using the build's setup", async () => {
  // Synthetic candidates; real ones come only from a packager's plugin.
  const ORG = { harness: "codex", model: "model-z", effort: "low", label: "Z" };
  const start = () => {
    const ctx = new Context();
    let settled = false;
    const listeners = new Set<() => void>();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      settled: () => settled,
    });
    const client = fakeCommunities(fakeRelay());
    new AgentsService(ctx, client.communities, fakeNative(), memoryStorage());
    // As the plugin runtime marks a bundled module's owner (provenance.ts).
    const owner = (id: string) =>
      ctx.extend({
        pluginOwner: bundledOwner(Object.freeze({ id, revision: "bundled" })),
      });
    const settle = () => {
      settled = true;
      for (const listener of listeners) listener();
    };
    return { owner, settle };
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const first = start();
    let answer!: (setup: unknown) => void;
    const source = vi.fn(
      (_signal: AbortSignal) =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const other = vi.fn();
    first.owner("org.example").agents.recommend(source);
    first.owner("org.other").agents.recommend(other);
    // Asked at once, before plugins finish starting.
    await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(1));
    expect(other).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("org.other's recommended agent setup is ignored"),
    );
    first.settle();
    let ready = false;
    const waiting = recommendationReady().then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    answer({ recommendedBy: "Example Org", candidates: [ORG] });
    await waiting;
    expect(recommendedSetup()).toEqual({
      recommendedBy: "Example Org",
      candidates: [ORG],
    });
    // The setup is final: a later call is ignored.
    first.owner("org.late").agents.recommend(other);
    expect(other).not.toHaveBeenCalled();
    expect(() =>
      first.owner("org.bad").agents.recommend("nope" as never),
    ).toThrow(/needs a function/);
    // An installed plugin never takes it over.
    expect(() =>
      first
        .owner("org.example")
        .extend({
          pluginOwner: Object.freeze({ id: "org.installed", revision: "one" }),
        })
        .agents.recommend(other),
    ).toThrow(/bundled plugin/);
    // Nor by claiming a "bundled" revision: only the runtime's mark counts.
    expect(() =>
      first
        .owner("org.example")
        .extend({
          pluginOwner: Object.freeze({ id: "org.poser", revision: "bundled" }),
        })
        .agents.recommend(other),
    ).toThrow(/bundled plugin/);
    setRuntimeRecommendation(undefined);

    // With no plugin recommending, the setup is final once plugins start.
    const second = start();
    let done = false;
    const final = recommendationReady().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    second.settle();
    await final;
    expect(recommendedSetup().candidates).toEqual([]);
  } finally {
    setRuntimeRecommendation(undefined);
    warn.mockRestore();
  }
});

it("gives the first bundled plugin's harness list to gateway routes, and keeps the access check's when none calls", async () => {
  const select = vi.spyOn(gatewayRoutes, "selectHarnesses");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const start = () => {
    const ctx = new Context();
    let settled = false;
    const listeners = new Set<() => void>();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      settled: () => settled,
    });
    const client = fakeCommunities(fakeRelay());
    new AgentsService(ctx, client.communities, fakeNative(), memoryStorage());
    const selection = select.mock.lastCall?.[0];
    if (!selection) throw new Error("No harness selection");
    const owner = (id: string) =>
      ctx.extend({
        pluginOwner: bundledOwner(Object.freeze({ id, revision: "bundled" })),
      });
    const settle = () => {
      settled = true;
      for (const listener of listeners) listener();
    };
    return { owner, settle, selection };
  };
  try {
    // The first plugin to call is asked at once; its list, deduplicated.
    const first = start();
    const other = vi.fn();
    first
      .owner("org.example")
      .agents.gatewayHarnesses(() => ["codex", "goose", "codex"]);
    first.owner("org.other").agents.gatewayHarnesses(other);
    await expect(first.selection).resolves.toEqual(["codex", "goose"]);
    expect(other).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("org.other's gateway harnesses are ignored"),
    );
    expect(() =>
      first.owner("org.bad").agents.gatewayHarnesses("nope" as never),
    ).toThrow(/needs a function/);
    // Only the runtime's bundled mark counts.
    expect(() =>
      first
        .owner("org.example")
        .extend({
          pluginOwner: Object.freeze({ id: "org.poser", revision: "bundled" }),
        })
        .agents.gatewayHarnesses(other),
    ).toThrow(/only to bundled plugins/);

    // None calling once plugins have started: the access check's list
    // stands, and a later call is too late.
    const second = start();
    second.settle();
    await expect(second.selection).resolves.toBeUndefined();
    second.owner("org.late").agents.gatewayHarnesses(other);
    expect(other).not.toHaveBeenCalled();

    // Anything but a list of harness names, or a failure, enables none.
    for (const answer of [
      () => "codex",
      () => ["Codex"],
      () => Array.from({ length: 33 }, (_, i) => `h${i}`),
      () => Promise.reject(new Error("unreadable")),
      () => undefined,
    ]) {
      const next = start();
      next.owner("org.example").agents.gatewayHarnesses(answer);
      await expect(next.selection).resolves.toEqual([]);
    }

    // A late answer enables none, and its signal aborts; plugins that never
    // finish starting with none calling keep the access check's list. Both
    // are bounded by one deadline from start-up.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = start();
    await vi.advanceTimersByTimeAsync(SOURCE_MS);
    await expect(stuck.selection).resolves.toBeUndefined();
    stuck.owner("org.late").agents.gatewayHarnesses(other);
    expect(other).not.toHaveBeenCalled();
    const sparse = start();
    // biome-ignore lint/suspicious/noSparseArray: a hole must not pass
    sparse.owner("org.example").agents.gatewayHarnesses(() => [, "codex"]);
    await expect(sparse.selection).resolves.toEqual([]);
    const late = start();
    let signal!: AbortSignal;
    late.owner("org.example").agents.gatewayHarnesses((given) => {
      signal = given;
      return new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(SOURCE_MS);
    await expect(late.selection).resolves.toEqual([]);
    expect(signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
    select.mockRestore();
    warn.mockRestore();
  }
});

it("waits for a gateway harness list only through bundled start-up, and gives a late call's answer its own time", async () => {
  const select = vi.spyOn(gatewayRoutes, "selectHarnesses");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const start = () => {
    const ctx = new Context();
    let bundled = false;
    const listeners = new Set<() => void>();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      // An installed plugin never finishes starting.
      settled: () => false,
      bundledSettled: () => bundled,
    });
    const client = fakeCommunities(fakeRelay());
    new AgentsService(ctx, client.communities, fakeNative(), memoryStorage());
    const selection = select.mock.lastCall?.[0];
    if (!selection) throw new Error("No harness selection");
    const owner = ctx.extend({
      pluginOwner: bundledOwner(
        Object.freeze({ id: "org.example", revision: "bundled" }),
      ),
    });
    const settleBundled = () => {
      bundled = true;
      for (const listener of listeners) listener();
    };
    return { ctx, owner, settleBundled, selection };
  };
  try {
    // Bundled plugins started with none calling: the access check's list
    // stands at once, whatever installed plugins are doing.
    const quick = start();
    let known = false;
    void quick.selection.then(() => {
      known = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(known).toBe(false);
    quick.settleBundled();
    await expect(quick.selection).resolves.toBeUndefined();

    // A call late in start-up still gets `SOURCE_MS` for its answer.
    const late = start();
    await vi.advanceTimersByTimeAsync(SOURCE_MS - 1_000);
    const answer = deferred<string[]>();
    let signal!: AbortSignal;
    late.owner.agents.gatewayHarnesses((given) => {
      signal = given;
      return answer.promise;
    });
    await vi.advanceTimersByTimeAsync(SOURCE_MS - 1);
    expect(signal.aborted).toBe(false);
    answer.resolve(["pi"]);
    await expect(late.selection).resolves.toEqual(["pi"]);
    expect(signal.aborted).toBe(true);

    // But no more than that.
    const slow = start();
    let slowSignal!: AbortSignal;
    slow.owner.agents.gatewayHarnesses((given) => {
      slowSignal = given;
      return new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(SOURCE_MS);
    await expect(slow.selection).resolves.toEqual([]);
    expect(slowSignal.aborted).toBe(true);

    // Stopped while its answer is pending: the wait is over at once.
    const stopped = start();
    let stoppedSignal!: AbortSignal;
    stopped.owner.agents.gatewayHarnesses((given) => {
      stoppedSignal = given;
      return new Promise(() => {});
    });
    void stopped.ctx.fiber.dispose();
    await expect(stopped.selection).resolves.toEqual([]);
    expect(stoppedSignal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
    select.mockRestore();
    warn.mockRestore();
  }
});

describe("an agent on Automatic and the recommended harness", () => {
  // A synthetic recommendation: codex first, then goose.
  const recommendation = {
    candidates: [
      { harness: "codex", model: "model-a", effort: "high", label: "Model A" },
      {
        harness: "goose",
        provider: "example",
        model: "model-b",
        effort: "high",
        label: "Model B",
      },
    ],
  };
  type Harness = Record<string, string>;
  /** goose and codex stand-ins; `ready` holds the harnesses set up here. */
  async function harnesses(
    options: Parameters<typeof setup>[0] & {
      ready?: Set<string>;
      codexReady?: () => Promise<boolean>;
      sessionScopes?: true;
      remoteCodex?: true;
      /** Codex describes its apps setting for a migration, as the real one. */
      codexApps?: true;
    } = {},
  ) {
    setRuntimeRecommendation(recommendation);
    const ready = options.ready ?? new Set(["codex", "goose"]);
    const f = await setup(options);
    const make = (id: string) => {
      const recommends = vi.fn(async () =>
        id === "codex" && options.codexReady
          ? options.codexReady()
          : ready.has(id),
      );
      const run = vi.fn<(delivery: Delivery<Harness>) => Promise<void>>(
        async () => {},
      );
      const type: AgentType<Harness> = {
        id,
        title: id,
        defaults: () => ({
          config: { reply: "", workspace: "~/.buzz", scope: "thread" },
        }),
        adopt: (carry, saved) => ({
          ...saved,
          reply: carry.instructions ?? saved.reply ?? "",
          workspace: carry.workspace ?? saved.workspace ?? "~/.buzz",
        }),
        carry: ({ reply, workspace }) => ({
          ...(reply && { instructions: reply }),
          ...(workspace && workspace !== "~/.buzz" && { workspace }),
        }),
        recommends,
        run,
        ...(id === "codex" &&
          options.codexApps && {
            describeMigration: (saved: Harness) => [
              {
                id: "apps",
                label: "Codex apps and plugins",
                isOverride: saved.apps === "true",
              },
            ],
          }),
        ...(options.sessionScopes && {
          sessionControls: {
            scope: (agent) =>
              (agent.config as Harness).scope === "channel"
                ? "channel"
                : "thread",
            state: () => "idle",
            run: async () => {},
            subscribe: () => () => {},
          },
        }),
      };
      f.plugin.agents.register(type);
      return { recommends, run };
    };
    const goose = make("goose");
    const codex = make("codex");
    return { ...f, goose, codex };
  }
  afterEach(() => {
    setRuntimeRecommendation(undefined);
    vi.restoreAllMocks();
  });
  const automatic = { preset: "recommended", reply: "Be kind." };

  it("moves to the first ready candidate's harness, carrying its instructions and staying on Automatic", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses();
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: { ...automatic, workspace: "~/work" },
    });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/codex"),
    );
    expect(f.native.setType).toHaveBeenCalledExactlyOnceWith(
      bot,
      "example/codex",
    );
    const { config } = f.service.find(bot) ?? {};
    expect(config).toMatchObject({
      preset: "recommended",
      reply: "Be kind.",
      workspace: "~/work",
    });
    expect(onRecommended(config)).toBe(true);
    // One short line, naming harnesses only.
    expect(info).toHaveBeenCalledExactlyOnceWith(
      "An agent on Automatic moved from example/goose to example/codex, the recommended harness ready here",
    );
    // A new session on the new harness, which runs it from now on.
    f.emit({
      events: [
        event("after", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(f.codex.run).toHaveBeenCalledOnce());
    expect(f.goose.run).not.toHaveBeenCalled();
  });

  it("moves once per launch, even when the recommendation changes after", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses();
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/codex"),
    );
    setRuntimeRecommendation({
      candidates: [...recommendation.candidates].reverse(),
    });
    await f.service.save(bot, { name: "Agent A2" });
    f.emit({
      events: [
        event("later", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(f.codex.run).toHaveBeenCalledOnce());
    await settle();
    expect(f.native.setType).toHaveBeenCalledOnce();
    expect(f.service.find(bot)?.type).toBe("example/codex");
  });

  it("keeps its harness when the recommended one isn't ready here", async () => {
    const f = await harnesses({ ready: new Set(["goose"]) });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
    await settle();
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.type).toBe("example/goose");
  });

  it("leaves a Custom agent's harness alone", async () => {
    const f = await harnesses();
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: { reply: "Be kind." },
    });
    await settle();
    expect(f.codex.recommends).not.toHaveBeenCalled();
    expect(f.native.setType).not.toHaveBeenCalled();
  });

  it("leaves it to the copy of Buzz that runs it", async () => {
    const f = await harnesses();
    f.native.claim.mockResolvedValue(false);
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await settle();
    expect(f.codex.recommends).not.toHaveBeenCalled();
    expect(f.native.setType).not.toHaveBeenCalled();
  });

  it("keeps its harness when its session setting wouldn't carry over", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses({ sessionScopes: true });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: { ...automatic, scope: "channel" },
    });
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "An agent on Automatic kept its harness: moving would reset a setting of its own",
      ),
    );
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.type).toBe("example/goose");
  });

  it("moves an agent on a harness with no candidate to the top ready one", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses();
    // Codex only: goose has no candidate, so it ranks last.
    setRuntimeRecommendation({
      candidates: recommendation.candidates.slice(0, 1),
    });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/codex"),
    );
    expect(onRecommended(f.service.find(bot)?.config)).toBe(true);
  });

  it("moves down the list when the harness above is definitely not ready", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    // On codex, the top harness, which says plainly it isn't ready here.
    const f = await harnesses({ ready: new Set(["goose"]) });
    await f.service.create({
      type: "example/codex",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/goose"),
    );
    expect(onRecommended(f.service.find(bot)?.config)).toBe(true);
  });

  it("keeps its harness this launch when a check ahead fails, and moves the next", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    // Codex first: on goose, while codex's check fails rather than answering.
    const f = await harnesses({
      codexReady: () => Promise.reject(new Error("offline")),
    });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "Agents on Automatic keep their harness this launch: a recommended harness's check didn't answer",
      ),
    );
    await settle();
    expect(f.native.setType).not.toHaveBeenCalled();
    // The next launch, with the same agent, where codex answers.
    const next = await harnesses({
      storage: f.storage,
      identities: await f.native.list(),
    });
    await vi.waitFor(() =>
      expect(next.service.find(bot)?.type).toBe("example/codex"),
    );
    expect(next.native.setType).toHaveBeenCalledExactlyOnceWith(
      bot,
      "example/codex",
    );
  });

  it("keeps its harness this launch when a check ahead times out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const f = await harnesses({
        codexReady: () => new Promise<boolean>(() => {}),
      });
      await f.service.create({
        type: "example/goose",
        name: "Agent A",
        config: automatic,
      });
      await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(CHECK_MS);
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          "Agents on Automatic keep their harness this launch: a recommended harness's check didn't answer",
        ),
      );
      expect(f.native.setType).not.toHaveBeenCalled();
      expect(f.service.find(bot)?.type).toBe("example/goose");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its harness when it is switched to Custom while the check runs", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const check = runnerGate<boolean>();
    const f = await harnesses({ codexReady: () => check.promise });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
    await f.service.save(bot, { config: { reply: "Be kind." } });
    check.resolve(true);
    await settle();
    await settle();
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.type).toBe("example/goose");
    expect(onRecommended(f.service.find(bot)?.config)).toBe(false);
  });

  it("keeps its harness when an execution target is bound while the check runs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const check = runnerGate<boolean>();
    const f = await harnesses({ codexReady: () => check.promise });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
    // A plugin execution target is bound to it during the check.
    const { executions } = f.service as unknown as {
      executions: { read(key: string): unknown };
    };
    vi.spyOn(executions, "read").mockImplementation((key) =>
      key === bot ? { provider: "example.target" } : undefined,
    );
    check.resolve(true);
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "An agent on Automatic kept its harness: it runs on an execution target now",
      ),
    );
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.type).toBe("example/goose");
  });

  it("waits for every harness plugin to start before it picks", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses({ starting: true });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await settle();
    expect(f.codex.recommends).not.toHaveBeenCalled();
    f.settleStartup();
    await f.service.save(bot, { name: "Agent A2" });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/codex"),
    );
  });

  it("keeps a Codex agent with its apps setting on when goose is recommended first", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await harnesses({ codexApps: true });
    setRuntimeRecommendation({
      candidates: [...recommendation.candidates].reverse(),
    });
    await f.service.create({
      type: "example/codex",
      name: "Agent A",
      config: { ...automatic, apps: "true" },
    });
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "An agent on Automatic kept its harness: moving would reset a setting of its own",
      ),
    );
    expect(f.native.setType).not.toHaveBeenCalled();
  });

  it("checks an agent created later afresh, not with an earlier pick", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const ready = new Set(["goose"]);
    const f = await harnesses({ ready });
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
    await settle();
    // Codex is signed in since: an agent made on it now stays there.
    ready.add("codex");
    await f.service.create({
      type: "example/codex",
      name: "Agent B",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalledTimes(2));
    await settle();
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(sibling)?.type).toBe("example/codex");
  });

  it("leaves a hosted agent alone", async () => {
    const f = await harnesses();
    f.plugin.agents.register(cloud().type);
    const agent = await f.service.create({
      type: "example/cloud",
      name: "Agent A",
      config: automatic,
    });
    expect(agent).toMatchObject({ place: "hosted" });
    await settle();
    expect(f.codex.recommends).not.toHaveBeenCalled();
    expect(f.native.setType).not.toHaveBeenCalled();
  });

  it("waits while it is answering, then moves once it is idle", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const check = runnerGate<boolean>();
    const f = await harnesses({ codexReady: () => check.promise });
    const answer = runnerGate();
    f.goose.run.mockImplementationOnce(() => answer.promise);
    await f.service.create({
      type: "example/goose",
      name: "Agent A",
      config: automatic,
    });
    await vi.waitFor(() => expect(f.codex.recommends).toHaveBeenCalled());
    f.emit({
      events: [
        event("busy", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(f.goose.run).toHaveBeenCalledOnce());
    check.resolve(true);
    await settle();
    expect(f.native.setType).not.toHaveBeenCalled();
    expect(f.service.find(bot)?.type).toBe("example/goose");
    answer.resolve();
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.type).toBe("example/codex"),
    );
    expect(f.native.setType).toHaveBeenCalledOnce();
  });
});

it("ignores session tags even for a type with immediate session controls", async () => {
  const { service, run, emit } = await setup({
    sessionControls: { state: () => "idle", run: async () => {} },
  });
  await service.create({ type: "example/echo", name: "Echo" });
  const asked = (id: string, pubkey: string, ...tags: string[][]) =>
    event(id, { pubkey, tags: [["h", channel], ["p", bot], ...tags] });
  emit({
    events: [
      asked("compact", viewer, ["session", bot, "compact"]),
      asked("new", viewer, ["session", bot, "new"], ["effort", bot, "high"]),
      asked("stranger", other, ["session", bot, "new"], forgedAuth),
      asked("unknown", viewer, ["session", bot, "forget"]),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4));
  for (const [delivery] of run.mock.calls)
    expect(delivery).not.toHaveProperty("session");
  expect(run.mock.calls[1]?.[0].effort).toBe("high");
});

it("keeps the in-flight run and the queue across edits; each job reads the agent as it starts", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let release: () => void = () => {};
  let held: Delivery<Config> | undefined;
  run.mockImplementationOnce(
    (delivery) =>
      new Promise<void>((resolve) => {
        held = delivery;
        release = resolve;
      }),
  );
  emit({
    events: [
      event("1", { pubkey: viewer, tags: [["p", bot]] }),
      event("2", { pubkey: viewer, tags: [["p", bot]] }),
    ],
  });
  await vi.waitFor(() => expect(held).toBeDefined());
  expect(run).toHaveBeenCalledTimes(1);
  await service.save(bot, { name: "Echo two", config: { reply: "new" } });
  await service.save(bot, {
    attention: { "watch/channel": null },
  });
  expect(held?.signal.aborted).toBe(false);
  await held?.agent.publish({ kind: 7, content: "+" });
  expect(native.publish).toHaveBeenLastCalledWith(member(bot), {
    kind: 7,
    content: "+",
  });
  release();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  const queued = run.mock.calls[1]?.[0];
  expect(queued?.config).toEqual({ reply: "new" });
  expect(queued?.agent.name).toBe("Echo two");
});
