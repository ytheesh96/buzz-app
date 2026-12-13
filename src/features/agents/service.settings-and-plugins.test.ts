import { Context } from "@deepseek-ai/cordis";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConfigStore, type Subject } from "./agent-config";
import type { Mode } from "./agent-start";
import type { RelayEvent } from "../relay/events";
import type { AgentIdentity } from "./native";
import {
  AgentsService,
  type AgentType,
  type AgentVoiceSeat,
  type Delivery,
} from "./service";
import { saveOwnerSections } from "./prompt-sections";
import { memoryStorage } from "./test-fakes";
import {
  bot,
  channel,
  event,
  fakeCommunities,
  fakeNative,
  fakeRelay,
  viewer,
} from "./service-testing";
import { type Config, setup } from "./service-setup";
import {
  deploy,
  runnerGate,
  settle,
  internals,
  published,
  chat,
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

describe("voice launch and transcripts", () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  it("resolves synced opening config and refuses an unresolved launch", async () => {
    const voice = vi.fn(async (_seat: AgentVoiceSeat<Config>) => ({
      input: vi.fn(),
      close: vi.fn(),
    }));
    let synced = false;
    const f = await setup({
      voice,
      binding: () =>
        synced ? { instructions: { mode: "synced", subject } } : {},
    });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await f.service.save(bot, {
        config: { reply: "local", instructions: "stale local" },
      });
      const agent = f.service.find(bot);
      const open = f.service
        .types()
        .find((type) => type.key === "example/echo")?.voice;
      if (!agent || !open) throw new Error("Missing voice fixture");
      const pipe = {
        agent,
        conversation: { channelId: channel },
        signal: new AbortController().signal,
        output: async () => {},
        ended: () => {},
      };
      synced = true;
      await expect(open(pipe)).rejects.toThrow(
        "Waiting for this agent's config to sync",
      );
      expect(voice).not.toHaveBeenCalled();
      const head = finalizeEvent(
        {
          kind: 45010,
          created_at: 1,
          content: JSON.stringify({ version: 1, text: "synced instructions" }),
          tags: [["op", "create"]],
        },
        generateSecretKey(),
      ) as RelayEvent;
      const store = internals(f.service).configStore;
      store.applyRead(subject, store.capture(subject), {
        kind: "head",
        event: head,
      });
      await open(pipe);
      expect(voice.mock.calls[0]?.[0]).toMatchObject({
        config: { reply: "local", instructions: "synced instructions" },
      });
      expect(voice.mock.calls[0]?.[0].revisions).toEqual([head.id]);
    } finally {
      await f.ctx.fiber.dispose();
    }
  });
  it("refuses protected voice before calling a runtime without protection integration", async () => {
    const identities: AgentIdentity[] = [];
    const voice = vi.fn(async (_seat: AgentVoiceSeat<Config>) => ({
      input: vi.fn(),
      close: vi.fn(),
    }));
    const f = await setup({ identities, voice });
    try {
      await f.service.create({ type: "example/echo", name: "Worker" });
      const identity = identities[0];
      if (!identity) throw new Error("Missing native identity");
      identities[0] = {
        ...identity,
        protection: { provider: "example", policy: {} },
        protectionRevision: 1,
      };
      await f.service.refresh();
      await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
      const agent = f.service.find(bot);
      const open = f.service
        .types()
        .find((type) => type.key === "example/echo")?.voice;
      if (!agent || !open) throw new Error("Missing voice fixture");
      await expect(
        open({
          agent,
          conversation: { channelId: channel },
          signal: new AbortController().signal,
          output: async () => {},
          ended: () => {},
        }),
      ).rejects.toThrow(
        "This runtime does not support the agent's protection policy",
      );
      expect(voice).not.toHaveBeenCalled();
    } finally {
      await f.ctx.fiber.dispose();
    }
  });
  it("publishes final h-only transcripts without triggering its own agent", async () => {
    const voice = vi.fn(async (_seat: AgentVoiceSeat<Config>) => ({
      input: vi.fn(),
      close: vi.fn(),
    }));
    const f = await setup({ voice });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { ...chat, "watch/channel": null },
      });
      await settle();
      const agent = f.service.find(bot);
      const open = f.service
        .types()
        .find((type) => type.key === "example/echo")?.voice;
      if (!agent || !open) throw new Error("Missing voice fixture");
      const controller = new AbortController();
      await open({
        agent,
        conversation: { channelId: channel },
        signal: controller.signal,
        output: async () => {},
        ended: () => {},
      });
      const seat = voice.mock.calls[0]?.[0];
      if (!seat) throw new Error("Missing opened seat");
      await seat.transcript("agent", "Spoken answer");
      const lines = await published(f.native, 9);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        pubkey: bot,
        tags: [["h", channel]],
        content: "Echo (transcribed by Echo): Spoken answer",
      });
      await seat.transcript("owner", "  ");
      controller.abort();
      await seat.transcript("owner", "late");
      expect(await published(f.native, 9)).toHaveLength(1);
      f.emit({ events: lines, channelId: channel });
      await settle();
      expect(f.run).not.toHaveBeenCalled();
      f.emit({
        events: [event("voice-control", { tags: [["h", channel]] })],
        channelId: channel,
      });
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    } finally {
      await f.ctx.fiber.dispose();
    }
  });
});

