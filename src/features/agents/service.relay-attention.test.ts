import { callAttentionTool } from "../../buzz-mcp/attention";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { PublishRejected } from "../relay/outbox";
import { attentionD, revision } from "./attention-relay";
import type { AttentionValue } from "./attention";
import { expect, it, vi } from "vitest";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { message, signed } from "../relay/testing";
import { fileStore, type AgentStore } from "./state";
import { memoryStorage } from "./test-fakes";
import { bot, channel, event, lobby, viewer } from "./service-testing";
import { echo, setup, showAttention } from "./service-setup";
import {
  deploy,
  settle,
  deferred,
  chat,
  author,
  ownerMessage,
  posted,
  heard,
  turns,
  nowSeconds,
  cloud,
  handleOf,
  refusedChannels,
  watchChannelMetadata,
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

it("can save an unreachable watch disabled, but cannot enable it until channel membership is confirmed", async () => {
  const { service, run, emit, session } = await setup();
  watchChannelMetadata(session);
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  await callAttentionTool(attention, "watch_add", {
    id: "disabled",
    interest: "default",
    expected_state: "object-v1:absent",
    type: "event",
    enabled: false,
    channels: [refusedChannels[0]],
    kinds: [9],
    since: "now",
  });
  const before = await attention.show("watch/disabled");
  await expect(
    callAttentionTool(attention, "watch_enable", {
      id: "disabled",
      interest: "default",
      expected_state: before.expected_state,
    }),
  ).rejects.toThrow(/cannot receive events.*channel/i);
  await callAttentionTool(attention, "watch_remove", {
    id: "disabled",
    interest: "default",
    expected_state: before.expected_state,
  });
  expect((await attention.show("watch/disabled")).object).toBeNull();
});

it("fails an agent's attention write that agent storage could not save, and keeps the saved value", async () => {
  let failing = false;
  const storage = fileStore(new Map(), async () => {
    if (failing) throw new Error("disk full");
  });
  const { service, run, emit } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const { attention } = await handleOf(run, emit);
  const shown = await attention.show("interest/default");
  failing = true;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Unsaved." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow("disk full");
  error.mockRestore();
  expect(await attention.show("interest/default")).toEqual(shown);
  expect(service.find(bot)?.attention["interest/default"]?.value).toEqual({
    type: "interest",
    instructions: "Be brief.",
  });
  failing = false;
  const written = await attention.write(
    "interest/default",
    { type: "interest", instructions: "Saved." },
    { expected: shown.expected_state },
  );
  expect(written.object).toMatchObject({ instructions: "Saved." });
});

/** An agent whose attention is on the relay: its record says so, and the
 * community holds its attention channel, with the records `seed` puts there. */
async function relayAttentionSetup(
  options: {
    synced?: boolean;
    enabled?: boolean;
    /** Continues the device record and progress saved there, its attention
     * now on the relay. */
    storage?: AgentStore;
    history?: RelayEvent[];
  } = {},
) {
  const relayKey = generateSecretKey();
  const writerKey = generateSecretKey();
  const home = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
  const heads = new Map<string, RelayEvent>();
  const views = new Set<() => void>();
  let synced = options.synced ?? true;
  let resynced = false;
  const tag = (event: Pick<RelayEvent, "tags">, name: string) =>
    event.tags.find((t) => t[0] === name)?.[1];
  const current = () =>
    [...heads.values()].filter((event) => tag(event, "op") !== "delete");
  /** NIP-AR's prev rule; throws a typed refusal on a stale revision. */
  const accept = (event: RelayEvent) => {
    const d = tag(event, "d") ?? "";
    const head = heads.get(d);
    const stale =
      tag(event, "op") === "create" ? !!head : tag(event, "prev") !== head?.id;
    if (stale) throw new Error("conflict: stale prev");
    heads.set(d, event);
    for (const listener of views) listener();
  };
  const signedBy = (key: Uint8Array) => (template: object) =>
    finalizeEvent(
      { created_at: Math.floor(Date.now() / 1000), ...template } as never,
      key,
    ) as RelayEvent;
  const asAgent = signedBy(writerKey);
  // Its owner's attention channel (NIP-AP), with the agent a member.
  let members = [viewer, bot];
  const followers = new Set<(events: readonly RelayEvent[]) => void>();
  const ownerWrites: RelayEvent[] = [];
  const storage = options.storage ?? (memoryStorage() as AgentStore);
  const saved = await storage.get(`buzz.agent.v1:${bot}`);
  await storage.set(
    `buzz.agent.v1:${bot}`,
    JSON.stringify({
      ...(saved
        ? JSON.parse(saved)
        : { pubkey: bot, attention: {}, config: { reply: "ok" } }),
      attentionStorage: "relay",
      ...(options.enabled && { attentionEnabled: true }),
    }),
  );
  const f = await setup({
    storage,
    ...(options.history && { history: options.history }),
    identities: [
      {
        pubkey: bot,
        relay: "wss://relay.example.test",
        owner: viewer,
        type: "example/echo",
        name: "Echo",
        deleted: false,
      },
    ],
    extend: ({ session, native }) => {
      Object.assign(session, {
        relayAuthor: getPublicKey(relayKey),
        snapshotRead: async ([filter]: readonly ReadFilter[]) => {
          const head = heads.get(filter?.["#d"]?.[0] ?? "");
          return head ? [head] : [];
        },
        configArtifactWriter: {
          kinds: [45010],
          sign: async (template: object) =>
            signedBy(generateSecretKey())(template),
          publish: async (event: RelayEvent) => {
            ownerWrites.push(event);
            try {
              accept(event);
            } catch (error) {
              throw new PublishRejected("conflict", String(error));
            }
          },
        },
        artifactSync: true,
        artifacts: {
          follow(
            _channels: readonly string[],
            listener: (events: readonly RelayEvent[]) => void,
          ) {
            followers.add(listener);
            return () => followers.delete(listener);
          },
          sync: () => {
            const listeners = new Set<() => void>();
            const notify = () => {
              for (const listener of listeners) listener();
            };
            views.add(notify);
            return {
              snapshot: () =>
                resynced
                  ? {
                      status: "stale",
                      events: [],
                      error: "resync: channel access changed",
                    }
                  : synced
                    ? { status: "live", events: current() }
                    : { status: "loading", events: [] },
              subscribe(listener: () => void) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
              dispose: () => views.delete(notify),
            };
          },
        },
      });
      Object.assign(session.channels, {
        findLabeled: vi.fn(async () => [
          {
            id: home,
            name: "Attention",
            channelType: "system",
            visibility: "private",
            creator: viewer,
            labels: ["agent-attention", bot],
            members,
          },
        ]),
      });
      native.publish.mockImplementation(async (_, template) => {
        const event = asAgent(template);
        if (template.kind === 45010)
          try {
            accept(event);
          } catch (error) {
            throw new Error(
              `The community refused the agent event: ${(error as Error).message}`,
            );
          }
        return event;
      });
    },
  });
  /** Puts a record there as another writer would, which the live sync shows. */
  const seed = async (slug: string, value: AttentionValue | null) => {
    const d = await attentionD(home, slug);
    const head = heads.get(d);
    accept(
      asAgent(
        revision({
          channel: home,
          d,
          slug,
          op: value === null ? "delete" : head ? "update" : "create",
          prev: head?.id,
          value: value ?? undefined,
        }),
      ),
    );
  };
  return {
    ...f,
    home,
    heads,
    ownerWrites,
    seed,
    /** Changes the channel's roster, as its live metadata shows. */
    members(next: string[]) {
      members = next;
      for (const follower of [...followers])
        follower([{ kind: 39002, tags: [["d", home]] } as RelayEvent]);
    },
    finds: () =>
      (f.session.channels.findLabeled as ReturnType<typeof vi.fn>).mock.calls
        .length,
    /** Lets the first sync reach EOSE. */
    sync() {
      synced = true;
      for (const listener of views) listener();
    },
    /** The open sync closes with an access-change resync. */
    resync() {
      resynced = true;
      for (const listener of [...views]) listener();
      resynced = false;
    },
    /** The next sync loads again, as a new session's does until EOSE. */
    unsync() {
      synced = false;
    },
    /** Changes a record without the live sync telling anyone. */
    async behind(slug: string, value: AttentionValue | null) {
      const d = await attentionD(home, slug);
      const head = heads.get(d);
      heads.set(
        d,
        asAgent(
          revision({
            channel: home,
            d,
            slug,
            op: value === null ? "delete" : head ? "update" : "create",
            prev: head?.id,
            value: value ?? undefined,
          }),
        ),
      );
    },
    agentWrites: () =>
      f.native.publish.mock.calls
        .map(([, template]) => template)
        .filter((template) => template.kind === 45010),
  };
}

it("keeps a relay agent's source completion when the relay refuses its removal", async () => {
  const root = "e".repeat(64);
  const f = await relayAttentionSetup({ enabled: true });
  f.native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
  await f.seed("interest/pr", { type: "interest", instructions: "Report" });
  await f.seed("watch/pr", {
    type: "source",
    provider: "example/command",
    enabled: true,
    interest_id: "pr",
    channel,
    root,
    config: { command: ["check"] },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined(),
  );
  // The agent may not write there now, as a guest or in an archived channel.
  const publish = f.native.publish.getMockImplementation();
  f.native.publish.mockImplementation(async (member, template) => {
    if (template.kind === 45010)
      throw new Error(
        "The community refused the agent event: restricted: guest",
      );
    return publish?.(member, template) as never;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let runs = 0;
  f.plugin.agents.addAttentionSource({
    id: "command",
    run: async () => {
      runs++;
    },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.sourceRuns?.["watch/pr"]).toBeDefined(),
  );
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      "Attention source completion was not saved",
      expect.anything(),
    ),
  );
  warn.mockRestore();
  // Still on the relay, and completed here: the producer does not run again.
  expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined();
  await settle();
  expect(runs).toBe(1);
});

it("runs nothing from a relay agent removed from its attention channel", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.members([viewer]);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "This agent is not a member of its attention channel",
    ),
  );
  // Nothing runs, and nothing waits for a set either.
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  expect(f.service.find(bot)?.attentionPending).toBeUndefined();
});

