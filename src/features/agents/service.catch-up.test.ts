import { followUpQueue } from "../messages/follow-up-queue";
import { takeNotesForActualTurn } from "./mention-context";
import type { LocalWork } from "./local-activity";
import { assert, describe, expect, it, vi } from "vitest";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { type Key, keypair, message, signed, unsigned } from "../relay/testing";
import type { Agent, Agents, Delivery, Trigger } from "./service";
import {
  CATCH_UP_PREFIX,
  readCheckpoints,
  streamKey,
  writeCheckpoints,
} from "./catch-up";
import { CHANNEL_KINDS } from "../relay/live";
import { fileStore, type AgentStore } from "./state";
import {
  INTERRUPTED_PREFIX,
  readInterrupted,
  writeInterrupted,
} from "./interrupted";
import { memoryStorage } from "./test-fakes";
import {
  bot,
  channel,
  event,
  lobby,
  other,
  sibling,
  viewer,
} from "./service-testing";
import { echo, setup } from "./service-setup";
import {
  runnerGate,
  settle,
  published,
  everything,
  chat,
  author,
  forgedAuth,
  ownerMessage,
  posted,
  heard,
  turns,
  catchUpReads,
  nowSeconds,
  watchCheckpoints,
} from "./service.test-helpers";
import { proven } from "./service.test-mocks";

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

/** A message in `channel` as the relay's verified records, for traffic of
 * hundreds: a real id but no signature, since signing and verifying that many
 * would take most of a test's time. */
const relayed = (content: string, created_at: number, key: Key = author) => {
  const event = unsigned(key, {
    kind: 9,
    content,
    created_at,
    tags: [["h", channel]],
  });
  proven.add(event);
  return event;
};