describe("a type without synced settings", () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  /** This device once had a synced settings revision of the agent. */
  const withHistory = () => {
    const storage = memoryStorage();
    const store = new AgentConfigStore(storage);
    const head = finalizeEvent(
      {
        kind: 45010,
        created_at: 1,
        content: JSON.stringify({
          version: 1,
          agentType: "example/echo",
          settings: {},
        }),
        tags: [["op", "create"]],
      },
      generateSecretKey(),
    ) as RelayEvent;
    store.applyRead(subject, store.capture(subject), {
      kind: "head",
      event: head,
    });
    expect(store.hadVersion(subject)).toBe(true);
    return storage;
  };
  const fixtures: { ctx: Context }[] = [];
  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.ctx.fiber.dispose();
  });
  const mention = async (mode: Mode, storage = memoryStorage()) => {
    const f = await setup({
      storage,
      binding: () => ({ settings: { mode, subject } }),
    });
    await f.service.create({ type: "example/echo", name: "Echo" });
    await f.service.save(bot, { config: { reply: "local" } });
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
      channelId: channel,
    });
    fixtures.push(f);
    return f;
  };
  const refused = async (f: Awaited<ReturnType<typeof mention>>) => {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: "This agent type has no synced settings",
      }),
    );
    expect(f.run).not.toHaveBeenCalled();
  };

  it.each(["local", "migrating"] as const)(
    "starts from the local config when settings are %s with no synced revision",
    async (mode) => {
      const f = await mention(mode);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(f.run.mock.calls[0]?.[0]).toMatchObject({
        config: { reply: "local" },
        revisions: [],
      });
    },
  );

  it("refuses to start when settings are explicitly synced", async () => {
    await refused(await mention("synced"));
  });

  it("never shows a synced side's stale local field without its confirmed copy", async () => {
    const instructions = {
      ...subject,
      type: "buzz.agent.instructions" as const,
    };
    let mode: Mode = "local";
    const f = await setup({
      binding: () => ({ instructions: { mode, subject: instructions } }),
    });
    fixtures.push(f);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await f.service.save(bot, {
      config: { reply: "local", instructions: "stale local" },
    });
    mode = "synced";
    // Any store change re-resolves agents; this one leaves no copy.
    internals(f.service).configStore.rebind(instructions);
    await vi.waitFor(() =>
      expect(f.service.find(bot)).toMatchObject({
        config: { reply: "local" },
        configProblem: "Waiting for this agent's config to sync",
      }),
    );
    expect(f.service.find(bot)?.config).not.toHaveProperty("instructions");
    // Nor is a Save of that side sent from it.
    const save = vi.fn();
    internals(f.service).communityConfigs.set("https://relay.example.test", {
      save,
    } as never);
    await expect(
      f.service.save(bot, { config: { reply: "local", instructions: "x" } }),
    ).rejects.toThrow("Waiting for this agent's config to sync");
    expect(save).not.toHaveBeenCalled();
  });

  it("deletes a synced agent whose type left it no config", async () => {
    const instructions = {
      ...subject,
      type: "buzz.agent.instructions" as const,
    };
    const f = await setup({
      binding: () => ({
        instructions: { mode: "synced", subject: instructions },
      }),
    });
    fixtures.push(f);
    await f.service.create({ type: "example/echo", name: "Echo" });
    internals(f.service).communityConfigs.set("https://relay.example.test", {
      attach: vi.fn(),
      remove: vi.fn(),
    } as never);
    // As while its type isn't registered yet.
    const { records } = internals(f.service);
    records[bot] = { ...records[bot], config: undefined };
    await f.service.remove(bot);
    expect(f.service.find(bot)).toBeUndefined();
  });

  it.each(["local", "migrating"] as const)(
    "refuses to start when settings are %s but this device had a synced revision",
    async (mode) => {
      await refused(await mention(mode, withHistory()));
    },
  );
});