it("waits for a new set after a relay resync, then runs again", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.unsync();
  f.resync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionPending).toBe(true),
  );
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  // Find runs again after the first resync wait: half a second to a second.
  await vi.waitFor(
    () => expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    { timeout: 3_000 },
  );
  expect(f.finds()).toBe(2);
});

it("runs no watch of a relay agent before its first complete set, then mirrors the relay", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() => expect(f.finds()).toBe(1));
  await f.seed("interest/default", {
    type: "interest",
    instructions: "From the relay.",
  });
  await settle();
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  expect(f.service.find(bot)?.attention["interest/default"]?.value).toEqual({
    type: "interest",
    instructions: "From the relay.",
  });
  // A live change from another writer applies; a removal removes it.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  await f.seed("interest/default", null);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeUndefined(),
  );
});

it("catches a relay agent's watch up from its saved checkpoint once its first set is read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    vi.setSystemTime((start + 20) * 1000);
    first.recover();
    await settle();
    first.connect(false);
    // Moved to its community while closed; the relay has the same set.
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history, posted("while closed", start + 30)],
    });
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // What it hears live meanwhile waits too.
    f.emit({ events: [event("live", { created_at: start + 61 })] });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await settle();
    expect(heard(f.run)).toEqual(["while closed", "hello live"]);
    expect(f.service.find(bot)?.attentionPending).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent an event heard while its set was read that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    const widened = message(author, channel, "widened", start + 59);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent a live event after its connect that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // After the connect: catch-up reads a live channel only up to it.
    const widened = message(author, channel, "widened", start + 61);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    // What no watch could take does not wait with it, so does not push it
    // out.
    f.emit({
      events: Array.from({ length: 300 }, (_, index) =>
        signed(author, {
          kind: 1,
          content: `note ${index}`,
          created_at: start + 62,
          tags: [["h", channel]],
        }),
      ),
      channelId: channel,
    });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("catches up a relay agent's lost mentions while its watches wait for its set", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const start = nowSeconds();
    const f = await relayAttentionSetup({ synced: false });
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // The live subscription lost it; the set is still not read.
    f.history.push(
      ownerMessage(lobby, "lost mention", start + 20, [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["lost mention"]));
    expect(turns(f.run)).toEqual(["mention"]);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a failed watch read's backoff while a relay agent's set is read again", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const f = await relayAttentionSetup();
    f.unrouted.add(lobby);
    await f.seed("interest/default", {
      type: "interest",
      instructions: "Be brief.",
    });
    await f.seed("watch/chat", { ...chat["watch/chat"], channels: [lobby] });
    await vi.advanceTimersByTimeAsync(1_000);
    // The set is read before time moves, so the watch's poll is due.
    await vi.waitFor(() => {
      const agent = f.service.find(bot);
      expect(agent?.attentionPending).toBeUndefined();
      expect(agent?.attention["watch/chat"]).toBeDefined();
    });
    const read = vi.mocked(f.session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    const failures: number[] = [];
    read.mockImplementation(async (filters, options) => {
      if (
        filters[0]?.["#h"]?.includes(lobby) &&
        filters[0]?.kinds?.includes(9)
      ) {
        failures.push(Date.now());
        throw new Error("down");
      }
      return original(filters, options);
    });
    await vi.advanceTimersByTimeAsync(35_000);
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    const failure = f.service.snapshot().watchReadFailures?.[0];
    expect(failure).toMatchObject({ consecutiveFailures: 1 });
    // A new session reads the set again before its watches run.
    f.unsync();
    f.connect(false);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    f.sync();
    // Reading the set also waits on real work, such as hashing.
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionPending).toBeUndefined(),
    );
    expect(f.service.snapshot().watchReadFailures).toEqual([failure]);
    const deadline = failure?.retryAt as number;
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(failures).toHaveLength(1);
    // The retry runs on the service's next tick (TIMER_TICK_MS, 5 s).
    await vi.advanceTimersByTimeAsync(5_001);
    await vi.waitFor(() => expect(failures).toHaveLength(2));
    expect(f.service.snapshot().watchReadFailures).toMatchObject([
      { consecutiveFailures: 2 },
    ]);
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it("saves a relay agent's attention tool write on the relay first, as the agent, with prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  const head = f.heads.get(
    await attentionD(f.home, "interest/default"),
  ) as RelayEvent;
  const written = await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: shown.expected_state },
  );
  expect(written.object).toMatchObject({ instructions: "Be briefer." });
  const [sent] = f.agentWrites();
  expect(sent?.tags).toEqual(
    expect.arrayContaining([
      ["op", "update"],
      ["prev", head.id],
      ["h", f.home],
    ]),
  );
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Be briefer." });
  // A write that would publish nothing publishes nothing.
  const again = await attention.show("interest/default");
  await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: again.expected_state },
  );
  expect(f.agentWrites()).toHaveLength(1);
});

