import { beforeAll, describe, expect, it, vi } from "vitest";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { keypair, message } from "../relay/testing";
import type { Delivery } from "./service";
import { readCheckpoints } from "./catch-up";
import { memoryStorage } from "./test-fakes";
import {
  bot,
  channel,
  dm,
  event,
  lobby,
  other,
  plaza,
  viewer,
} from "./service-testing";
import { echo, setup, showAttention } from "./service-setup";
import {
  deploy,
  settle,
  fakeJev,
  yes,
  everything,
  woke,
  chat,
  author,
  ownerMessage,
  posted,
  heard,
  turns,
  catchUpReads,
  mentionReads,
  nowSeconds,
  watchCheckpoints,
  type Answer,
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

describe("a polled watch hearing ten messages a second", () => {
  const start = 1_000_000_000;
  let batches: RelayEvent[][];
  beforeAll(() => {
    // Signed relay fixtures are setup, not part of the test's time budget:
    // signing these 600 took most of it. Each second's ten carry the second
    // the test's clock reads when they are sent.
    batches = Array.from({ length: 60 }, (_, second) =>
      Array.from({ length: 10 }, (_, index) =>
        posted(`live ${second}.${index}`, start / 1000 + 2 + second),
      ),
    );
  });
  it("gives no live message again after a restart when a polled watch hears more between reads than it keeps", async () => {
    vi.useFakeTimers({ now: start });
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
      // Ten a second: more than it keeps as heard between two reads.
      const sent: RelayEvent[] = [];
      for (const batch of batches) {
        expect(batch[0]?.created_at).toBe(nowSeconds());
        first.history.push(...batch);
        sent.push(...batch);
        first.emit({ events: batch, channelId: channel });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(heard(first.run).length).toBeGreaterThan(0);
      first.connect(false);
      const second = await setup({
        storage,
        identities: [echo],
        history: sent,
      });
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(heard(second.run)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("reads what a route missed while it was down, though it comes back between reads", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { service, run, history, recover, storage, unrouted, session } =
      await setup({ identities: [echo] });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    // When each read of a kind live does not hear reads up to, and when.
    const notes: { until?: number | undefined; at: number }[] = [];
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation();
    read.mockImplementation((filters, options) => {
      if (filters[0]?.kinds?.includes(30023))
        notes.push({ until: filters[0].until, at: nowSeconds() });
      return original ? original(filters, options) : Promise.resolve([]);
    });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        ...chat,
        "watch/channel": null,
        "watch/notes": { ...chat["watch/chat"], kinds: [30023] },
      },
    });
    await settle();
    vi.setSystemTime((now + 1) * 1000);
    recover();
    await settle();
    unrouted.add(channel);
    await vi.advanceTimersByTimeAsync(5_000);
    // Sent while the route was down, and past what its replay sends again.
    history.push(posted("while the route was down", now + 8));
    await vi.advanceTimersByTimeAsync(10_000);
    unrouted.delete(channel);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await settle();
    expect(heard(run)).toEqual(["while the route was down"]);
    const chats = Object.entries(readCheckpoints(storage)).filter(([key]) =>
      key.includes("watch/chat"),
    );
    expect(chats.map(([, { through }]) => through >= now + 8)).toEqual([true]);
    // Reading the stream that came back up to now does not take the others
    // past their lag behind now.
    expect(notes.length).toBeGreaterThan(0);
    for (const { until, at } of notes)
      expect(until).toBeLessThanOrEqual(Math.max(now + 1, at - 10));
  } finally {
    vi.useRealTimers();
  }
});

describe("catch-up lane capacity", () => {
  let now: number;
  let events: RelayEvent[];
  beforeAll(() => {
    now = nowSeconds();
    // Signed relay fixtures are setup, not part of the queue's time budget.
    events = Array.from({ length: 640 }, (_, i) =>
      posted(`m${i}`, now + 1 + i),
    );
  });
  it("catches up no faster than its Interest's lane takes turns, so none is dropped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
    try {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const caught: number[] = [];
      const { service, history, recover, storage } = await setup({
        identities: [echo],
        runOnce: async ({ delivery }) => {
          const { trigger } = delivery;
          if (trigger.type === "catch-up") caught.push(trigger.events.length);
          if (caught.length === 1) await blocked;
          return { ok: true };
        },
      });
      vi.setSystemTime(now * 1000);
      await service.save(bot, {
        attentionEnabled: true,
        attention: { ...chat, "watch/channel": null },
      });
      await settle();
      vi.setSystemTime((now + 1_000) * 1000);
      // Ten turns of 64: one runs, and its lane keeps eight waiting.
      history.push(...events);
      recover();
      // Nine turns are handed on, the last at the end of its 576th event.
      const progress = () =>
        watchCheckpoints(storage).map(
          ({ through, after }) => after?.created_at ?? through,
        )[0] ?? 0;
      await vi.waitFor(() =>
        expect(progress()).toBeGreaterThanOrEqual(now + 576),
      );
      expect(caught).toHaveLength(1);
      release();
      await vi.waitFor(() => expect(caught).toHaveLength(10), {
        timeout: 5_000,
      });
      expect(caught).toEqual(Array<number>(10).fill(64));
    } finally {
      vi.useRealTimers();
    }
  });
});

it("gives a missed event to more of one Interest's watches than its lane holds, as room comes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const caught: string[] = [];
    const { service, history, recover } = await setup({
      identities: [echo],
      runOnce: async ({ delivery }) => {
        const { trigger } = delivery;
        if (trigger.type === "catch-up") caught.push(trigger.slug);
        if (caught.length === 1) await blocked;
        return { ok: true };
      },
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    // Ten watches in one Interest: one turn runs, and its lane keeps eight.
    const slugs = Array.from({ length: 10 }, (_, i) => `watch/chat${i}`);
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        ...Object.fromEntries(slugs.map((slug) => [slug, chat["watch/chat"]])),
      },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    history.push(posted("missed", now + 30));
    recover();
    await vi.waitFor(() => expect(caught).toHaveLength(1));
    await settle();
    release();
    await vi.waitFor(() => expect(caught).toHaveLength(10), {
      timeout: 5_000,
    });
    expect(caught.sort()).toEqual(slugs);
  } finally {
    vi.useRealTimers();
  }
}, 10_000);

