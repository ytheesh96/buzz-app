import { createAgentChoices, deletingAgent } from "./choices";
import { createAgentLibrary } from "./library";
import * as destinations from "../communities/destination";
import { Context } from "@deepseek-ai/cordis";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearDeletedDefaultAgent,
  forgetDefaultAgent,
} from "../solo/default-agent";
import { AgentConfigStore, type Subject } from "./agent-config";
import type { RelayEvent } from "../relay/events";
import type { AgentIdentity } from "./native";
import { AgentsService, type Delivery } from "./service";
import { fileStore } from "./state";
import { memoryStorage } from "./test-fakes";
import { STANDALONE_DEADLINE_MS } from "../agent-harness/standalone";
import { readTeams, writeTeams } from "./store";
import {
  bot,
  channel,
  event,
  fakeCommunities,
  fakeNative,
  fakeRelay,
  lobby,
  sibling,
  steps,
  viewer,
} from "./service-testing";
import {
  mentionAdmission,
  pastedMentionRecipient,
} from "../messages/mention-admission";
import type { ComposerSession } from "../messages/composer-session";
import { type Config, setup } from "./service-setup";
import {
  unfinishedDelete,
  UNFINISHED,
  settle,
  member,
  here,
  chat,
  hostedKey,
  cloud,
} from "./service.test-helpers";
import { leaveChannels, records } from "./service.test-mocks";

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

it("changes an agent's type between turns, carrying what the new type adopts", async () => {
  const { service, native, run, emit, ctx, storage } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const attention = service.find(bot)?.attention;
  await service.save(bot, { config: { reply: "Triage." } });
  const other = vi.fn<(delivery: Delivery<{ prompt: string }>) => void>();
  ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register<{ prompt: string; model: string }>({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: { prompt: "", model: "small" } }),
      adopt: (carry, saved) => ({
        ...saved,
        prompt: carry.instructions ?? saved.prompt,
      }),
      carry: ({ prompt }) => ({ instructions: prompt }),
      describeMigration: () => [
        { id: "model", label: "Model", isOverride: false },
        {
          id: "sessions",
          label: "Sessions",
          isOverride: false,
          unchangedKey: "thread",
        },
        {
          id: "equivalent",
          label: "Equivalent setting",
          isOverride: false,
          unchangedKey: "same",
        },
        { id: "destination", label: "Destination only", isOverride: false },
      ],
      run: other,
    });
  // Not while a turn, or the work it handed off, is still going.
  let finish = () => {};
  run.mockImplementationOnce(async ({ workingUntil }) =>
    workingUntil(new Promise<void>((resolve) => (finish = resolve))),
  );
  const mention = (id: string) =>
    event(id, {
      pubkey: viewer,
      tags: [
        ["h", channel],
        ["p", bot],
      ],
    });
  emit({ events: [mention("m1")], channelId: channel });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(service.previewRetype(bot, "other/relay")).toEqual({
    config: { prompt: "Triage.", model: "small" },
    moved: ["instructions"],
    dropped: ["workspace"],
    settings: [
      { id: "model", label: "Model", outcome: "reset" },
      { id: "thinking", label: "Thinking", outcome: "dropped" },
      { id: "sessions", label: "Sessions", outcome: "reset" },
    ],
  });
  expect(native.setType).not.toHaveBeenCalled();
  await expect(service.retype(bot, "other/relay")).rejects.toThrow(
    "Echo is answering",
  );
  expect(native.setType).not.toHaveBeenCalled();
  finish();
  await settle();
  vi.spyOn(storage, "set").mockRejectedValueOnce(
    new Error("QuotaExceededError"),
  );
  await expect(
    service.retype(bot, "other/relay", {
      config: { prompt: "Reviewed target", model: "large" },
    }),
  ).rejects.toThrow("QuotaExceededError");
  expect(native.setType.mock.calls).toEqual([
    [bot, "other/relay"],
    [bot, "example/echo"],
  ]);
  expect(service.find(bot)).toMatchObject({
    type: "example/echo",
    config: { reply: "Triage." },
  });
  native.setType.mockClear();
  native.claim.mockResolvedValueOnce(false);
  await expect(service.retype(bot, "other/relay")).rejects.toThrow(
    "Another copy of Buzz is running this agent",
  );
  expect(native.setType).not.toHaveBeenCalled();
  native.claim.mockRejectedValueOnce(new Error("claim unavailable"));
  await expect(service.retype(bot, "other/relay")).rejects.toThrow(
    "claim unavailable",
  );
  expect(native.setType).not.toHaveBeenCalled();
  let continueType = () => {};
  const typeGate = new Promise<void>((resolve) => (continueType = resolve));
  const persistType = native.setType.getMockImplementation();
  native.setType.mockImplementationOnce(async (...args) => {
    await typeGate;
    return persistType?.(...args);
  });
  // The workspace has no place in the new type, so it stays behind.
  const changing = service.retype(bot, "other/relay", {
    config: { prompt: "Reviewed target", model: "large" },
  });
  await vi.waitFor(() => expect(native.setType).toHaveBeenCalledOnce());
  await expect(service.retype(bot, "other/relay")).rejects.toThrow(
    "provider is already changing",
  );
  await expect(
    service.save(bot, { config: { reply: "Lost edit" } }),
  ).rejects.toThrow("provider is already changing");
  await service.save(bot, { attentionEnabled: true });
  emit({ events: [mention("m2")], channelId: channel });
  await settle();
  expect(other).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
  continueType();
  await expect(changing).resolves.toEqual(["workspace"]);
  expect(native.setType).toHaveBeenCalledWith(bot, "other/relay");
  expect(service.find(bot)).toMatchObject({
    type: "other/relay",
    config: { prompt: "Reviewed target", model: "large" },
    attention,
    attentionEnabled: true,
  });
  // The new type answers from now on.
  await vi.waitFor(() => expect(other).toHaveBeenCalledOnce());
  expect(other.mock.calls[0]?.[0].config).toEqual({
    prompt: "Reviewed target",
    model: "large",
  });
  expect(run).toHaveBeenCalledOnce();
  // Its own type, or one not available, changes nothing.
  expect(await service.retype(bot, "other/relay")).toEqual([]);
  await expect(service.retype(bot, "missing/type")).rejects.toThrow(
    "not available",
  );
  expect(native.setType).toHaveBeenCalledOnce();
});

it("sets and clears a picture through native, and publishes it", async () => {
  const { service, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  native.publishProfile.mockClear();
  const url = "https://relay.example/media/abc";
  await service.save(bot, { picture: url });
  expect(native.setPicture).toHaveBeenCalledWith(member(bot), url);
  expect(service.find(bot)?.picture).toBe(url);
  expect(native.publishProfile).toHaveBeenCalledWith(member(bot));
  // An unchanged picture is not saved again; an empty one clears it.
  await service.save(bot, { picture: url });
  expect(native.setPicture).toHaveBeenCalledOnce();
  await service.save(bot, { picture: "" });
  expect(native.setPicture).toHaveBeenLastCalledWith(member(bot), null);
  expect(service.find(bot)?.picture).toBeUndefined();
});

it("renames through native, and publishes profiles again on rename and reconnect", async () => {
  const { service, native, connect } = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  native.publishProfile.mockRejectedValueOnce(new Error("offline"));
  const agent = await service.create({ type: "example/echo", name: "Echo" });
  // An unpublished profile only warns; the agent exists either way.
  await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  expect(service.find(bot)).toEqual(agent);
  warn.mockRestore();
  native.publishProfile.mockClear();
  await service.save(bot, { name: " Echo Two " });
  expect(native.rename).toHaveBeenCalledWith(bot, "Echo Two");
  expect(service.find(bot)?.name).toBe("Echo Two");
  expect(native.publishProfile).toHaveBeenCalledWith(member(bot));
  // An unchanged name is not saved again.
  await service.save(bot, { name: "Echo Two", config: { reply: "new" } });
  expect(native.rename).toHaveBeenCalledOnce();
  connect(false);
  connect(true);
  expect(native.publishProfile).toHaveBeenCalledTimes(2);
});

it("retries a failed profile when the live connection recovers in the same session", async () => {
  const { service, native, recover } = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  native.publishProfile.mockRejectedValueOnce(new Error("offline"));
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
  expect(native.publishProfile).toHaveBeenCalledTimes(1);
  recover();
  expect(native.publishProfile).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

it("refreshes an agent's cached core memory when its community connects or its socket recovers in the same session", async () => {
  const { service, session, memories, recover, connect } = await setup();
  const read = vi.mocked(session.agentMemories.read);
  await service.create({ type: "example/echo", name: "Echo" });
  memories.set(bot, "one");
  // A device that has never read it waits once.
  await expect(service.core(bot)).resolves.toBe("one");
  const reads = read.mock.calls.length;
  // Changed elsewhere while the socket was down; the session is kept.
  memories.set(bot, "two");
  recover();
  expect(read).toHaveBeenCalledTimes(reads + 1);
  await settle();
  await expect(service.core(bot)).resolves.toBe("two");
  expect(read).toHaveBeenCalledTimes(reads + 1);
  // A new session refreshes it too.
  memories.set(bot, "three");
  connect(false);
  connect(true);
  await settle();
  await expect(service.core(bot)).resolves.toBe("three");
  expect(read).toHaveBeenCalledTimes(reads + 2);
});

it("keeps core memory an agent writes through its handle, and refreshes it when the run and its handed-off work end", async () => {
  const { service, session, memories, run, emit } = await setup();
  const read = vi.mocked(session.agentMemories.read);
  await service.create({ type: "example/echo", name: "Echo" });
  memories.set(bot, "before");
  await expect(service.core(bot)).resolves.toBe("before");
  let finish = () => {};
  run.mockImplementationOnce(async ({ agent, workingUntil }) => {
    await agent.remember("core", "written", 0);
    workingUntil(new Promise<void>((resolve) => (finish = resolve)));
  });
  emit({
    events: [
      event("m1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  await settle();
  const reads = read.mock.calls.length;
  // The write is the next start's at once, with no read.
  await expect(service.core(bot)).resolves.toBe("written");
  expect(read).toHaveBeenCalledTimes(reads);
  // Not until the handed-off work ends.
  memories.set(bot, "after");
  await settle();
  expect(read).toHaveBeenCalledTimes(reads);
  finish();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(reads + 1));
  await settle();
  await expect(service.core(bot)).resolves.toBe("after");
});

it("refreshes core memory when a standalone turn ends, without holding the next one on that read", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const memory: (string | null | undefined)[] = [];
  let service!: AgentsService;
  const f = await setup({
    runOnce: async () => {
      memory.push(await service.core(bot));
      return { ok: true };
    },
  });
  service = f.service;
  const read = vi.mocked(f.session.agentMemories.read);
  await service.create({ type: "example/echo", name: "Echo" });
  f.memories.set(bot, "one");
  await expect(service.core(bot)).resolves.toBe("one");
  await service.save(bot, { attentionEnabled: true });
  const timer = (armed: number) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt: "tick",
      enabled: true,
      interval_secs: 60,
      armed_at: armed,
      max_occurrences: 1,
      expires_at: null,
    }) as const;
  // The first turn's refresh is held: the second starts on the cached text.
  let release = () => {};
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            entries: [
              { slug: "core", body: "two", eventId: "e", createdAt: 0 },
            ],
            partial: false,
          });
      }),
  );
  await service.save(bot, {
    attention: { "watch/a": timer(1_000), "watch/b": timer(1_000) },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(memory).toEqual(["one", "one"]));
  release();
  await vi.advanceTimersByTimeAsync(0);
  await expect(service.core(bot)).resolves.toBe("two");
});