it("fails a relay agent's write with conflict when the relay changed, from the fresh read or prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  // Another writer changed it, unseen live: the writer's own read finds it.
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
  // A change between the read and the revision: the relay refuses prev.
  const fresh = await attention.show("interest/default");
  f.native.publish.mockImplementationOnce(async () => {
    throw new Error(
      "The community refused the agent event: conflict: stale prev",
    );
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: fresh.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
});

it("checks a relay agent's write against its fresh read, not the mirror", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  // Another device added an Interest the live sync has not shown yet.
  await f.behind("interest/later", {
    type: "interest",
    instructions: "Later.",
  });
  expect(f.service.find(bot)?.attention["interest/later"]).toBeUndefined();
  await attention.write(
    "watch/later",
    { ...chat["watch/chat"], interest_id: "later" },
    { expected: "object-v1:absent" },
  );
  expect(f.agentWrites()).toHaveLength(1);
  expect(f.service.find(bot)?.attention["watch/later"]).toBeDefined();
});

it("checks a relay agent's no-op write against a fresh read", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  // The old mirror would show no change and pass the old token.
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Be brief." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
});

it("signs an owner's Attention edit of a relay agent as the owner, one revision per object", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  await f.service.save(bot, {
    attention: {
      "interest/other": { type: "interest", instructions: "Also." },
    },
  });
  expect(
    f.ownerWrites.map((event) => event.tags.find((t) => t[0] === "op")?.[1]),
  ).toEqual(["create"]);
  expect(f.agentWrites()).toHaveLength(0);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeDefined();
  const timer = {
    type: "timer" as const,
    interest_id: "other",
    prompt: "tick",
    enabled: true,
    interval_secs: 3600,
    armed_at: Math.floor(Date.now() / 1000),
    max_occurrences: 3,
    expires_at: null,
  };
  await f.service.save(bot, { attention: { "watch/t": timer } });
  // Removing an Interest with its watch: the watch goes first.
  await f.service.save(bot, {
    attention: { "interest/other": null, "watch/t": null },
  });
  const sent = f.ownerWrites.map((event) => [
    event.tags.find((t) => t[0] === "op")?.[1],
    event.tags.find((t) => t[0] === "title")?.[1],
  ]);
  expect(sent.slice(2)).toEqual([
    ["delete", undefined],
    ["delete", undefined],
  ]);
  const deleted = await Promise.all(
    ["watch/t", "interest/other"].map((slug) => attentionD(f.home, slug)),
  );
  expect(
    f.ownerWrites
      .slice(2)
      .map((event) => event.tags.find((t) => t[0] === "d")?.[1]),
  ).toEqual(deleted);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
  expect(f.service.find(bot)?.attention["watch/t"]).toBeUndefined();
  // A live set made before those writes does not bring them back.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
});