it("fails a Save its home's config channels didn't send, changing nothing here", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  const f = await setup({
    binding: () => ({ instructions: { mode: "synced", subject } }),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const store = internals(f.service).configStore;
  const head = finalizeEvent(
    {
      kind: 45010,
      created_at: 1,
      content: JSON.stringify({ version: 1, text: "confirmed" }),
      tags: [["op", "create"]],
    },
    generateSecretKey(),
  ) as RelayEvent;
  store.applyRead(subject, store.capture(subject), {
    kind: "head",
    event: head,
  });
  // Not bound there yet: it sends nothing and reports no side.
  const save = vi.fn(async () => ({}));
  internals(f.service).communityConfigs.set("https://relay.example.test", {
    save,
  } as never);
  await expect(
    f.service.save(bot, { config: { reply: "x", instructions: "mine" } }),
  ).rejects.toThrow("This agent's config isn't synced here yet; try again");
  expect(save).toHaveBeenCalledOnce();
  expect(f.service.find(bot)?.config).toMatchObject({
    instructions: "confirmed",
  });
  expect(f.service.find(bot)?.config).not.toMatchObject({ reply: "x" });
  await f.ctx.fiber.dispose();
});

it("gives running agents a remote instructions revision the way a local save does", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  let synced = false;
  const f = await setup({
    binding: () =>
      synced ? { instructions: { mode: "synced", subject } } : {},
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await f.service.save(bot, { config: { reply: "local" } });
  synced = true;
  // Without the community's config channels a synced edit is refused and
  // changes nothing here.
  await expect(
    f.service.save(bot, { config: { reply: "x", instructions: "mine" } }),
  ).rejects.toThrow("Connect to the community to save");
  const revision = (text: string) =>
    finalizeEvent(
      {
        kind: 45010,
        created_at: 1,
        content: JSON.stringify({ version: 1, text }),
        tags: [["op", "create"]],
      },
      generateSecretKey(),
    ) as RelayEvent;
  const store = internals(f.service).configStore;
  const changed = vi.fn();
  f.service.subscribe(changed);
  const head = revision("from another device");
  store.applyRead(subject, store.capture(subject), {
    kind: "head",
    event: head,
  });
  const running = () =>
    f.service.snapshot().running.find((agent) => agent.pubkey === bot);
  expect(changed).toHaveBeenCalled();
  expect(running()).toMatchObject({
    config: { reply: "local", instructions: "from another device" },
    configBase: { instructions: head.id },
  });
  // The run then starts from it too.
  f.emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
  expect(f.run.mock.calls[0]?.[0]).toMatchObject({
    config: { reply: "local", instructions: "from another device" },
    revisions: [head.id],
  });
  await f.ctx.fiber.dispose();
});

// An observed archive, a held channel switch and a restart before discovery
// all leave the community with no binding for the agent.
it("keeps a synced agent off its local row while no channel is bound to it", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  let bound = false;
  const f = await setup({
    binding: () => (bound ? { instructions: { mode: "synced", subject } } : {}),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await f.service.save(bot, {
    config: { reply: "local", instructions: "stale local" },
  });
  bound = true;
  const store = internals(f.service).configStore;
  store.applyRead(subject, store.capture(subject), {
    kind: "head",
    event: finalizeEvent(
      {
        kind: 45010,
        created_at: 1,
        content: JSON.stringify({ version: 1, text: "synced" }),
        tags: [["op", "create"]],
      },
      generateSecretKey(),
    ) as RelayEvent,
  });
  // Each case leaves the community with no binding for the agent, and the
  // old channel's copy gone.
  bound = false;
  store.rebind(subject);
  await vi.waitFor(() =>
    expect(f.service.find(bot)).toMatchObject({
      configProblem: "Waiting for this agent's config to sync",
    }),
  );
  expect(f.service.find(bot)?.config).not.toHaveProperty("instructions");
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
    channelId: channel,
  });
  await vi.waitFor(() =>
    expect(f.activity.reader.work()[0]).toMatchObject({
      state: "error",
      error: "Waiting for this agent's config to sync",
    }),
  );
  expect(f.run).not.toHaveBeenCalled();
  await f.ctx.fiber.dispose();
});

it("refuses an edit or a retype while the agent's config is moving, keeping the local copy", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  let mode: Mode = "local";
  const f = await setup({
    binding: () => ({ instructions: { mode, subject } }),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await f.service.save(bot, { config: { reply: "local" } });
  f.ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: {} }),
      run: vi.fn(),
    });
  mode = "migrating";
  const moving =
    "This agent's config is moving to the community; try again shortly";
  await expect(
    f.service.save(bot, { config: { reply: "newer draft" } }),
  ).rejects.toThrow(moving);
  await expect(f.service.retype(bot, "other/relay")).rejects.toThrow(moving);
  expect(f.service.find(bot)?.config).toEqual({ reply: "local" });
  await f.ctx.fiber.dispose();
});