it("never writes decrypted core memory to storage, so a rebuilt service reads it again", async () => {
  const storage = memoryStorage();
  const written: string[] = [];
  const setItem = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
    written.push(`${key}=${value}`);
    setItem(key, value);
  });
  const leaked = () =>
    written.filter((entry) => /secret-(read|written|refreshed)/.test(entry));
  const first = await setup({ storage });
  const read = vi.mocked(first.session.agentMemories.read);
  await first.service.create({ type: "example/echo", name: "Echo" });
  // A read.
  first.memories.set(bot, "secret-read");
  await expect(first.service.core(bot)).resolves.toBe("secret-read");
  // A successful write through the agent's handle.
  first.run.mockImplementationOnce(async ({ agent }) => {
    await agent.remember("core", "secret-written", 0);
  });
  first.emit({
    events: [
      event("m1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
  await settle();
  // A refresh.
  first.memories.set(bot, "secret-refreshed");
  first.recover();
  await settle();
  await expect(first.service.core(bot)).resolves.toBe("secret-refreshed");
  expect(read.mock.calls.length).toBeGreaterThan(0);
  expect(leaked()).toEqual([]);
  // A service rebuilt on the same storage starts empty and reads core again.
  const second = await setup({ storage });
  const reread = vi.mocked(second.session.agentMemories.read);
  await second.service.create({ type: "example/echo", name: "Echo" });
  second.memories.set(bot, "after restart");
  await expect(second.service.core(bot)).resolves.toBe("after restart");
  expect(reread).toHaveBeenCalled();
  expect(leaked()).toEqual([]);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i) as string;
    expect(storage.getItem(key)).not.toMatch(/secret-/);
  }
});

it("stops refreshing core memory for a community once it is left", async () => {
  const { service, session, recover, leave, select } = await setup();
  const read = vi.mocked(session.agentMemories.read);
  await service.create({ type: "example/echo", name: "Echo" });
  await service.core(bot);
  select("https://other.example.test");
  leave("https://relay.example.test");
  const reads = read.mock.calls.length;
  recover();
  await settle();
  expect(read).toHaveBeenCalledTimes(reads);
});

it("keeps a Delete that fails partway listed and stopped, deletes nothing, and retries nothing", async () => {
  const { service, native, archives, recover, session } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  leaveChannels.mockRejectedValueOnce(new Error("offline"));
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  warn.mockRestore();
  expect(service.find(bot)?.deleting).toBe(true);
  // Only a finished Delete hands the main agent role on.
  expect(forgetDefaultAgent).not.toHaveBeenCalled();
  expect(session.agentChoices.refresh).not.toHaveBeenCalled();
  expect(native.remove).not.toHaveBeenCalled();
  // Reconnecting retries nothing.
  recover();
  await service.refresh();
  await settle();
  expect(leaveChannels).toHaveBeenCalledTimes(1);
  expect(archives.request).not.toHaveBeenCalled();
  expect(records.remove).not.toHaveBeenCalled();
  expect(steps).toEqual(["stop"]);
  // Delete again runs it all again.
  await service.remove(bot);
  expect(steps).toEqual([
    "stop",
    "stop",
    "channels",
    "archive",
    "unshare",
    "record",
    "key",
    "forget",
  ]);
  expect(service.find(bot)).toBeUndefined();
  // Cached choices are reread first, so the deleted agent can't be saved
  // again as its own replacement.
  expect(session.agentChoices.refresh).toHaveBeenCalledWith(true, {
    fresh: true,
  });
  expect(forgetDefaultAgent).toHaveBeenCalledWith(bot);
  expect(clearDeletedDefaultAgent).toHaveBeenCalledWith(
    session,
    `https://relay.example.test:${viewer}`,
    bot,
  );
  expect(
    vi.mocked(session.agentChoices.refresh).mock.invocationCallOrder[0],
  ).toBeLessThan(
    vi.mocked(forgetDefaultAgent).mock.invocationCallOrder[0] ?? 0,
  );
});

it("reports a Bestie account cleanup failure after the agent is deleted", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  vi.mocked(clearDeletedDefaultAgent).mockRejectedValueOnce(
    new Error("account offline"),
  );
  await expect(service.remove(bot)).rejects.toThrow(
    "Echo was deleted, but Buzz couldn't clear it as your Bestie",
  );
  expect(service.find(bot)).toBeUndefined();
  expect(forgetDefaultAgent).toHaveBeenCalledWith(bot);
});

it("shows an agent whose settings could not be saved with its type's defaults", async () => {
  const storage = memoryStorage();
  const { service } = await setup({ storage });
  vi.spyOn(storage, "setItem").mockImplementationOnce(() => {
    throw new Error("QuotaExceededError");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await service.create({ type: "example/echo", name: "Echo" });
  warn.mockRestore();
  expect(storage.getItem(`buzz.agent.v1:${bot}`)).toBeNull();
  expect(service.find(bot)).toMatchObject({ config: { reply: "ok" } });
  expect(Object.keys(service.find(bot)?.attention ?? {})).toEqual([
    "interest/default",
    "watch/channel",
  ]);
  // The next save stores them.
  await service.save(bot, { config: { reply: "saved" } });
  expect(storage.getItem(`buzz.agent.v1:${bot}`)).toContain(bot);
});

it("rejects a save that agent storage could not write, and saves it on retry", async () => {
  const disk = new Map<string, string>();
  let failing = false;
  const storage = fileStore(new Map(), async (key, value) => {
    if (failing) throw new Error("disk full");
    if (value === null) disk.delete(key);
    else disk.set(key, value);
  });
  const { service } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  failing = true;
  // Every config the owner sees. A form resets its draft when the shown
  // config changes, so a change it never saved must not be shown at all.
  const shown: unknown[] = [];
  const stop = service.subscribe(() => shown.push(service.find(bot)?.config));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    service.save(bot, { config: { reply: "unsaved" } }),
  ).rejects.toThrow("disk full");
  error.mockRestore();
  stop();
  expect(shown).not.toContainEqual({ reply: "unsaved" });
  expect(disk.get(`buzz.agent.v1:${bot}`)).not.toContain("unsaved");
  // The agent shows what is saved, so a settings form's draft differs from it
  // and its Save stays enabled.
  expect(service.find(bot)?.config).toEqual({ reply: "ok" });
  failing = false;
  await service.save(bot, { config: { reply: "unsaved" } });
  expect(disk.get(`buzz.agent.v1:${bot}`)).toContain("unsaved");
  expect(service.find(bot)?.config).toEqual({ reply: "unsaved" });
});

const tick = {
  "watch/tick": {
    type: "timer",
    interest_id: "default",
    prompt: "check in",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: 10,
    expires_at: null,
  },
} as const;

it("records each timer wake in its activity", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, { attention: tick });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(service.find(bot)?.attentionHistory?.["watch/tick"]).toEqual({
      lastWokeAt: 1_060,
      events: [{ at: 1_060, text: "check in" }],
    }),
  );
});