it("removes a relay agent's spent timer as the agent, with prev, after its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const seeded = f.heads.get(await attentionD(f.home, "watch/once"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  const removal = f.agentWrites().at(-1);
  expect(removal?.tags).toEqual(
    expect.arrayContaining([
      ["op", "delete"],
      ["prev", seeded?.id as string],
    ]),
  );
});

it("removes a spent timer this device created after its last task, before the live view shows it", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: {
        "watch/once": {
          type: "timer",
          interest_id: "default",
          prompt: "tick",
          enabled: true,
          interval_secs: 30,
          armed_at: 1_000_000,
          max_occurrences: 1,
          expires_at: null,
        },
      },
    });
    const created = f.heads.get(await attentionD(f.home, "watch/once"));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    // Its task ran from the head this device wrote, so it removes that one.
    await vi.waitFor(() =>
      expect(f.agentWrites().at(-1)?.tags).toEqual(
        expect.arrayContaining([
          ["op", "delete"],
          ["prev", created?.id as string],
        ]),
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a relay agent's timer that its owner saved again during its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  const timer = {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  } as const;
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", timer);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "watch/once");
  // The same value as a new revision, the owner's new registration, which
  // the live view has not shown (as across a reconnect) when the task runs.
  await f.behind("watch/once", timer);
  const added = f.heads.get(d);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(1_000);
  // Barrier: the removal's fresh Find ran, and its change has settled.
  await vi.waitFor(() => expect(f.finds()).toBe(2));
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionEnabled).toBe(true);
    expect(
      (f.service as unknown as { changing: Map<string, number> }).changing.has(
        bot,
      ),
    ).toBe(false);
  });
  // The finished task removes nothing it did not run from.
  expect(f.heads.get(d)?.id).toBe(added?.id);
  expect(
    f
      .agentWrites()
      .some((template) =>
        template.tags?.some(
          ([key, value]) => key === "op" && value === "delete",
        ),
      ),
  ).toBe(false);
  expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
});