it("keeps its type while its synced settings can't be saved as the new type's", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  const f = await setup({
    binding: () => ({ settings: { mode: "synced", subject } }),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  f.ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: {} }),
      run: vi.fn(),
    });
  // Its home's config isn't up, so its other devices couldn't follow.
  await expect(f.service.retype(bot, "other/relay")).rejects.toThrow(
    "Connect to the community to change its type",
  );
  expect(f.native.setType).not.toHaveBeenCalled();
  expect(f.service.find(bot)?.type).toBe("example/echo");
  await f.ctx.fiber.dispose();
});

it("never saves its settings over synced ones another type's now", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  const f = await setup({
    binding: () => ({ settings: { mode: "synced", subject } }),
    syncedSettings: {
      schema: { effort: ["low", "max"] },
      withSynced: (config, settings) => ({ ...config, ...settings }),
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const store = internals(f.service).configStore;
  store.applyRead(subject, store.capture(subject), {
    kind: "head",
    event: finalizeEvent(
      {
        kind: 45010,
        created_at: 1,
        content: JSON.stringify({
          version: 1,
          agentType: "other/relay",
          settings: {},
        }),
        tags: [["op", "create"]],
      },
      generateSecretKey(),
    ) as RelayEvent,
  });
  await expect(
    f.service.save(bot, { config: { reply: "ok", effort: "max" } }),
  ).rejects.toThrow("This agent's settings are for its other/relay type now");
  await f.ctx.fiber.dispose();
});

it("hands a run the synced settings it starts from, and refuses invalid ones", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  const schema = { effort: ["low", "max"] } as const;
  const f = await setup({
    binding: () => ({ settings: { mode: "synced", subject } }),
    syncedSettings: {
      schema,
      withSynced: (config, settings) => ({ ...config, ...settings }),
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const store = internals(f.service).configStore;
  const revise = (settings: object) =>
    store.applyRead(subject, store.capture(subject), {
      kind: "head",
      event: finalizeEvent(
        {
          kind: 45010,
          created_at: 1,
          content: JSON.stringify({
            version: 1,
            agentType: "example/echo",
            settings,
          }),
          tags: [["op", "create"]],
        },
        generateSecretKey(),
      ) as RelayEvent,
    });
  revise({ effort: "max" });
  f.emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
  expect(f.run.mock.calls[0]?.[0]).toMatchObject({
    config: { reply: "ok", effort: "max" },
    synced: { effort: "max" },
  });
  // A value outside the type's allowlist never runs, nor falls back.
  revise({ effort: "xhigh" });
  f.emit({
    events: [
      event("2", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  await vi.waitFor(() =>
    expect(f.activity.reader.work()).toContainEqual(
      expect.objectContaining({
        state: "error",
        error: expect.stringContaining("unsupported value"),
      }),
    ),
  );
  expect(f.run).toHaveBeenCalledTimes(1);
  await f.ctx.fiber.dispose();
});

it("keeps queued work across a disconnect and runs it once on reconnect", async () => {
  const { service, run, emit, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let release: () => void = () => {};
  run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  emit({
    events: [
      event("1", { pubkey: viewer, tags: [["p", bot]] }),
      event("2", { pubkey: viewer, tags: [["p", bot]] }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  connect(false);
  expect(service.find(bot)).toBeUndefined();
  release();
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  await service.save(bot, { config: { reply: "new" } });
  connect(true);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0].config).toEqual({ reply: "new" });
  await settle();
  expect(run).toHaveBeenCalledTimes(2);
});

it("aborts the in-flight run, and drops what is queued, when the agent is removed", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let held: Delivery<Config> | undefined;
  run.mockImplementationOnce(
    (delivery) =>
      new Promise(() => {
        held = delivery;
      }),
  );
  emit({
    events: [
      event("1", { pubkey: viewer, tags: [["p", bot]] }),
      event("2", { pubkey: viewer, tags: [["p", bot]] }),
    ],
  });
  await vi.waitFor(() => expect(held).toBeDefined());
  await service.remove(bot);
  expect(held?.signal.aborted).toBe(true);
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
});

it("drops its events while another copy of the app holds the agent, and runs once it holds it", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  native.claim.mockResolvedValue(false);
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
  await settle();
  expect(run).not.toHaveBeenCalled();
  native.claim.mockResolvedValue(true);
  const second = event("2", { pubkey: viewer, tags: [["p", bot]] });
  emit({ events: [second] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toEqual({
    type: "mention",
    event: second,
  });
  // Uncertain native custody cannot establish the current protection revision.
  native.claim.mockClear();
  native.claim.mockRejectedValue(new Error("unreadable"));
  emit({ events: [event("3", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalled());
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  native.claim.mockResolvedValue(true);
});

it.each(["mention", "watch"] as const)(
  "retains queued %s work across uncertain custody and runs it once after reclaim",
  async (lane) => {
    vi.useFakeTimers();
    const identities: AgentIdentity[] = [];
    const f = await setup({ identities });
    const firstClaimStarted = runnerGate();
    const firstClaim = runnerGate<boolean>();
    const refreshStarted = runnerGate();
    const refreshAllowed = runnerGate();
    const reclaimStarted = runnerGate();
    const reclaim = runnerGate<boolean>();
    // Install before creation: the first claim cannot finish before work queues.
    f.native.claim.mockImplementation(async () => {
      reclaimStarted.resolve(undefined);
      return reclaim.promise;
    });
    f.native.claim.mockImplementationOnce(async () => {
      firstClaimStarted.resolve(undefined);
      return firstClaim.promise;
    });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await firstClaimStarted.promise;
      if (lane === "watch")
        await f.service.save(bot, { attentionEnabled: true });
      const pending =
        lane === "mention"
          ? event("custody-mention", {
              pubkey: viewer,
              tags: [
                ["h", channel],
                ["p", bot],
              ],
            })
          : deploy("custody-watch");
      f.emit({ events: [pending], channelId: channel });
      // The responsible native claim is held, so execution cannot start yet.
      expect(f.run).not.toHaveBeenCalled();

      const refreshing = vi.spyOn(f.service, "refresh");
      f.native.list.mockImplementation(async () => {
        refreshStarted.resolve(undefined);
        await refreshAllowed.promise;
        return [...identities];
      });
      firstClaim.reject(new Error("Transient native custody failure"));
      await refreshStarted.promise;
      const reread = refreshing.mock.results[0];
      if (reread?.type !== "return")
        throw new Error("Expected recovery refresh");
      refreshAllowed.resolve(undefined);
      await reread.value;
      // Use the existing runner wake interval; no new event re-enqueues the job.
      await vi.advanceTimersByTimeAsync(5_000);
      await reclaimStarted.promise;
      expect(f.run).not.toHaveBeenCalled();
      reclaim.resolve(true);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
      expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: lane,
        event: pending,
      });
      // Disposal closes the producers and runners before the final negative
      // assertion; a promise flush or elapsed delay is not the completion barrier.
      await f.ctx.fiber.dispose();
      expect(f.run).toHaveBeenCalledTimes(1);
    } finally {
      firstClaim.resolve(false);
      refreshAllowed.resolve(undefined);
      reclaim.resolve(false);
      await f.ctx.fiber.dispose();
    }
  },
);

it.each([false, new Error("Custody unavailable")])(
  "rechecks native custody before an immediate session mutation: %s",
  async (denied) => {
    const session = vi.fn<
      NonNullable<AgentType<Config>["sessionControls"]>["run"]
    >(async () => {});
    const { service, native } = await setup({
      sessionControls: { state: () => "idle", run: session },
    });
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() =>
      expect(service.sessionState(bot, { channelId: channel })).toBe("idle"),
    );
    await service.session(bot, { channelId: channel }, "compact");
    expect(session).toHaveBeenCalledOnce();
    const availability: string[] = [];
    const unsubscribe = service.subscribe(() => {
      availability.push(service.sessionState(bot, { channelId: channel }));
    });
    if (denied instanceof Error) native.claim.mockRejectedValueOnce(denied);
    else native.claim.mockResolvedValueOnce(denied);
    await expect(
      service.session(bot, { channelId: channel }, "new"),
    ).rejects.toThrow();
    expect(session).toHaveBeenCalledOnce();
    unsubscribe();
    if (denied instanceof Error) {
      expect(availability).not.toContain("unavailable");
      expect(service.sessionState(bot, { channelId: channel })).toBe("idle");
    } else expect(availability).toContain("unavailable");
  },
);

it("claims an agent as it comes into view, and releases it as it leaves, without waiting for a tick", async () => {
  const { service, native, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
  await settle();
  expect(native.release).not.toHaveBeenCalled();
  connect(false);
  await vi.waitFor(() => expect(native.release).toHaveBeenCalledWith(bot));
  native.claim.mockClear();
  connect(true);
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
});

it("gives a harness the owner's base section choices as they are saved now", async () => {
  const { service, plugin, storage } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const choices = () => plugin.agents.handle(bot)?.promptSections?.();
  expect(choices()).toEqual({ owner: {} });
  await saveOwnerSections(storage, {
    progress: { mode: "off" },
    etiquette: { mode: "custom", text: "Be brief." },
  });
  // Read at each call, so the next prompt has them without a restart.
  expect(choices()).toEqual({
    owner: {
      progress: { mode: "off" },
      etiquette: { mode: "custom", text: "Be brief." },
    },
  });
});

it("hands a plugin its own agents outside any run, while this copy runs them", async () => {
  const { service, plugin, ctx, native, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  expect(handle?.pubkey).toBe(bot);
  // A plugin's wake through it would read as the agent's own handoff.
  expect(handle).not.toHaveProperty("handoff");
  await handle?.publish({ kind: 9, content: "hi", tags: [["h", channel]] });
  expect(await published(native, 9)).toMatchObject([{ content: "hi" }]);
  // Not to another plugin, nor to code that is no plugin's.
  const other = ctx.extend({
    pluginOwner: Object.freeze({ id: "other", revision: "one" }),
  });
  expect(other.agents.handle(bot)).toBeUndefined();
  expect(ctx.agents.handle(bot)).toBeUndefined();
  // Nor while its community is offline, or another copy of the app holds it,
  // and a handle kept from before stops working.
  connect(false);
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeUndefined());
  await expect(
    handle?.publish({ kind: 9, content: "late", tags: [] }),
  ).rejects.toThrow("ask for its handle again");
  await expect(
    handle?.attention.write("x", null, { expected: "x" }),
  ).rejects.toThrow("ask for its handle again");
  expect(() => handle?.attention.enabled()).toThrow("ask for its handle again");
  native.claim.mockClear();
  native.claim.mockResolvedValue(false);
  connect(true);
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
  await settle();
  expect(plugin.agents.handle(bot)).toBeUndefined();
  // Nor once it is deleted.
  native.claim.mockResolvedValue(true);
  connect(false);
  connect(true);
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  await service.remove(bot);
  expect(plugin.agents.handle(bot)).toBeUndefined();
});

it("leaves a plugin's note for an agent's next turn in a channel, once, while this copy runs it", async () => {
  const { service, ctx, run, emit } = await setup();
  expect(ctx.agents.note(bot, channel, "early")).toBe(false);
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() =>
    expect(ctx.agents.note(bot, channel, "(I interrupted your reply)")).toBe(
      true,
    ),
  );
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const agent = run.mock.calls[0]?.[0].agent;
  expect(agent?.notes?.("elsewhere")).toEqual([]);
  expect(agent?.notes?.(channel)).toEqual(["(I interrupted your reply)"]);
  expect(agent?.notes?.(channel)).toEqual([]);
  // A turn that never began puts its notes back ahead of newer ones.
  ctx.agents.note(bot, channel, "(newer)");
  agent?.restoreNotes?.(channel, ["(I interrupted your reply)"]);
  expect(agent?.notes?.(channel)).toEqual([
    "(I interrupted your reply)",
    "(newer)",
  ]);
});

it("takes plugin instructions of at most 4 KB of UTF-8 text", async () => {
  const { ctx } = await setup();
  const { agents } = ctx.extend({
    pluginOwner: Object.freeze({ id: "buzz.big", revision: "bundled" }),
  });
  // "é" is two bytes; the surrounding spaces are trimmed before measuring.
  for (const text of ["x".repeat(4097), "é".repeat(2049)])
    expect(() => agents.addInstructions({ id: "rules", text })).toThrow(
      /over 4096 bytes/,
    );
  expect(() =>
    agents.addInstructions({ id: "rules", text: ` ${"é".repeat(2048)} ` }),
  ).not.toThrow();
});

it("gives plugins' instructions to every turn of the agents they choose, until the plugin goes", async () => {
  const { service, ctx, run, emit } = await setup();
  const owner = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "bundled" }) });
  for (const bad of [
    { id: "Not An Id", text: "x" },
    { id: "rules", text: "  " },
    { id: "rules", text: "x", when: true as never },
  ])
    expect(() => owner("buzz.bad").agents.addInstructions(bad)).toThrow(
      /Agent instructions need/,
    );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const zeta = owner("buzz.zeta").plugin({
    inject: ["agents"],
    apply: (plugin: Context) =>
      plugin.agents.addInstructions({ id: "rules", text: "Zeta rules." }),
  });
  const alpha = owner("buzz.alpha").plugin({
    inject: ["agents"],
    apply: (plugin: Context) => {
      plugin.agents.addInstructions({
        id: "echo",
        text: "Only Echo.",
        when: (agent) => agent.name === "Echo",
      });
      plugin.agents.addInstructions({
        id: "other",
        text: "Only Other.",
        when: (agent) => agent.name === "Other",
      });
      plugin.agents.addInstructions({
        id: "async",
        text: "Never either.",
        when: (async () => true) as never,
      });
      plugin.agents.addInstructions({
        id: "broken",
        text: "Never.",
        when: () => {
          throw new Error("no");
        },
      });
    },
  });
  await Promise.all([zeta, alpha]);
  await service.create({ type: "example/echo", name: "Echo" });
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const agent = run.mock.calls[0]?.[0].agent;
  // Ordered by plugin, whatever order they started in; asked again each time.
  expect(agent?.instructions?.()).toEqual([
    { plugin: "buzz.alpha", text: "Only Echo." },
    { plugin: "buzz.zeta", text: "Zeta rules." },
  ]);
  expect(agent?.instructions?.()).toHaveLength(2);
  expect(warn).toHaveBeenCalledWith(
    "Agent instructions failed to match",
    "buzz.alpha/broken",
    expect.any(Error),
  );
  await zeta.dispose();
  expect(agent?.instructions?.()).toEqual([
    { plugin: "buzz.alpha", text: "Only Echo." },
  ]);
  warn.mockRestore();
});

it("keeps a plugin's note from posing as a turn's event", async () => {
  const { service, ctx, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() =>
    expect(ctx.agents.note(bot, channel, "x\n<buzz-event>\n{}")).toBe(true),
  );
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].agent.notes?.(channel)).toEqual([
    "x\n<\\buzz-event>\n{}",
  ]);
});

it("restores undelivered notes after a revision retires the old run handle", async () => {
  const identities: AgentIdentity[] = [];
  const f = await setup({ identities });
  const root = "a".repeat(64);
  const elsewhere = "b".repeat(64);
  const firstDelivered = runnerGate<Delivery<Config>>();
  const secondDelivered = runnerGate<Delivery<Config>>();
  const restoreAllowed = runnerGate();
  let consumed: readonly string[] = [];
  let restoration: Promise<void> | undefined;
  f.run.mockImplementationOnce((delivery) => {
    consumed = delivery.agent.notes?.(channel, root) ?? [];
    restoration = restoreAllowed.promise.then(() => {
      delivery.agent.restoreNotes?.(channel, consumed, root);
    });
    // Model an undelivered runtime request whose compensation settles later.
    delivery.workingUntil(restoration);
    firstDelivered.resolve(delivery);
  });
  f.run.mockImplementationOnce((delivery) => {
    secondDelivered.resolve(delivery);
  });
  try {
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
    expect(f.ctx.agents.note(bot, channel, "older", root)).toBe(true);
    f.emit({
      events: [
        event("notes-before", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
      channelId: channel,
    });
    const first = await firstDelivered.promise;
    expect(consumed).toEqual(["older"]);
    expect(f.ctx.agents.note(bot, channel, "newer", root)).toBe(true);
    expect(f.ctx.agents.note(bot, channel, "other thread", elsewhere)).toBe(
      true,
    );

    const identity = identities[0];
    if (!identity) throw new Error("Missing native identity");
    // A native refresh can retire an active handle independently of the local
    // manual-retype flow, which correctly refuses while a turn is working.
    identities[0] = { ...identity, protectionRevision: 1 };
    await f.service.refresh();
    expect(first.signal.aborted).toBe(true);
    await expect(first.agent.query([])).rejects.toThrow();
    await expect(
      first.agent.publish({
        kind: 9,
        content: "stale",
        tags: [["h", channel]],
      }),
    ).rejects.toThrow();

    if (!restoration) throw new Error("Missing undelivered compensation");
    restoreAllowed.resolve(undefined);
    await expect(restoration).resolves.toBeUndefined();
    f.emit({
      events: [
        event("notes-after", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
      channelId: channel,
    });
    const next = await secondDelivered.promise;
    expect(next.agent.notes?.(channel, root)).toEqual(["older", "newer"]);
    expect(next.agent.notes?.(channel, root)).toEqual([]);
    expect(next.agent.notes?.(channel, elsewhere)).toEqual(["other thread"]);
    await f.ctx.fiber.dispose();
    expect(f.run).toHaveBeenCalledTimes(2);
  } finally {
    restoreAllowed.resolve(undefined);
    await restoration?.catch(() => undefined);
    await f.ctx.fiber.dispose();
  }
});

it("isolates thread notes and restores them to the same conversation", async () => {
  const { service, ctx, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() =>
    expect(ctx.agents.note(bot, channel, "channel")).toBe(true),
  );
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  ctx.agents.note(bot, channel, "first", first);
  ctx.agents.note(bot, channel, "second", second);
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const agent = run.mock.calls[0]?.[0].agent;
  expect(agent?.notes?.(channel, second)).toEqual(["second"]);
  expect(agent?.notes?.(channel, second)).toEqual([]);
  expect(agent?.notes?.(channel, first)).toEqual(["first"]);
  ctx.agents.note(bot, channel, "newer first", first);
  agent?.restoreNotes?.(channel, ["first"], first);
  expect(agent?.notes?.(channel, second)).toEqual([]);
  expect(agent?.notes?.(channel, first)).toEqual(["first", "newer first"]);
  expect(agent?.notes?.(channel)).toEqual(["channel"]);
  // A channel-scoped session consumes notes for any thread in its channel.
  ctx.agents.note(bot, channel, "first again", first);
  ctx.agents.note(bot, channel, "second again", second);
  expect(agent?.notes?.(channel)).toEqual(["first again", "second again"]);
});

it("hands out an agent's handle only to its new type's plugin once a change of type ends", async () => {
  const { service, plugin, ctx, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const relay = ctx.extend({
    pluginOwner: Object.freeze({ id: "other", revision: "one" }),
  });
  relay.agents.register({
    id: "relay",
    title: "Relay",
    defaults: () => ({ config: {} }),
    run: vi.fn(),
  });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const kept = plugin.agents.handle(bot);
  let continueType = () => {};
  const typeGate = new Promise<void>((resolve) => (continueType = resolve));
  const persistType = native.setType.getMockImplementation();
  native.setType.mockImplementationOnce(async (...args) => {
    await typeGate;
    return persistType?.(...args);
  });
  const changing = service.retype(bot, "other/relay");
  await vi.waitFor(() => expect(native.setType).toHaveBeenCalledOnce());
  expect(plugin.agents.handle(bot)).toBeUndefined();
  expect(relay.agents.handle(bot)).toBeUndefined();
  await expect(
    kept?.publish({ kind: 9, content: "mid", tags: [] }),
  ).rejects.toThrow("ask for its handle again");
  continueType();
  await changing;
  await vi.waitFor(() => expect(relay.agents.handle(bot)).toBeDefined());
  expect(plugin.agents.handle(bot)).toBeUndefined();
  await expect(
    kept?.publish({ kind: 9, content: "after", tags: [] }),
  ).rejects.toThrow("ask for its handle again");
  // Changing back hands out a new handle, but never revives the kept one.
  await service.retype(bot, "example/echo");
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  await expect(
    kept?.publish({ kind: 9, content: "revived", tags: [] }),
  ).rejects.toThrow("ask for its handle again");
  expect(await published(native, 9)).toEqual([]);
});

it("keeps running an agent while another community is selected, and gives it only its community's events", async () => {
  const { service, run, emit, second, select } = await setup({
    sessionControls: {
      state: () => "compacting",
      run: async () => {},
    },
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() =>
    expect(service.sessionState(bot, { channelId: channel })).toBe(
      "compacting",
    ),
  );
  select(second.origin);
  expect(service.sessionState(bot, { channelId: channel })).toBe("compacting");
  await expect(
    service.session(bot, { channelId: channel }, "new"),
  ).rejects.toThrow();
  expect(service.find(bot)).toBeUndefined();
  expect(service.snapshot().running.map((agent) => agent.pubkey)).toEqual([
    bot,
  ]);
  expect(service.relay(bot)?.snapshot().origin).toBe(
    "https://relay.example.test",
  );
  second.emit({ events: [event("2", { pubkey: viewer, tags: [["p", bot]] })] });
  const mention = event("1", { pubkey: viewer, tags: [["p", bot]] });
  emit({ events: [mention] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toEqual({
    type: "mention",
    event: mention,
  });
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
});

it("connects an agent's community at start without selecting it", async () => {
  const { service, run, second, communities } = await setup({
    identities: [
      {
        pubkey: bot,
        relay: "wss://other.example.test",
        owner: viewer,
        type: "example/echo",
        name: "Echo",
        deleted: false,
      },
    ],
  });
  expect(communities.open).toHaveBeenCalledWith("https://other.example.test");
  expect(service.find(bot)).toBeUndefined();
  second.emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
});

it("opens no community for an agent list that arrives after it stopped", async () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const client = fakeCommunities(
    fakeRelay(),
    fakeRelay("https://other.example.test"),
  );
  client.select(null);
  const native = fakeNative();
  let list!: (identities: AgentIdentity[]) => void;
  native.list.mockReturnValueOnce(
    new Promise((resolve) => {
      list = resolve;
    }),
  );
  const service = new AgentsService(
    ctx,
    client.communities,
    native,
    memoryStorage(),
  );
  await vi.waitFor(() => expect(list).toBeDefined());
  await ctx.fiber.dispose();
  list([
    {
      pubkey: bot,
      relay: "wss://other.example.test",
      owner: viewer,
      type: "example/echo",
      name: "Echo",
      deleted: false,
    },
  ]);
  await settle();
  expect(client.communities.open).not.toHaveBeenCalled();
  expect(service.snapshot().running).toEqual([]);
});