it("keeps an Interest's room for a catch-up being classified, so live events cannot drop it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const jev = fakeJev();
    let answer!: (value: Answer) => void;
    jev.decide.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ran: string[] = [];
    const { service, history, recover, emit } = await setup({
      jev,
      identities: [echo],
      runOnce: async ({ delivery }) => {
        const { trigger } = delivery;
        ran.push(
          trigger.type === "watch" ? (trigger.event.id[0] ?? "") : trigger.type,
        );
        if (ran.length === 1) await blocked;
        return { ok: true };
      },
    });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": {
          ...chat["watch/chat"],
          classifier: {
            questions: {
              deploy: { question: "Is it about a deploy?", threshold: 0.5 },
            },
          },
        },
        // Live only, in the same Interest.
        "watch/likes": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [channel],
          kinds: [7],
        },
      },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    history.push(posted("missed", now + 30));
    recover();
    // The catch-up turn is being classified, and its checkpoint is past it.
    await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
    await settle();
    // One runs; of the eight that then wait, the catch-up keeps one.
    const likes = Array.from({ length: 9 }, (_, i) =>
      event(`${i}`, { kind: 7, created_at: now + 61 + i }),
    );
    emit({ events: likes.slice(0, 1) });
    await vi.waitFor(() => expect(ran).toEqual(["0"]));
    emit({ events: likes.slice(1) });
    await settle();
    answer(yes);
    await settle();
    release();
    await vi.waitFor(() => expect(ran).toContain("catch-up"));
    await settle();
    expect(ran).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "catch-up"]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not give a missed event again after a restart to watches that had it before the rest", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const caught: string[] = [];
    const first = await setup({
      storage,
      identities: [echo],
      runOnce: async ({ delivery }) => {
        const { trigger } = delivery;
        if (trigger.type === "catch-up") caught.push(trigger.slug);
        // The first finishes; the second holds its lane.
        if (caught.length > 1) await new Promise(() => {});
        return { ok: true };
      },
    });
    vi.setSystemTime(start * 1000);
    const slugs = Array.from({ length: 10 }, (_, i) => `watch/chat${i}`);
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        ...Object.fromEntries(slugs.map((slug) => [slug, chat["watch/chat"]])),
      },
    });
    await settle();
    vi.setSystemTime((start + 60) * 1000);
    const missed = posted("missed", start + 30);
    first.history.push(missed);
    first.recover();
    await vi.waitFor(() => expect(caught).toHaveLength(2));
    // Closed while the event has gone to only some of its watches.
    first.connect(false);
    vi.setSystemTime((start + 90) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [missed],
    });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalled());
    await settle();
    await settle();
    // The first eight had it, the one that finished included; the queued
    // ones are lost on quit, as any queued wake is.
    expect(caught[0]).toBe("watch/chat0");
    expect(turns(second.run).sort()).toEqual([
      "catch-up watch/chat8 1",
      "catch-up watch/chat9 1",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for a confirmed roster before catching up, saving no progress past what it has not heard", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, history, recover, confirm, session, storage } =
      await setup({ identities: [echo] });
    const now = nowSeconds();
    // Every channel: "saved" has only a roster loaded from disk.
    const watch = { ...chat["watch/chat"], channels: "all" as const };
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": null, "watch/chat": watch },
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime((now + 400) * 1000);
    // More missed messages than the roster hold keeps.
    const missed = Array.from({ length: 300 }, (_, i) => `m${i}`);
    for (const [i, content] of missed.entries())
      history.push(eventDto(message(author, "saved", content, now + 1 + i)));
    recover();
    await vi.advanceTimersByTimeAsync(5_000);
    // The window is read once, whole, and then waits on the roster.
    const reads = catchUpReads(session).length;
    expect(reads).toBe(20);
    expect(run).not.toHaveBeenCalled();
    const saved = () => Object.values(readCheckpoints(storage));
    expect(saved().some((checkpoint) => checkpoint.after)).toBe(false);
    confirm("saved", [viewer, bot]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(heard(run)).toEqual(missed);
    // 64 to a turn. Later reads, as live does not cover every channel, read
    // its newest again for events stored late, and give none twice.
    expect(run).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});

it("answers a mention catch-up reads from while it listened, not one from before", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const mention = (content: string, created_at: number) =>
      ownerMessage(channel, content, created_at, [["p", bot]]);
    const { service, run, history, recover } = await setup({
      identities: [echo],
      history: [mention("old", start - 10)],
    });
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    // Missed while the socket was down, live replay or not.
    vi.setSystemTime((start + 60) * 1000);
    history.push(mention("new", start + 30));
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(run)).toEqual(["new"]);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      trigger: { type: "mention" },
    });
    // Down for hours: only the last hour's mentions are answered.
    const later = start + 3 * 60 * 60;
    vi.setSystemTime(later * 1000);
    history.push(
      mention("hours ago", start + 120),
      mention("an hour ago", later - 60 * 60 - 5),
      mention("recent", later - 60),
    );
    recover();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await settle();
    expect(heard(run)).toEqual(["new", "recent"]);
  } finally {
    vi.useRealTimers();
  }
});

it("passes over replayed mentions older than an hour", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const { service, run, emit } = await setup({ identities: [echo] });
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    const later = start + 2 * 60 * 60;
    vi.setSystemTime(later * 1000);
    const replayed = (content: string, created_at: number) =>
      ownerMessage(channel, content, created_at, [["p", bot]]);
    emit({
      replay: true,
      channelId: channel,
      events: [replayed("stale", start + 200), replayed("fresh", later - 60)],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(run)).toEqual(["fresh"]);
  } finally {
    vi.useRealTimers();
  }
});