it("keeps an unreadable Interest while a skipped watch still names it", async () => {
  const f = await relayAttentionSetup();
  const interest = `interest/${(chat["watch/chat"] as { interest_id: string }).interest_id}`;
  // Unreadable, so its watch is skipped too and runs nothing.
  await f.seed(interest, { type: "interest" } as unknown as AttentionValue);
  await f.seed("watch/chat", chat["watch/chat"] as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["watch/chat"]).toBeDefined(),
  );
  // Removing the Interest alone would let the watch run without it.
  await expect(
    f.service.save(bot, { attention: { [interest]: null } }),
  ).rejects.toThrow("Remove or move the watches and timers");
  expect(f.service.find(bot)?.skipped[interest]).toBeDefined();
});

it("refuses an owner write over a record it skipped", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "interest/broken");
  const unread = f.heads.get(d);
  // It can't check what it would replace: only a removal may.
  await expect(
    f.service.save(bot, {
      attention: {
        "interest/broken": { type: "interest", instructions: "Mine." },
      },
    }),
  ).rejects.toThrow(/cannot read/);
  expect(f.heads.get(d)?.id).toBe(unread?.id);
  expect(f.ownerWrites).toHaveLength(0);
});

it("refuses Remove unreadable once another writer repaired the record", async () => {
  const f = await relayAttentionSetup();
  // An unreadable record: an Interest with no instructions.
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member repairs it before this device's live view shows that.
  await f.behind("interest/broken", {
    type: "interest",
    instructions: "Fixed.",
  });
  const d = await attentionD(f.home, "interest/broken");
  const repaired = f.heads.get(d);
  // The owner confirmed removing the unreadable record it was shown.
  await expect(
    f.service.save(bot, { attention: { "interest/broken": null } }),
  ).rejects.toThrow();
  expect(f.heads.get(d)?.id).toBe(repaired?.id);
});