it("runs a weekly Hobart timer once after sleep, then at its next local time", async () => {
  const utc = (month: number, day: number, hour: number) =>
    Date.UTC(2027, month - 1, day, hour);
  // Saturday 27 March 2027, 12:00 AEDT.
  vi.useFakeTimers({ now: utc(3, 27, 1) });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/weekly": {
        type: "timer",
        interest_id: "default",
        prompt: "weekly review",
        enabled: true,
        schedule: {
          time: "09:00",
          days: ["sun"],
          time_zone: "Australia/Hobart",
        },
        armed_at: utc(3, 27, 1) / 1000,
        max_occurrences: null,
        expires_at: null,
      },
    },
  });
  // Asleep through Sundays 28 March (AEDT), 4 and 11 April (AEST).
  vi.setSystemTime(utc(4, 14, 0));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  // Next: Sunday 18 April, 09:00 AEST.
  const next = utc(4, 17, 23);
  expect(service.find(bot)?.timers["watch/weekly"]).toMatchObject({
    nextDue: next / 1000,
    used: 1,
  });
  vi.setSystemTime(next - 60_000);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("pauses an interest's timer without changing its enabled setting and resumes overdue work", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      ...tick,
      "interest/default": {
        type: "interest",
        instructions: "Be brief.",
        paused: true,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).not.toHaveBeenCalled();
  expect(service.find(bot)?.attention["watch/tick"]?.value).toMatchObject({
    enabled: true,
  });
  await service.save(bot, {
    attention: {
      "interest/default": {
        type: "interest",
        instructions: "Be brief.",
        paused: false,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it("keeps a settings change still being saved when a timer saves its progress", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const disk = new Map<string, string>();
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async (key, value) => {
    await hold;
    if (value === null) disk.delete(key);
    else disk.set(key, value);
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, { attention: tick });
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  const saving = service.save(bot, { config: { reply: "edited" } });
  // The timer comes due while the edit is still being saved: it waits.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).not.toHaveBeenCalled();
  // A form still compares its draft against the saved settings.
  expect(service.find(bot)?.config).toEqual({ reply: "ok" });
  release();
  await saving;
  expect(service.find(bot)?.config).toEqual({ reply: "edited" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(1);
  const saved = JSON.parse(disk.get(`buzz.agent.v1:${bot}`) ?? "{}");
  expect(saved.config).toEqual({ reply: "edited" });
  expect(saved.timers["watch/tick"]).toMatchObject({ used: 1 });
});

it("starts a timer due while a change was saving as soon as it is saved", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/b": {
        type: "timer",
        interest_id: "default",
        prompt: "b",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_001,
        max_occurrences: 1,
        expires_at: 1_063,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(59_000);
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  // Due at 1061 while the edit saves; it expires before the 1065 tick.
  const saving = service.save(bot, { config: { reply: "edited" } });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(run).not.toHaveBeenCalled();
  release();
  await saving;
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledTimes(1);
});

it("starts a due timer in a free Interest while another timer's progress saves", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async (key) => {
    if (!key.startsWith("buzz.agent.execution.v1:")) await hold;
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (interest: string, prompt: string, expires: number | null) =>
    ({
      type: "timer",
      interest_id: interest,
      prompt,
      enabled: true,
      interval_secs: 60,
      armed_at: 1_000,
      max_occurrences: 1,
      expires_at: expires,
    }) as const;
  await service.save(bot, {
    attention: {
      "interest/other": { type: "interest", instructions: "Other." },
      "watch/a": timer("default", "a", null),
      "watch/b": timer("other", "b", 1_061),
    },
  });
  // A's run stays active, and its progress is still saving.
  run.mockImplementation(() => new Promise<void>(() => {}));
  hold = new Promise(() => {});
  await vi.advanceTimersByTimeAsync(60_000);
  const slugs = run.mock.calls.map(([{ trigger }]) =>
    trigger.type === "timer" ? trigger.slug : trigger.type,
  );
  expect(slugs.sort()).toEqual(["watch/a", "watch/b"]);
});

it("keeps a timer rearm still being saved when another timer saves its progress", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const disk = new Map<string, string>();
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async (key, value) => {
    await hold;
    if (value === null) disk.delete(key);
    else disk.set(key, value);
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (prompt: string, interval: number, armed: number) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt,
      enabled: true,
      interval_secs: interval,
      armed_at: armed,
      max_occurrences: 10,
      expires_at: null,
    }) as const;
  await service.save(bot, {
    attention: {
      "watch/a": timer("a", 60, 1_000),
      "watch/b": timer("b", 90, 1_000),
    },
  });
  // A runs once at 1060.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  // A is rearmed, keeping its used count, while B comes due at 1090.
  const saving = service.save(bot, {
    attention: { "watch/a": timer("a", 60, 1_070) },
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await saving;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(2);
  const saved = JSON.parse(disk.get(`buzz.agent.v1:${bot}`) ?? "{}");
  expect(saved.timers["watch/a"]).toEqual({
    armedAt: 1_070,
    nextDue: 1_130,
    used: 1,
  });
  expect(saved.timers["watch/b"]).toMatchObject({ armedAt: 1_000, used: 1 });
  expect(service.find(bot)?.timers["watch/a"]).toEqual(saved.timers["watch/a"]);
});

it("runs no occurrence of a timer while its rearm is being saved, so the rearm keeps its budget", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (armed: number) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt: "a",
      enabled: true,
      interval_secs: 60,
      armed_at: armed,
      max_occurrences: 2,
      expires_at: null,
    }) as const;
  await service.save(bot, { attention: { "watch/a": timer(1_000) } });
  // It runs once at 1060; the next would be due at 1120.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(55_000);
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  // Rearmed at 1115, which keeps its used count; still saving past 1120.
  const saving = service.save(bot, { attention: { "watch/a": timer(1_115) } });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await saving;
  expect(service.find(bot)?.timers["watch/a"]).toEqual({
    armedAt: 1_115,
    nextDue: 1_175,
    used: 1,
  });
  // Its second and last occurrence comes from the rearm, and no third.
  await vi.advanceTimersByTimeAsync(600_000);
  expect(run).toHaveBeenCalledTimes(2);
  expect(service.find(bot)?.attention["watch/a"]).toBeUndefined();
  expect(
    JSON.parse(storage.get(`buzz.agent.v1:${bot}`) ?? "{}").timers["watch/a"],
  ).toBeUndefined();
});

it("keeps the occurrence a timer used while its progress saves, when the owner rearms it", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const disk = new Map<string, string>();
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async (key, value) => {
    await hold;
    if (value === null) disk.delete(key);
    else disk.set(key, value);
  });
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (armed: number) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt: "a",
      enabled: true,
      interval_secs: 60,
      armed_at: armed,
      max_occurrences: 2,
      expires_at: null,
    }) as const;
  await service.save(bot, { attention: { "watch/a": timer(1_000) } });
  // It runs once at 1060.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  run.mockImplementationOnce(({ workingUntil }) =>
    workingUntil(new Promise<void>(() => {})),
  );
  let release = () => {};
  hold = new Promise((resolve) => (release = resolve));
  // Its second and last occurrence runs at 1120; that progress is saving
  // when the owner rearms it at 1121.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_000);
  const saving = service.save(bot, { attention: { "watch/a": timer(1_121) } });
  release();
  await saving;
  // The rearm applies after the progress: a new deadline, the used count kept.
  const saved = JSON.parse(disk.get(`buzz.agent.v1:${bot}`) ?? "{}");
  expect(saved.timers["watch/a"]).toEqual({
    armedAt: 1_121,
    nextDue: 1_181,
    used: 2,
  });
  expect(service.find(bot)?.timers["watch/a"]).toEqual(saved.timers["watch/a"]);
  // Its budget is spent: no third occurrence.
  await vi.advanceTimersByTimeAsync(600_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("runs a timer whose progress storage refuses only when due, and saves its count once it can", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const storage = memoryStorage();
  const { service, run } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, { attention: tick });
  const setItem = storage.setItem.bind(storage);
  let refusing = true;
  vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
    if (refusing && key === `buzz.agent.v1:${bot}`)
      throw new Error("QuotaExceededError");
    setItem(key, value);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Due at 1060, 1120 and 1180. Its unsaved progress stays in memory, so it
  // runs once each time it is due, never again at once after a run.
  await vi.advanceTimersByTimeAsync(180_000);
  expect(run).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledWith(
    `Agent ${bot} timer state was not saved`,
    expect.objectContaining({ message: "QuotaExceededError" }),
  );
  refusing = false;
  await vi.advanceTimersByTimeAsync(60_000);
  warn.mockRestore();
  expect(run).toHaveBeenCalledTimes(4);
  const saved = JSON.parse(storage.getItem(`buzz.agent.v1:${bot}`) ?? "{}");
  expect(saved.timers["watch/tick"]).toMatchObject({ used: 4 });
});