describe("a turn closing or reloading the app stopped", () => {
  const working = () => new Promise<void>(() => {});
  const mention = () =>
    ownerMessage(channel, "Echo, go on", nowSeconds(), [["p", bot]]);
  const resumedOf = (run: {
    mock: { calls: readonly (readonly unknown[])[] };
  }) =>
    run.mock.calls.map(([input]) => {
      const { trigger } = input as { trigger: Trigger };
      return trigger.type === "mention"
        ? `${trigger.event.content}${trigger.resumed ? " (resumed)" : ""}`
        : trigger.type;
    });
  /** The storage the next app start finds: the last one's as it went, which
   * its later writes do not reach. */
  const reopen = (from: AgentStore) => {
    const next = memoryStorage();
    for (const key of from.keys()) next.setItem(key, from.get(key) ?? "");
    return next;
  };
  const placementFor = (asked: RelayEvent) => {
    const source = { channelId: channel, root: asked.id };
    return { source, conversation: source };
  };
  /** An app that stopped while Echo worked on `asked`, as it left storage. */
  const stopped = async (asked: RelayEvent, beforeRouting = false) => {
    const first = await setup({ identities: [echo], resumes: true });
    first.run.mockImplementationOnce(
      async ({ routeConversation, workingUntil }) => {
        if (!beforeRouting) await routeConversation?.(placementFor(asked));
        workingUntil(working());
      },
    );
    first.emit({ events: [asked], channelId: channel });
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await settle();
    if (!beforeRouting)
      expect(readInterrupted(first.storage)).toEqual({
        [bot]: { [asked.id]: channel },
      });
    first.connect(false);
    return reopen(first.storage);
  };
  const names = (agents: readonly Agent[]) => agents.map((a) => a.name);

  it("waits for the owner, is given again once resumed, and is forgotten when it settles", async () => {
    const asked = mention();
    let finish = () => {};
    const second = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
      answer: ({ workingUntil }) =>
        workingUntil(new Promise<void>((resolve) => (finish = resolve))),
    });
    await settle();
    expect(names(second.service.snapshot().interrupted)).toEqual(["Echo"]);
    expect(second.run).not.toHaveBeenCalled();

    second.service.resumeInterrupted();
    expect(second.service.snapshot().interrupted).toEqual([]);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(resumedOf(second.run)).toEqual(["Echo, go on (resumed)"]);
    expect(second.run.mock.calls[0]?.[0]).toMatchObject({ channelId: channel });
    // Saved while it works, so stopping again first loses it to neither.
    const again = await setup({
      storage: reopen(second.storage),
      identities: [echo],
      resumes: true,
    });
    await settle();
    expect(names(again.service.snapshot().interrupted)).toEqual(["Echo"]);
    finish();
    await vi.waitFor(() => expect(readInterrupted(second.storage)).toEqual({}));
    second.connect(false);

    const third = await setup({
      storage: reopen(second.storage),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    expect(third.service.snapshot().interrupted).toEqual([]);
    third.service.resumeInterrupted();
    await settle();
    expect(third.run).not.toHaveBeenCalled();
  });

  it("resumes a placed mention in the place, and with the notes, its first turn was given", async () => {
    const first = await setup({ identities: [echo], resumes: true });
    await first.ctx
      .extend({ pluginOwner: { id: "where", revision: "one" } })
      .plugin((plugin) => {
        plugin.agents.registerMentionPlacement?.({
          id: "where",
          place: async () => ({ topLevel: true, note: "Answer up top." }),
        });
        plugin.agents.registerMentionContext?.({
          id: "opening",
          note: () => "Opening context.",
        });
      })
      .await();
    first.run.mockImplementationOnce(({ workingUntil }) =>
      workingUntil(working()),
    );
    const asked = { ...mention(), pubkey: viewer };
    proven.add(asked);
    first.emit({ events: [asked], channelId: channel });
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(readInterrupted(first.storage)[bot]?.[asked.id]).toMatchObject({
        mention: { placement: { topLevel: true }, notes: ["Answer up top."] },
      }),
    );
    // It shows typing where it answers: the top level.
    await vi.waitFor(async () =>
      expect(
        (await published(first.native, 20002)).map(({ tags }) => tags),
      ).toEqual([[["h", channel]]]),
    );
    first.connect(false);
    // No placer this time: the saved answer is the turn's.
    const second = await setup({
      storage: reopen(first.storage),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    second.plugin.agents.registerMentionContext?.({
      id: "opening",
      note: () => "Opening context.",
    });
    await settle();
    // Its activity is where it was placed from the start, even while queued.
    const shown: unknown[] = [];
    second.activity.reader.subscribeWork(() => {
      const row = second.activity.reader
        .work()
        .find((work) => work.messageId === asked.id);
      if (row && !shown.length) shown.push(row);
    });
    second.service.resumeInterrupted();
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(shown[0]).toMatchObject({ threadRootId: asked.id });
    expect(shown[0]).not.toHaveProperty("thread");
    const delivery = second.run.mock.calls[0]?.[0];
    expect(resumedOf(second.run)).toEqual(["Echo, go on (resumed)"]);
    expect(delivery?.place).toEqual({ channel, topLevel: true });
    expect(delivery?.agent.notes?.(channel)).toEqual(["Answer up top."]);
  });

  it("keeps a root mention's startup context out of other requests in the same channel session", async () => {
    const app = await setup({ identities: [echo], invocationRouting: true });
    const asOwner = (event: RelayEvent) => {
      const owned = { ...event, pubkey: viewer };
      proven.add(owned);
      return owned;
    };
    const first = asOwner(mention());
    const next = asOwner(
      event("2".repeat(64), {
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    );
    const reply = asOwner(
      event("3".repeat(64), {
        tags: [
          ["h", channel],
          ["p", bot],
          ["e", first.id, "", "reply"],
          ["buzz:invocation-intent", "1", bot],
        ],
      }),
    );
    const routed = {
      root: first.id,
      parent: reply.id,
      turnContext: "Reply context.",
    };
    let acceptedRoute: Awaited<
      ReturnType<NonNullable<Delivery["routeConversation"]>>
    >;
    app.run.mockImplementation(async ({ trigger, routeConversation }) => {
      if (trigger.type === "mention" && trigger.event.id === reply.id) {
        acceptedRoute = await routeConversation?.({
          source: { channelId: channel, root: first.id },
          conversation: { channelId: channel },
        });
      }
    });
    await app.ctx
      .extend({ pluginOwner: { id: "examples", revision: "one" } })
      .plugin((plugin) => {
        plugin.agents.registerMentionContext?.({
          id: "source",
          note: ({ agent, channel: source, event: request }) =>
            agent === bot && source === channel && request.id === first.id
              ? "First request context."
              : request.id === reply.id
                ? "Root context must not reach this reply."
                : undefined,
        });
        plugin.agents.registerSessionRouter({
          id: "routing",
          ready: async () => {},
          matches: () => true,
          invocationIntent: () => true,
          route: async ({ event }) =>
            event?.id === reply.id ? routed : undefined,
          prepare: async () => undefined,
        });
      })
      .await();

    app.emit({ events: [first, next, reply], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(3));
    const deliveries = app.run.mock.calls.flatMap(([delivery]) =>
      delivery.trigger.type === "mention"
        ? [[delivery.trigger.event.id, delivery] as const]
        : [],
    );
    const turns = new Map(deliveries);
    // The second root uses the same note address before the first root reads it.
    expect(turns.get(next.id)?.agent.notes?.(channel)).toEqual([]);
    expect(turns.get(first.id)?.agent.notes?.(channel)).toEqual([
      "First request context.",
    ]);
    expect(turns.get(reply.id)?.agent.notes?.(channel)).toEqual([]);
    await vi.waitFor(() => expect(acceptedRoute).toEqual(routed));
    await settle();
    expect(app.run).toHaveBeenCalledTimes(3);
  });

  it("bounds the startup note and still delivers it when another source fails", async () => {
    const app = await setup({ identities: [echo] });
    const asked = { ...mention(), pubkey: viewer };
    proven.add(asked);
    await app.ctx
      .extend({ pluginOwner: { id: "examples", revision: "one" } })
      .plugin((plugin) => {
        const agents = plugin.agents;
        agents.registerMentionContext?.({
          id: "tail",
          note: () => " ".repeat(2000) + "x".repeat(2000),
        });
        agents.registerMentionContext?.({
          id: "error",
          note: () => {
            throw new Error("Example source failed");
          },
        });
        agents.registerMentionContext?.({
          id: "beginning",
          note: () => "Opening.",
        });
      })
      .await();

    app.emit({ events: [asked], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    const prefix = "Opening.\n\n";
    expect(app.run.mock.calls[0]?.[0].agent.notes?.(channel)).toEqual([
      prefix + "x".repeat(2000 - prefix.length),
    ]);
  });

  it("hands the owner's top-level mention the place and note a plugin chose, and never asks about a thread reply or someone else's mention", async () => {
    const app = await setup({ identities: [echo] });
    const place = vi.fn(async () => ({
      topLevel: true as const,
      note: "It asks for #release-notes.",
    }));
    await app.ctx
      .extend({ pluginOwner: { id: "where", revision: "one" } })
      .plugin((plugin) => {
        plugin.agents.registerMentionPlacement?.({ id: "where", place });
      })
      .await();
    // The owner's mention: only those are placed.
    const asked = { ...mention(), pubkey: viewer };
    app.emit({ events: [asked], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    const delivery = app.run.mock.calls[0]?.[0];
    if (!delivery) throw new Error("Expected a delivery");
    expect(place).toHaveBeenCalledWith(
      expect.objectContaining({ channel, event: asked }),
      expect.any(AbortSignal),
    );
    expect(delivery.placement).toEqual({ topLevel: true });
    // The host decides where the turn lives; harnesses only read it.
    expect(delivery.place).toEqual({ channel, topLevel: true });
    // The owner's own activity moves there too, off the thread it began in.
    const work = app.activity.reader
      .work()
      .find((row) => row.messageId === asked.id);
    expect(work).toMatchObject({ threadRootId: asked.id });
    expect(work).not.toHaveProperty("thread");
    // A top-level turn takes the channel's notes.
    expect(delivery.agent.notes?.(channel)).toEqual([
      "It asks for #release-notes.",
    ]);
    const reply = ownerMessage(channel, "Echo, and this", nowSeconds(), [
      ["e", asked.id, "", "reply"],
      ["p", bot],
    ]);
    app.emit({ events: [reply], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(2));
    expect(place).toHaveBeenCalledOnce();
    expect(app.run.mock.calls[1]?.[0].placement).toBeUndefined();
    expect(app.run.mock.calls[1]?.[0].place).toEqual({
      channel,
      root: asked.id,
    });
    // Someone else's mention keeps its native place too.
    const theirs = eventDto(
      message(author, channel, "Echo, from me", nowSeconds() + 1, [
        ["p", bot],
        forgedAuth,
      ]),
    );
    app.emit({ events: [theirs], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(3));
    expect(place).toHaveBeenCalledOnce();
    expect(app.run.mock.calls[2]?.[0].place).toEqual({
      channel,
      root: theirs.id,
    });
  });

  it("delivers the owner's own message to an agent as a mention a plugin asked for, once, and placed like any other", async () => {
    const app = await setup({ identities: [echo] });
    // The plugin names a reply in an earlier thread; the turn goes to that
    // thread's root, once the agent reads it in this channel.
    let answer: { root: string } = { root: "f".repeat(64) };
    const place = vi.fn(async () => answer);
    let startupRoot: string | undefined;
    let deliver!: NonNullable<Agents["deliverMention"]>;
    await app.ctx
      .extend({ pluginOwner: { id: "router", revision: "one" } })
      .plugin((plugin) => {
        plugin.agents.registerMentionPlacement?.({ id: "where", place });
        plugin.agents.registerMentionContext?.({
          id: "opening",
          note: ({ event }) =>
            event.id === startupRoot ? "Context for a new root." : undefined,
        });
        const bound = plugin.agents.deliverMention;
        if (!bound) throw new Error("Expected deliverMention");
        deliver = bound.bind(plugin.agents);
      })
      .await();
    const owned = (content: string, tags: string[][] = []) => {
      const event = {
        ...eventDto(message(author, channel, content, nowSeconds(), tags)),
        pubkey: viewer,
      };
      proven.add(event);
      return event;
    };
    const earlier = owned("Did the deploy finish?");
    const followUp = owned("And the build?", [["e", earlier.id, "", "reply"]]);
    const elsewhere = {
      ...followUp,
      id: "f".repeat(64),
      tags: [["h", "private"]],
    };
    app.native.query.mockImplementation(async (_member, filters) =>
      [earlier, followUp, elsewhere].filter((event) =>
        (filters as { ids?: string[] }[])[0]?.ids?.includes(event.id),
      ),
    );
    // Its lane full: refused, and still deliverable once it has room.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    app.run.mockImplementationOnce(({ workingUntil }) => workingUntil(held));
    const busy = owned("Busy");
    await expect(deliver(bot, busy)).resolves.toEqual({ status: "delivered" });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    // A root in another channel keeps the native place.
    expect(app.run.mock.calls[0]?.[0].place).toEqual({
      channel,
      root: busy.id,
    });
    const queued: RelayEvent[] = [];
    let refused: RelayEvent | undefined;
    for (let i = 0; i < 40 && !refused; i++) {
      const next = owned(`Queued ${i}`);
      const result = await deliver(bot, next);
      if (result.status === "delivered") queued.push(next);
      else {
        expect(result).toEqual({ status: "dropped", reason: "busy" });
        refused = next;
      }
    }
    if (!refused) throw new Error("Expected a full lane");
    release();
    await vi.waitFor(() =>
      expect(app.run).toHaveBeenCalledTimes(queued.length + 1),
    );
    await expect(deliver(bot, refused)).resolves.toEqual({
      status: "delivered",
    });
    await vi.waitFor(() =>
      expect(app.run).toHaveBeenCalledTimes(queued.length + 2),
    );
    app.run.mockClear();
    answer = { root: followUp.id };
    let done!: () => void;
    app.run.mockImplementationOnce(({ workingUntil }) =>
      workingUntil(new Promise<void>((resolve) => (done = resolve))),
    );
    const asked = owned("Is the build green?");
    startupRoot = asked.id;
    await expect(
      deliver(bot, asked, { note: "Smart routing picked you." }),
    ).resolves.toEqual({ status: "delivered" });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    const delivery = app.run.mock.calls[0]?.[0];
    if (!delivery) throw new Error("Expected a delivery");
    // An ordinary mention: the owner's request, asked about and placed.
    expect(delivery.trigger).toEqual({ type: "mention", event: asked });
    expect(place).toHaveBeenCalledWith(
      expect.objectContaining({ event: asked }),
      expect.any(AbortSignal),
    );
    expect(delivery.place).toEqual({ channel, root: earlier.id });
    expect(
      app.activity.reader.work().find((row) => row.messageId === asked.id),
    ).toMatchObject({ thread: true, threadRootId: earlier.id });
    // The placement note reaches the existing thread. Startup context is for new roots.
    expect(delivery.agent.notes?.(channel, earlier.id)).toEqual([
      "Smart routing picked you.",
    ]);
    expect(delivery.agent.notes?.(channel, earlier.id)).toEqual([]);
    // It shows typing in the thread it answers in.
    await vi.waitFor(async () =>
      expect((await published(app.native, 20002)).at(-1)?.tags).toEqual([
        ["h", channel],
        ["e", earlier.id, "", "reply"],
      ]),
    );
    done();
    // A harness that does not use host placement can open the original root
    // while keeping its regular notes in the shared channel session.
    const newRoot = owned("Summarize the latest result.");
    startupRoot = newRoot.id;
    let startupNotes: readonly string[] | undefined;
    app.run.mockImplementationOnce(({ agent }) => {
      startupNotes = takeNotesForActualTurn(
        agent,
        channel,
        undefined,
        newRoot.id,
      );
    });
    await expect(deliver(bot, newRoot)).resolves.toEqual({
      status: "delivered",
    });
    await vi.waitFor(() =>
      expect(startupNotes).toEqual(["Context for a new root."]),
    );
    expect(app.run.mock.calls[1]?.[0].place).toEqual({
      channel,
      root: earlier.id,
    });
    // Once only, never for an agent the message tags, and only the owner's
    // verified messages.
    await expect(deliver(bot, asked)).resolves.toEqual({
      status: "dropped",
      reason: "delivered",
    });
    await expect(
      deliver(bot, owned("@Echo look", [["p", bot]])),
    ).resolves.toEqual({ status: "dropped", reason: "tagged" });
    const copied = { ...owned("A copy") };
    await expect(deliver(bot, copied)).resolves.toEqual({
      status: "dropped",
      reason: "not-owner",
    });
    await expect(
      deliver(bot, eventDto(message(author, channel, "Theirs", nowSeconds()))),
    ).resolves.toEqual({ status: "dropped", reason: "not-owner" });
    await expect(deliver(other, owned("Nobody runs it"))).resolves.toEqual({
      status: "dropped",
      reason: "unavailable",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.run).toHaveBeenCalledTimes(2);
    // Only a plugin delivers one.
    await expect(
      app.ctx.agents.deliverMention?.(bot, owned("No plugin")),
    ).rejects.toThrow("Only an enabled plugin");
    // Like a tag: a background watch that heard the message first still
    // leaves the mention its turn, and a mention delivered first means no
    // watch turn.
    app.run.mockClear();
    await app.service.save(bot, {
      attentionEnabled: true,
      attention: everything,
    });
    const watched = owned("Anyone around?");
    app.emit({ events: [watched], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    expect(app.run.mock.calls[0]?.[0].trigger.type).toBe("watch");
    await expect(deliver(bot, watched)).resolves.toEqual({
      status: "delivered",
    });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(2));
    expect(app.run.mock.calls[1]?.[0].trigger).toEqual({
      type: "mention",
      event: watched,
    });
    const first = owned("Delivered first");
    await expect(deliver(bot, first)).resolves.toEqual({
      status: "delivered",
    });
    app.emit({ events: [first], channelId: channel });
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.run.mock.calls.map(([input]) => input.trigger.type)).toEqual([
      "watch",
      "mention",
      "mention",
    ]);
    // Delivery eligibility tracks whether this copy actually runs the agent.
    expect(app.ctx.agents.canDeliverMention?.(bot)).toBe(true);
    expect(app.ctx.agents.canDeliverMention?.("f".repeat(64))).toBe(false);
  });

  it("reports canDeliverMention false for a local agent whose type has no runner", async () => {
    const noRunner = {
      ...echo,
      pubkey: sibling,
      name: "Other",
      type: "other/missing",
    };
    const app = await setup({ identities: [echo, noRunner] });
    try {
      expect(app.service.snapshot().running.map((a) => a.pubkey)).toEqual(
        expect.arrayContaining([echo.pubkey, noRunner.pubkey]),
      );
      await vi.waitFor(() =>
        expect(app.ctx.agents.canDeliverMention?.(echo.pubkey)).toBe(true),
      );
      expect(app.ctx.agents.canDeliverMention?.(noRunner.pubkey)).toBe(false);
    } finally {
      await app.ctx.fiber.dispose();
    }
  });

  it.each([false, true])(
    "requires a durable native fallback only when a routing plugin matches (%s)",
    async (matches) => {
      const asked = mention();
      const store = memoryStorage();
      const app = await setup({
        storage: {
          ...store,
          async set(key, value) {
            if (key.startsWith(INTERRUPTED_PREFIX))
              throw new Error("Disk full");
            await store.set(key, value);
          },
        },
        identities: [echo],
        resumes: true,
      });
      if (matches)
        await app.ctx
          .extend({ pluginOwner: { id: "tasks", revision: "one" } })
          .plugin((plugin) => {
            plugin.agents.registerSessionRouter({
              id: "tasks",
              ready: async () => {},
              matches: () => true,
              route: async () => undefined,
              prepare: async () => undefined,
            });
          })
          .await();
      const answered = vi.fn();
      app.run.mockImplementationOnce(async ({ routeConversation }) => {
        await routeConversation?.(placementFor(asked));
        answered();
      });

      app.emit({ events: [asked], channelId: channel });
      await vi.waitFor(() =>
        expect(app.activity.reader.work()[0]?.state).toBe(
          matches ? "error" : "done",
        ),
      );
      expect(answered).toHaveBeenCalledTimes(matches ? 0 : 1);
    },
  );

  it.each(["legacy", "native", "pending"] as const)(
    "keeps the %s placement decision through Resume and Retry",
    async (state) => {
      const asked = mention();
      const storage =
        state === "legacy"
          ? memoryStorage()
          : await stopped(asked, state === "pending");
      if (state === "legacy")
        await writeInterrupted(storage, bot, { [asked.id]: channel });
      const app = await setup({
        storage,
        identities: [echo],
        resumes: true,
        history: [asked],
      });
      const task = { root: asked.id, parent: "d".repeat(64) };
      await app.ctx
        .extend({ pluginOwner: { id: "tasks", revision: "one" } })
        .plugin((plugin) => {
          plugin.agents.registerSessionRouter({
            id: "tasks",
            ready: async () => {},
            matches: () => true,
            route: async () => task,
            prepare: async () => undefined,
          });
        })
        .await();
      const placements: Array<typeof task | undefined> = [];
      const route = async ({ routeConversation }: Delivery) => {
        placements.push(await routeConversation?.(placementFor(asked)));
      };
      app.run.mockImplementationOnce(async (delivery) => {
        await route(delivery);
        throw new Error("Provider unavailable");
      });
      app.run.mockImplementationOnce(route);

      await vi.waitFor(() =>
        expect(names(app.service.snapshot().interrupted)).toEqual(["Echo"]),
      );
      app.service.resumeInterrupted();
      await vi.waitFor(() =>
        expect(app.activity.reader.work()[0]).toMatchObject({
          state: "error",
          retryable: true,
        }),
      );
      const expected = state === "pending" ? task : undefined;
      expect(placements).toEqual([expected]);
      app.activity.reader.retry?.(app.activity.reader.work()[0] as LocalWork);
      await vi.waitFor(() =>
        expect(app.activity.reader.work()[0]?.state).toBe("done"),
      );
      expect(placements).toEqual([expected, expected]);
      expect(readInterrupted(storage)).toEqual({});
    },
  );

  it("previews its saved turns with Resume's fresh read, changing nothing", async () => {
    const asked = mention();
    const second = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    const [agent] = second.service.snapshot().interrupted;
    if (!agent) throw new Error("Echo is not interrupted");
    expect(second.service.interruptedTurns(agent)).toMatchObject([
      { id: asked.id, channelId: channel },
    ]);
    const read = vi.mocked(second.session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    // An event the relay did not prove is never previewed.
    const unproven = { ...asked, id: "f".repeat(64) } as RelayEvent;
    read.mockImplementationOnce(async (filters, options) => [
      ...(await original(filters, options)),
      unproven,
    ]);
    const events = await second.service.readInterrupted(
      agent,
      new AbortController().signal,
    );
    expect(events.map((event) => event.id)).toEqual([asked.id]);
    expect(read).toHaveBeenLastCalledWith(
      [{ ids: [asked.id], limit: 1 }],
      expect.objectContaining({ fresh: true }),
    );
    await settle();
    expect(second.run).not.toHaveBeenCalled();
    expect(names(second.service.snapshot().interrupted)).toEqual(["Echo"]);
    expect(readInterrupted(second.storage)).toEqual({
      [bot]: { [asked.id]: channel },
    });
  });

  it("previews a mention in a private channel known only from disk once discovery confirms it", async () => {
    const storage = await stopped(mention());
    const asked = eventDto(
      message(author, "saved", "Echo, go on", nowSeconds(), [["p", bot]]),
    );
    await writeInterrupted(storage as AgentStore, bot, { [asked.id]: "saved" });
    const second = await setup({
      storage,
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    const [agent] = second.service.snapshot().interrupted;
    if (!agent) throw new Error("Echo is not interrupted");
    // A cold start, before the saved roster is the discovered list.
    second.listing("loading");
    let events: readonly RelayEvent[] | undefined;
    const read = second.service
      .readInterrupted(agent, new AbortController().signal)
      .then((found) => {
        events = found;
      });
    await settle();
    expect(events).toBeUndefined();
    second.listing("ready");
    await read;
    expect(events?.map((event) => event.id)).toEqual([asked.id]);
    // Previewing must not make the channel the viewer's for agent routing.
    expect(second.session.channels.resolve).toHaveBeenCalledWith(
      ["saved"],
      expect.objectContaining({ viewerLookup: false }),
    );
  });

  it("fails a preview whose saved channel a passing failure left unconfirmed, and reads it again", async () => {
    const storage = await stopped(mention());
    const asked = eventDto(
      message(author, "saved", "Echo, go on", nowSeconds(), [["p", bot]]),
    );
    await writeInterrupted(storage as AgentStore, bot, { [asked.id]: "saved" });
    const second = await setup({
      storage,
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    const [agent] = second.service.snapshot().interrupted;
    if (!agent) throw new Error("Echo is not interrupted");
    const resolve = second.session.channels.resolve;
    if (!resolve) throw new Error("No channel resolve");
    vi.mocked(resolve).mockRejectedValueOnce(new Error("Relay unavailable"));
    await expect(
      second.service.readInterrupted(agent, new AbortController().signal),
    ).rejects.toThrow("Relay unavailable");
    const events = await second.service.readInterrupted(
      agent,
      new AbortController().signal,
    );
    expect(events.map((event) => event.id)).toEqual([asked.id]);
  });

  it("stops previewing when its session is replaced before discovery, and reads again in the next", async () => {
    const asked = mention();
    const second = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    const [agent] = second.service.snapshot().interrupted;
    if (!agent) throw new Error("Echo is not interrupted");
    second.listing("loading");
    const read = second.service.readInterrupted(
      agent,
      new AbortController().signal,
    );
    second.reconnecting();
    await expect(read).rejects.toThrow();
    second.listing("ready");
    second.connect(true);
    await settle();
    // A channel it cannot confirm hides only its own rows.
    const resolve = second.session.channels.resolve;
    if (!resolve) throw new Error("No channel resolve");
    vi.mocked(resolve).mockRejectedValueOnce(
      new Error("Channel metadata capacity unavailable"),
    );
    const events = await second.service.readInterrupted(
      agent,
      new AbortController().signal,
    );
    expect(events.map((event) => event.id)).toEqual([asked.id]);
  });

  it("is forgotten when the owner does not resume it", async () => {
    const asked = mention();
    const second = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    expect(names(second.service.snapshot().interrupted)).toEqual(["Echo"]);
    const pause = vi.spyOn(followUpQueue(second.session), "pauseAfter");
    second.service.dismissInterrupted();
    expect(pause).toHaveBeenCalledWith(bot, { [asked.id]: channel });
    pause.mockRestore();
    expect(second.service.snapshot().interrupted).toEqual([]);
    expect(readInterrupted(second.storage)).toEqual({});
    second.service.resumeInterrupted();
    await settle();
    expect(second.run).not.toHaveBeenCalled();
  });

  it("is given only by Resume, never by a replay or live delivery", async () => {
    const asked = mention();
    const second = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
      answer: ({ workingUntil }) => workingUntil(working()),
    });
    await settle();
    second.emit({ replay: true, events: [asked], channelId: channel });
    second.emit({ events: [asked], channelId: channel });
    await settle();
    expect(second.run).not.toHaveBeenCalled();
    second.service.resumeInterrupted();
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(resumedOf(second.run)).toEqual(["Echo, go on (resumed)"]);

    const dismissed = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    dismissed.service.dismissInterrupted();
    dismissed.emit({ replay: true, events: [asked], channelId: channel });
    dismissed.emit({ events: [asked], channelId: channel });
    await settle();
    expect(dismissed.run).not.toHaveBeenCalled();
  });

  it("resumes or forgets only the agents the notice names", async () => {
    const asked = mention();
    const other = eventDto(
      message(author, channel, "Birch, go on", nowSeconds(), [["p", sibling]]),
    );
    const storage = memoryStorage() as AgentStore;
    await writeInterrupted(storage, bot, { [asked.id]: channel });
    await writeInterrupted(storage, sibling, { [other.id]: channel });
    const birch = {
      ...echo,
      pubkey: sibling,
      relay: "wss://other.example.test",
      name: "Birch",
    };
    const app = await setup({
      storage,
      identities: [echo, birch],
      resumes: true,
      history: [asked],
      answer: ({ workingUntil }) => workingUntil(working()),
    });
    app.second.history.push(other);
    app.second.connect(false);
    await settle();
    expect(names(app.service.snapshot().interrupted)).toEqual(["Echo"]);
    app.service.resumeInterrupted();
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
    app.second.connect(true);
    await settle();
    expect(resumedOf(app.run)).toEqual(["Echo, go on (resumed)"]);
    expect(names(app.service.snapshot().interrupted)).toEqual(["Birch"]);
    app.service.dismissInterrupted();
    expect(readInterrupted(app.storage)).toEqual({
      [bot]: { [asked.id]: channel },
    });
  });

  it.each([
    ["socket recovery", (f: { recover: () => void }) => f.recover()],
    [
      "replacement session",
      (f: { connect: (on: boolean) => void }) => {
        f.connect(false);
        f.connect(true);
      },
    ],
  ] as const)(
    "stays saved when it cannot be read again, and is given on the next try after a %s",
    async (_, retry) => {
      const asked = mention();
      const second = await setup({
        storage: await stopped(asked),
        identities: [echo],
        resumes: true,
        history: [asked],
      });
      await settle();
      const read = vi.mocked(second.session.readRemote);
      const original = read.getMockImplementation() as NonNullable<
        ReturnType<typeof read.getMockImplementation>
      >;
      let failed = false;
      read.mockImplementation(async (filters, options) => {
        if (!filters[0]?.ids || failed) return original(filters, options);
        failed = true;
        throw new Error("relay down");
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        second.service.resumeInterrupted();
        await vi.waitFor(() => expect(failed).toBe(true));
        await settle();
        expect(second.run).not.toHaveBeenCalled();
        expect(readInterrupted(second.storage)).toEqual({
          [bot]: { [asked.id]: channel },
        });
        retry(second);
        await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
        expect(resumedOf(second.run)).toEqual(["Echo, go on (resumed)"]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("is left to the copy of the app that holds the agent", async () => {
    const asked = mention();
    const other = await setup({
      storage: await stopped(asked),
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    await settle();
    other.native.claim.mockResolvedValue(false);
    const claims = other.native.claim.mock.calls.length;
    other.connect(false);
    other.connect(true);
    await vi.waitFor(() =>
      expect(other.native.claim.mock.calls.length).toBeGreaterThan(claims),
    );
    await settle();
    expect(other.service.snapshot().interrupted).toEqual([]);
    other.service.dismissInterrupted();
    other.service.resumeInterrupted();
    await settle();
    expect(other.run).not.toHaveBeenCalled();
    expect(readInterrupted(other.storage)).toEqual({
      [bot]: { [asked.id]: channel },
    });
  });

  it("is listed once this copy takes the agent over", async () => {
    const asked = mention();
    const storage = await stopped(asked);
    vi.useFakeTimers();
    const app = await setup({
      storage,
      identities: [echo],
      resumes: true,
      history: [asked],
    });
    app.native.claim.mockResolvedValue(false);
    const claims = app.native.claim.mock.calls.length;
    app.connect(false);
    app.connect(true);
    await vi.waitFor(() =>
      expect(app.native.claim.mock.calls.length).toBeGreaterThan(claims),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(app.service.snapshot().interrupted).toEqual([]);
    // The holder quit: the next tick claims it, and nothing else refreshes.
    app.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(names(app.service.snapshot().interrupted)).toEqual(["Echo"]);
  });

  it("saves each agent's turns apart, so another program's agents keep theirs", async () => {
    const storage = memoryStorage() as AgentStore;
    const birch = { ...echo, pubkey: sibling, name: "Birch" };
    const ours = await setup({ storage, identities: [echo], resumes: true });
    const theirs = await setup({ storage, identities: [birch], resumes: true });
    theirs.run.mockImplementation(({ workingUntil }) =>
      workingUntil(working()),
    );
    const asked = ownerMessage(channel, "Birch, go on", nowSeconds(), [
      ["p", sibling],
    ]);
    theirs.emit({ events: [asked], channelId: channel });
    await vi.waitFor(() => expect(theirs.run).toHaveBeenCalledOnce());
    let finish = () => {};
    ours.run.mockImplementation(({ workingUntil }) =>
      workingUntil(new Promise<void>((resolve) => (finish = resolve))),
    );
    ours.emit({ events: [mention()], channelId: channel });
    await vi.waitFor(() => expect(ours.run).toHaveBeenCalledOnce());
    finish();
    await settle();
    expect(readInterrupted(storage)).toEqual({
      [sibling]: { [asked.id]: { channel, placement: "pending" } },
    });
  });

  it("resumes an agent's saved mentions oldest first", async () => {
    const older = eventDto(
      message(author, channel, "Echo, do X", nowSeconds() - 1, [["p", bot]]),
    );
    const newer = eventDto(
      message(author, channel, "Echo, do Y instead", nowSeconds(), [
        ["p", bot],
      ]),
    );
    const storage = memoryStorage() as AgentStore;
    await writeInterrupted(storage, bot, {
      [newer.id]: channel,
      [older.id]: channel,
    });
    // The relay answers newest first.
    const app = await setup({
      storage,
      identities: [echo],
      resumes: true,
      history: [newer, older],
    });
    await settle();
    app.service.resumeInterrupted();
    await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(2));
    expect(resumedOf(app.run)).toEqual([
      "Echo, do X (resumed)",
      "Echo, do Y instead (resumed)",
    ]);
  });

  it("returns follow-ups to paused when the resumed request is missing from the relay", async () => {
    const storage = memoryStorage() as AgentStore;
    await writeInterrupted(storage, bot, { ["f".repeat(64)]: channel });
    const app = await setup({ storage, identities: [echo], resumes: true });
    await settle();
    const queue = followUpQueue(app.session);
    const resume = vi.spyOn(queue, "resumeAfter");
    const pause = vi.spyOn(queue, "pauseAfter");
    app.service.resumeInterrupted();
    await vi.waitFor(() =>
      expect(pause).toHaveBeenCalledWith(bot, { ["f".repeat(64)]: channel }),
    );
    expect(resume).toHaveBeenCalledWith(
      bot,
      { ["f".repeat(64)]: channel },
      expect.any(Function),
    );
    expect(readInterrupted(storage)).toEqual({});
    expect(app.run).not.toHaveBeenCalled();
    resume.mockRestore();
    pause.mockRestore();
  });

  it("does not pause fresh follow-ups when a gated resumed reread finds no request", async () => {
    const storage = memoryStorage() as AgentStore;
    const request = "f".repeat(64);
    await writeInterrupted(storage, bot, { [request]: channel });
    const app = await setup({ storage, identities: [echo], resumes: true });
    await settle();
    const queue = followUpQueue(app.session);
    Object.assign(app.session, {
      agentActivity: {
        subscribe: () => () => {},
        activate: () => () => {},
        snapshot: () => ({
          status: "listening",
          turns: [],
          local: [],
          typing: [],
        }),
      },
    });
    Object.assign(app.session.agentChoices, { subscribe: () => () => {} });
    const publish = vi.fn(() => "fresh-event");
    queue.submit({
      channelId: channel,
      recipients: [bot],
      text: "Saved",
      restored: true,
      beforeRelease: async () => {},
      publish: () => "saved-event",
    });
    const savedId = queue.snapshot()[0]?.id ?? "missing";
    const read = vi.mocked(app.session.readRemote);
    let release!: (events: RelayEvent[]) => void;
    const gate = new Promise<RelayEvent[]>((resolve) => {
      release = resolve;
    });
    read.mockImplementationOnce(() => gate);
    const pause = vi.spyOn(queue, "pauseAfter");
    try {
      app.service.resumeInterrupted();
      queue.submit({
        channelId: channel,
        recipients: [bot],
        text: "Fresh",
        publish,
      });
      release([]);
      await vi.waitFor(() =>
        expect(pause).toHaveBeenCalledWith(bot, { [request]: channel }),
      );
      expect(
        queue.snapshot().find((row) => row.text === "Fresh")?.restored,
      ).not.toBe(true);
      queue.remove(savedId);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    } finally {
      release([]);
      pause.mockRestore();
    }
  });

  it("does not arm follow-ups for an interrupted agent whose type cannot resume", async () => {
    const storage = memoryStorage() as AgentStore;
    await writeInterrupted(storage, bot, { ["f".repeat(64)]: channel });
    const app = await setup({ storage, identities: [echo], resumes: false });
    await settle();
    const queue = followUpQueue(app.session);
    const resume = vi.spyOn(queue, "resumeAfter");
    const pause = vi.spyOn(queue, "pauseAfter");
    app.service.resumeInterrupted();
    await vi.waitFor(() => expect(readInterrupted(storage)).toEqual({}));
    expect(resume).not.toHaveBeenCalled();
    expect(pause).toHaveBeenCalledWith(bot, { ["f".repeat(64)]: channel });
    expect(app.run).not.toHaveBeenCalled();
    resume.mockRestore();
    pause.mockRestore();
  });

  it("is not saved for a type that does not resume", async () => {
    const { service, run, emit, storage } = await setup({ resumes: false });
    await service.create({ type: "example/echo", name: "Echo" });
    run.mockImplementationOnce(({ workingUntil }) => workingUntil(working()));
    emit({ events: [mention()], channelId: channel });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await settle();
    expect(readInterrupted(storage)).toEqual({});
  });
});

it("bounds a catch-up turn by its messages' size, and sends a larger one alone", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    await service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    vi.setSystemTime((now + 200) * 1000);
    history.push(posted("x".repeat(100_000), now + 100));
    for (let i = 0; i < 3; i++)
      history.push(posted(`${i}`.repeat(30_000), now + 101 + i));
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    await settle();
    // 64 Ki characters a turn: two of 30,000 fit, a third does not.
    expect(turns(run)).toEqual([
      "catch-up watch/chat 1",
      "catch-up watch/chat 2",
      "catch-up watch/chat 1",
    ]);
    expect(heard(run).map((content) => content[0])).toEqual([
      "x",
      "0",
      "1",
      "2",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("takes the next page's cursor from the relay's events, not a local one older than them", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, session, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    // Missed while the socket was down.
    vi.setSystemTime((now + 200) * 1000);
    for (let i = 0; i < 20; i++) history.push(posted(`m${i}`, now + 100 + i));
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let first = true;
    read.mockImplementation(async (filters, options) => {
      const events = await original(filters, options);
      if (!filters[0]?.kinds?.includes(9) || filters[0]["#p"] || !first)
        return events;
      first = false;
      // The owner's message not yet sent, from before the relay's oldest.
      return [...events, { ...posted("unsent", now + 50) }];
    });
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(run)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
  } finally {
    vi.useRealTimers();
  }
});

it("holds a watch's live events while it catches up, then hears them oldest first", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, session, history, emit, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    await service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    vi.setSystemTime((now + 200) * 1000);
    for (let i = 0; i < 16; i++) history.push(posted(`m${i}`, now + 100 + i));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    run.mockImplementation(() => blocked);
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let first = true;
    read.mockImplementation(async (filters, options) => {
      if (filters[0]?.kinds?.includes(9) && !filters[0]["#p"] && first) {
        first = false;
        // Live traffic arrives while the page is on its way, newest first.
        emit({
          events: Array.from({ length: 20 }, (_, i) =>
            event(`live${i}x`, { created_at: now + 219 - i }),
          ),
        });
      }
      return original(filters, options);
    });
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await settle();
    unblock();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(21), {
      timeout: 5_000,
    });
    // What it missed comes first, whole; then what it heard live meanwhile.
    expect(turns(run)).toEqual([
      "catch-up watch/chat 16",
      ...Array<string>(20).fill("watch"),
    ]);
    expect(heard(run)).toEqual([
      ...Array.from({ length: 16 }, (_, i) => `m${i}`),
      ...Array.from({ length: 20 }, (_, i) => `hello live${19 - i}x`),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "catches up healthy channels while another channel fails, then recovers without repeats (same watch: %s)",
  async (sameWatch) => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { service, run, session, history, recover, ctx } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/broken": sameWatch
          ? null
          : { ...chat["watch/chat"], channels: [lobby] },
        "watch/chat": {
          ...chat["watch/chat"],
          channels: sameWatch ? [lobby, channel] : [channel],
        },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    history.push(
      eventDto(message(author, lobby, "delayed", now + 10)),
      posted("healthy", now + 11),
    );
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let failing = true;
    let failures = 0;
    read.mockImplementation(async (filters, options) => {
      if (failing && filters[0]?.["#h"]?.includes(lobby)) {
        failures++;
        throw new Error("Channel history unavailable");
      }
      return original(filters, options);
    });
    try {
      vi.setSystemTime((now + 60) * 1000);
      recover();
      await vi.waitFor(() => expect(heard(run)).toEqual(["healthy"]));
      expect(failures).toBe(1);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(failures).toBe(1);
      // The service checks the 30-second retry on its five-second tick.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(failures).toBe(2);
      expect(heard(run)).toEqual(["healthy"]);
      failing = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(heard(run)).toEqual(["healthy", "delayed"]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(heard(run)).toEqual(["healthy", "delayed"]);
    } finally {
      await ctx.fiber.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([{ jitter: 1, delays: [37_500, 75_000, 150_000, 300_000, 300_000] }])(
  "backs off failed history streams without delaying healthy polls (jitter: $jitter)",
  async ({ jitter, delays }) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const random = vi.spyOn(Math, "random").mockReturnValue(jitter);
    const { service, run, session, history, recover, connect, unrouted, ctx } =
      await setup({ identities: [echo] });
    unrouted.add(lobby);
    unrouted.add(channel);
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], channels: [lobby, channel] },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const now = nowSeconds();
    history.push(eventDto(message(author, lobby, "recovered", now + 1)));
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    const failures: number[] = [];
    let failing = true;
    const observed: (readonly unknown[] | undefined)[] = [];
    const unsubscribe = service.subscribe(() => {
      const statuses = service.snapshot().watchReadFailures;
      if (statuses !== observed.at(-1)) observed.push(statuses);
    });
    read.mockImplementation(async (filters, options) => {
      if (
        failing &&
        filters[0]?.["#h"]?.includes(lobby) &&
        filters[0]?.kinds?.includes(9)
      ) {
        failures.push(Date.now());
        throw new Error("Private relay diagnostic must stay in the host");
      }
      return original(filters, options);
    });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      recover();
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toHaveLength(1);
      // Reconnects retain the deadline instead of restarting the failed read.
      recover();
      connect(false);
      expect(service.snapshot().watchReadFailures).toEqual([]);
      connect(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toHaveLength(1);
      for (const [index, delay] of delays.entries()) {
        if (index === 1) {
          history.push(posted("healthy during backoff", nowSeconds() + 1));
          await vi.advanceTimersByTimeAsync(35_000);
          expect(heard(run)).toEqual(["healthy during backoff"]);
        }
        const failedAt = failures.at(-1) as number;
        const deadline = failedAt + delay;
        expect(observed.at(-1)).toEqual([
          {
            agentKey: bot,
            watchSlug: "watch/chat",
            channelId: lobby,
            summary: "Channel history could not be read",
            consecutiveFailures: index + 1,
            failedAt,
            retryAt: deadline,
          },
        ]);
        await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
        expect(failures).toHaveLength(index + 1);
        await vi.advanceTimersByTimeAsync(5_001);
        expect(failures).toHaveLength(index + 2);
        expect(failures.at(-1)).toBeGreaterThanOrEqual(deadline);
        expect(failures.at(-1)).toBeLessThanOrEqual(deadline + 5_000);
      }
      failing = false;
      await vi.advanceTimersByTimeAsync((delays.at(-1) as number) + 5_000);
      expect(heard(run)).toEqual(["healthy during backoff", "recovered"]);
      expect(observed.at(-1)).toEqual([]);
      // A successful read resets the next failure to the first delay.
      failing = true;
      await vi.advanceTimersByTimeAsync(35_000);
      const count = failures.length;
      expect(count).toBe(7);
      expect(observed.at(-1)).toMatchObject([{ consecutiveFailures: 1 }]);
      const resetDeadline = (failures.at(-1) as number) + (delays[0] as number);
      await vi.advanceTimersByTimeAsync(resetDeadline - Date.now() - 1);
      expect(failures).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(failures).toHaveLength(count + 1);
    } finally {
      unsubscribe();
      await ctx.fiber.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([
  "disable",
  "remove",
  "edit",
  "pause",
  "offline pause",
  "stop",
] as const)(
  "resets or cancels history backoff when its owner chooses %s",
  async (action) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { service, session, recover, connect, unrouted, ctx } = await setup({
      identities: [echo],
    });
    unrouted.add(lobby);
    const watch = { ...chat["watch/chat"], channels: [lobby] };
    await service.save(bot, {
      attention: { "watch/channel": null, "watch/chat": watch },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const read = vi.mocked(session.readRemote);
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
        throw new Error("Channel history unavailable");
      }
      return original(filters, options);
    });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      recover();
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(failures).toHaveLength(2);
      expect(service.snapshot().watchReadFailures).toMatchObject([
        { consecutiveFailures: 2 },
      ]);
      const offline = action === "offline pause";
      const pause = action === "pause" || offline;
      if (offline) {
        connect(false);
        expect(service.snapshot().running).toEqual([]);
      }
      if (action === "stop") await ctx.fiber.dispose();
      else
        await service.save(bot, {
          attention: pause
            ? {
                "interest/default": {
                  type: "interest",
                  instructions: "Watch",
                  paused: true,
                },
              }
            : {
                "watch/chat":
                  action === "remove"
                    ? null
                    : {
                        ...watch,
                        ...(action === "edit"
                          ? { name: "Edited watch" }
                          : { enabled: false }),
                      },
              },
        });
      await vi.advanceTimersByTimeAsync(0);
      if (action !== "edit") {
        expect(service.snapshot().watchReadFailures).toEqual([]);
        if (!offline) await vi.advanceTimersByTimeAsync(600_000);
        expect(failures).toHaveLength(2);
        if (action === "stop") return;
        await service.save(bot, {
          attention: pause
            ? {
                "interest/default": {
                  type: "interest",
                  instructions: "Watch",
                },
              }
            : { "watch/chat": watch },
        });
        if (offline) connect(true);
        await vi.advanceTimersByTimeAsync(offline ? 5_000 : 35_000);
      }
      expect(failures).toHaveLength(3);
      expect(service.snapshot().watchReadFailures).toMatchObject([
        { consecutiveFailures: 1 },
      ]);
      const deadline = (failures.at(-1) as number) + 30_000;
      await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
      expect(failures).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(failures).toHaveLength(4);
    } finally {
      await ctx.fiber.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  "does not overlap a history pass while another stream waits, and honors cancellation (%s)",
  async (cancel) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { service, session, recover, ctx } = await setup({
      identities: [echo],
    });
    const gate = runnerGate();
    const watch = { ...chat["watch/chat"], channels: [lobby, channel] };
    await service.save(bot, {
      attention: { "watch/channel": null, "watch/chat": watch },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let failures = 0,
      pending = 0;
    read.mockImplementation(async (filters, options) => {
      if (filters[0]?.kinds?.includes(9) && filters[0]?.until !== undefined) {
        if (filters[0]?.["#h"]?.includes(lobby)) {
          failures++;
          throw new Error("Channel history unavailable");
        }
        if (filters[0]?.["#h"]?.includes(channel)) {
          pending++;
          await gate.promise;
          options?.signal?.throwIfAborted();
        }
      }
      return original(filters, options);
    });
    try {
      vi.setSystemTime(1_060_000);
      recover();
      await vi.waitFor(() => expect(pending).toBe(1));
      await vi.advanceTimersByTimeAsync(300_000);
      expect(failures).toBe(1);
      expect(pending).toBe(1);
      if (cancel)
        await service.save(bot, {
          attention: { "watch/chat": { ...watch, enabled: false } },
        });
      gate.resolve();
      await vi.advanceTimersByTimeAsync(cancel ? 300_000 : 5_000);
      expect(failures).toBe(cancel ? 1 : 2);
    } finally {
      gate.resolve();
      await ctx.fiber.dispose();
      vi.useRealTimers();
    }
  },
);

it("starts catch-up again when its watch is edited while a page is being read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, session, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    // Only this watch: the type's default one would wake for "deploy" too.
    await service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    const other = keypair();
    history.push(
      eventDto(message(other, channel, "before", now + 10)),
      posted("deploy", now + 20),
    );
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    read.mockImplementation(async (filters, options) => {
      if (filters[0]?.kinds?.includes(9) && !filters[0]["#p"] && first) {
        first = false;
        await held;
      }
      return original(filters, options);
    });
    recover();
    await vi.waitFor(() => expect(catchUpReads(session)).toHaveLength(1));
    await service.save(bot, {
      attention: {
        "watch/chat": {
          ...chat["watch/chat"],
          exclude_authors: [other.pubkey],
        },
      },
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    // The page read for the old watch wakes nothing when it comes back.
    release();
    await settle();
    await settle();
    expect(heard(run)).toEqual(["deploy"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes nothing for what came before a watch was first caught up, as after an upgrade", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    vi.setSystemTime(start * 1000);
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    first.connect(false);
    // As a build from before catch-up leaves it: the watch, and no progress.
    const progress = Array.from({ length: storage.length }, (_, index) =>
      storage.key(index),
    ).filter((key) => key?.startsWith(CATCH_UP_PREFIX));
    expect(progress).not.toHaveLength(0);
    for (const key of progress) storage.removeItem(key as string);
    vi.setSystemTime((start + 60) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [posted("before", start - 600), posted("offline", start + 30)],
    });
    await settle();
    await settle();
    expect(second.run).not.toHaveBeenCalled();
    expect(catchUpReads(second.session)).toEqual([]);
    // From then on, it catches up on what it misses.
    vi.setSystemTime((start + 120) * 1000);
    second.history.push(posted("missed", start + 90));
    second.recover();
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(second.run)).toEqual(["missed"]);
  } finally {
    vi.useRealTimers();
  }
});

it("gives each matching watch one catch-up turn with the events it matched", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    const watch = chat["watch/chat"];
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": watch,
        "watch/chat2": watch,
        "watch/chat3": watch,
      },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    // One page: 16 events, and three jobs for each of them.
    for (let i = 0; i < 16; i++) history.push(posted(`m${i}`, now + 10 + i));
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    await settle();
    // One turn for each watch, each with the whole page in order.
    expect(turns(run).sort()).toEqual([
      "catch-up watch/chat 16",
      "catch-up watch/chat2 16",
      "catch-up watch/chat3 16",
    ]);
    for (const [input] of run.mock.calls) {
      const { trigger } = input as { trigger: Trigger };
      expect(
        trigger.type === "catch-up" &&
          trigger.events.map(({ event }) => event.content),
      ).toEqual(Array.from({ length: 16 }, (_, i) => `m${i}`));
    }
  } finally {
    vi.useRealTimers();
  }
});

it("catches a watch up once on someone else's missed mention, as on their untagged message, and not again after a restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    vi.setSystemTime(start * 1000);
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    // Missed while the socket was down: the owner's is answered, and the
    // watch hears only the other.
    vi.setSystemTime((start + 200) * 1000);
    first.history.push(
      eventDto(message(author, channel, "theirs", start + 100, [["p", bot]])),
      ownerMessage(channel, "mine", start + 101, [["p", bot]]),
    );
    first.recover();
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(2));
    await settle();
    expect(turns(first.run)).toEqual(["mention", "catch-up watch/chat 1"]);
    expect(heard(first.run)).toEqual(["mine", "theirs"]);
    first.connect(false);
    vi.setSystemTime((start + 260) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("late", start + 230)],
    });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    await settle();
    expect(heard(second.run)).toEqual(["late"]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not catch up after a restart on a message it already heard live", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    vi.setSystemTime(start * 1000);
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    vi.setSystemTime((start + 1) * 1000);
    const live = posted("live", start + 1);
    first.emit({ events: [live] });
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(1));
    // Closed before a tick moves the checkpoint past it.
    first.connect(false);
    vi.setSystemTime((start + 2) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      // Another message of the same second was not heard.
      history: [live, posted("unheard", start + 1)],
    });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    await settle();
    expect(heard(second.run)).toEqual(["unheard"]);
  } finally {
    vi.useRealTimers();
  }
});

it("saves interleaved replay once per tick and recovers without redelivering it", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  const start = nowSeconds();
  const storage = memoryStorage();
  const save = vi.spyOn(storage, "set");
  const first = await setup({ storage, identities: [echo] });
  try {
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/chat": {
          ...chat["watch/chat"],
          authors: [author.pubkey],
          channels: [channel, lobby],
        },
        "watch/channel": null,
      },
    });
    const agent = first.service.find(bot);
    assert.exists(agent);
    const checkpoints = [channel, lobby].map((id) =>
      streamKey(agent.key, "watch/chat", id),
    );
    await vi.waitFor(() =>
      expect(
        checkpoints.map((key) => readCheckpoints(storage)[key]?.through),
      ).toEqual([start, start]),
    );
    vi.setSystemTime((start + 1) * 1000);
    const other = keypair();
    const sent = Array.from({ length: 120 }, (_, index) => {
      const channelId = index % 2 ? lobby : channel;
      const matches = index < 10 && channelId === channel;
      return {
        channelId,
        replay: true as const,
        events: [
          eventDto(
            message(
              matches ? author : other,
              channelId,
              matches ? `matched ${index / 2}` : `other ${index}`,
              start + 1,
            ),
          ),
        ],
      };
    });
    for (let index = 0; index < sent.length; index += 12) {
      save.mockClear();
      for (const batch of sent.slice(index, index + 12)) first.emit(batch);
      await settle();
      expect(
        save.mock.calls.filter(([key]) => key.startsWith(CATCH_UP_PREFIX)),
      ).toHaveLength(1);
    }
    expect(heard(first.run)).toEqual([
      "matched 0",
      "matched 1",
      "matched 2",
      "matched 3",
      "matched 4",
    ]);
    expect(
      checkpoints
        .flatMap(
          (key) =>
            readCheckpoints(storage)[key]?.heard?.map(({ id }) => id) ?? [],
        )
        .sort(),
    ).toEqual(sent.flatMap(({ events }) => events.map(({ id }) => id)).sort());
    save.mockClear();
    for (const batch of sent.slice(0, 12)) first.emit(batch);
    await settle();
    expect(heard(first.run)).toHaveLength(5);
    expect(
      save.mock.calls.filter(([key]) => key.startsWith(CATCH_UP_PREFIX)),
    ).toHaveLength(0);

    first.connect(false);
    vi.setSystemTime((start + 2) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [
        ...sent.flatMap(({ events }) => events),
        posted("unheard", start + 1),
      ],
    });
    try {
      await vi.waitFor(() => expect(heard(second.run)).toEqual(["unheard"]));
    } finally {
      await second.ctx.fiber.dispose();
    }
  } finally {
    await first.ctx.fiber.dispose();
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "replays only unsaved events after a native checkpoint failure (another writer: %s)",
  async (anotherWriter) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    const start = nowSeconds();
    const disk = new Map<string, string>();
    const entered = runnerGate();
    const release = runnerGate();
    let writeFromPeer: (() => Promise<void>) | undefined;
    let failNext = false;
    const save = vi.fn(async (key: string, value: string | null) => {
      if (key.startsWith(CATCH_UP_PREFIX) && failNext) {
        failNext = false;
        entered.resolve();
        await release.promise;
        throw new Error("Transient write failure");
      }
      if (value === null) disk.delete(key);
      else disk.set(key, value);
    });
    const open = () =>
      fileStore(new Map(disk), save, undefined, async (key) => {
        const value = disk.get(key) ?? null;
        // A peer can save after a native read took its snapshot and before a
        // retry uses that snapshot.
        if (key.startsWith(CATCH_UP_PREFIX)) await writeFromPeer?.();
        return value;
      });
    const storage = open();
    const first = await setup({
      storage,
      identities: [echo],
    });
    try {
      await first.service.save(bot, {
        attentionEnabled: true,
        attention: { ...chat, "watch/channel": null },
      });
      const agent = first.service.find(bot);
      assert.exists(agent);
      const checkpoint = streamKey(agent.key, "watch/chat", channel);
      const progress = () => readCheckpoints(open())[checkpoint];
      await vi.waitFor(() => expect(progress()?.through).toBe(start));
      vi.setSystemTime((start + 1) * 1000);
      const saved = posted("saved", start + 1);
      first.emit({ replay: true, channelId: channel, events: [saved] });
      await vi.waitFor(() =>
        expect(progress()?.heard?.map(({ id }) => id)).toEqual([saved.id]),
      );
      vi.setSystemTime((start + 3) * 1000);
      const events = [
        posted("first", start + 2),
        posted("second", start + 3),
      ] as const;
      save.mockClear();
      failNext = true;
      first.emit({
        replay: true,
        channelId: channel,
        events: [...events, events[0]],
      });
      await entered.promise;
      const newer = posted("newer", start + 4);
      const settled = anotherWriter ? [saved, ...events, newer] : [saved];
      if (anotherWriter) {
        const peer = open();
        const previous = readCheckpoints(peer);
        writeFromPeer = async () => {
          writeFromPeer = undefined;
          await writeCheckpoints(
            peer,
            {
              ...previous,
              [checkpoint]: {
                through: start,
                heard: settled.map(({ id, created_at }) => ({
                  id,
                  created_at,
                })),
              },
            },
            previous,
          );
        };
      }
      release.resolve();
      await vi.waitFor(() =>
        expect(heard(first.run)).toEqual(["saved", "first", "second"]),
      );
      // A failed native write rolls the local copy back before its rejection
      // reaches the service. Drain its promise callbacks before counting.
      await settle();
      await writeFromPeer?.();
      expect(
        save.mock.calls.filter(([key]) => key.startsWith(CATCH_UP_PREFIX)),
      ).toHaveLength(anotherWriter ? 2 : 1);
      expect(progress()?.heard?.map(({ id }) => id)).toEqual(
        settled.map(({ id }) => id),
      );

      first.connect(false);
      vi.setSystemTime((start + 5) * 1000);
      const second = await setup({
        storage: open(),
        identities: [echo],
        history: [saved, ...events, newer, posted("unheard", start + 5)],
      });
      try {
        await vi.waitFor(() =>
          expect(heard(second.run)).toEqual(
            anotherWriter
              ? ["unheard"]
              : ["first", "second", "newer", "unheard"],
          ),
        );
      } finally {
        await second.ctx.fiber.dispose();
      }
    } finally {
      release.resolve();
      await first.ctx.fiber.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([
  { label: "every message matches", rate: 5, matching: 5, only: false },
  { label: "one in ten matches", rate: 10, matching: 1, only: true },
])(
  "does not give a busy watch's messages again after a restart: $label",
  async ({ rate, matching, only }) => {
    vi.useFakeTimers({ now: 1_000_000_000 });
    try {
      const storage = memoryStorage();
      const stranger = keypair();
      const first = await setup({ storage, identities: [echo] });
      await first.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/chat": {
            ...chat["watch/chat"],
            ...(only && { authors: [author.pubkey] }),
          },
          "watch/channel": null,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      // A minute of traffic: more than the last read's lag holds at once.
      const sent: ReturnType<typeof posted>[] = [];
      for (let index = 0; index < 60 * rate; index++) {
        const busy = relayed(
          `message ${index}`,
          nowSeconds(),
          index % rate < matching ? author : stranger,
        );
        first.history.push(busy);
        sent.push(busy);
        first.emit({ events: [busy] });
        await vi.advanceTimersByTimeAsync(1_000 / rate);
      }
      // Past its lane's rate, the rest are dropped, but heard all the same.
      expect(heard(first.run)).toHaveLength(60);
      first.connect(false);
      const second = await setup({
        storage,
        identities: [echo],
        history: sent,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(heard(second.run)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("does not wake a watch widened since for a message it heard before a restart", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const storage = memoryStorage();
    const stranger = keypair();
    const first = await setup({ storage, identities: [echo] });
    const watch = (authors: string[]) => ({
      attentionEnabled: true,
      attention: {
        "watch/chat": { ...chat["watch/chat"], authors },
        "watch/channel": null,
      },
    });
    await first.service.save(bot, watch([author.pubkey]));
    // Past the second the watch's checkpoint starts at.
    await vi.advanceTimersByTimeAsync(2_000);
    const sent = [
      posted("foo live", nowSeconds()),
      eventDto(message(stranger, channel, "bar live", nowSeconds())),
    ];
    first.history.push(...sent);
    first.emit({ events: sent });
    await vi.waitFor(() => expect(heard(first.run)).toEqual(["foo live"]));
    await first.service.save(bot, watch([author.pubkey, stranger.pubkey]));
    await vi.advanceTimersByTimeAsync(0);
    // Restarted before a read moves the checkpoint past them.
    first.connect(false);
    const second = await setup({ storage, identities: [echo], history: sent });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heard(second.run)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes a watch added since for nothing older, though an overlapping watch catches up on it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    const watch = chat["watch/chat"];
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": null, "watch/chat": watch },
    });
    await settle();
    history.push(posted("missed", now + 30));
    vi.setSystemTime((now + 60) * 1000);
    // Added after the message: a stream for its channel, one for all
    // channels, and one of every kind.
    await service.save(bot, {
      attention: {
        "watch/chat2": watch,
        "watch/all": { ...watch, channels: "all" as const },
        "watch/any": { ...watch, kinds: [] },
      },
    });
    await settle();
    vi.setSystemTime((now + 90) * 1000);
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    await settle();
    expect(turns(run)).toEqual(["catch-up watch/chat 1"]);
  } finally {
    vi.useRealTimers();
  }
});

it("catches up a watch of other kinds, or of every kind, on what it missed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, history, recover, session } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    const watch = chat["watch/chat"];
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/likes": { ...watch, kinds: [7] },
        "watch/any": { ...watch, kinds: [] },
      },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    history.push(
      posted("missed", now + 30),
      eventDto(
        signed(author, {
          kind: 7,
          content: "+",
          created_at: now + 31,
          tags: [
            ["h", channel],
            ["e", "a".repeat(64)],
          ],
        }),
      ),
    );
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    await settle();
    await settle();
    // The reaction read for the likes watch goes to each watch it matches;
    // the read for every kind then gives only the message.
    expect(turns(run)).toEqual([
      "catch-up watch/likes 1",
      "catch-up watch/any 1",
      "catch-up watch/any 1",
    ]);
    expect(heard(run)).toEqual(["+", "+", "missed"]);
    // Each reads its watch's own kinds; one of every kind, those live hears,
    // as a read must name its kinds.
    const reads = vi
      .mocked(session.readRemote)
      .mock.calls.map(([filters]) => filters[0] as ReadFilter)
      .filter((filter) => filter.until !== undefined);
    expect(reads.map((filter) => filter.kinds)).toEqual(
      expect.arrayContaining([[7], CHANNEL_KINDS]),
    );
  } finally {
    vi.useRealTimers();
  }
});

// Reminders are channel-scoped but absent from the live subscription kinds.
it.each([
  { case: "a kind live does not hear", kind: 40007, unroute: false },
  { case: "a channel live does not route", kind: 9, unroute: true },
])(
  "reads again what live does not hear while it stays connected, rather than pass over it: $case",
  async ({ kind, unroute }) => {
    if (!unroute) expect(CHANNEL_KINDS).not.toContain(kind);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const { service, run, history, recover, storage, unrouted } = await setup(
        { identities: [echo] },
      );
      const now = nowSeconds();
      vi.setSystemTime(now * 1000);
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/channel": null,
          "watch/quiet": { ...chat["watch/chat"], kinds: [kind] },
        },
      });
      await settle();
      vi.setSystemTime((now + 1) * 1000);
      if (unroute) unrouted.add(channel);
      recover();
      await settle();
      // It does not come live, though the connection stays up.
      history.push(
        eventDto(
          signed(author, {
            kind,
            content: "while connected",
            created_at: now + 2,
            tags: [["h", channel]],
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
      // Ticks do not pass over it: it is read up to the connect, no further.
      expect(
        watchCheckpoints(storage).map(({ read, through }) => read ?? through),
      ).toEqual([now + 1]);
      expect(heard(run)).toEqual([]);
      // A read a little behind now gives it, with no reconnect.
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      await settle();
      expect(heard(run)).toEqual(["while connected"]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("reads again what live does not hear while its watch is edited more often than it reads", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { service, run, history, recover } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    const quiet = { ...chat["watch/chat"], kinds: [40007] };
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": null, "watch/quiet": quiet },
    });
    await settle();
    vi.setSystemTime((now + 1) * 1000);
    recover();
    await settle();
    history.push(
      eventDto(
        signed(author, {
          kind: 40007,
          content: "while edited",
          created_at: now + 2,
          tags: [["h", channel]],
        }),
      ),
    );
    // Each edit starts the watches' catch-up again, more often than it reads
    // by itself.
    for (let edit = 0; edit < 30; edit++) {
      await service.save(bot, {
        attention: {
          "watch/quiet": { ...quiet, exclude_authors: [keypair().pubkey] },
        },
      });
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
    }
    expect(heard(run)).toEqual(["while edited"]);
  } finally {
    vi.useRealTimers();
  }
});

it("finds an event the relay stores late with an older time, after a read passed that time, once", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { service, run, history, recover, storage, connect } = await setup({
      identities: [echo],
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/notes": { ...chat["watch/chat"], kinds: [40007] },
      },
    });
    await settle();
    vi.setSystemTime((now + 1) * 1000);
    recover();
    await settle();
    // A read while connected passes now + 30 or so, with nothing to give.
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(heard(run)).toEqual([]);
    // Then the relay stores one from a client whose clock is behind.
    history.push(
      eventDto(
        signed(author, {
          kind: 40007,
          content: "stored late",
          created_at: nowSeconds() - 55,
          tags: [["h", channel]],
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    await settle();
    expect(heard(run)).toEqual(["stored late"]);
    // Later reads cover its time again and give it no second time.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await settle();
    expect(heard(run)).toEqual(["stored late"]);
    // Nor after a restart, whose first read covers it again from what was
    // saved.
    connect(false);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...history],
    });
    second.recover();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(
      vi
        .mocked(second.session.readRemote)
        .mock.calls.some(([filters]) => filters[0]?.kinds?.includes(40007)),
    ).toBe(true);
    expect(heard(second.run)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("finds an event stored late below where an interrupted read went on, and gives none twice", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    // What the first copy was given, though its turns never end.
    const first: string[] = [];
    const { service, history, recover, storage, connect } = await setup({
      identities: [echo],
      runOnce: async ({ delivery }) => {
        const { trigger } = delivery;
        if (trigger.type === "catch-up")
          first.push(
            ...trigger.events.map(
              ({ event }) => event.content.split(" ")[0] ?? "",
            ),
          );
        await blocked;
        return { ok: true };
      },
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/notes": { ...chat["watch/chat"], kinds: [40007] },
      },
    });
    await settle();
    // Large enough that a turn takes a few, so the lane fills long before
    // the window is given and the read waits part way.
    const note = (content: string, created_at: number) =>
      eventDto(
        signed(author, {
          kind: 40007,
          content: `${content} ${"x".repeat(20_000)}`,
          created_at,
          tags: [["h", channel]],
        }),
      );
    const notes = Array.from({ length: 40 }, (_, i) =>
      note(`n${i}`, now + 2 + i * 10),
    );
    history.push(...notes);
    vi.setSystemTime((now + 700) * 1000);
    recover();
    // Part way: the window's bound is saved, with what it gave as heard.
    const saved = () =>
      Object.values(readCheckpoints(storage)).find(
        (checkpoint) => checkpoint.upper && checkpoint.heard?.length,
      );
    await vi.waitFor(() => expect(saved()).toBeDefined());
    await settle();
    expect(saved()?.after).toBeUndefined();
    const after = Math.max(
      ...(saved()?.heard ?? []).map(({ created_at }) => created_at),
    );
    expect(after).toBeLessThan(now + 2 + 39 * 10);
    // Then one is stored late, older than the last given but in the overlap.
    history.push(note("late", now + 105));
    expect(now + 105).toBeLessThan(after);
    expect(first.length).toBeGreaterThan(0);
    connect(false);
    release();
    const second = await setup({
      storage,
      identities: [echo],
      history: [...history],
    });
    second.recover();
    await settle();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();
    const again = heard(second.run).map(
      (content) => content.split(" ")[0] ?? "",
    );
    expect(again.filter((content) => content === "late")).toEqual(["late"]);
    // None given before the restart is given again; the rest come once.
    expect(again.filter((content) => content !== "late").sort()).toEqual(
      notes
        .filter(({ created_at }) => created_at > after)
        .map(({ created_at }) => `n${(created_at - now - 2) / 10}`)
        .sort(),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("gives no live message again after a restart when a polled watch hears more than it keeps", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/chat": { ...chat["watch/chat"], channels: "all" },
        "watch/channel": null,
      },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    // More than a stream keeps as heard, inside one overlap, while polls run.
    const sent: ReturnType<typeof posted>[] = [];
    for (let index = 0; index < 300; index++) {
      const live = relayed(`live ${index}`, nowSeconds());
      first.history.push(live);
      sent.push(live);
      first.emit({ events: [live], channelId: channel });
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(heard(first.run).length).toBeGreaterThan(0);
    first.connect(false);
    const second = await setup({ storage, identities: [echo], history: sent });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(heard(second.run)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