it("refuses Remove unreadable when the record was repaired while the removal waited", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // An earlier owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  let release = () => {};
  writer.publish = async (event: RelayEvent) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  await settle();
  // The owner confirms removing the unreadable record it was shown; then
  // another member repairs it, and the live view shows that, while the
  // removal waits its turn.
  const removing = f.service.save(bot, {
    attention: { "interest/broken": null },
  });
  removing.catch(() => {});
  await f.seed("interest/broken", {
    type: "interest",
    instructions: "Fixed.",
  });
  const d = await attentionD(f.home, "interest/broken");
  const repaired = f.heads.get(d);
  writer.publish = publish;
  release();
  await saving;
  await expect(removing).rejects.toThrow("changed in its community");
  expect(f.heads.get(d)?.id).toBe(repaired?.id);
});

it("saves an owner write after an unreadable record it did not touch was deleted elsewhere", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member deletes it before this device's live view shows that.
  await f.behind("interest/broken", null);
  await f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  const d = await attentionD(f.home, "interest/other");
  expect(f.heads.get(d)).toBeDefined();
  expect(f.service.find(bot)?.skipped["interest/broken"]).toBeUndefined();
});

it("runs nothing from a relay set dropped while it waited to be applied", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  // An owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  const held = deferred<void>();
  const release = deferred<void>();
  writer.publish = async (event: RelayEvent) => {
    held.resolve();
    await release.promise;
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "watch/chat": chat["watch/chat"] },
  });
  // Its digests settle off the event loop, so wait for the write itself
  // rather than a tick.
  await held.promise;
  // A new set waits behind it, then access may have changed.
  await f.seed("interest/other", { type: "interest", instructions: "Hey." });
  f.resync();
  await settle();
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  release.resolve();
  await saving;
  await settle();
  // The set it dropped stays dropped until Find and a new set verify one.
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
});