it("shows the saved teams after a team save agent storage could not write", async () => {
  let failing = false;
  const storage = fileStore(new Map(), async () => {
    if (failing) throw new Error("disk full");
  });
  const { service } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.saveTeam({ name: "Crew", instructions: "", members: [bot] });
  failing = true;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    service.saveTeam({ name: "Solo", instructions: "", members: [bot] }),
  ).rejects.toThrow("disk full");
  error.mockRestore();
  expect(service.snapshot().teams.map((team) => team.name)).toEqual(["Crew"]);
});

it("saves nothing when native create fails", async () => {
  const storage = memoryStorage();
  const { service, native } = await setup({ storage });
  native.create.mockRejectedValueOnce(new Error("Credential store refused"));
  await expect(
    service.create({ type: "example/echo", name: "Echo" }),
  ).rejects.toThrow("Credential store refused");
  expect(service.snapshot().agents).toEqual([]);
  expect(storage.getItem("buzz.agents.v1")).toBeNull();
});

it("creates an agent with the config it was given, not its type's defaults, and sets its picture", async () => {
  const storage = memoryStorage();
  const { service, native } = await setup({ storage });
  const picture = "https://relay.example/media/pack.png";
  const agent = await service.create({
    type: "example/echo",
    name: " Echo ",
    picture,
    config: { reply: "chosen", model: "model-b", effort: "high" },
  });
  expect(native.create).toHaveBeenCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Echo",
  );
  expect(native.setPicture).toHaveBeenCalledExactlyOnceWith(
    member(bot),
    picture,
  );
  expect(agent).toMatchObject({ pubkey: bot, name: "Echo", picture });
  expect(agent.config).toEqual({
    reply: "chosen",
    model: "model-b",
    effort: "high",
  });
  expect(service.find(bot)).toMatchObject({
    picture,
    config: { reply: "chosen", model: "model-b", effort: "high" },
  });
  // Everything but the config still starts from the type's defaults.
  expect(Object.keys(service.find(bot)?.attention ?? {})).toEqual([
    "interest/default",
    "watch/channel",
  ]);
  expect(
    JSON.parse(storage.getItem(`buzz.agent.v1:${bot}`) ?? "null").config,
  ).toEqual({ reply: "chosen", model: "model-b", effort: "high" });
});

