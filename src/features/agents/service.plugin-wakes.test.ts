import { AcpProcess } from "../agent-harness/acp/process";
import { GOOSE } from "../../bundled/goose/goose";
import { fakeSpawn } from "../../bundled/goose/goose-testing";
import type { BuzzClient } from "../../buzz-mcp/client";
import { workingAgentDetails } from "../../bundled/channels/working-agents";
import { completionTarget } from "../notifications/agent-completions";
import { parseOpenTarget } from "../navigation/targets";
import { appClient } from "../../buzz-mcp/app-client";
import { callSessionTool } from "../../buzz-mcp/session-tools";
import type { LocalWork, WorkOutcome } from "./local-activity";
import type { Context } from "@deepseek-ai/cordis";
import { assert, describe, expect, it, vi } from "vitest";
import type { RelayEvent } from "../relay/events";
import { huddleDescription } from "../huddle/lifecycle";
import type { Agents, Delivery } from "./service";
import {
  bot,
  channel,
  dm,
  event,
  type fakeNative,
  sibling,
  viewer,
} from "./service-testing";
import { type Config, setup } from "./service-setup";
import {
  DEPLOY,
  runnerGate,
  settle,
  published,
  member,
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

describe("a plugin's wake", () => {
  const root = "e".repeat(64);
  /** Once this copy holds the agent. */
  const held = async (native: ReturnType<typeof fakeNative>) => {
    await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
    await settle();
  };
  /** Every event published as the agent, as JSON. */
  const sent = async (native: ReturnType<typeof fakeNative>) =>
    JSON.stringify(
      await Promise.all(native.publish.mock.results.map(({ value }) => value)),
    );

  it.each([undefined, "solo", "dm"] as const)(
    "reports work for a plugin wake in a %s conversation",
    async (channelType) => {
      const f = await setup();
      const list = f.session.channels.list();
      vi.spyOn(f.session.channels, "list").mockReturnValue({
        ...list,
        channels: list.channels.map((row) =>
          row.id === channel && channelType ? { ...row, channelType } : row,
        ),
      });
      await f.service.create({ type: "example/echo", name: "Echo" });
      await held(f.native);
      let finish!: (outcome: WorkOutcome) => void;
      const turn = new Promise<WorkOutcome>((resolve) => {
        finish = resolve;
      });
      f.run.mockImplementationOnce(({ acknowledged, workingUntil }) => {
        acknowledged?.();
        workingUntil(turn);
      });
      f.plugin.agents.wake(bot, {
        channel,
        root,
        text: "Read the task request",
      });
      try {
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        expect(f.activity.reader.work()[0]).toMatchObject({
          agent: bot,
          channelId: channel,
          threadRootId: root,
          sourceRootId: channelType ? null : root,
          syntheticMessage: true,
          requestText: "Read the task request",
          state: "working",
          ...(channelType === "solo" ? { soloChat: true } : {}),
        });
        expect(f.activity.reader.work()[0]?.thread).toBe(
          channelType ? undefined : true,
        );
        const work = f.activity.reader.work()[0] as LocalWork;
        expect(work.evidence).toMatchObject({
          lifecycle: { phase: "wake" },
          messages: [
            {
              role: "user",
              author: "host",
              synthetic: true,
              text: "Read the task request",
            },
          ],
          history: "local",
        });
        const delivery = f.run.mock.calls[0]?.[0];
        expect(work.messageId).toBe(
          delivery?.trigger.type === "plugin" ? delivery.trigger.id : undefined,
        );
        const coordination = await delivery?.agent.publish({
          kind: 9,
          content: "Background coordination",
          tags: [
            ["h", channel],
            ["audience", "agents"],
          ],
        });
        expect(f.activity.reader.work()[0]).not.toHaveProperty(
          "hasUserVisibleReply",
        );
        const reply = await delivery?.agent.publish({
          kind: 9,
          content: "Please approve the preview",
          tags: [["h", channel]],
        });
        expect(f.activity.reader.work()[0]?.publishedMessageIds).toEqual([
          coordination?.id,
          reply?.id,
        ]);
        expect(f.activity.reader.work()[0]?.hasUserVisibleReply).toBe(true);
        const target = completionTarget(work, {
          viewer,
          communityOrigin: "https://buzz.example",
        });
        expect(target).toEqual({
          version: 1,
          kind: "conversation",
          scope: { viewer, communityOrigin: "https://buzz.example" },
          channelId: channel,
          ...(channelType ? {} : { threadRootId: root, messageId: root }),
        });
        expect(parseOpenTarget(target)).toEqual(target);
        expect(
          workingAgentDetails(
            {
              status: "listening",
              records: [],
              turns: [],
              typing: [],
              trimmed: 0,
              local: f.activity.reader.work(),
            },
            channel,
            bot,
          )?.messageId,
        ).toBe(channelType ? undefined : root);
        finish({ ok: false, error: "Provider unavailable" });
        await vi.waitFor(() =>
          expect(f.activity.reader.work()[0]?.state).toBe("error"),
        );
        f.activity.reader.retry?.(f.activity.reader.work()[0] as LocalWork);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
        expect(f.run.mock.calls[1]?.[0].trigger).toMatchObject({
          type: "plugin",
          channel,
          root,
          text: "Read the task request",
        });
        await vi.waitFor(() =>
          expect(f.activity.reader.work()[0]?.state).toBe("done"),
        );
        expect(f.activity.reader.work()[0]?.publishedMessageIds).toEqual([
          coordination?.id,
          reply?.id,
        ]);
      } finally {
        finish({ ok: true });
        await f.ctx.fiber.dispose();
      }
    },
  );

  it("runs like a mention in its thread, typing at the thread's root", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { service, run, plugin, native } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await held(native);
    let finish = () => {};
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    run.mockImplementationOnce(async ({ workingUntil }) => workingUntil(turn));
    plugin.agents.wake(bot, { channel, root, text: "CI failed" });
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      const { trigger } = run.mock.calls[0]?.[0] ?? {};
      expect(trigger).toMatchObject({
        type: "plugin",
        plugin: "example",
        channel,
        root,
        text: "CI failed",
      });
      expect(trigger?.type === "plugin" && trigger.id).toMatch(
        /^[0-9a-f]{64}$/,
      );
      await settle();
      expect(native.publish).toHaveBeenCalledWith(member(bot), {
        kind: 20002,
        content: "",
        tags: [
          ["h", channel],
          ["e", root, "", "reply"],
        ],
      });
    } finally {
      finish();
    }
  });

  it("wakes at a channel's top level when asked", async () => {
    const { service, run, plugin, native } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await held(native);
    plugin.agents.wake(bot, { channel, topLevel: true, text: "New work" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const { trigger } = run.mock.calls[0]?.[0] ?? {};
    expect(trigger).toMatchObject({
      type: "plugin",
      plugin: "example",
      channel,
      topLevel: true,
      text: "New work",
    });
    expect(trigger && "root" in trigger).toBe(false);
  });

  it("never publishes its own id, even when its turn fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { service, run, plugin, native } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await held(native);
    run.mockImplementation(async ({ workingUntil }) =>
      workingUntil(
        new Promise((resolve) =>
          setTimeout(() => resolve({ ok: false, error: "boom" }), 4_000),
        ),
      ),
    );
    // In a thread, and at the top level of a channel that is not a Solo
    // chat, where it has no conversation and so shows no typing.
    plugin.agents.wake(bot, { channel, root, text: "CI failed" });
    plugin.agents.wake(bot, { channel, text: "CI failed again" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(12_000);
    await settle();
    const ids = run.mock.calls.map(([{ trigger }]) =>
      trigger.type === "plugin" ? trigger.id : "",
    );
    expect(ids.every(Boolean)).toBe(true);
    const all = await sent(native);
    expect(all).toContain(root);
    for (const id of ids) expect(all).not.toContain(id);
    // Typing only in the thread.
    for (const pulse of await published(native, 20002))
      expect(pulse.tags).toEqual([
        ["h", channel],
        ["e", root, "", "reply"],
      ]);
  });

  it.each([false, true])(
    "throws synchronously on invalid wake arguments (guarded: %s)",
    async (guarded) => {
      const { service, plugin, native } = await setup();
      await service.create({ type: "example/echo", name: "Echo" });
      await held(native);
      const send = (
        key: Parameters<Agents["wake"]>[0],
        wake: Parameters<Agents["wake"]>[1],
      ) =>
        guarded
          ? plugin.agents.wake(key, wake, { current: () => true })
          : plugin.agents.wake(key, wake);
      expect(() =>
        guarded
          ? service.wake(bot, { channel, text: "hi" }, { current: () => true })
          : service.wake(bot, { channel, text: "hi" }),
      ).toThrow(/Only a plugin/);
      expect(() => send(bot, { channel, text: " " })).toThrow(
        /needs a channel and text/,
      );
      for (const bad of ["", "note1abc", "r".repeat(63), ` ${"a".repeat(64)}`])
        expect(() => send(bot, { channel, root: bad, text: "hi" })).toThrow(
          /64-hex event id/,
        );
      expect(() =>
        send(bot, { channel, root, topLevel: true, text: "hi" }),
      ).toThrow(/not both/);
      if (!guarded)
        expect(() => send(sibling, { channel, text: "hi" })).toThrow(
          /does not run that agent/,
        );
    },
  );

  it("comes from the agent itself through its run's handle, marked from where", async () => {
    const { service, run, plugin, native } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await held(native);
    const other = "d".repeat(64);
    run.mockImplementationOnce(async ({ agent }) =>
      agent.handoff?.({
        channel,
        root: other,
        text: "take this over",
        from: { channel, root },
      }),
    );
    plugin.agents.wake(bot, { channel, root, text: "first" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    const { trigger } = run.mock.calls[1]?.[0] ?? {};
    expect(trigger).toMatchObject({
      type: "plugin",
      channel,
      root: other,
      text: "take this over",
      from: { channel, root },
    });
    expect(trigger).not.toHaveProperty("plugin");
  });
  it.each([
    ["one session per thread", "thread", true],
    ["one session per channel", "channel", false],
    ["no session controls", undefined, false],
  ] as const)(
    "tells its run whether a channel's threads have sessions apart: %s",
    async (_kind, scope, apart) => {
      const f = await setup(
        scope
          ? {
              sessionControls: {
                state: () => "idle",
                run: async () => {},
                scope: () => scope,
              } as never,
            }
          : {},
      );
      await f.service.create({ type: "example/echo", name: "Echo" });
      await held(f.native);
      let handle: Delivery<Config>["agent"] | undefined;
      f.run.mockImplementationOnce(async ({ agent }) => {
        handle = agent;
      });
      f.plugin.agents.wake(bot, { channel, root, text: "first" });
      await vi.waitFor(() => expect(handle).toBeDefined());
      expect(handle?.threadsApart?.(channel)).toBe(apart);
      // A channel not known yet cannot be told apart, under thread scope.
      expect(handle?.threadsApart?.("unknown-channel")).toBe(
        scope === "thread" ? undefined : false,
      );
      // A DM, Solo chat or huddle room is one conversation under either
      // scope: harnesses run a huddle room's text turns in its one session.
      const list = f.session.channels.list();
      for (const patch of [
        { channelType: "dm" },
        { channelType: "solo" },
        { description: huddleDescription(crypto.randomUUID()) },
      ] as const) {
        vi.spyOn(f.session.channels, "list").mockReturnValue({
          ...list,
          channels: list.channels.map((row) =>
            row.id === channel ? { ...row, ...patch } : row,
          ),
        });
        expect(handle?.threadsApart?.(channel)).toBe(false);
      }
    },
  );
  it("is dropped like a mention when the agent stops running here", async () => {
    const { service, run, plugin, native } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await held(native);
    let running: Delivery<Config> | undefined;
    run.mockImplementationOnce(
      (delivery) =>
        new Promise(() => {
          running = delivery;
        }),
    );
    plugin.agents.wake(bot, { channel, root, text: "first" });
    plugin.agents.wake(bot, { channel, root, text: "second" });
    await vi.waitFor(() => expect(running).toBeDefined());
    await service.remove(bot);
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("guarded plugin wakes", () => {
  const wake = { channel, root: "e".repeat(64), text: "Check current work" };
  it("refuses unsupported guarded wakes before run and preserves ordinary wakes", async () => {
    const f = await setup();
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await expect(
        f.plugin.agents.wake(bot, wake, { current: () => true }),
      ).resolves.toEqual({ status: "dropped", reason: "refused" });
      expect(f.run).not.toHaveBeenCalled();
      const entered = runnerGate();
      f.run.mockImplementationOnce(() => entered.resolve());
      expect(f.plugin.agents.wake(bot, wake)).toBeUndefined();
      await entered.promise;
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      await f.ctx.fiber.dispose();
    }
  });

  it("advertises guarded wakes and refuses malformed guard options synchronously", async () => {
    const f = await setup({ supportsGuardedWake: true });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      expect(f.plugin.agents.supportsGuardedWake).toBe(true);
      // @ts-expect-error malformed JavaScript callers still get a synchronous error
      expect(() => f.plugin.agents.wake(bot, wake, {})).toThrow(
        "current predicate",
      );
      expect(() =>
        f.plugin.agents.wake(bot, wake, {
          current: () => true,
          // @ts-expect-error invalid caller signal
          signal: {},
        }),
      ).toThrow();
    } finally {
      await f.ctx.fiber.dispose();
    }
  });

  it("preserves void calls and synchronous queue errors while guarded calls return refused", async () => {
    const f = await setup({ supportsGuardedWake: true });
    const gate = runnerGate();
    const started = runnerGate();
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      f.run.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
      expect(f.plugin.agents.wake(bot, wake)).toBeUndefined();
      await started.promise;
      for (let i = 0; i < 32; i++)
        expect(f.plugin.agents.wake(bot, wake)).toBeUndefined();
      expect(() => f.plugin.agents.wake(bot, wake)).toThrow("busy");
      await expect(
        f.plugin.agents.wake(bot, wake, { current: () => true }),
      ).resolves.toEqual({ status: "dropped", reason: "refused" });
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await f.ctx.fiber.dispose();
    }
  });

  it.each(["aborted", "stale", "guard-error"] as const)(
    "drops %s before queue admission",
    async (reason) => {
      const f = await setup({ supportsGuardedWake: true });
      try {
        await f.service.create({ type: "example/echo", name: "Echo" });
        const signal = reason === "aborted" ? AbortSignal.abort() : undefined;
        const current = () => {
          if (reason === "guard-error")
            throw new Error("Cannot read current state");
          return reason !== "stale";
        };
        await expect(
          f.plugin.agents.wake(bot, wake, {
            ...(signal ? { signal } : {}),
            current,
          }),
        ).resolves.toEqual({ status: "dropped", reason });
        expect(f.run).not.toHaveBeenCalled();
      } finally {
        await f.ctx.fiber.dispose();
      }
    },
  );

  it.each([
    "stale",
    "aborted",
    "guard-error",
    "removed",
    "disposed",
    "membership",
    "access",
    "session",
  ] as const)("drops a wake invalidated by %s while queued", async (change) => {
    const f = await setup({ supportsGuardedWake: true });
    const gate = runnerGate();
    const started = runnerGate();
    let caller!: Context;
    const scope = f.plugin.plugin((ctx) => {
      caller = ctx;
    });
    await scope.await();
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      f.run.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
      f.plugin.agents.wake(bot, { ...wake, text: "Hold the lane" });
      await started.promise;
      let valid = true;
      const abort = new AbortController();
      const result = caller.agents.wake(bot, wake, {
        signal: abort.signal,
        current: () => {
          if (!valid && change === "guard-error")
            throw new Error("State unavailable");
          return valid;
        },
      });
      if (change === "aborted") abort.abort();
      else if (change === "removed") await f.service.remove(bot);
      else if (change === "disposed") await scope.dispose();
      else if (change === "session") {
        f.reconnecting();
        f.recover();
      } else if (change === "membership" || change === "access") {
        const list = f.session.channels.list();
        vi.spyOn(f.session.channels, "list").mockReturnValue({
          ...list,
          channels: list.channels.map((row) =>
            row.id === channel
              ? {
                  ...row,
                  visibility: "private",
                  members: (row.members ?? []).filter(
                    (key) => key !== (change === "membership" ? bot : viewer),
                  ),
                }
              : row,
          ),
        });
      } else valid = false;
      gate.resolve();
      await expect(result).resolves.toEqual({
        status: "dropped",
        reason:
          change === "stale" || change === "aborted" || change === "guard-error"
            ? change
            : "unavailable",
      });
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await f.ctx.fiber.dispose();
    }
  });

  it("checks again after harness queue waits and resolves at handoff, before completion", async () => {
    const f = await setup({ supportsGuardedWake: true });
    const gate = runnerGate();
    const entered = runnerGate<Delivery<Config>>();
    let valid = true;
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      f.run.mockImplementationOnce((delivery) => {
        entered.resolve(delivery);
        delivery.workingUntil(gate.promise);
        return gate.promise;
      });
      const dropped = f.plugin.agents.wake(bot, wake, {
        current: () => valid,
      });
      const delivery = await entered.promise;
      valid = false;
      expect(delivery.current()).toBe(false);
      await expect(dropped).resolves.toEqual({
        status: "dropped",
        reason: "stale",
      });
      gate.resolve();
      const completed = runnerGate();
      const abort = new AbortController();
      f.run.mockImplementationOnce((next) => {
        expect(next.current()).toBe(true);
        next.accepted?.();
        next.workingUntil(completed.promise);
      });
      const delivered = f.plugin.agents.wake(bot, wake, {
        signal: abort.signal,
        current: () => true,
      });
      try {
        await expect(delivered).resolves.toEqual({ status: "delivered" });
        abort.abort();
        const accepted = f.run.mock.calls[1]?.[0];
        expect(accepted?.current()).toBe(false);
        expect(accepted?.trigger).toMatchObject({
          type: "plugin",
          plugin: "example",
          text: wake.text,
        });
        accepted?.accepted?.();
        await expect(delivered).resolves.toEqual({ status: "delivered" });
      } finally {
        completed.resolve();
      }
    } finally {
      gate.resolve();
      await f.ctx.fiber.dispose();
    }
  });

  it.each(["stale", "stop", "delivered"] as const)(
    "settles %s through the public API, host queue and real ACP delivery queue",
    async (change) => {
      const f = await setup({ supportsGuardedWake: true });
      const transport = fakeSpawn({ hold: true });
      const acp = await AcpProcess.start(transport.spawn, GOOSE, {
        cwd: "/work",
        serve: transport.serve,
      });
      const session = await acp.open({
        cwd: "/work",
        systemPrompt: "",
        choice: () => ({ provider: "", model: "" }),
      });
      const gate = runnerGate();
      const waiting = runnerGate();
      session.beforeTurn = async () => {
        waiting.resolve();
        await gate.promise;
      };
      let valid = true;
      try {
        await f.service.create({ type: "example/echo", name: "Echo" });
        f.run.mockImplementation((delivery) => {
          delivery.workingUntil(
            session.send(wake.text, {
              current: delivery.current,
              ...(delivery.accepted ? { accepted: delivery.accepted } : {}),
              ...(delivery.acknowledged
                ? { acknowledged: delivery.acknowledged }
                : {}),
              ...(delivery.step ? { step: delivery.step } : {}),
            }),
          );
        });
        const result = f.plugin.agents.wake(bot, wake, {
          current: () => valid,
        });
        let settled = false;
        void result?.then(() => {
          settled = true;
        });
        await waiting.promise;
        expect(settled).toBe(false);
        expect(transport.geese[0]?.turns).toEqual([]);
        if (change === "stale") valid = false;
        if (change === "stop") await session.interrupt();
        gate.resolve();
        await expect(result).resolves.toEqual(
          change === "delivered"
            ? { status: "delivered" }
            : {
                status: "dropped",
                reason: change === "stale" ? "stale" : "refused",
              },
        );
        expect(transport.geese[0]?.turns).toHaveLength(
          change === "delivered" ? 1 : 0,
        );
        transport.geese[0]?.turns[0]?.finish();
        await session.idle();
      } finally {
        gate.resolve();
        await acp.kill();
        await f.ctx.fiber.dispose();
      }
    },
  );

  it("returns refused when a harness ignores a wake without accepting it", async () => {
    const f = await setup({ supportsGuardedWake: true });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      expect(() => f.service.wake(bot, wake, { current: () => true })).toThrow(
        "Only a plugin",
      );
      await expect(
        f.plugin.agents.wake(sibling, wake, { current: () => true }),
      ).resolves.toEqual({ status: "dropped", reason: "unavailable" });
      f.run.mockImplementationOnce(({ ignored }) => ignored?.());
      await expect(
        f.plugin.agents.wake(bot, wake, { current: () => true }),
      ).resolves.toEqual({ status: "dropped", reason: "refused" });
    } finally {
      await f.ctx.fiber.dispose();
    }
  });
});

it("shows no typing for a mention its runtime ignores", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  run.mockImplementationOnce(async ({ ignored }) => ignored?.());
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
    channelId: channel,
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await settle();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(await published(native, 20002)).toEqual([]);
});

it("keeps a runtime's refusal reason for its owner's decline note", async () => {
  const { service, run, emit, activity } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  run.mockImplementationOnce(async ({ ignored }) => ignored?.("workflow"));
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
    channelId: channel,
  });
  await vi.waitFor(() =>
    expect(activity.reader.declined?.()).toEqual([
      expect.objectContaining({
        agent: bot,
        channelId: channel,
        refusal: "workflow",
      }),
    ]),
  );
});