it("drops a watch this device created once the relay deleted it, with the channel idle", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: { "watch/chat": chat["watch/chat"] },
    });
    // Another writer deletes it before this device's live view shows it.
    const d = await attentionD(f.home, "watch/chat");
    const created = f.heads.get(d) as RelayEvent;
    f.heads.set(
      d,
      finalizeEvent(
        {
          created_at: nowSeconds(),
          ...revision({
            channel: f.home,
            d,
            slug: "watch/chat",
            op: "delete",
            prev: created.id,
          }),
        } as never,
        generateSecretKey(),
      ) as RelayEvent,
    );
    // NIP-AR sync rule 3: in scope neither before nor after, so the relay
    // sends this device nothing for it.
    await vi.advanceTimersByTimeAsync(0);
    // Past the minute this device's write is kept for, with no other change.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.service.find(bot)?.attention["watch/chat"]).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("shows why a relay agent's attention is not current", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "Reading this agent's attention from its community",
    ),
  );
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
});

it("stops watches and timers while attention is off, keeps every object, and resumes them", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, emit, watching, ctx } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await watching?.dispose();
  await service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "default",
        prompt: "check in",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: null,
        expires_at: null,
      },
    },
  });
  const before = service.find(bot);
  expect(before?.attentionEnabled).toBe(false);
  emit({ events: [deploy("w")] });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(run).not.toHaveBeenCalled();
  // Mentions still reach it.
  emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
    "mention",
  ]);
  expect(run.mock.calls[0]?.[0].agent.attention.enabled()).toBe(false);
  await showAttention(ctx, "two");
  expect(service.find(bot)?.attention).toEqual(before?.attention);
  emit({ events: [deploy("w2")] });
  await vi.advanceTimersByTimeAsync(5_000);
  // The overdue timer starts at the next tick once Attention is shown.
  expect(run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
    "mention",
    "watch",
    "timer",
  ]);
});

it("wakes nothing from the time no plugin showed its attention, across a restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    vi.setSystemTime((start + 5) * 1000);
    await first.watching?.dispose();
    await settle();
    first.connect(false);
    // The app starts again with the plugin still off, then it is turned on.
    vi.setSystemTime((start + 20) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("while hidden", start + 10)],
      attention: false,
    });
    await settle();
    await showAttention(second.ctx, "two");
    vi.setSystemTime((start + 60) * 1000);
    second.history.push(posted("after", start + 30));
    second.recover();
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(second.run)).toEqual(["after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes nothing from the time no plugin showed its attention when it is shown during startup", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    vi.setSystemTime((start + 5) * 1000);
    await first.watching?.dispose();
    await settle();
    first.connect(false);
    // The app starts again with the plugin off, and it is turned on while
    // another plugin is still starting.
    vi.setSystemTime((start + 20) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("while hidden", start + 10)],
      attention: false,
      starting: true,
    });
    second.emit({ events: [posted("live while hidden", start + 20)] });
    await settle();
    await showAttention(second.ctx, "two");
    vi.setSystemTime((start + 60) * 1000);
    second.history.push(posted("after", start + 30));
    second.recover();
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(second.run)).toEqual(["after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes no watch, whatever kinds it watches, for an event heard while Attention was off", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    // A watch on several kinds has a catch-up stream too, so a record that
    // Attention was hidden.
    const attention = {
      ...chat,
      "watch/any": { ...chat["watch/chat"], kinds: [9, 7] },
    };
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, { attentionEnabled: true, attention });
    await settle();
    await first.watching?.dispose();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 20) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: first.history,
      attention: false,
      starting: true,
    });
    second.emit({ events: [posted("live while hidden", start + 20)] });
    await settle();
    await showAttention(second.ctx, "two");
    vi.setSystemTime((start + 30) * 1000);
    second.emit({ events: [posted("after", start + 30)] });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(2));
    await settle();
    expect(heard(second.run)).toEqual(["after", "after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes nothing from the time Attention was hidden after it was shown during startup", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    // Attention is shown while another plugin is still starting, then hidden
    // and shown again before its socket recovers.
    const { service, watching, ctx, history, recover, run } = await setup({
      identities: [echo],
      starting: true,
    });
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    vi.setSystemTime((start + 5) * 1000);
    await watching?.dispose();
    await settle();
    history.push(posted("while hidden", start + 10));
    vi.setSystemTime((start + 20) * 1000);
    await showAttention(ctx, "two");
    vi.setSystemTime((start + 60) * 1000);
    history.push(posted("after", start + 30));
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(run)).toEqual(["after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes a watch for an event heard during startup before Attention is shown", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, emit, ctx } = await setup({
    attention: false,
    starting: true,
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  emit({ events: [deploy("w")] });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).not.toHaveBeenCalled();
  await showAttention(ctx, "two");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
    "watch",
  ]);
});