it("keeps a new agent whose picture could not be set", async () => {
  const { service, native } = await setup();
  native.setPicture.mockRejectedValueOnce(new Error("Could not write"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const agent = await service.create({
    type: "example/echo",
    name: "Echo",
    picture: "https://relay.example/media/pack.png",
    config: { reply: "chosen" },
  });
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("picture was not saved"),
    expect.any(Error),
  );
  warn.mockRestore();
  expect(agent).toMatchObject({
    pubkey: bot,
    name: "Echo",
    config: { reply: "chosen" },
  });
  expect(service.find(bot)).toMatchObject({ config: { reply: "chosen" } });
  expect(agent.picture).toBeUndefined();
  expect(service.find(bot)?.picture).toBeUndefined();
  expect(service.snapshot().agents.map((item) => item.pubkey)).toEqual([bot]);
});

it("refuses a blank name before making anything", async () => {
  const { service, native } = await setup();
  await expect(
    service.create({ type: "example/echo", name: "   " }),
  ).rejects.toThrow("Name the agent");
  expect(native.create).not.toHaveBeenCalled();
  expect(service.snapshot().agents).toEqual([]);
});

it("refuses an agent type with more skill folders than the composer can list", async () => {
  const { plugin, service } = await setup();
  const type = {
    id: "skills",
    title: "Skills",
    defaults: () => ({ config: {} }),
    run: vi.fn(),
  };
  expect(() =>
    plugin.agents.register({
      ...type,
      skillFolders: Array.from({ length: 9 }, (_, n) => `~/.skills/${n}`),
    }),
  ).toThrow("skillFolders");
  const skillFolders = Array.from({ length: 8 }, (_, n) => `~/.skills/${n}`);
  plugin.agents.register({ ...type, skillFolders });
  expect(
    service.types().find((entry) => entry.key === "example/skills")
      ?.skillFolders,
  ).toEqual(skillFolders);
});

it("drops blank skill folder entries on registration and refuses sparse lists", async () => {
  const { plugin, service } = await setup();
  const type = {
    id: "skills",
    title: "Skills",
    defaults: () => ({ config: {} }),
    run: vi.fn(),
  };
  const sparse = new Array<string>(2);
  sparse[0] = "~/.skills/a";
  expect(() =>
    plugin.agents.register({ ...type, skillFolders: sparse }),
  ).toThrow("skillFolders");
  plugin.agents.register({
    ...type,
    skillFolders: [" ~/.skills/a ", "", "   ", "~/.skills/b"],
  });
  expect(
    service.types().find((entry) => entry.key === "example/skills")
      ?.skillFolders,
  ).toEqual(["~/.skills/a", "~/.skills/b"]);
  plugin.agents.register({
    ...type,
    id: "blank-skills",
    skillFolders: [" ", ""],
  });
  expect(
    service.types().find((entry) => entry.key === "example/blank-skills")
      ?.skillFolders,
  ).toEqual([]);
});

it("returns the created agent after the community changes mid-create", async () => {
  const { service, native, connect } = await setup();
  const create = native.create.getMockImplementation();
  if (!create) throw new Error("The fake creates agents");
  native.create.mockImplementationOnce(async (...input) => {
    connect(false);
    return create(...input);
  });
  const agent = await service.create({ type: "example/echo", name: "Echo" });
  expect(agent).toMatchObject({ pubkey: bot, name: "Echo" });
  expect(service.find(bot)).toBeUndefined();
});

it("forgets records whose key is gone when identities load", async () => {
  const storage = memoryStorage();
  storage.setItem(
    "buzz.agents.v1",
    JSON.stringify({
      version: 1,
      agents: {
        [bot]: { pubkey: bot, attention: {}, config: {} },
        [sibling]: { pubkey: sibling, attention: {}, config: {} },
      },
    }),
  );
  const { service } = await setup({
    storage,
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
  });
  expect(service.snapshot().agents.map((agent) => agent.name)).toEqual([
    "Echo",
  ]);
  expect(storage.getItem("buzz.agents.v1")).toBeNull();
  expect(storage.getItem(`buzz.agent.v1:${sibling}`)).toBeNull();
  expect(storage.getItem(`buzz.agent.v1:${bot}`)).toContain(bot);
});

it("preserves blocked agents' settings and teams without binding or publishing to their relays", async () => {
  const resolve = destinations.communityDestination;
  const policy = destinations.parseRelayPolicy(
    JSON.stringify({
      pinned: "relay.example.test",
      allowlist: ["other.example.test"],
    }),
  );
  const gate = vi
    .spyOn(destinations, "communityDestination")
    .mockImplementation((value) => resolve(value, undefined, policy));
  const storage = memoryStorage();
  const saved = JSON.stringify({
    pubkey: bot,
    attention: {},
    timers: {},
    config: { reply: "saved" },
  });
  storage.setItem(`buzz.agent.v1:${bot}`, saved);
  const teams = [
    {
      id: "kept",
      name: "Kept",
      instructions: "Keep settings",
      members: [bot, sibling],
    },
  ];
  await writeTeams(storage, teams);
  const fixture = await setup({
    storage,
    identities: [
      {
        pubkey: bot,
        relay: "wss://blocked.example",
        owner: viewer,
        type: "example/echo",
        name: "Blocked",
        deleted: false,
      },
      {
        pubkey: sibling,
        relay: "wss://other.example.test",
        home: "wss://blocked.example",
        owner: viewer,
        type: "example/echo",
        name: "Allowed membership",
        deleted: false,
      },
    ],
  });
  try {
    await fixture.service.refresh();
    expect(storage.getItem(`buzz.agent.v1:${bot}`)).toBe(saved);
    expect(readTeams(storage)).toEqual(teams);
    expect(fixture.communities.open).not.toHaveBeenCalledWith(
      "https://blocked.example",
    );
    expect(fixture.communities.open).not.toHaveBeenCalledWith(
      "wss://blocked.example",
    );
    expect(
      fixture.native.publishProfile.mock.calls.every(
        ([row]) => row.relay !== "wss://blocked.example",
      ),
    ).toBe(true);
  } finally {
    await fixture.ctx.fiber.dispose();
    gate.mockRestore();
  }
});

it.each([
  ["refuses Delete before saving anything", true],
  ["deletes as before with no config", false],
])("%s when its home is blocked", async (_, synced) => {
  const resolve = destinations.communityDestination;
  const policy = destinations.parseRelayPolicy(
    JSON.stringify({ pinned: "relay.example.test", allowlist: [] }),
  );
  const gate = vi
    .spyOn(destinations, "communityDestination")
    .mockImplementation((value) => resolve(value, undefined, policy));
  const subject: Subject = {
    owner: viewer,
    community: "https://blocked.example",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  const fixture = await setup({
    binding: () =>
      synced ? { instructions: { mode: "synced", subject } } : {},
    identities: [
      {
        pubkey: bot,
        relay: "wss://relay.example.test",
        home: "wss://blocked.example",
        owner: viewer,
        type: "example/echo",
        name: "Away",
        deleted: false,
      },
    ],
  });
  try {
    await fixture.service.refresh();
    if (synced) {
      await expect(fixture.service.remove(bot)).rejects.toThrow(
        "Away can't be deleted here: its home community's relay is not allowed by this build's relay policy.",
      );
      expect(fixture.native.beginDelete).not.toHaveBeenCalled();
    } else {
      await fixture.service.remove(bot);
      expect(fixture.native.beginDelete).toHaveBeenCalledOnce();
    }
  } finally {
    await fixture.ctx.fiber.dispose();
    gate.mockRestore();
  }
});

it("finds a blocked home's synced config by its canonical origin and refuses Delete", async () => {
  const resolve = destinations.communityDestination;
  const policy = destinations.parseRelayPolicy(
    JSON.stringify({ pinned: "relay.example.test", allowlist: [] }),
  );
  const gate = vi
    .spyOn(destinations, "communityDestination")
    .mockImplementation((value) => resolve(value, undefined, policy));
  const storage = memoryStorage();
  // Saved under the canonical origin while the home was allowed.
  const subject: Subject = {
    owner: viewer,
    community: "https://blocked.example",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  const store = new AgentConfigStore(storage);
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
  const fixture = await setup({
    storage,
    identities: [
      {
        pubkey: bot,
        relay: "wss://blocked.example",
        owner: viewer,
        type: "example/echo",
        name: "Home",
        deleted: false,
      },
    ],
  });
  try {
    await fixture.service.refresh();
    expect(fixture.service.memberships(bot)[0]?.key).toBe(bot);
    await expect(fixture.service.remove(bot)).rejects.toThrow(
      "Home can't be deleted here: its home community's relay is not allowed by this build's relay policy.",
    );
    expect(fixture.native.beginDelete).not.toHaveBeenCalled();
  } finally {
    await fixture.ctx.fiber.dispose();
    gate.mockRestore();
  }
});

it("starts with the old shared records when a full store refuses their move", async () => {
  const storage = memoryStorage();
  const shared = JSON.stringify({
    version: 1,
    agents: { [bot]: { pubkey: bot, attention: {}, config: {} } },
  });
  storage.setItem("buzz.agents.v1", shared);
  const setItem = storage.setItem;
  storage.setItem = (key, value) => {
    if (key.startsWith("buzz.agent.v1:"))
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError",
      );
    setItem(key, value);
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { service } = await setup({
    storage,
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
  });
  expect(error).toHaveBeenCalledWith(
    "Agent records were not split",
    expect.any(DOMException),
  );
  error.mockRestore();
  expect(service.snapshot().agents.map((agent) => agent.name)).toEqual([
    "Echo",
  ]);
  // The only saved copy stays for the next start to move.
  expect(storage.getItem("buzz.agents.v1")).toBe(shared);
});

it("saving one agent leaves another program's changes to other agents", async () => {
  const storage = memoryStorage();
  for (const pubkey of [bot, sibling])
    storage.setItem(
      `buzz.agent.v1:${pubkey}`,
      JSON.stringify({ pubkey, attention: {}, config: { reply: "start" } }),
    );
  const identity = (pubkey: string, name: string): AgentIdentity => ({
    pubkey,
    relay: "wss://relay.example.test",
    owner: viewer,
    type: "example/echo",
    name,
    deleted: false,
  });
  const { service } = await setup({
    storage,
    identities: [identity(bot, "Echo"), identity(sibling, "Other")],
  });
  await vi.waitFor(() => expect(service.find(sibling)).toBeDefined());
  // The standalone host runs the sibling and saves its progress.
  const hosted = JSON.stringify({
    pubkey: sibling,
    attention: {},
    config: { reply: "from the host" },
  });
  storage.setItem(`buzz.agent.v1:${sibling}`, hosted);
  await service.save(bot, { config: { reply: "edited" } });
  expect(storage.getItem(`buzz.agent.v1:${bot}`)).toContain("edited");
  expect(storage.getItem(`buzz.agent.v1:${sibling}`)).toBe(hosted);
});

it("keeps an agent created while identities are still loading", async () => {
  const storage = memoryStorage();
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const native = fakeNative();
  let release: (value: AgentIdentity[]) => void = () => {};
  native.list.mockImplementationOnce(
    () => new Promise<AgentIdentity[]>((resolve) => (release = resolve)),
  );
  const service = new AgentsService(
    ctx,
    fakeCommunities(fakeRelay()).communities,
    native,
    storage,
  );
  ctx
    .extend({ pluginOwner: Object.freeze({ id: "example", revision: "one" }) })
    .agents.register<Config>({
      id: "echo",
      title: "Echo",
      defaults: () => ({ config: { reply: "ok" } }),
    });
  await vi.waitFor(() => expect(native.list).toHaveBeenCalled());
  await service.create({ type: "example/echo", name: "Echo" });
  release([]);
  await vi.waitFor(() => expect(service.snapshot().status).toBe("ready"));
  expect(service.find(bot)?.name).toBe("Echo");
  expect(storage.getItem(`buzz.agent.v1:${bot}`)).toContain(bot);
});

it("reads the list again on refresh and clears the error a failed read left", async () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const identity = {
    pubkey: bot,
    relay: "wss://relay.example.test",
    owner: viewer,
    type: "example/echo",
    name: "Echo",
    picture: "https://cdn.example.test/echo.png",
    deleted: false,
  };
  const native = fakeNative([identity]);
  native.list.mockRejectedValueOnce(
    new Error("Could not read saved agent identities"),
  );
  const service = new AgentsService(
    ctx,
    fakeCommunities(fakeRelay()).communities,
    native,
    memoryStorage(),
  );
  await vi.waitFor(() =>
    expect(service.local()).toEqual({
      status: "error",
      agents: [],
      teams: [],
      error: "Could not read saved agent identities",
    }),
  );
  await service.refresh();
  expect(native.list).toHaveBeenCalledTimes(2);
  expect(service.local()).toEqual({
    status: "ready",
    agents: [
      {
        pubkey: bot,
        name: "Echo",
        relayUrl: "wss://relay.example.test",
        owner: viewer,
        picture: "https://cdn.example.test/echo.png",
        type: "example/echo",
      },
    ],
    teams: [],
  });
  expect(service.snapshot().error).toBeUndefined();
});

describe("overlapping list reads", () => {
  const identity = {
    pubkey: bot,
    relay: "wss://relay.example.test",
    owner: viewer,
    type: "example/echo",
    name: "Echo",
    deleted: false,
  };
  function start() {
    const ctx = new Context();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const native = fakeNative([identity]);
    const reads: {
      resolve: (rows: AgentIdentity[]) => void;
      reject: (error: Error) => void;
    }[] = [];
    native.list.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          reads.push({ resolve, reject });
        }),
    );
    const service = new AgentsService(
      ctx,
      fakeCommunities(fakeRelay()).communities,
      native,
      memoryStorage(),
    );
    return { ctx, service, reads };
  }
  const settled = (promise: Promise<unknown>) => {
    let done = false;
    void promise.then(() => {
      done = true;
    });
    return () => done;
  };

  it("holds a superseded refresh until the newest read lands", async () => {
    const { service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    const firstDone = settled(first);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    const newest = reads.at(-1);
    for (const read of reads.slice(0, -1)) read.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(firstDone()).toBe(false);
    expect(service.local().status).toBe("loading");
    newest?.resolve([identity]);
    await Promise.all([first, second]);
    expect(service.local()).toMatchObject({
      status: "ready",
      agents: [{ pubkey: bot }],
    });
  });

  it("keeps a superseded refresh waiting through a third that starts meanwhile", async () => {
    const { service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    const firstDone = settled(first);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    const secondRead = reads.at(-1);
    for (const read of reads.slice(0, -1)) read.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The first now waits on the second's read; a third replaces that.
    const third = service.refresh();
    await vi.waitFor(() => expect(reads.at(-1)).not.toBe(secondRead));
    secondRead?.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(firstDone()).toBe(false);
    reads.at(-1)?.resolve([identity]);
    await Promise.all([first, second, third]);
    expect(service.local()).toMatchObject({ status: "ready" });
  });

  it("wakes a superseded refresh when a newer read lands past one that never settles", async () => {
    const { service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    const firstDone = settled(first);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    const stuck = reads.at(-1);
    for (const read of reads.slice(0, -1)) read.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(firstDone()).toBe(false);
    const third = service.refresh();
    await vi.waitFor(() => expect(reads.at(-1)).not.toBe(stuck));
    reads.at(-1)?.resolve([identity]);
    await Promise.all([first, third]);
    expect(service.local()).toMatchObject({
      status: "ready",
      agents: [{ pubkey: bot }],
    });
    stuck?.resolve([]);
    await second;
  });

  it("lets an older refresh go once a newer read has already landed", async () => {
    const { service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    reads.at(-1)?.resolve([identity]);
    await second;
    for (const read of reads.slice(0, -1)) read.resolve([]);
    await first;
    expect(service.local()).toMatchObject({ status: "ready" });
  });

  it("gives every overlapping refresh the newest read's failure", async () => {
    const { service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    for (const read of reads.slice(0, -1)) read.resolve([identity]);
    reads.at(-1)?.reject(new Error("Newer read failed"));
    await Promise.all([first, second]);
    expect(service.local()).toMatchObject({
      status: "error",
      error: "Newer read failed",
    });
  });

  it("lets a superseded refresh settle on its own read once stopped", async () => {
    const { ctx, service, reads } = start();
    const first = service.refresh();
    const second = service.refresh();
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    const disposed = ctx.fiber.dispose();
    for (const read of reads.slice(0, -1)) read.resolve([]);
    await first;
    reads.at(-1)?.resolve([]);
    await Promise.all([second, disposed]);
  });
});

it("rereads agent execution bindings only after one may have changed", async () => {
  const storage = memoryStorage();
  const get = vi.spyOn(storage, "get");
  const page = new EventTarget();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { service } = await setup({ storage });
  const agent = await service.create({ type: "example/echo", name: "Echo" });
  const reads = () =>
    get.mock.calls.filter(([key]) => key.startsWith("buzz.agent.execution.v1:"))
      .length;
  const stored = (key: string) =>
    page.dispatchEvent(Object.assign(new Event("storage"), { key }));
  const local = service.local();
  const before = reads();
  // Each name lookup asks again; nothing changed, so no binding is read.
  for (let lookup = 0; lookup < 5; lookup++)
    expect(service.local()).toBe(local);
  stored("buzz.agent.other");
  expect(service.local()).toBe(local);
  expect(reads()).toBe(before);
  // Another window saved this agent's binding: the next snapshot shows it.
  storage.setItem(
    `buzz.agent.execution.v1:${agent.key}`,
    JSON.stringify({ provider: "example/remote" }),
  );
  stored(`buzz.agent.execution.v1:${agent.key}`);
  expect(
    service.local().agents.find((item) => item.pubkey === agent.pubkey)
      ?.execution,
  ).toBe("remote");
});

it("filters the agent list for hosted choices only when the list changes", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const filter = vi.spyOn(Array.prototype, "filter");
  onTestFinished(() => {
    filter.mockRestore();
  });
  const agents = service.snapshot().agents;
  const filtered = () =>
    filter.mock.contexts.filter((list) => list === agents).length;
  service.local();
  const first = filtered();
  // Each name lookup asks again; the same list is not filtered again.
  for (let lookup = 0; lookup < 5; lookup++) service.local();
  expect(filtered()).toBe(first);
});

it("classifies an agent as remote after an update overlaps its held binding save", async () => {
  let entered = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saving = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const storage = fileStore(
    new Map(),
    async () => {},
    async (key) => {
      if (key.startsWith("buzz.agent.execution.v1:")) {
        entered();
        await held;
      }
      return null;
    },
  );
  const { ctx, plugin, service } = await setup({ storage });
  plugin.agents.register({
    id: "native",
    title: "Native",
    execution: true,
    retire: async () => {},
    defaults: () => ({ config: {} }),
    run: vi.fn(),
  });
  const adapter = ctx.extend({
    pluginOwner: {
      id: "internal",
      revision: "one",
      agentExecution: ["example/native"],
    },
  });
  adapter.agents.registerExecution({
    id: "remote",
    harnesses: ["example/native"],
    connect: vi.fn(),
  });
  const agent = await service.create({
    type: "example/native",
    name: "Dedicated",
  });
  const execution = () =>
    service.local().agents.find((item) => item.pubkey === agent.pubkey)
      ?.execution;
  // What a subscriber, such as a Remote badge, last saw.
  let seen = execution();
  const off = service.subscribe(() => {
    seen = execution();
  });
  onTestFinished(off);
  expect(seen).toBeUndefined();
  const binding = adapter.agents.bindExecution(agent.key, { id: "remote" });
  await saving;
  try {
    // An update while the binding is saved.
    await service.save(agent.pubkey, { attentionEnabled: true });
  } finally {
    release();
  }
  await binding;
  expect(seen).toBe("remote");
});

it("keeps local selection evidence stable across unrelated agent attention changes", async () => {
  const { service, plugin } = await setup();
  plugin.agents.register(cloud().type);
  await service.create({ type: "example/cloud", name: "Sky" });
  await service.create({ type: "example/echo", name: "Echo" });
  const local = service.local();
  const agents = service.snapshot().agents;
  await service.save(bot, { attention: chat });
  expect(service.snapshot().agents).not.toBe(agents);
  expect(service.local()).toBe(local);
  await service.save(hostedKey, { name: "Sea" });
  expect(service.local()).not.toBe(local);
  expect(service.local().hosted?.map((agent) => agent.name)).toEqual(["Sea"]);
});

it("fires a due timer once, then again an interval after it ran", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, storage } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "default",
        prompt: "check in",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 2,
        expires_at: null,
      },
      // Armed long ago with no run state: what was due counts as used, so it
      // neither fires at once nor ever (both of its runs are spent).
      "watch/stale": {
        type: "timer",
        interest_id: "default",
        prompt: "stale",
        enabled: true,
        interval_secs: 60,
        armed_at: 0,
        max_occurrences: 2,
        expires_at: null,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(55_000);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "timer",
    slug: "watch/tick",
    interest: { instructions: "Be brief." },
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(2);
  // The last allowed occurrence says so, as Janet's final wake does.
  expect(run.mock.calls.map(([{ trigger }]) => trigger)).toMatchObject([
    { spent: false },
    { spent: true },
  ]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(run).toHaveBeenCalledTimes(2);
  // Its run state lives in the agent's record and goes when the timer does.
  const stored = () => JSON.parse(storage.get(`buzz.agent.v1:${bot}`) ?? "{}");
  expect(stored().timers["watch/tick"]).toBeUndefined();
  expect(service.find(bot)?.attention["watch/tick"]).toBeUndefined();
  expect(stored().timers["watch/stale"]).toMatchObject({ used: 16 });
  await service.save(bot, { attention: { "watch/tick": null } });
  expect(Object.keys(stored().timers)).toEqual(["watch/stale"]);
});

it("runs a type's wakes as standalone turns, one at a time per Interest, and drops waiting ones when attention goes off", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const releases: (() => void)[] = [];
  const turns: { key: string; prompt?: string | undefined }[] = [];
  const { service, run, watching } = await setup({
    runOnce: async (turn) => {
      const entry: (typeof turns)[number] = { key: turn.key };
      turns.push(entry);
      entry.prompt = await turn.prompt();
      await new Promise<void>((resolve) => releases.push(resolve));
      return { ok: true };
    },
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (prompt: string) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt,
      enabled: true,
      interval_secs: 60,
      armed_at: 1_000,
      max_occurrences: 1,
      expires_at: null,
    }) as const;
  await service.save(bot, {
    attention: {
      "watch/first": timer("one"),
      "watch/second": timer("two"),
      "watch/third": timer("three"),
    },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  // The host owns the lane: one turn runs for the Interest, the other waits,
  // and `run` (mentions only) is never asked.
  await vi.waitFor(() => expect(turns[0]?.prompt).toBeDefined());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns).toHaveLength(1);
  expect(turns[0]?.key).toMatch(/^timer\/\w+$/);
  expect(turns[0]?.prompt).toContain("Timer: ");
  expect(turns[0]?.prompt).toContain("Be brief.");
  expect(run).not.toHaveBeenCalled();
  // Its end frees the lane for the next.
  releases[0]?.();
  await vi.waitFor(() => expect(turns[1]?.prompt).toBeDefined());
  expect(turns).toHaveLength(2);
  // Turned off, the waiting turn is dropped; the running one finishes.
  await watching?.dispose();
  releases[1]?.();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns).toHaveLength(2);
  expect(run).not.toHaveBeenCalled();
});

it("aborts a standalone turn's signal at its deadline, counted from when it starts", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const reasons: unknown[] = [];
  let started: number | undefined;
  const { service } = await setup({
    // A harness still waiting for readiness when the deadline passes.
    runOnce: (turn) =>
      new Promise((resolve) => {
        started = Date.now();
        turn.signal.addEventListener("abort", () => {
          reasons.push(turn.signal.reason);
          resolve({ ok: false, error: String(turn.signal.reason) });
        });
      }),
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/held": {
        type: "timer",
        interest_id: "default",
        prompt: "one",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  if (started === undefined) throw new Error("Expected the turn to start");
  await vi.advanceTimersByTimeAsync(
    started + STANDALONE_DEADLINE_MS - 1_000 - Date.now(),
  );
  expect(reasons).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reasons).toHaveLength(1);
  expect(String(reasons[0])).toContain("deadline");
});

it("keeps at most one occurrence of a timer waiting, and never runs one removed meanwhile", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (prompt: string) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt,
      enabled: true,
      interval_secs: 1,
      armed_at: 1_000,
      max_occurrences: null,
      expires_at: null,
    }) as const;
  await service.save(bot, {
    attention: { "watch/kept": timer("kept"), "watch/removed": timer("gone") },
  });
  let release: () => void = () => {};
  run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  // The first run holds the runner across many intervals of both timers.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  await service.save(bot, { attention: { "watch/removed": null } });
  release();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(0);
  const slugs = run.mock.calls.map(([{ trigger }]) =>
    trigger.type === "timer" ? trigger.slug : trigger.type,
  );
  expect(slugs).toEqual(["watch/kept", "watch/kept"]);
});