it("finds mentions the live subscription lost while it stayed connected", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, history, emit, session } = await setup({
      identities: [echo],
    });
    const start = nowSeconds();
    const mention = (content: string, created_at: number) =>
      ownerMessage("other", content, created_at, [["p", bot]]);
    // Mentions need no attention; the watch reads its channel.
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await vi.advanceTimersByTimeAsync(0);
    const heardLive = mention("heard live", start + 10);
    history.push(heardLive, mention("lost mention", start + 20));
    emit({ events: [heardLive], channelId: "other" });
    await vi.waitFor(() => expect(heard(run)).toEqual(["heard live"]));
    // Connected throughout: nothing but time says these were lost.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(heard(run)).toEqual(["heard live", "lost mention"]);
    expect(turns(run)).toEqual(["mention", "mention"]);
    expect(mentionReads(session)[0]).toMatchObject({
      kinds: [9, 40003, 40007, 46010],
      "#p": [bot],
    });
    // With attention off, mentions are still found.
    await service.save(bot, { attentionEnabled: false });
    await vi.advanceTimersByTimeAsync(0);
    history.push(mention("lost while off", nowSeconds()));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    expect(heard(run).at(-1)).toBe("lost while off");
    // One sent late, stamped before the last read, is still found.
    history.push(mention("sent late", nowSeconds() - 240));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4));
    expect(heard(run).at(-1)).toBe("sent late");
    // Later reads cover the same minutes again, and wake nothing.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(run).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps finding lost mentions while its watches are edited more often than it polls", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, history, session } = await setup({
      identities: [echo],
    });
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await vi.advanceTimersByTimeAsync(60_000);
    history.push(
      ownerMessage("other", "lost mention", nowSeconds(), [["p", bot]]),
    );
    // Each edit restarts the watches' catch-up, more often than it polls;
    // the mention poll goes on.
    for (let edit = 0; edit < 30; edit++) {
      await service.save(bot, {
        attention: {
          "watch/chat": {
            ...chat["watch/chat"],
            exclude_authors: [keypair().pubkey],
          },
        },
      });
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(heard(run)).toEqual(["lost mention"]);
    // An edit does not read mentions again: only the poll does.
    const reads = mentionReads(session).length;
    for (let edit = 0; edit < 10; edit++) {
      await service.save(bot, {
        attention: {
          "watch/chat": {
            ...chat["watch/chat"],
            exclude_authors: [keypair().pubkey],
          },
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(mentionReads(session).length - reads).toBeLessThanOrEqual(1);
  } finally {
    vi.useRealTimers();
  }
});

it("does not answer a mention again after other traffic pushed it out of what it saw", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { run, history, emit, session } = await setup({
      identities: [echo],
    });
    await vi.advanceTimersByTimeAsync(0);
    const mention = ownerMessage("other", "answered once", nowSeconds(), [
      ["p", bot],
    ]);
    history.push(mention);
    emit({ events: [mention], channelId: "other" });
    await vi.waitFor(() => expect(heard(run)).toEqual(["answered once"]));
    // More traffic, in its channel too, than the agent keeps as seen.
    const noise = (round: number) =>
      emit({
        events: Array.from({ length: 2100 }, (_, index) =>
          event(`${round}noise${String(index).padStart(4, "0")}`, {
            created_at: nowSeconds(),
            tags: [["h", "other"]],
          }),
        ),
        channelId: "other",
      });
    noise(1);
    await vi.advanceTimersByTimeAsync(0);
    // Neither a live copy sent again nor a catch-up read covering it again
    // answers it.
    emit({ events: [mention], channelId: "other" });
    await vi.advanceTimersByTimeAsync(0);
    let reads = mentionReads(session).length;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(mentionReads(session).length).toBeGreaterThan(reads);
    expect(heard(run)).toEqual(["answered once"]);
    // One that only catch-up found is remembered the same way.
    history.push(
      ownerMessage("other", "found once", nowSeconds(), [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() =>
      expect(heard(run)).toEqual(["answered once", "found once"]),
    );
    noise(2);
    await vi.advanceTimersByTimeAsync(0);
    reads = mentionReads(session).length;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(mentionReads(session).length).toBeGreaterThan(reads);
    expect(heard(run)).toEqual(["answered once", "found once"]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not answer a mention again that a waiting catch-up read before live gave it", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { run, history, emit, session } = await setup({
      identities: [echo],
      timeoutMs: 30 * 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    // Each turn waits until it is let go, so the mention queue stays full.
    const turnsWaiting: (() => void)[] = [];
    run.mockImplementation(
      () => new Promise<void>((resolve) => turnsWaiting.push(resolve)),
    );
    const mention = (content: string) =>
      ownerMessage("other", content, nowSeconds(), [["p", bot]]);
    const fill = (round: number) =>
      emit({
        events: Array.from({ length: 33 }, (_, index) =>
          mention(`queued ${round}.${index}`),
        ),
        channelId: "other",
      });
    fill(1);
    await vi.advanceTimersByTimeAsync(0);
    // The first turn starting freed a place.
    fill(2);
    await vi.advanceTimersByTimeAsync(0);
    // Catch-up reads one the live subscription lost, and waits for room.
    const late = mention("late");
    history.push(late);
    const reads = mentionReads(session).length;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(mentionReads(session).length).toBeGreaterThan(reads);
    // Live gives it the room one finished turn frees, then other traffic
    // pushes it out of what the agent saw.
    turnsWaiting.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    emit({ events: [late], channelId: "other" });
    await vi.advanceTimersByTimeAsync(0);
    emit({
      events: Array.from({ length: 2100 }, (_, index) =>
        event(`noise${String(index).padStart(4, "0")}`, {
          created_at: nowSeconds(),
          tags: [["h", "other"]],
        }),
      ),
      channelId: "other",
    });
    await vi.advanceTimersByTimeAsync(0);
    // Every turn finishes; catch-up goes on with what it read.
    run.mockImplementation(async () => {});
    for (const finish of turnsWaiting.splice(0)) finish();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(heard(run).filter((content) => content === "late")).toEqual([
      "late",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps reading mentions while a watch's catch-up is stuck", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, history, session } = await setup({
      identities: [echo],
    });
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await vi.advanceTimersByTimeAsync(0);
    // Every watch read from here on never comes back.
    const read = vi.mocked(session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    read.mockImplementation((filters, options) =>
      filters[0]?.["#h"] ? new Promise(() => {}) : original(filters, options),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    history.push(
      ownerMessage("other", "still heard", nowSeconds(), [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(heard(run)).toEqual(["still heard"]));
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["its watch does not match it, nothing", [7], []],
  ["its watch matches it, the watch", [9], ["watch"]],
] as const)(
  "gives no mention turn from a channel the app hears only for a watch: when %s wakes",
  async (_, kinds, types) => {
    const { service, run, emit, attended } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/plaza": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [plaza],
          kinds: [...kinds],
        },
      },
    });
    await vi.waitFor(() => expect([...attended].flat()).toContain(plaza));
    // Without the watch, the app would not hear plaza: it is neither joined
    // nor opened. A mention in a channel the owner is in still wakes it.
    emit({
      events: [
        event("plaza", {
          pubkey: viewer,
          tags: [
            ["h", plaza],
            ["p", bot],
          ],
        }),
        event("open", {
          pubkey: viewer,
          tags: [
            ["h", channel],
            ["p", bot],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1 + types.length));
    await settle();
    expect(
      run.mock.calls.map(([delivery]) => [
        delivery.trigger.type,
        delivery.trigger.type === "mention" || delivery.trigger.type === "watch"
          ? delivery.trigger.event.id.replace(/0+$/, "")
          : undefined,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["mention", "open"],
        ...types.map((type) => [type, "plaza"]),
      ]),
    );
    expect(run).toHaveBeenCalledTimes(1 + types.length);
  },
);

it("wakes a watch turned back on for nothing its channel's new route replays from the time it was off", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, attended } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const watch = {
      type: "event",
      interest_id: "default",
      enabled: true,
      since: 1,
      channels: [plaza],
      kinds: [],
    } as const;
    const enable = (enabled: boolean) =>
      service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/plaza": { ...watch, enabled } },
      });
    const kept = () => [...attended].flat().includes(plaza);
    await enable(true);
    await vi.waitFor(() => expect(kept()).toBe(true));
    await vi.advanceTimersByTimeAsync(10_000);
    // Off: its channel is no longer kept live, so nothing there is heard.
    await enable(false);
    await vi.waitFor(() => expect(kept()).toBe(false));
    await vi.advanceTimersByTimeAsync(30_000);
    const off = Math.floor(Date.now() / 1000);
    await vi.advanceTimersByTimeAsync(30_000);
    await enable(true);
    await vi.waitFor(() => expect(kept()).toBe(true));
    await vi.advanceTimersByTimeAsync(1_000);
    const on = Math.floor(Date.now() / 1000);
    // The new route sends its last minutes again: one sent while the watch
    // was off, and one since.
    emit({
      replay: true,
      channelId: plaza,
      events: [
        event("off", { created_at: off, tags: [["h", plaza]] }),
        event("fresh", { created_at: on + 1, tags: [["h", plaza]] }),
      ],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(woke(run)).toEqual(["fresh"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes a watch turned on while a replay waits for room for nothing from before it started", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, attended } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const watch = {
      type: "event",
      interest_id: "default",
      since: 1,
      channels: [plaza],
      kinds: [],
    } as const;
    const save = (late: boolean) =>
      service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/early": { ...watch, enabled: true },
          "watch/late": { ...watch, enabled: late },
        },
      });
    const by = (slug: string) =>
      run.mock.calls.flatMap(([input]) => {
        const { trigger } = input as {
          trigger: { slug?: string; event: RelayEvent };
        };
        return trigger.slug === slug
          ? [trigger.event.id.replace(/0+$/, "")]
          : [];
      });
    await save(false);
    await vi.waitFor(() => expect([...attended].flat()).toContain(plaza));
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 80 }, (_, index) => `w${index}x`);
    emit({
      replay: true,
      channelId: plaza,
      events: ids.map((id) =>
        event(id, { created_at: sent, tags: [["h", plaza]] }),
      ),
    });
    await vi.advanceTimersByTimeAsync(0);
    // More than the agent takes at once: the rest wait for room.
    expect(by("watch/early").length).toBeLessThan(80);
    await vi.advanceTimersByTimeAsync(5_000);
    await save(true);
    await vi.advanceTimersByTimeAsync(1_000);
    const on = Math.floor(Date.now() / 1000);
    emit({
      replay: true,
      channelId: plaza,
      events: [event("after", { created_at: on + 1, tags: [["h", plaza]] })],
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(by("watch/early")).toHaveLength(81);
    expect(by("watch/late")).toEqual(["after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes a watch turned on while a replay waits for its roster for nothing from before it started", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, confirm } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const watch = {
      type: "event",
      interest_id: "default",
      since: 1,
      channels: "all",
      kinds: [],
    } as const;
    const save = (late: boolean) =>
      service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/early": { ...watch, enabled: true },
          "watch/late": { ...watch, enabled: late },
        },
      });
    const by = (slug: string) =>
      run.mock.calls.flatMap(([input]) => {
        const { trigger } = input as {
          trigger: { slug?: string; event: RelayEvent };
        };
        return trigger.slug === slug
          ? [trigger.event.id.replace(/0+$/, "")]
          : [];
      });
    await save(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = Math.floor(Date.now() / 1000);
    emit({
      replay: true,
      events: [event("held", { created_at: sent, tags: [["h", "saved"]] })],
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await save(true);
    await vi.advanceTimersByTimeAsync(1_000);
    confirm("saved", [viewer, bot]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(by("watch/early")).toEqual(["held"]);
    expect(by("watch/late")).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("answers a replayed mention that waited for room as it arrived, though its channel was closed since", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, attended, opened } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/plaza": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [plaza],
          kinds: [7],
        },
      },
    });
    await vi.waitFor(() => expect([...attended].flat()).toContain(plaza));
    // The owner has plaza open, so the app hears it for the owner.
    opened.add(plaza);
    const now = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 70 }, (_, index) => `m${index}x`);
    emit({
      replay: true,
      events: [
        ...ids.map((id) =>
          event(id, {
            pubkey: viewer,
            created_at: now + 1,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ),
        event("plaza", {
          pubkey: viewer,
          created_at: now + 1,
          tags: [
            ["h", plaza],
            ["p", bot],
          ],
        }),
      ],
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // Some wait for the next rate window, plaza's last among them.
    expect(woke(run)).not.toContain("plaza");
    expect(run.mock.calls.length).toBeLessThan(ids.length + 1);
    // Closed while it waits; the watch still keeps plaza live.
    opened.delete(plaza);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(woke(run)).toContain("plaza");
    expect(
      run.mock.calls.find(
        ([delivery]) =>
          delivery.trigger.type === "mention" &&
          delivery.trigger.event.id.startsWith("plaza"),
      ),
    ).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("lets a stale replayed mention through a full mention lane without holding up the rest", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, attended } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/plaza": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [plaza],
          kinds: [7],
        },
      },
    });
    await vi.waitFor(() => expect([...attended].flat()).toContain(plaza));
    const start = Math.floor(Date.now() / 1000);
    // Two hours on, a mention from just after it started listening is stale.
    vi.setSystemTime((start + 2 * 60 * 60) * 1000);
    const now = Math.floor(Date.now() / 1000);
    const addressed = (id: string, created_at: number) =>
      event(id, {
        pubkey: viewer,
        created_at,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      });
    // Fresh mentions fill this minute's mention runs.
    emit({
      replay: true,
      events: Array.from({ length: 60 }, (_, index) =>
        addressed(`m${index}x`, now + 1),
      ),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // A stale one needs no room, so the watch's event behind it is not held.
    emit({
      replay: true,
      events: [
        addressed("stale", start + 10),
        event("plaza", {
          pubkey: viewer,
          created_at: now + 1,
          kind: 7,
          tags: [["h", plaza]],
        }),
      ],
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(woke(run)).toContain("plaza");
    expect(woke(run)).not.toContain("stale");
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["the owner's app knew it", false, false, "mention"],
  ["only agents' lookups found it", true, false, "catch-up"],
  [
    "only agents' lookups found it when read, though the owner's did since",
    true,
    true,
    "catch-up",
  ],
] as const)(
  "answers a mention catch-up reads in a public channel only if %s",
  async (_, learnedOnly, learnedSince, type) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = nowSeconds();
      const { service, run, history, recover, learned, session } = await setup({
        identities: [echo],
      });
      if (learnedSince) {
        // The owner's own lookup finds it right after the watch's read asks;
        // the mention read before it leaves it to the watches.
        let read = false;
        const readRemote = vi.mocked(session.readRemote);
        const original = readRemote.getMockImplementation() as NonNullable<
          ReturnType<typeof readRemote.getMockImplementation>
        >;
        readRemote.mockImplementation(async (filters, options) => {
          const events = await original(filters, options);
          // The read of every channel, which finds it for the watch.
          if (!filters[0]?.["#p"] && !filters[0]?.["#h"]) read = true;
          return events;
        });
        const unattended = session.unattended.bind(session);
        vi.spyOn(session, "unattended").mockImplementation((id, live) => {
          const result = unattended(id, live);
          if (read && id === plaza && !live) learned.delete(plaza);
          return result;
        });
      }
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/all": { ...chat["watch/chat"], channels: "all" },
        },
      });
      await settle();
      if (learnedOnly) learned.add(plaza);
      vi.setSystemTime((start + 60) * 1000);
      history.push(ownerMessage(plaza, "new", start + 30, [["p", bot]]));
      recover();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await settle();
      expect(heard(run)).toEqual(["new"]);
      expect(run.mock.calls[0]?.[0]).toMatchObject({ trigger: { type } });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("answers anyone's mention in a group DM its owner can't read, which no watch hears", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await setup({ identities: [echo] });
    const authority = "f".repeat(64);
    const hidden = "agent-only-dm";
    const facts = [
      event("hidden-meta", {
        kind: 39000,
        pubkey: authority,
        tags: [["d", hidden], ["private"], ["hidden"], ["t", "dm"]],
      }),
      event("hidden-roster", {
        kind: 39002,
        pubkey: authority,
        tags: [
          ["d", hidden],
          ["p", bot],
          ["p", author.pubkey],
          ["p", other],
        ],
      }),
    ];
    for (const fact of facts) proven.add(fact);
    const asked: RelayEvent[] = [];
    f.native.query.mockImplementation(async (_agent, filters) =>
      filters.flatMap((raw) => {
        const filter = raw as ReadFilter;
        if (filter.kinds?.includes(39000)) return facts;
        return filter["#p"] && !filter.before_id
          ? asked.filter(
              ({ created_at }) =>
                created_at >= (filter.since ?? 0) &&
                created_at <= (filter.until ?? Infinity),
            )
          : [];
      }),
    );
    Object.assign(f.session, { relayAuthor: authority });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/all": { ...chat["watch/chat"], channels: "all" } },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    asked.push(
      eventDto(
        message(author, hidden, "Echo, help", nowSeconds(), [["p", bot]]),
      ),
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(turns(f.run)).toEqual(["mention"]);
    expect(heard(f.run)).toEqual(["Echo, help"]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps reading mentions while a full Interest waits for a mention only its watches hear", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const watched: string[] = [];
    const { service, run, history, emit, learned } = await setup({
      identities: [echo],
      runOnce: async ({ delivery }) => {
        const { trigger } = delivery;
        if (trigger.type === "watch" || trigger.type === "catch-up") {
          watched.push(
            ...(trigger.type === "watch"
              ? [trigger.event.content]
              : trigger.events.map(({ event }) => event.content)),
          );
          if (watched.length === 1) await blocked;
        }
        return { ok: true };
      },
    });
    const mentions = () =>
      run.mock.calls.flatMap(([input]) =>
        input.trigger.type === "mention" ? [input.trigger.event.content] : [],
      );
    // Ten watches of one Interest, of every channel.
    await service.save(bot, {
      attentionEnabled: true,
      attention: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `watch/all${i}`,
          { ...chat["watch/chat"], channels: "all" },
        ]),
      ),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    // One of them runs and holds its lane; the rest fill the Interest.
    emit({ events: [message(author, channel, "fills", nowSeconds())] });
    await vi.waitFor(() => expect(watched).toEqual(["fills"]));
    await vi.advanceTimersByTimeAsync(60_000);
    // Live loses one that names the agent in a public channel only agents'
    // lookups know, which only the watches hear, and then an ordinary
    // mention.
    learned.add(plaza);
    history.push(ownerMessage(plaza, "watched", nowSeconds(), [["p", bot]]));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    // So does one that names it from someone who can't direct it.
    history.push(
      eventDto(message(author, channel, "theirs", nowSeconds(), [["p", bot]])),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    history.push(
      ownerMessage("other", "lost mention", nowSeconds(), [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    // The mention is answered while the Interest is still full.
    await vi.waitFor(() => expect(mentions()).toEqual(["lost mention"]));
    expect(watched).toEqual(["fills"]);
    // Room opens, and the watches' own pass gives them the ones only they hear.
    release();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() =>
      expect([...watched, ...heard(run)]).toEqual(
        expect.arrayContaining(["watched", "theirs"]),
      ),
    );
    expect(mentions()).toEqual(["lost mention"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes nothing from the time no plugin showed its attention", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, run, history, recover, watching, ctx } = await setup({
      identities: [echo],
    });
    const start = nowSeconds();
    await service.save(bot, { attentionEnabled: true, attention: chat });
    await settle();
    vi.setSystemTime((start + 5) * 1000);
    await watching?.dispose();
    history.push(posted("while hidden", start + 5));
    await showAttention(ctx, "two");
    // A reconnect a minute later catches up from when it was shown again.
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

it("wakes nothing from the time its watch was off, also when it is turned on after a restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    await first.service.save(bot, {
      attention: { "watch/chat": { ...chat["watch/chat"], enabled: false } },
    });
    first.history.push(posted("while off", start + 10));
    // Still off a while later, then the app quits.
    vi.setSystemTime((start + 20) * 1000);
    first.recover();
    await settle();
    first.connect(false);
    // Turned on again elsewhere while this copy was closed.
    const saved = storage.getItem(`buzz.agent.v1:${bot}`) ?? "";
    expect(saved).toContain('"enabled":false');
    storage.setItem(
      `buzz.agent.v1:${bot}`,
      saved.replace('"enabled":false', '"enabled":true'),
    );
    vi.setSystemTime((start + 60) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("after", start + 30)],
    });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(second.run)).toEqual(["after"]);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes a watch only for channels the agent may read, even when it watches all", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/everything": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [],
      },
    },
  });
  emit({
    events: [
      // The owner's own channel, one whose roster is unknown, and no channel.
      event("secret", { tags: [["h", "private"]] }),
      event("unknown", { tags: [["h", "elsewhere"]] }),
      event("bare", { kind: 1, tags: [] }),
      event("open"),
      // Public channels anyone may read, though the agent is in neither.
      event("lobby", { tags: [["h", lobby]] }),
      event("plaza", { tags: [["h", plaza]] }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  await settle();
  expect(run).toHaveBeenCalledTimes(3);
  expect(woke(run)).toEqual(["open", "lobby", "plaza"]);
});

it("listens in a public channel it is not in, but delivers a watch's turn only where it is a member", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const watch = {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    channels: [lobby],
    kinds: [9],
  } as const;
  await service.save(bot, {
    attention: {
      "watch/here": { ...watch, channel },
      "watch/there": { ...watch, channel: lobby },
    },
  });
  emit({ events: [event("hello", { tags: [["h", lobby]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  // An addressed watch's turn runs in its channel.
  const trigger = run.mock.calls[0]?.[0].trigger as {
    channel?: string;
    text?: string;
  };
  expect(trigger.channel).toBe(channel);
  expect(trigger.text).toContain('watch "here"');
});

it("does not listen in a public channel it is not in that is hidden or a DM", async () => {
  const { service, run, emit, session } = await setup();
  const hidden = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
  const dm = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
  const get = session.channels.get;
  vi.spyOn(session.channels, "get").mockImplementation((id: string) =>
    id === hidden || id === dm
      ? ({
          id,
          name: id,
          visibility: "public",
          readOnly: true,
          members: [other],
          ...(id === hidden ? { hidden: true } : { channelType: "dm" }),
        } as never)
      : get?.(id),
  );
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/public": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: [hidden, dm, plaza],
        kinds: [9],
      },
    },
  });
  emit({
    events: [
      event("hidden", { tags: [["h", hidden]] }),
      event("dm", { tags: [["h", dm]] }),
      event("plaza", { tags: [["h", plaza]] }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await settle();
  expect(woke(run)).toEqual(["plaza"]);
});

it.each([
  ["saved public", "private", []],
  ["saved public", "public", ["lobby"]],
  ["saved private", "public", ["lobby"]],
  ["not read yet", "public", ["lobby"]],
] as const)(
  "holds an event of a channel it is not in while the metadata is %s, then hears it as fresh metadata says (%s)",
  async (saved, fresh, wakes) => {
    const { service, run, emit, session, confirm } = await setup();
    // The owner's roster is fresh, and the agent is not in it. The relay has
    // not confirmed the channel's metadata yet.
    let metadata: "saved" | "private" | "public" = "saved";
    const list = session.channels.list;
    vi.spyOn(session.channels, "list").mockImplementation(() => {
      const current = list();
      return {
        ...current,
        channels: current.channels.map((row) => {
          if (row.id !== lobby) return row;
          const { visibility: _, ...rest } = row;
          if (metadata === "private") return rest;
          if (metadata === "public")
            return { ...rest, visibility: "public" as const };
          if (saved === "not read yet")
            return { ...rest, metadataPending: true };
          return {
            ...rest,
            ...(saved === "saved public"
              ? { visibility: "public" as const }
              : {}),
            metadataCached: true as const,
          };
        }),
      };
    });
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true, attention: everything });
    emit({ events: [event("lobby", { tags: [["h", lobby]] })] });
    await settle();
    expect(run).not.toHaveBeenCalled();
    metadata = fresh;
    confirm(lobby, [viewer]);
    await settle();
    if (wakes.length)
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(woke(run)).toEqual(wakes);
  },
);

it("holds a public channel's catch-up until its metadata is known, and hears it in a watch of every channel", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { service, run, history, recover, storage, pending, session } =
      await setup({ identities: [echo] });
    const now = nowSeconds();
    vi.setSystemTime(now * 1000);
    const watch = { ...chat["watch/chat"], channels: [plaza] };
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": null, "watch/plaza": watch },
    });
    await settle();
    vi.setSystemTime((now + 60) * 1000);
    history.push(eventDto(message(author, plaza, "missed", now + 30)));
    // Read now, it would come back empty: the session drops a channel's
    // events until it knows the channel.
    pending.add(plaza);
    recover();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(heard(run)).toEqual([]);
    expect(watchCheckpoints(storage).map(({ through }) => through)).toEqual([
      now,
    ]);
    pending.delete(plaza);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await settle();
    expect(heard(run)).toEqual(["missed"]);
    // A watch of every channel hears it too, though it is not live, from the
    // read of what live does not cover.
    await service.save(bot, {
      attention: {
        "watch/plaza": null,
        "watch/all": { ...chat["watch/chat"], channels: "all" },
      },
    });
    await settle();
    const later = nowSeconds();
    history.push(eventDto(message(author, plaza, "posted", later + 1)));
    await vi.advanceTimersByTimeAsync(45_000);
    await settle();
    await settle();
    expect(heard(run)).toEqual(["missed", "posted"]);
    // Its read asks the session to resolve the channels it finds.
    expect(
      vi
        .mocked(session.readRemote)
        .mock.calls.filter(([filters]) => filters[0]?.until !== undefined)
        .map(([filters, options]) => [
          !!filters[0]?.["#h"],
          !!options?.resolveChannels,
        ]),
    ).toContainEqual([false, true]);
  } finally {
    vi.useRealTimers();
  }
});

it("holds a public channel's catch-up after a restart, before it is attended, until its metadata is known", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    vi.setSystemTime(start * 1000);
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/plaza": { ...chat["watch/chat"], channels: [plaza] },
      },
    });
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    // Restarted: the session does not know plaza yet.
    const second = await setup({
      storage,
      identities: [echo],
      history: [eventDto(message(author, plaza, "missed", start + 30))],
      pendingChannels: [plaza],
    });
    await settle();
    await settle();
    second.pending.delete(plaza);
    vi.setSystemTime((start + 90) * 1000);
    second.recover();
    await settle();
    await settle();
    await settle();
    expect(heard(second.run)).toEqual(["missed"]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the channels its enabled watches name live while attention is on", async () => {
  const { service, attended, ctx } = await setup({ attention: false });
  await service.create({ type: "example/echo", name: "Echo" });
  const watch = {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    kinds: [9],
  } as const;
  await service.save(bot, {
    attention: {
      "watch/plaza": { ...watch, channels: [plaza, channel] },
      "watch/all": { ...watch, channels: "all" },
      "watch/off": { ...watch, enabled: false, channels: [lobby] },
    },
  });
  await settle();
  expect([...attended]).toEqual([]);
  const watching = showAttention(ctx, "two");
  await watching;
  await settle();
  // A watch of "all" hears what the session listens to already.
  expect([...attended].map((ids) => [...ids].sort())).toEqual([
    [channel, plaza].sort(),
  ]);
  await watching.dispose();
  await settle();
  expect([...attended]).toEqual([]);
});