it("wakes on a reply in a thread it started only by a mention or a watch", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  run.mockImplementationOnce(async ({ agent }) => {
    await agent.publish({ kind: 9, content: "hi", tags: [["h", channel]] });
  });
  emit({ events: [event("m", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  // The publish above returned event p1, which the relay sends back.
  const root = "p1".padEnd(64, "0");
  const reply = (id: string, patch: Partial<RelayEvent> = {}) =>
    event(id, {
      ...patch,
      tags: [["h", channel], ["e", root, "", "reply"], ...(patch.tags ?? [])],
    });
  emit({ events: [event("p1", { pubkey: bot, content: "hi" })] });
  emit({ events: [reply("quiet")] });
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
  emit({ events: [reply("watched", { content: "deploy", tags: [DEPLOY] })] });
  emit({ events: [reply("named", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  // Both queued before either ran; mentions go first.
  expect(run.mock.calls.slice(1).map(([{ trigger }]) => trigger.type)).toEqual([
    "mention",
    "watch",
  ]);
});

it.each([
  "ordinary",
  "checked",
  "withdrawn",
  "host-refused",
  "turn-ended",
  "caller-retires-host",
] as const)(
  "keeps %s tool publication guarded across channel startup",
  async (mode) => {
    const { service, run, emit, native, session, ctx } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true });
    const entered = runnerGate();
    const starting = runnerGate();
    const completed = runnerGate<
      { event: Awaited<ReturnType<BuzzClient["publish"]>> } | { error: unknown }
    >();
    let current = true;
    let hostLive = true;
    let released = false;
    const turn = new AbortController();
    const hostEnded = new Error("Community ended");
    vi.spyOn(session.channelWrites, "starting").mockImplementation((id) => {
      if (id !== channel) return undefined;
      entered.resolve();
      return starting.promise;
    });
    run.mockImplementationOnce(async ({ agent }) => {
      const client = appClient(agent, {
        read: vi.fn(),
        memories: async () => ({ entries: [], partial: false }),
        signal: turn.signal,
        check: () => {
          if (!hostLive) throw hostEnded;
        },
      });
      const message = { kind: 9, content: "hi", tags: [["h", channel]] };
      try {
        await callSessionTool(client, { channel }, "example_publish", {}, [
          {
            name: "example_publish",
            description: "Publish a pending message",
            inputSchema: { type: "object" },
            call: async (toolClient) => {
              if (mode === "ordinary") {
                completed.resolve({ event: await toolClient.publish(message) });
              } else {
                assert(
                  toolClient.publishChecked,
                  "Checked publication is unsupported",
                );
                completed.resolve({
                  event: await toolClient.publishChecked(message, () => {
                    if (mode === "caller-retires-host" && released)
                      hostLive = false;
                    return current;
                  }),
                });
              }
              return "published";
            },
          },
        ]);
      } catch (error) {
        completed.resolve({ error });
      }
    });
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
      channelId: channel,
    });
    try {
      await Promise.race([
        entered.promise,
        completed.promise.then((result) => {
          throw "error" in result
            ? result.error
            : new Error("Published before channel startup completed");
        }),
      ]);
      expect(await published(native, 9)).toEqual([]);
      if (mode === "withdrawn") current = false;
      if (mode === "host-refused") hostLive = false;
      if (mode === "turn-ended") turn.abort(hostEnded);
      released = true;
      starting.resolve();
      const result = await completed.promise;
      if (mode === "ordinary" || mode === "checked") {
        expect(result).toMatchObject({ event: { pubkey: bot, content: "hi" } });
        expect(await published(native, 9)).toEqual([
          expect.objectContaining({ pubkey: bot, content: "hi" }),
        ]);
      } else {
        expect(result).toEqual({
          error:
            mode === "withdrawn"
              ? expect.objectContaining({
                  message: "Publication is no longer current",
                })
              : hostEnded,
        });
        expect(await published(native, 9)).toEqual([]);
      }
    } finally {
      starting.resolve();
      await ctx.fiber.dispose();
    }
  },
);

it.each(["dm", "huddle"] as const)(
  "retains supported %s reply placement in local evidence",
  async (kind) => {
    const f = await setup();
    const destination = kind === "dm" ? dm : channel;
    const root = "e".repeat(64);
    if (kind === "huddle") {
      const list = f.session.channels.list();
      vi.spyOn(f.session.channels, "list").mockReturnValue({
        ...list,
        channels: list.channels.map((row) =>
          row.id === channel
            ? {
                ...row,
                huddle: true,
                description: huddleDescription(crypto.randomUUID()),
              }
            : row,
        ),
      });
    }
    await f.service.create({ type: "example/echo", name: "Echo" });
    f.run.mockImplementationOnce(async ({ agent, acknowledged }) => {
      acknowledged?.();
      await agent.publish({
        kind: 9,
        content: "Reply",
        tags: [
          ["h", destination],
          ...(kind === "dm" ? [["e", root, "", "reply"]] : []),
        ],
      });
    });
    f.emit({
      events: [
        event("f".repeat(64), {
          pubkey: viewer,
          content: "Request",
          tags: [
            ["h", destination],
            ["e", root, "", "reply"],
            ["p", bot],
          ],
        }),
      ],
      channelId: destination,
    });
    try {
      await vi.waitFor(() =>
        expect(f.activity.reader.work()[0]?.evidence?.lifecycle.phase).toBe(
          "handoff",
        ),
      );
      expect(f.activity.reader.work()[0]?.sourceRootId).toBe(
        kind === "dm" ? null : root,
      );
      expect(
        f.activity.reader.work()[0]?.evidence?.messages.map(({ text }) => text),
      ).toEqual(["Request", "Reply"]);
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

it("captures runner handoff with a pending publication and a background watch", async () => {
  const f = await setup();
  const sourceRootId = "a".repeat(64);
  await f.service.create({ type: "example/echo", name: "Echo" });
  const publication = runnerGate<RelayEvent>();
  const turn = runnerGate();
  const original = f.native.publish.getMockImplementation();
  if (!original) throw new Error("Missing native publisher");
  f.native.publish.mockImplementation((member, template) =>
    template.kind === 9 && template.content === "Choose the next scope"
      ? publication.promise
      : original(member, template),
  );
  let reply: Promise<RelayEvent> | undefined;
  f.run.mockImplementationOnce(
    async ({ agent, acknowledged, workingUntil }) => {
      acknowledged?.();
      await agent.publish({
        kind: 9,
        content: "Other thread content",
        tags: [
          ["h", channel],
          ["e", "d".repeat(64), "", "reply"],
        ],
      });
      reply = agent.publish({
        kind: 9,
        content: "Choose the next scope",
        tags: [
          ["h", channel],
          ["e", sourceRootId, "", "reply"],
        ],
      });
      workingUntil(turn.promise);
    },
  );
  f.emit({
    events: [
      event(sourceRootId, {
        pubkey: viewer,
        content: "Test the change",
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  try {
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.publishing).toBe(1),
    );
    const wake = f.activity.reader.work()[0]?.evidence;
    expect(wake).toMatchObject({
      lifecycle: { phase: "wake" },
      messages: [{ author: viewer, text: "Test the change" }],
    });
    turn.resolve();
    await vi.waitFor(() =>
      expect(f.activity.reader.work()[0]?.evidence?.lifecycle.phase).toBe(
        "handoff",
      ),
    );
    const handoff = f.activity.reader.work()[0]?.evidence;
    expect(f.activity.reader.work()[0]?.publishing).toBe(1);
    expect(handoff?.messages.map(({ text }) => text)).toEqual([
      "Test the change",
      "Choose the next scope",
    ]);
    expect(handoff?.messages[1]?.delivery).toBe("pending");
    expect(f.service.find(bot)?.attention["watch/channel"]).toBeDefined();
    publication.resolve(
      event("local-reply", {
        pubkey: bot,
        content: "Choose the next scope",
        tags: [["h", channel]],
      }),
    );
    await reply;
    const confirmed = f.activity.reader.work()[0];
    expect(confirmed?.state).toBe("done");
    expect(confirmed?.publishing).toBeUndefined();
    expect(confirmed?.evidence).toMatchObject({
      lifecycle: { id: handoff?.lifecycle.id, phase: "handoff" },
      messages: [
        handoff?.messages[0],
        { ...handoff?.messages[1], delivery: "published" },
      ],
      omitted: handoff?.omitted,
    });
    expect(confirmed?.evidence?.lifecycle.revision).toBeGreaterThan(
      handoff?.lifecycle.revision ?? 0,
    );
  } finally {
    turn.resolve();
    publication.resolve(event("local-reply"));
    await reply;
    await f.ctx.fiber.dispose();
  }
});

it("confirms first-turn Solo metadata before its reply publish is acknowledged", async () => {
  const { service, run, emit, session, activity, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let land = () => {};
  const starting = new Promise<void>((resolve) => {
    land = resolve;
  });
  let acknowledge = (_event: RelayEvent) => {};
  const published = new Promise<RelayEvent>((resolve) => {
    acknowledge = resolve;
  });
  native.publish.mockImplementationOnce(() => published);
  vi.spyOn(session.channelWrites, "starting").mockImplementation((id) =>
    id === channel ? starting : undefined,
  );
  const list = session.channels.list();
  vi.spyOn(session.channels, "list").mockImplementation(() => ({
    ...list,
    channels: list.channels.map((row) =>
      row.id === channel
        ? {
            ...row,
            name: "First Solo",
            channelType: "solo",
            pending: true,
          }
        : row,
    ),
  }));
  run.mockImplementationOnce(async ({ agent }) => {
    await agent.publish({ kind: 9, content: "hi", tags: [["h", channel]] });
  });
  emit({
    events: [
      event("first-solo", {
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
  expect(activity.reader.work()[0]).not.toHaveProperty("soloChat");

  const states: string[] = [];
  const stop = activity.reader.subscribeWork(() => {
    const work = activity.reader.work()[0];
    states.push(`${work?.state}:${work?.soloChat === true}`);
  });
  land();
  await vi.waitFor(() =>
    expect(activity.reader.work()[0]).toMatchObject({
      state: "working",
      soloChat: true,
      conversationName: "First Solo",
      publishing: 1,
    }),
  );
  acknowledge(
    event("first-reply", {
      pubkey: bot,
      content: "hi",
      tags: [["h", channel]],
    }),
  );
  await vi.waitFor(() =>
    expect(activity.reader.work()[0]).toMatchObject({
      state: "done",
      replyMessages: [
        {
          id: "first-reply".padEnd(64, "0"),
          acknowledgedAt: expect.any(Number),
        },
      ],
    }),
  );
  stop();
  expect(states).toContain("working:true");
  expect(activity.reader.work()[0]).not.toHaveProperty("publishing");
});

it("releases own-channel reply correlation when publication fails", async () => {
  const { service, run, emit, activity, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let fail = (_error: Error) => {};
  native.publish.mockImplementationOnce(
    () =>
      new Promise<RelayEvent>((_resolve, reject) => {
        fail = reject;
      }),
  );
  run.mockImplementationOnce(async ({ agent }) => {
    await expect(
      agent.publish({ kind: 9, content: "hi", tags: [["h", channel]] }),
    ).rejects.toThrow("offline");
  });
  emit({
    events: [
      event("failed-reply", {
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
    expect(activity.reader.work()[0]).toMatchObject({ publishing: 1 }),
  );
  fail(new Error("offline"));
  await vi.waitFor(() =>
    expect(activity.reader.work()[0]).toMatchObject({ state: "done" }),
  );
  expect(activity.reader.work()[0]).not.toHaveProperty("publishing");
  expect(activity.reader.work()[0]).not.toHaveProperty("replyMessages");
});

it("retains reply correlation when publication has an uncertain outcome", async () => {
  const { service, run, emit, activity, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const id = "d".repeat(64);
  native.publish.mockRejectedValueOnce(
    new Error(
      `Agent event ${id} unconfirmed; it may or may not have been accepted`,
    ),
  );
  run.mockImplementationOnce(async ({ agent }) => {
    await expect(
      agent.publish({ kind: 9, content: "hi", tags: [["h", channel]] }),
    ).rejects.toThrow("may or may not have been accepted");
  });
  emit({
    events: [
      event("uncertain-request", {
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
    expect(activity.reader.work()[0]).toMatchObject({
      state: "done",
      replyMessages: [{ id, acknowledgedAt: expect.any(Number) }],
    }),
  );
  expect(activity.reader.work()[0]).not.toHaveProperty("publishing");
});

it("does not make ordinary work Solo when it publishes into a Solo chat", async () => {
  const { service, run, emit, session, activity } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const solo = "solo-destination";
  const list = session.channels.list();
  vi.spyOn(session.channels, "list").mockReturnValue({
    ...list,
    channels: [
      ...list.channels,
      {
        ...list.channels[0],
        id: solo,
        name: "Another Solo chat",
        channelType: "solo",
      },
    ],
  });
  run.mockImplementationOnce(async ({ agent }) => {
    await agent.publish({
      kind: 9,
      content: "cross-post",
      tags: [["h", solo]],
    });
  });
  emit({
    events: [
      event("ordinary-request", {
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
    expect(activity.reader.work()[0]).toMatchObject({ state: "done" }),
  );
  expect(activity.reader.work()[0]).not.toHaveProperty("soloChat");
  expect(activity.reader.work()[0]).not.toHaveProperty("conversationName");
  expect(activity.reader.work()[0]).not.toHaveProperty("replyMessages");
});

it("does not confirm first-turn Solo metadata when chat start fails", async () => {
  const { service, run, emit, session, activity } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let fail = () => {};
  const starting = new Promise<void>((_resolve, reject) => {
    fail = () => reject(new Error("Chat creation failed"));
  });
  starting.catch(() => {});
  vi.spyOn(session.channelWrites, "starting").mockImplementation((id) =>
    id === channel ? starting : undefined,
  );
  const list = session.channels.list();
  vi.spyOn(session.channels, "list").mockImplementation(() => ({
    ...list,
    channels: list.channels.map((row) =>
      row.id === channel
        ? {
            ...row,
            name: "Failed Solo",
            channelType: "solo",
            pending: true,
          }
        : row,
    ),
  }));
  run.mockImplementationOnce(async () => {
    await starting.catch(() => {});
  });
  emit({
    events: [
      event("failed-first-solo", {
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
  fail();
  await vi.waitFor(() =>
    expect(activity.reader.work()[0]).toMatchObject({ state: "done" }),
  );
  expect(activity.reader.work()[0]).not.toHaveProperty("soloChat");
});