it("runs an hourly timer once after the computer sleeps through several hours, then an hour later", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/hourly": {
        type: "timer",
        interest_id: "default",
        prompt: "Hourly upkeep wake",
        enabled: true,
        interval_secs: 3600,
        armed_at: 1_000_000,
        max_occurrences: null,
        expires_at: null,
      },
    },
  });
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(run).toHaveBeenCalledTimes(1);
  // Asleep for five hours: the clock jumps, and no tick ran meanwhile.
  vi.setSystemTime(Date.now() + 5 * 3_600_000);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3_590_000);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(run).toHaveBeenCalledTimes(3);
});

it("gives each due timer a turn when one's runs outlast its interval", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const timer = (prompt: string) =>
    ({
      type: "timer",
      interest_id: "default",
      prompt,
      enabled: true,
      interval_secs: 1,
      armed_at: 1_000,
      max_occurrences: null,
      expires_at: null,
    }) as const;
  await service.save(bot, {
    attention: { "watch/slow": timer("slow"), "watch/other": timer("other") },
  });
  // Every run takes three intervals, so the first timer is always due again.
  run.mockImplementation(
    () => new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  );
  await vi.advanceTimersByTimeAsync(20_000);
  const slugs = run.mock.calls.map(([{ trigger }]) =>
    trigger.type === "timer" ? trigger.slug : trigger.type,
  );
  expect(slugs.slice(0, 4)).toEqual([
    "watch/slow",
    "watch/other",
    "watch/slow",
    "watch/other",
  ]);
});