it("keeps a channel live while its watches change, never dropping one both sets name", async () => {
  const { service, attended } = await setup();
  // What is attended after each attend or stop, in order.
  const seen: string[][] = [];
  const union = () => [...new Set([...attended].flat())].sort();
  const add = attended.add.bind(attended);
  const remove = attended.delete.bind(attended);
  attended.add = (ids) => {
    add(ids);
    seen.push(union());
    return attended;
  };
  attended.delete = (ids) => {
    const removed = remove(ids);
    seen.push(union());
    return removed;
  };
  await service.create({ type: "example/echo", name: "Echo" });
  const watch = {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    kinds: [9],
  } as const;
  await service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/plaza": { ...watch, channels: [plaza] } },
  });
  await settle();
  expect(union()).toContain(plaza);
  expect(union()).not.toContain(lobby);
  seen.length = 0;
  await service.save(bot, {
    attention: { "watch/plaza": { ...watch, channels: [plaza, lobby] } },
  });
  await settle();
  expect(union()).toEqual(expect.arrayContaining([lobby, plaza]));
  expect(seen.length).toBeGreaterThan(0);
  for (const ids of seen) expect(ids).toContain(plaza);
});

it("keeps no channel live for an agent another copy of the app holds", async () => {
  const { service, attended, native, emit } = await setup();
  native.claim.mockResolvedValue(false);
  await service.create({ type: "example/echo", name: "Echo" });
  const watch = {
    type: "event",
    interest_id: "default",
    enabled: true,
    since: 1,
    kinds: [9],
  } as const;
  await service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/plaza": { ...watch, channels: [plaza] } },
  });
  emit({ events: [event("1", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalled());
  await settle();
  expect([...attended]).toEqual([]);
  // Once this copy holds it, its watched channels go live.
  native.claim.mockResolvedValue(true);
  emit({ events: [event("2", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect([...attended].flat()).toContain(plaza));
});

it("answers an unmentioned one-to-one DM as conversation even when a watch matches it", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/everything": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [],
      },
    },
  });
  // The watch covers the DM too, but the DM rule answers first: one mention,
  // no standalone watch turn for the same message.
  emit({ events: [event("direct", { pubkey: viewer, tags: [["h", dm]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "mention",
    event: { id: "direct".padEnd(64, "0") },
  });
  expect(run.mock.calls[0]?.[0].trigger).not.toHaveProperty("slug");
  // The same message in a stream channel is the watch's alone.
  emit({ events: [event("stream", { pubkey: viewer })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/everything",
    event: { id: "stream".padEnd(64, "0") },
  });
});

it("turns a new agent's attention on while a plugin shows it", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  expect(service.find(bot)?.attentionEnabled).toBe(true);
  // Its type's default watch wakes it with no switch to turn on.
  emit({ events: [deploy("one")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "watch",
    event: { id: "one".padEnd(64, "0") },
  });
});

it("drops a queued watch run whose watch was disabled before it ran", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  let release = () => {};
  run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  emit({
    events: [deploy("one"), deploy("two")],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const watch = service.find(bot)?.attention["watch/channel"]?.value;
  await service.save(bot, {
    attention: { "watch/channel": { ...watch, enabled: false } as never },
  });
  release();
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
});

it("drops a queued watch run when attention goes off and on, or its watch is replaced, before it ran", async () => {
  const { service, run, emit, watching, ctx } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const watch = service.find(bot)?.attention["watch/channel"]?.value;
  let release = () => {};
  const hold = () =>
    run.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
  hold();
  emit({
    events: [deploy("one"), deploy("two")],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await watching?.dispose();
  await showAttention(ctx, "two");
  release();
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  // A replacement that still matches is a new watch: the old one's work goes.
  hold();
  emit({
    events: [deploy("three"), deploy("four")],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await service.save(bot, {
    attention: {
      "watch/channel": { ...watch, name: "Replaced" } as never,
    },
  });
  release();
  await settle();
  expect(run).toHaveBeenCalledTimes(2);
  // New events still wake the replacement.
  emit({ events: [deploy("five")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
});

it("tells a run whose type queued its work that it is current while another community is selected", async () => {
  const { service, run, emit, second, select, watching } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  select(second.origin);
  expect(service.find(bot)).toBeUndefined();
  emit({ events: [deploy("one")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const delivery = run.mock.calls[0]?.[0] as Delivery;
  await settle();
  expect(delivery.current()).toBe(true);
  await watching?.dispose();
  expect(delivery.current()).toBe(false);
});

it("tells a run whose type queued its work whether that work is still current", async () => {
  const { service, run, emit, watching } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const watch = service.find(bot)?.attention["watch/channel"]?.value;
  emit({ events: [deploy("one")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const first = run.mock.calls[0]?.[0] as Delivery;
  // The run returned, as a type that queues its own work does.
  await settle();
  expect(first.current()).toBe(true);
  // An earlier turn tightened the watch: its event no longer matches.
  await service.save(bot, {
    attention: {
      "watch/channel": { ...watch, tags: { t: ["ship"] } } as never,
    },
  });
  expect(first.current()).toBe(false);
  await service.save(bot, {
    attention: { "watch/channel": watch as never },
  });
  emit({ events: [deploy("two")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  const second = run.mock.calls[1]?.[0] as Delivery;
  await settle();
  expect(second.current()).toBe(true);
  await watching?.dispose();
  expect(second.current()).toBe(false);
});

it("voids a handed-off timer occurrence once attention or the timer is reset", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, watching, ctx } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: null,
    expires_at: null,
  } as const;
  await service.save(bot, {
    attention: { "watch/channel": null, "watch/tick": timer },
  });
  await vi.advanceTimersByTimeAsync(65_000);
  expect(run).toHaveBeenCalledTimes(1);
  // The run returned, as a type that hands the turn to its own queue does.
  const first = run.mock.calls[0]?.[0] as Delivery;
  expect(first.current()).toBe(true);
  // Turned off and on again while the turn waits for a process.
  await watching?.dispose();
  await showAttention(ctx, "two");
  expect(first.current()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(2);
  const second = run.mock.calls[1]?.[0] as Delivery;
  expect(second.current()).toBe(true);
  // Disabled and rearmed while it waits: the old occurrence stays void.
  await service.save(bot, {
    attention: { "watch/tick": { ...timer, enabled: false } },
  });
  await service.save(bot, {
    attention: { "watch/tick": { ...timer, armed_at: 1_100 } },
  });
  expect(second.current()).toBe(false);
});

it("runs a spent timer again when its owner restarts it", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  let finish!: () => void;
  run.mockImplementationOnce(({ workingUntil }) =>
    workingUntil(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    ),
  );
  const once = {
    type: "timer",
    interest_id: "default",
    prompt: "once",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: 1,
    expires_at: null,
  } as const;
  await service.save(bot, { attention: { "watch/once": once } });
  await vi.advanceTimersByTimeAsync(65_000);
  expect(run).toHaveBeenCalledTimes(1);
  expect(service.find(bot)?.timers["watch/once"]).toMatchObject({ used: 1 });
  // Rearming alone keeps the spent budget; a restart grants a fresh one.
  await service.save(bot, {
    attention: { "watch/once": { ...once, armed_at: 1_065 } },
  });
  await vi.advanceTimersByTimeAsync(65_000);
  expect(run).toHaveBeenCalledTimes(1);
  await service.save(bot, {
    attention: { "watch/once": { ...once, armed_at: 1_130 } },
    restart: ["watch/once"],
  });
  finish();
  await vi.advanceTimersByTimeAsync(65_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("turns a stored keyword watch off at startup, and retries its notice after a failed turn", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const storage = memoryStorage();
  const first = await setup({ storage, identities: [echo] });
  await first.service.save(bot, { attentionEnabled: true });
  // Saved by a build that still had keywords, then the app quits.
  const key = `buzz.agent.v1:${bot}`;
  const record = JSON.parse(storage.getItem(key) ?? "{}");
  record.attention = {
    ...record.attention,
    "watch/w": {
      slug: "watch/w",
      value: {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [9],
        keywords: ["x"],
      },
      modifiedAt: 1,
    },
  };
  storage.setItem(key, JSON.stringify(record));
  const { service, run } = await setup({ storage, identities: [echo] });
  expect(service.find(bot)?.attention["watch/w"]?.value).toMatchObject({
    enabled: false,
  });
  expect(service.find(bot)?.attention["watch/fix-w"]?.value.type).toBe("timer");
  run.mockRejectedValueOnce(new Error("harness failed to start"));
  await vi.advanceTimersByTimeAsync(50_000);
  expect(run).not.toHaveBeenCalled();
  // The notice first runs a minute after startup, not an interval later.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(run).toHaveBeenCalledTimes(1);
  expect(service.find(bot)?.attention["watch/fix-w"]).toBeDefined();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("keeps an Interest while a watch still uses it", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await expect(
    service.save(bot, { attention: { "interest/default": null } }),
  ).rejects.toThrow(/use this Interest/);
  expect(service.find(bot)?.attention).toHaveProperty("interest/default");
  await service.save(bot, {
    attention: { "watch/channel": null, "interest/default": null },
  });
  expect(service.find(bot)?.attention).toEqual({});
});