it("hears an event held during startup after what it missed while closed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    first.connect(false);
    // The app starts again, and a live message arrives before Attention is
    // shown while another plugin is still starting.
    vi.setSystemTime((start + 20) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("missed", start + 10)],
      attention: false,
      starting: true,
    });
    second.emit({ events: [posted("live", start + 20)] });
    await settle();
    await showAttention(second.ctx, "two");
    await vi.waitFor(() => expect(heard(second.run)).toHaveLength(2));
    expect(heard(second.run)).toEqual(["missed", "live"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes nothing for an event heard during startup when it ends without Attention shown", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, emit, ctx, settleStartup } = await setup({
    attention: false,
    starting: true,
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  emit({ events: [deploy("w")] });
  settleStartup();
  await vi.advanceTimersByTimeAsync(5_000);
  await showAttention(ctx, "two");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).not.toHaveBeenCalled();
});

/** What each presence call said, as `status:agents`. */
const said = (presence: { mock: { calls: unknown[][] } }) =>
  presence.mock.calls.map(
    ([status, agents]) => `${status}:${(agents as string[]).join(",")}`,
  );

it("says the agents it runs are online, again every minute and on a new session, and offline once removed", async () => {
  vi.useFakeTimers();
  const { service, presence, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(said(presence)).toEqual([`online:${bot}`]);
  await vi.advanceTimersByTimeAsync(50_000);
  expect(said(presence)).toEqual([`online:${bot}`]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(said(presence)).toEqual([`online:${bot}`, `online:${bot}`]);
  connect(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(said(presence)).toHaveLength(3);
  await service.remove(bot);
  await vi.advanceTimersByTimeAsync(0);
  expect(said(presence).at(-1)).toBe(`offline:${bot}`);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(said(presence)).toHaveLength(4);
});

it("leaves an agent another copy of the app holds to that copy, and does not say it went offline", async () => {
  vi.useFakeTimers();
  const { service, presence, native } = await setup();
  native.claim.mockResolvedValue(false);
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(said(presence)).toEqual([]);
  native.claim.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(said(presence)).toEqual([`online:${bot}`]);
  native.claim.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(said(presence)).toEqual([`online:${bot}`]);
});

it("tells each community which agent types run remotely, so their agents show online", async () => {
  vi.useFakeTimers();
  const { service, plugin, session } = await setup();
  plugin.agents.register(cloud().type);
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.advanceTimersByTimeAsync(10_000);
  const told = vi.mocked(session.presence.remoteRuntimes)?.mock.calls ?? [];
  expect(told.length).toBeGreaterThan(0);
  expect([...(told.at(-1)?.[0] ?? [])]).toEqual(["example/cloud"]);
});

it("tries a refused presence again after half a minute, not every tick", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { service, presence } = await setup();
  presence.mockRejectedValueOnce(new Error("rate-limited"));
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(presence).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(presence).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(presence).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

it("stops trying presence on a session that cannot send it", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { service, presence, connect } = await setup();
  presence.mockResolvedValue(false);
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.advanceTimersByTimeAsync(180_000);
  expect(presence).toHaveBeenCalledTimes(1);
  // Count only presence warnings: an earlier test's service still runs.
  const warned = () =>
    warn.mock.calls.filter(([text]) =>
      String(text).startsWith("Agent presence cannot be sent"),
    ).length;
  expect(warned()).toBe(1);
  presence.mockResolvedValue(true);
  connect(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(presence).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});