it("runs waiting events before a due timer, so a busy timer cannot starve them", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "default",
        prompt: "tick",
        enabled: true,
        interval_secs: 1,
        armed_at: 1_000,
        max_occurrences: null,
        expires_at: null,
      },
    },
  });
  let release: () => void = () => {};
  run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  await vi.advanceTimersByTimeAsync(5_000);
  emit({ events: [event("m", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.advanceTimersByTimeAsync(5_000);
  release();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(run.mock.calls.map(([{ trigger }]) => trigger.type)).toEqual([
    "timer",
    "mention",
    "timer",
  ]);
});

it("stops it first, and deletes its key only after it left its channels and was archived", async () => {
  const { service, native, storage, archives, authorize } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.remove(bot);
  expect(steps).toEqual([
    "stop",
    "channels",
    "archive",
    "unshare",
    "record",
    "key",
    "forget",
  ]);
  expect(service.snapshot().agents).toEqual([]);
  expect(storage.get(`buzz.agent.v1:${bot}`)).toBeNull();
  expect(leaveChannels).toHaveBeenCalledWith(
    expect.objectContaining({ archives }),
    bot,
    expect.any(AbortSignal),
    expect.any(Function),
  );
  // Where its owner can't remove it, it leaves with its own key.
  const leave = leaveChannels.mock.calls[0]?.[3];
  await leave?.("channel-id");
  expect(native.publish).toHaveBeenCalledWith(member(bot), {
    kind: 9001,
    content: "",
    tags: [
      ["h", "channel-id"],
      ["p", bot],
    ],
  });
  expect(archives.request).toHaveBeenCalledWith(
    "archive",
    bot,
    expect.any(AbortSignal),
    authorize,
    expect.any(Function),
  );
  expect(await native.list()).toEqual([]);
});

it("joins a Delete already running instead of starting another", async () => {
  const { service, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let release: () => void = () => {};
  leaveChannels.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const first = service.remove(bot);
  await vi.waitFor(() => expect(leaveChannels).toHaveBeenCalledOnce());
  const second = service.remove(bot);
  release();
  await Promise.all([first, second]);
  expect(native.beginDelete).toHaveBeenCalledOnce();
  expect(leaveChannels).toHaveBeenCalledOnce();
  expect(native.forget).toHaveBeenCalledOnce();
});

it("says an agent is being deleted while its Delete runs", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let release: () => void = () => {};
  leaveChannels.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const removing = service.remove(bot);
  await vi.waitFor(() => expect(leaveChannels).toHaveBeenCalledOnce());
  await expect(service.save(bot, { name: "Renamed" })).rejects.toThrow(
    "Echo is being deleted.",
  );
  expect(await service.readModelSettings(bot)).toEqual({
    unavailable: "Echo is being deleted.",
  });
  release();
  await removing;
});

it("keeps an unfinished Delete stopped after a relaunch, and finishes it only when Delete runs again", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  await first.service.create({ type: "example/echo", name: "Echo" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  leaveChannels.mockRejectedValueOnce(new Error("offline"));
  await expect(first.service.remove(bot)).rejects.toThrow(UNFINISHED);
  warn.mockRestore();
  const identities = await first.native.list();
  const { service, run, emit, native } = await setup({ storage, identities });
  expect(service.find(bot)).toMatchObject({ name: "Echo", deleting: true });
  emit({ events: [event("1", { tags: [["p", bot]] })] });
  await settle();
  expect(run).not.toHaveBeenCalled();
  expect(native.remove).not.toHaveBeenCalled();
  expect(records.remove).not.toHaveBeenCalled();
  // Its edits and reads say the Delete needs finishing, not that its config
  // is elsewhere or unsynced.
  const stuck = "Echo's Delete didn't finish. Delete it again to finish.";
  await expect(service.save(bot, { name: "Renamed" })).rejects.toThrow(stuck);
  expect(await service.readModelSettings(bot)).toEqual({ unavailable: stuck });
  await service.remove(bot);
  expect(native.forget).toHaveBeenCalledWith(member(bot));
  expect(service.find(bot)).toBeUndefined();
});

it("after a relaunch, only drops the record and row of an agent left deleted", async () => {
  const { service, native, archives, session } = await setup({
    identities: [{ ...here(bot), name: "Echo", deleted: true }],
  });
  await vi.waitFor(() =>
    expect(native.forget).toHaveBeenCalledWith(member(bot)),
  );
  expect(steps).toEqual(["record", "forget"]);
  expect(leaveChannels).not.toHaveBeenCalled();
  expect(archives.consent).not.toHaveBeenCalled();
  expect(archives.request).not.toHaveBeenCalled();
  expect(await native.list()).toEqual([]);
  expect(service.snapshot().agents).toEqual([]);
  // So the community's agent choices no longer offer it.
  await vi.waitFor(() =>
    expect(session.agentChoices.refresh).toHaveBeenCalledWith(true, {
      fresh: true,
    }),
  );
});

it("refuses a re-import while a Delete runs, from this copy of the app or another sharing its agents", async () => {
  const identities: AgentIdentity[] = [];
  const { service } = await setup({ identities });
  // Another copy of the app, reading and writing the same native agents.
  const { service: otherCopy } = await setup({ identities });
  await service.create({ type: "example/echo", name: "Echo" });
  let release: () => void = () => {};
  leaveChannels.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const removing = service.remove(bot);
  await vi.waitFor(() => expect(leaveChannels).toHaveBeenCalledOnce());
  for (const copy of [service, otherCopy])
    await expect(
      copy.port({ source: "harness", pubkey: bot, type: "example/echo" }),
    ).rejects.toThrow("That agent is already here");
  release();
  await removing;
  expect(identities).toEqual([]);
  // Once deleted it can come back, with nothing left to remove it again.
  steps.length = 0;
  const { agent } = await otherCopy.port({
    source: "harness",
    pubkey: bot,
    type: "example/echo",
  });
  expect(agent.pubkey).toBe(bot);
  await settle();
  expect(steps).toEqual([]);
});

it("stops an old-order row's record deletion once a re-import takes the agent back", async () => {
  // Deleted by an earlier build, which erased the key first.
  let reached = false;
  records.remove.mockImplementationOnce(
    (_, __, ___, ____, fence: AbortSignal) =>
      new Promise<never>((_, reject) => {
        reached = true;
        fence.addEventListener("abort", () => reject(fence.reason));
      }),
  );
  const { service, native } = await setup({
    identities: [{ ...here(bot), name: "Echo", deleted: true }],
  });
  await vi.waitFor(() => expect(reached).toBe(true));
  const { agent } = await service.port({
    source: "harness",
    pubkey: bot,
    type: "example/echo",
  });
  expect(agent.pubkey).toBe(bot);
  await settle();
  expect(records.remove).toHaveBeenCalledOnce();
  expect(native.forget).not.toHaveBeenCalled();
  expect(
    (await native.list()).find((item) => item.pubkey === bot)?.deleted,
  ).toBe(false);
});

it("offers a retry when import could not check archive state, and retries without re-importing", async () => {
  const { service, archives, native } = await setup();
  archives.archived.add(sibling);
  archives.refresh.mockRejectedValueOnce(new Error("offline"));
  const { notes } = await service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
  });
  expect(notes).toEqual([
    "Couldn't check whether Older is archived in this community. Retry from its settings.",
  ]);
  expect(service.find(sibling)?.archiveUnchecked).toBe(true);
  // Reconnecting does not retry it behind the user's back.
  archives.request.mockClear();
  await service.refresh();
  expect(archives.request).not.toHaveBeenCalled();
  await expect(service.unarchive(sibling)).resolves.toBeUndefined();
  expect(archives.archived.has(sibling)).toBe(false);
  expect(service.find(sibling)?.archiveUnchecked).toBeUndefined();
  expect(native.port).toHaveBeenCalledOnce();
});

it("treats a community without archives as nothing to unarchive", async () => {
  const { service, archives } = await setup();
  archives.unavailable = true;
  archives.unknown = true;
  const { notes } = await service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
  });
  expect(notes).toEqual([]);
  expect(archives.request).not.toHaveBeenCalled();
  expect(service.find(sibling)?.archiveUnchecked).toBeUndefined();
});

it("keeps the archive Retry across a restart until a check confirms it", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  first.archives.archived.add(sibling);
  first.archives.refresh.mockRejectedValueOnce(new Error("offline"));
  await first.service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
  });
  const identities = await first.native.list();
  const { service, archives } = await setup({ storage, identities });
  archives.archived.add(sibling);
  expect(service.find(sibling)?.archiveUnchecked).toBe(true);
  archives.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(service.unarchive(sibling)).rejects.toThrow("offline");
  expect(service.find(sibling)?.archiveUnchecked).toBe(true);
  await expect(service.unarchive(sibling)).resolves.toBeUndefined();
  expect(service.find(sibling)?.archiveUnchecked).toBeUndefined();
  const { service: relaunched } = await setup({ storage, identities });
  expect(relaunched.find(sibling)?.archiveUnchecked).toBeUndefined();
});

it.each([
  ["while it reads archive state", "refresh"],
  ["while it checks consent", "consent"],
] as const)(
  "keeps the archive Retry when the session closes %s, on import and on Retry",
  async (_, step) => {
    const { service, archives } = await setup();
    archives.archived.add(sibling);
    // A disposed session ends its reads without an answer and refuses consent.
    const close = () => {
      archives.unknown = true;
    };
    const closing = () =>
      step === "refresh"
        ? archives.refresh.mockImplementationOnce(async () => close())
        : archives.consent.mockImplementationOnce(async () => {
            close();
            return null;
          });
    closing();
    const { notes } = await service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
    });
    expect(notes).toEqual([
      "Couldn't check whether Older is archived in this community. Retry from its settings.",
    ]);
    expect(service.find(sibling)?.archiveUnchecked).toBe(true);
    archives.unknown = false;
    closing();
    await expect(service.unarchive(sibling)).rejects.toThrow();
    expect(service.find(sibling)?.archiveUnchecked).toBe(true);
    expect(archives.request).not.toHaveBeenCalled();
    archives.unknown = false;
    await expect(service.unarchive(sibling)).resolves.toBeUndefined();
    expect(archives.archived.has(sibling)).toBe(false);
    expect(service.find(sibling)?.archiveUnchecked).toBeUndefined();
  },
);

it("no picker offers an agent whose Delete started or finished, whatever source still lists it", async () => {
  const { service, archives, session } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  // The relay library still lists it, as a copy read before Delete would.
  const listed = [{ pubkey: bot, name: "Echo" }];
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities: [...listed],
  }));
  const choices = createAgentChoices({
    scope: `https://relay.example.test:${viewer}`,
    library: library.queries,
    native: {
      snapshot: service.local,
      subscribe: (listener) => service.subscribe(listener),
      refresh: () => service.refresh(),
    },
    signal: new AbortController().signal,
  });
  // The community's own choices, which Delete refreshes.
  Object.assign(session, { agentChoices: choices });
  await choices.refresh(true, { fresh: true });
  const composer = {
    ...session,
    archives: undefined,
    profiles: { snapshot: () => new Map() },
    agentChoices: choices,
  } as unknown as ComposerSession;
  const offered = () => {
    const roster = [{ pubkey: bot, name: "Echo" }];
    return {
      member: mentionAdmission(composer, channel)(bot),
      directory: mentionAdmission(composer, lobby)(bot),
      roster: mentionAdmission(composer, "private", false, roster)(bot),
      invite: mentionAdmission(composer, "private", true)(bot),
      bringBack: mentionAdmission(
        composer,
        "private",
        false,
        undefined,
        new Set([bot]),
      )(bot),
      pasted: !!pastedMentionRecipient(composer, channel, bot),
      selectable: choices.snapshot().selectable.some((a) => a.pubkey === bot),
    };
  };
  expect(offered()).toMatchObject({
    member: true,
    directory: true,
    roster: true,
    invite: true,
    pasted: true,
    selectable: true,
  });
  // A Delete that couldn't archive leaves it deleting, offered by none.
  archives.request.mockRejectedValueOnce(new Error("refused"));
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  expect(offered()).toEqual({
    member: false,
    directory: false,
    roster: false,
    invite: false,
    bringBack: false,
    pasted: false,
    selectable: false,
  });
  // Existing content still knows it as an agent.
  expect(deletingAgent(choices.snapshot(), bot)).toBe(true);
  expect(
    choices.snapshot().identities.find((agent) => agent.pubkey === bot),
  ).toMatchObject({ managed: true, deleting: true });
  // Once deleted, its record is gone from the library its Delete refreshes.
  listed.length = 0;
  await service.remove(bot);
  expect(choices.snapshot().identities.map((a) => a.pubkey)).not.toContain(bot);
  expect(offered().selectable).toBe(false);
});

it("Forget refreshes the community's agent choices", async () => {
  const { service, archives, session } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  archives.request.mockRejectedValueOnce(new Error("refused"));
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  vi.mocked(session.agentChoices.refresh).mockClear();
  await service.forget(bot);
  expect(session.agentChoices.refresh).toHaveBeenCalledWith(true, {
    fresh: true,
  });
});

it("keeps the key of an agent it couldn't archive, stopped for Delete to run again", async () => {
  const { service, native, archives } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  // As when no owner proof can be issued, or the relay refuses it.
  archives.request.mockRejectedValueOnce(new Error("refused"));
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  expect(native.forget).not.toHaveBeenCalled();
  expect(native.remove).not.toHaveBeenCalled();
  expect(service.memberships(bot)).toEqual([
    expect.objectContaining({ deleting: true }),
  ]);
  // Nor does a connection that can't write archives skip the archive.
  archives.writable = false;
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  expect(native.forget).not.toHaveBeenCalled();
  archives.writable = true;
  await service.remove(bot);
  await vi.waitFor(() =>
    expect(native.forget).toHaveBeenCalledWith(member(bot)),
  );
});

it("force-republishes the agent's own profile, waits for it, then archives, and keeps the key when that fails", async () => {
  const { service, native, archives } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const order: string[] = [];
  // As the archive store does for a profile that names no owner: republish,
  // confirm by re-reading, then archive.
  archives.request.mockImplementation(
    async (_action, _pubkey, signal, _issue, attest) => {
      if (!attest || !signal) throw new Error("no attest");
      await attest(signal);
      order.push("confirmed");
      order.push("archived");
    },
  );
  let refuse = true;
  native.publishProfile.mockImplementation(async (_member, force) => {
    if (!force) return;
    await settle();
    if (refuse) {
      refuse = false;
      throw new Error("The community refused the agent event");
    }
    order.push("published");
  });
  await expect(service.remove(bot)).rejects.toThrow(
    unfinishedDelete("The community refused the agent event."),
  );
  expect(native.publishProfile).toHaveBeenCalledWith(member(bot), true);
  expect(order).toEqual([]);
  expect(native.forget).not.toHaveBeenCalled();
  expect(native.remove).not.toHaveBeenCalled();
  expect(service.memberships(bot)).toEqual([
    expect.objectContaining({ deleting: true }),
  ]);
  await service.remove(bot);
  await vi.waitFor(() =>
    expect(native.forget).toHaveBeenCalledWith(member(bot)),
  );
  expect(order).toEqual(["published", "confirmed", "archived"]);
  expect(native.publishProfile).toHaveBeenLastCalledWith(member(bot), true);
});

it("deletes nothing outside the agent's community, and leaves it stopped for Delete to run again", async () => {
  const { service, native, archives, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  connect(false);
  await expect(service.remove(bot)).rejects.toThrow(
    unfinishedDelete("Its community isn't connected."),
  );
  expect(native.remove).not.toHaveBeenCalled();
  connect(true);
  await settle();
  expect(service.find(bot)?.deleting).toBe(true);
  expect(leaveChannels).not.toHaveBeenCalled();
  expect(archives.request).not.toHaveBeenCalled();
  expect(native.forget).not.toHaveBeenCalled();
});

it("does not archive later when the session closes while its Delete reads archive state", async () => {
  const { service, native, archives, connect } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  archives.refresh.mockImplementationOnce(async () => {
    // A closed session's read ends without an answer.
    archives.unknown = true;
    connect(false);
  });
  await expect(service.remove(bot)).rejects.toThrow(UNFINISHED);
  warn.mockRestore();
  expect(await native.list()).toMatchObject([
    { pubkey: bot, deleted: false, deleting: true },
  ]);
  archives.unknown = false;
  connect(true);
  await settle();
  expect(archives.request).not.toHaveBeenCalled();
  expect(native.remove).not.toHaveBeenCalled();
  expect(native.forget).not.toHaveBeenCalled();
});
