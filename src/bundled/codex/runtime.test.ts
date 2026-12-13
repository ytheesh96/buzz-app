import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import { createSessionAdmissions } from "../../features/agents/session-admission";
import { memoryStorage } from "../../features/agents/test-fakes";
import type { Agent, Delivery } from "../../features/agents/service";
import { eventDto } from "../../features/relay/events";
import { keypair, signed } from "../../features/relay/testing";
import { codexRun } from "./run";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  second,
  servers,
  protectedPreview,
} from "./runtime.test-helpers";
import { env } from "./runtime.test-mocks";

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

it("keeps resumed Codex idle until a marked reply can route in the runner's community", async () => {
  const f = fixture();
  const signer = keypair();
  const communityOrigin = "https://background.example.org";
  const event = eventDto(
    signed(signer, {
      kind: 9,
      content: "Continue the invocation",
      tags: [
        ["h", "channel"],
        ["e", root, "", "reply"],
        ["p", pubkey],
        ["buzz:invocation-intent", "1", pubkey],
      ],
    }),
  );
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const admissions = createSessionAdmissions(ctx, memoryStorage());
  let reachableOrigin = "https://selected.example.org";
  const startedRouting = deferred<void>();
  const confirmedBinding = deferred<{ root: string; parent: string }>();
  const route = vi.fn(() => {
    startedRouting.resolve();
    return confirmedBinding.promise;
  });
  const routeResult = { root, parent: "d".repeat(64) };
  const base = f.delivery(event.content);
  const delivery: Delivery = {
    ...base,
    agent: { ...base.agent, owner: signer.pubkey },
    trigger: { type: "mention", event, resumed: true },
    routeConversation: (placement) =>
      admissions.route(
        {
          ...placement,
          agent: pubkey,
          owner: signer.pubkey,
          harness: "example/codex",
          communityOrigin,
          invocationId: event.id,
          event,
          resumed: true,
          signal: base.signal,
        },
        true, // Native placement recorded before the signed intent was recognized.
      ),
  };
  try {
    await ctx
      .extend({ pluginOwner: { id: "example", revision: "one" } })
      .plugin((plugin) => {
        admissions.register(plugin, {
          id: "tasks",
          ready: async () => {},
          matches: (input) => input.communityOrigin === reachableOrigin,
          invocationIntent: () => true,
          route,
          prepare: async () => undefined,
        });
      })
      .await();
    await expect(f.runtime.run(delivery)).rejects.toThrow(
      "invocation router is unavailable",
    );
    expect(f.starts()).toHaveLength(0);

    reachableOrigin = communityOrigin;
    const retry = f.runtime.run(delivery);
    const admitted = expect(retry).resolves.toBeUndefined();
    try {
      await Promise.race([
        startedRouting.promise,
        retry.then(() => {
          throw new Error("The retry skipped invocation routing");
        }),
      ]);
      expect(f.starts()).toHaveLength(0);
    } finally {
      confirmedBinding.resolve(routeResult);
    }
    await admitted;
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.runtime.sessions(pubkey)).toMatchObject([
      { key: JSON.stringify(["channel", routeResult.parent]) },
    ]);
    await f.complete();
  } finally {
    await ctx.fiber.dispose();
  }
});

it("keeps invocation context with its provider turn across a failed start and retry", async () => {
  const f = fixture();
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const storage = memoryStorage();
  const admissions = createSessionAdmissions(ctx, storage);
  const anchor = "d".repeat(64);
  const calls = new Map<string, number>();
  const delivery = (text: string) => {
    const base = f.delivery(text);
    const { trigger } = base;
    if (trigger.type !== "mention") throw new Error("Expected mention");
    return {
      ...base,
      config: { ...(base.config as object), scope: "channel" },
      routeConversation: (
        placement: Parameters<NonNullable<Delivery["routeConversation"]>>[0],
      ) =>
        admissions.route({
          ...placement,
          agent: pubkey,
          owner: base.agent.owner,
          harness: "example/codex",
          communityOrigin: "https://relay.example.org",
          invocationId: trigger.event.id,
          event: trigger.event,
          resumed: false,
          signal: base.signal,
        }),
    };
  };
  try {
    await ctx
      .extend({ pluginOwner: { id: "example", revision: "one" } })
      .plugin((plugin) => {
        admissions.register(plugin, {
          id: "tasks",
          ready: async () => {},
          matches: () => true,
          route: async ({ event, invocationId, savedRoute }) => {
            if (event?.content !== "TASK_REQUEST") return;
            const count = (calls.get(invocationId) ?? 0) + 1;
            calls.set(invocationId, count);
            if (count > 1) expect(savedRoute).toEqual({ root, parent: anchor });
            return {
              root,
              parent: anchor,
              turnContext: `TASK_ONLY_CONTEXT_${count}`,
            };
          },
          prepare: async () => undefined,
        });
      })
      .await();

    const task = delivery("TASK_REQUEST");
    f.failing.add("thread/start");
    await f.runtime.run(task);
    await vi.waitFor(() =>
      expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
        content: expect.stringContaining("thread/start failed"),
      }),
    );
    expect(f.starts()).toHaveLength(0);
    const savedPlacement = Array.from(
      { length: storage.length },
      (_, index) => {
        const key = storage.key(index);
        return key && storage.getItem(key);
      },
    ).filter(Boolean);
    expect(savedPlacement).toContain(JSON.stringify({ root, parent: anchor }));
    expect(savedPlacement.join("")).not.toContain("TASK_ONLY_CONTEXT");
    f.failing.delete("thread/start");

    const ordinary = delivery("ORDINARY_REQUEST");
    await f.runtime.run({
      ...ordinary,
      sessionContext: "ORDINARY_ONLY_CONTEXT",
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.runtime.run(task);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));

    const ordinaryPrompt = JSON.stringify(f.starts()[0]?.params);
    const taskPrompt = JSON.stringify(f.starts()[1]?.params);
    expect(ordinaryPrompt).toContain("ORDINARY_ONLY_CONTEXT");
    expect(ordinaryPrompt).not.toContain("TASK_ONLY_CONTEXT");
    expect(taskPrompt).toContain("TASK_ONLY_CONTEXT_2");
    expect(taskPrompt).not.toContain("TASK_ONLY_CONTEXT_1");
    expect(taskPrompt).not.toContain("ORDINARY_ONLY_CONTEXT");
    const [ordinaryStart, taskStart] = f.starts();
    expect((taskStart?.params as { threadId: string })?.threadId).not.toBe(
      (ordinaryStart?.params as { threadId: string })?.threadId,
    );
    await f.complete(0);
    await f.complete(1);
  } finally {
    await ctx.fiber.dispose();
  }
});

it("hands over promptly and runs conversations independently on one server", async () => {
  const f = fixture();
  await f.runtime.run({
    ...f.delivery("@Codex first"),
    team: "<team>\nCrew\n</team>",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(f.publish).not.toHaveBeenCalled();
  await f.runtime.run(f.delivery("@Codex independent", "e".repeat(64)));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.spawn).toHaveBeenCalledTimes(1);
  // The shared server runs agents, so it asks for their variables.
  expect(f.spawn.mock.calls[0]?.[1]?.secrets).toEqual(["agent-env"]);
  f.complete(0, "FIRST");
  f.complete(1, "OTHER");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  const started = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as Record<string, unknown>;
  expect(started).toMatchObject({
    model: "test-model",
    sandbox: "danger-full-access",
    approvalPolicy: "never",
  });
  expect(started.baseInstructions).toBeUndefined();
  expect(started.developerInstructions).toContain("coding agent in Buzz");
  expect(started.developerInstructions).toContain(
    "Never publish a bare acknowledgement.",
  );
  expect(started.developerInstructions).toContain("## Audience");
  expect(started.developerInstructions).toContain("## Product help");
  // The agent's session scope picks its Session Model.
  expect(started.developerInstructions).toContain(
    "## Session Model\n\nYou are one session of your agent identity",
  );
  expect(f.starts()[0]?.params).toMatchObject({
    additionalContext: {
      "buzz.instructions": {
        kind: "application",
        value: expect.stringContaining("TEST_INSTRUCTIONS"),
      },
    },
  });
  expect(f.starts()[0]?.params).toMatchObject({
    additionalContext: {
      "buzz.instructions": {
        value: expect.stringContaining(
          "</agent-instructions>\n\nCurrent team sections replace all prior team sections. None means you are on no team.\n<team>\nCrew\n</team>",
        ),
      },
    },
  });
  expect(f.starts()[1]?.params).toMatchObject({
    additionalContext: {
      "buzz.instructions": {
        value: expect.not.stringContaining("<team>"),
      },
    },
  });
  // The thread already carries the static prompt; turns carry only what changes.
  expect(f.starts()[1]?.params).toMatchObject({
    additionalContext: {
      "buzz.instructions": {
        value: expect.not.stringContaining(
          "Your `core` memory is auto-injected into your context every turn",
        ),
      },
    },
  });
  expect((started.config as Record<string, unknown>).mcp_servers).toEqual({
    // The owner's own servers stay off until turned on for the agent.
    "company.tools": { enabled: false, command: "secret-tool" },
  });
  expect(started.config).toMatchObject({
    web_search: "disabled",
    mcp_servers: { "company.tools": { enabled: false } },
    "features.apps": false,
    "features.plugins": false,
  });
  expect(f.spawn.mock.calls[0]?.[1]).not.toHaveProperty("agent");
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    kind: 9,
    content: "FIRST",
    tags: expect.arrayContaining([["e", root, "", "reply"]]),
  });
});
it.each([
  [undefined, undefined],
  ["200000", 200000],
  ["12345", undefined],
])(
  "starts a thread compacting at the agent's threshold %s",
  async (compactAt, limit) => {
    const f = fixture();
    const delivery = f.delivery("@Codex hello");
    await f.runtime.run({
      ...delivery,
      config: { ...(delivery.config as object), compactAt },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const start = f.sent.find((wire) => wire.method === "thread/start") as {
      params: { config: Record<string, unknown> };
    };
    expect(start.params.config.model_auto_compact_token_limit).toBe(limit);
  },
);
it("leaves Codex's Apps and plugins to its configuration only for an agent that allows them", async () => {
  const f = fixture();
  const delivery = f.delivery("@Codex check my mail");
  await f.runtime.run({
    ...delivery,
    config: { ...(delivery.config as object), apps: true },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const started = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as { config: Record<string, unknown> };
  const { config } = started;
  expect(config).not.toHaveProperty("features.apps");
  expect(config).not.toHaveProperty("features.plugins");
  // Web search stays off, and so do the owner's own servers.
  expect(config).toMatchObject({
    web_search: "disabled",
    mcp_servers: { "company.tools": { enabled: false } },
  });
  f.complete(0, "DONE");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
});
it("keeps Codex's Apps and plugins off for a protected agent that allows them", async () => {
  const f = protectedPreview();
  try {
    await f.runtime.run({
      ...f.delivery("@Codex check my mail"),
      agent: f.handle as unknown as Delivery["agent"],
      config: { ...(f.agent.config as object), apps: true },
    });
    await vi.waitFor(() => expect(f.worker.starts()).toHaveLength(1));
    expect(
      f.worker.sent.find((wire) => wire.method === "thread/start")?.params,
    ).toMatchObject({
      config: { "features.apps": false, "features.plugins": false },
    });
    await f.worker.complete(0, "");
  } finally {
    f.runtime.dispose();
  }
});
const contents = (publish: { mock: { calls: unknown[][] } }) =>
  publish.mock.calls.map(([event]) => (event as { content: string }).content);
it("serves every agent from one server and routes each tool call to its own agent", async () => {
  const f = fixture();
  const b = second(f);
  await f.runtime.run(f.delivery("@Codex first"));
  await f.runtime.run(b.delivery("@Other second"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(servers(f)).toHaveLength(1);
  expect(f.starts()[1]?.params).toMatchObject({
    additionalContext: {
      "buzz.instructions": { value: expect.stringContaining("Other") },
    },
  });
  await f.complete(1, "FROM OTHER");
  await f.complete(0, "FROM CODEX");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(b.agent.publish).toHaveBeenCalledTimes(1));
  expect(contents(f.publish)).toEqual(["FROM CODEX"]);
  expect(contents(b.agent.publish as never)).toEqual(["FROM OTHER"]);
  expect(f.runtime.sessions("9".repeat(64))[0]?.status).toBe("Idle");
});
it("keeps other turns alive when unsubscribe times out and confirms release before resuming", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const b = second(f);
  const firstCleanup = deferred<void>();
  const nextCleanup = deferred<void>();
  const unsubscribes = () =>
    f.sent.filter((wire) => wire.method === "thread/unsubscribe");
  try {
    await f.runtime.run(f.delivery("first"));
    await f.runtime.run(b.delivery("other work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    f.held.set("thread/unsubscribe", firstCleanup.promise);
    await f.complete(0, "");
    await vi.waitFor(() => expect(unsubscribes()).toHaveLength(1));

    f.held.set("thread/unsubscribe", nextCleanup.promise);
    await f.runtime.run(f.delivery("queued follow-up"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.process.end).not.toHaveBeenCalled();
    expect(f.runtime.sessions(pubkey)[0]).toMatchObject({
      status: "Needs attention",
      detail: "Codex thread/unsubscribe timed out",
    });
    expect(f.sent.some((wire) => wire.method === "account/read")).toBe(true);
    expect(b.agent.publish).not.toHaveBeenCalled();

    // Codex may have processed the first request even if Buzz got no answer.
    // The follow-up must wait for a confirmed release before resuming.
    await vi.waitFor(() => expect(unsubscribes()).toHaveLength(2));
    firstCleanup.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent.some((wire) => wire.method === "thread/resume")).toBe(false);

    f.held.delete("thread/unsubscribe");
    nextCleanup.resolve();
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(servers(f)).toHaveLength(1);
    expect(
      f.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject(unsubscribes()[0]?.params as object);

    await f.complete(1, "OTHER FINISHED");
    await f.complete(2, "FOLLOW-UP FINISHED");
    expect(contents(b.agent.publish as never)).toEqual(["OTHER FINISHED"]);
    expect(contents(f.publish)).toEqual(["FOLLOW-UP FINISHED"]);
  } finally {
    firstCleanup.resolve();
    nextCleanup.resolve();
    f.runtime.dispose();
    vi.useRealTimers();
  }
});
it("replaces a silent app-server before resuming a queued follow-up", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const b = second(f);
  const replacement = fixture();
  const silent = deferred<void>();
  try {
    await f.runtime.run(f.delivery("first"));
    await f.runtime.run(b.delivery("other work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    for (const method of ["thread/unsubscribe", "account/read", "config/read"])
      f.held.set(method, silent.promise);
    await f.complete(0, "FIRST FINISHED");
    const unsubscribes = () =>
      f.sent.filter((wire) => wire.method === "thread/unsubscribe");
    await vi.waitFor(() => expect(unsubscribes()).toHaveLength(1));
    await f.runtime.run(f.delivery("queued follow-up"));

    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.sent.some((wire) => wire.method === "account/read")).toBe(true);
    expect(f.process.end).not.toHaveBeenCalled();
    expect(b.agent.publish).not.toHaveBeenCalled();

    f.spawn.mockImplementationOnce(replacement.spawn);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.process.end).toHaveBeenCalledTimes(1);
    expect(contents(b.agent.publish as never)).toEqual([
      "Codex could not finish: Buzz closed the Codex connection after app-server responsiveness check failed.",
    ]);
    await vi.waitFor(() => expect(replacement.starts()).toHaveLength(1));
    expect(servers(f)).toHaveLength(2);
    expect(
      replacement.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject(unsubscribes()[0]?.params as object);
    await replacement.complete(0, "FOLLOW-UP FINISHED");
    expect(contents(f.publish)).toEqual([
      "FIRST FINISHED",
      "FOLLOW-UP FINISHED",
    ]);
  } finally {
    silent.resolve();
    f.runtime.dispose();
    vi.useRealTimers();
  }
});
it.each([
  "unknown",
  "refused",
  "completed before the start reply",
  "completed during unsubscribe",
])(
  "handles unsubscribe failure when the turn state is %s",
  async (turnState) => {
    vi.useFakeTimers();
    const f = fixture();
    const b = second(f);
    const startReply = deferred<void>();
    const unsubscribeReply = deferred<void>();
    const refused = turnState === "refused";
    try {
      await f.runtime.run(b.delivery("other work"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      if (refused) f.failing.add("turn/start");
      else f.held.set("turn/start", startReply.promise);
      f.failing.add("thread/unsubscribe");
      if (turnState === "completed during unsubscribe")
        f.held.set("thread/unsubscribe", unsubscribeReply.promise);

      await f.runtime.run(f.delivery("work"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      if (turnState === "completed before the start reply")
        await f.complete(1, "");
      if (!refused) await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() =>
        expect(f.sent).toContainEqual(
          expect.objectContaining({ method: "thread/unsubscribe" }),
        ),
      );
      expect(contents(f.publish)).toEqual([
        refused
          ? "Codex could not finish: turn/start failed."
          : "Codex could not finish: Codex turn/start timed out.",
      ]);
      if (turnState === "completed during unsubscribe") {
        await f.complete(1, "");
        f.held.delete("thread/unsubscribe");
        unsubscribeReply.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      if (turnState !== "unknown") {
        expect(f.process.end).not.toHaveBeenCalled();
        f.failing.delete("thread/unsubscribe");
        await f.complete(0, "OTHER FINISHED");
        expect(contents(b.agent.publish as never)).toEqual(["OTHER FINISHED"]);
      } else {
        expect(f.process.end).toHaveBeenCalledTimes(1);
        expect(contents(b.agent.publish as never)).toEqual([
          "Codex could not finish: Buzz closed the Codex connection after thread unsubscribe failed.",
        ]);
      }
    } finally {
      startReply.resolve();
      unsubscribeReply.resolve();
      f.runtime.dispose();
      vi.useRealTimers();
    }
  },
);
it("keeps an agent's two communities' threads apart, each under its membership's key", async () => {
  const f = fixture();
  const elsewhere = `${pubkey}@other.example`;
  const base = f.delivery("unused").agent;
  const agent = { ...base, key: elsewhere } as unknown as Delivery["agent"];
  f.runtime.sync([
    { key: pubkey, pubkey } as Agent,
    { key: elsewhere, pubkey } as Agent,
  ]);
  await f.runtime.run(f.delivery("@Codex here"));
  await f.runtime.run({ ...f.delivery("@Codex there"), agent });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  await f.complete(1, "THERE");
  await f.complete(0, "HERE");
  await vi.waitFor(() => expect(f.runtime.sessions(elsewhere)).toHaveLength(1));
  const saved = (key: string) =>
    f.storage.get(`buzz.codex.sessions.v22:${scope}:${key}`);
  expect(saved(pubkey)).toBeTruthy();
  expect(saved(elsewhere)).toBeTruthy();
  expect(f.runtime.conversations(pubkey)).toHaveLength(1);
  expect(f.runtime.conversations(elsewhere)).toHaveLength(1);
  expect(f.runtime.conversations(pubkey)[0]?.threadId).not.toBe(
    f.runtime.conversations(elsewhere)[0]?.threadId,
  );
  // Leaving one community stops only that membership.
  f.runtime.sync([{ key: pubkey, pubkey } as Agent]);
  expect(f.runtime.sessions(elsewhere)).toEqual([]);
  expect(f.runtime.sessions(pubkey)).toHaveLength(1);
});
it("warms the server before a mention, which then reuses it", async () => {
  const f = fixture();
  f.runtime.warm();
  f.runtime.warm();
  expect(servers(f)).toHaveLength(1);
  await f.runtime.run(f.delivery("@Codex first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(servers(f)).toHaveLength(1);
});
it("stops a removed agent's turn without ending the server the others share", async () => {
  const f = fixture();
  const b = second(f);
  await f.runtime.run(f.delivery("work"));
  await f.runtime.run(b.delivery("other work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const removed = (f.starts()[1]?.params as { threadId: string } | undefined)
    ?.threadId;
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  f.runtime.sync([{ key: pubkey, pubkey } as Agent]);
  const driver = codexRun(f.runtime);
  if (!driver.retire) throw new Error("Codex cannot retire its agents");
  let retired = false;
  const retirement = driver.retire(b.agent.key).then(() => {
    retired = true;
  });
  await vi.waitFor(() =>
    expect(
      f.sent.some(
        (wire) =>
          wire.method === "thread/unsubscribe" &&
          (wire.params as { threadId: string }).threadId === removed,
      ),
    ).toBe(true),
  );
  try {
    expect(retired).toBe(false);
  } finally {
    cleanup.resolve();
  }
  await retirement;
  for (const method of ["turn/interrupt", "thread/backgroundTerminals/clean"])
    expect(f.sent.find((wire) => wire.method === method)?.params).toMatchObject(
      { threadId: removed },
    );
  expect(f.process.end).not.toHaveBeenCalled();
  expect(f.runtime.sessions("9".repeat(64))).toHaveLength(0);
  await f.complete(0, "STILL HERE");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(contents(f.publish)).toEqual(["STILL HERE"]);
  expect(b.agent.publish).not.toHaveBeenCalled();
  f.runtime.sync([]);
  await f.exits.promise;
  expect(f.process.end).toHaveBeenCalled();
});
it("ends a stopped agent's leftover shells and lets it start again only after letting go", async () => {
  const f = fixture();
  const b = second(f);
  await f.runtime.run(f.delivery("work"));
  await f.runtime.run(b.delivery("start a dev server"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const thread = (f.starts()[1]?.params as { threadId: string } | undefined)
    ?.threadId;
  await f.complete(1, "SERVER RUNNING");
  await vi.waitFor(() => expect(b.agent.publish).toHaveBeenCalledTimes(1));
  await f.runtime.run(b.delivery("busy again"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  const index = (method: string) =>
    f.sent
      .map(
        (wire) =>
          wire.method === method &&
          (wire.params as { threadId: string }).threadId === thread,
      )
      .lastIndexOf(true);
  const before = index("thread/unsubscribe");
  f.runtime.sync([{ key: pubkey, pubkey } as Agent]);
  f.runtime.sync([
    { key: pubkey, pubkey } as Agent,
    { key: "9".repeat(64), pubkey: "9".repeat(64) } as Agent,
  ]);
  await f.runtime.run(b.delivery("back"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(4));
  expect(index("thread/unsubscribe")).toBeGreaterThan(before);
  expect(index("thread/backgroundTerminals/clean")).toBeGreaterThan(
    index("thread/unsubscribe"),
  );
  expect(index("thread/resume")).toBeGreaterThan(
    index("thread/backgroundTerminals/clean"),
  );
  expect(f.process.end).not.toHaveBeenCalled();
  await f.complete(3, "BACK");
  await f.complete(0, "STILL HERE");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(b.agent.publish).toHaveBeenCalledTimes(2));
  expect(contents(b.agent.publish as never)).toEqual([
    "SERVER RUNNING",
    "BACK",
  ]);
});
it("rejects failed terminal cleanup and retries the same agent without ending the shared server", async () => {
  const f = fixture([{ processId: "dev-server" }]);
  const b = second(f);
  await f.runtime.run(f.delivery("work"));
  await f.runtime.run(b.delivery("start a dev server"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const thread = (f.starts()[1]?.params as { threadId: string } | undefined)
    ?.threadId;
  await f.complete(1, "SERVER RUNNING");
  await vi.waitFor(() =>
    expect(
      f.runtime.sessionState(
        { ...b.agent, config: f.delivery("unused").config } as unknown as Agent,
        { channelId: "channel", root: "7".repeat(64) },
      ),
    ).toBe("idle"),
  );
  const gate = deferred<void>();
  f.held.set("thread/backgroundTerminals/clean", gate.promise);
  f.failing.add("thread/backgroundTerminals/clean");
  const driver = codexRun(f.runtime);
  if (!driver.retire) throw new Error("Codex cannot retire its agents");
  const retirement = driver.retire(b.agent.key);
  const rejected = expect(retirement).rejects.toThrow(
    "thread/backgroundTerminals/clean failed",
  );
  try {
    await vi.waitFor(() =>
      expect(
        f.sent.filter(
          (wire) => wire.method === "thread/backgroundTerminals/clean",
        ),
      ).toHaveLength(1),
    );
    expect(f.process.end).not.toHaveBeenCalled();
    await f.complete(0, "STILL HERE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  } finally {
    gate.resolve();
  }
  await rejected;
  f.failing.delete("thread/backgroundTerminals/clean");
  f.held.delete("thread/backgroundTerminals/clean");
  await driver.retire(b.agent.key);
  expect(
    f.sent
      .filter((wire) => wire.method === "thread/backgroundTerminals/clean")
      .map((wire) => wire.params),
  ).toEqual([{ threadId: thread }, { threadId: thread }]);
  expect(f.process.end).not.toHaveBeenCalled();
  await f.runtime.run(b.delivery("back"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(
    f.sent.find((wire) => wire.method === "thread/resume")?.params,
  ).toMatchObject({ threadId: thread });
  await f.complete(2, "BACK");
  await vi.waitFor(() => expect(b.agent.publish).toHaveBeenCalledTimes(2));
  expect(contents(f.publish)).toEqual(["STILL HERE"]);
  expect(contents(b.agent.publish as never)).toEqual([
    "SERVER RUNNING",
    "BACK",
  ]);
});
it("retires an agent whose idle thread Codex closed and resumes that thread on its return", async () => {
  const f = fixture();
  const b = second(f);
  await f.runtime.run(f.delivery("work"));
  await f.runtime.run(b.delivery("answer"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const thread = (f.starts()[1]?.params as { threadId: string } | undefined)
    ?.threadId;
  await f.complete(1, "ANSWERED");
  await vi.waitFor(() =>
    expect(
      f.runtime.sessionState(
        { ...b.agent, config: f.delivery("unused").config } as unknown as Agent,
        { channelId: "channel", root: "7".repeat(64) },
      ),
    ).toBe("idle"),
  );
  // As Codex answers for a thread it unloaded after its last turn.
  f.failures.set(
    "thread/backgroundTerminals/clean",
    `thread not found: ${thread}`,
  );
  const driver = codexRun(f.runtime);
  if (!driver.retire) throw new Error("Codex cannot retire its agents");
  await driver.retire(b.agent.key);
  f.failures.delete("thread/backgroundTerminals/clean");
  await f.runtime.run(b.delivery("back"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(
    f.sent.find((wire) => wire.method === "thread/resume")?.params,
  ).toMatchObject({ threadId: thread });
  await f.complete(2, "BACK");
  await vi.waitFor(() => expect(b.agent.publish).toHaveBeenCalledTimes(2));
  expect(contents(b.agent.publish as never)).toEqual(["ANSWERED", "BACK"]);
  expect(f.process.end).not.toHaveBeenCalled();
});
it("does not clean or log a cleanup error after the last agent closes the server", async () => {
  const f = fixture([{ processId: "dev-server" }]);
  await f.runtime.run(f.delivery("start a dev server"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "SERVER RUNNING");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    f.runtime.sync([]);
    await vi.runAllTimersAsync();
    expect(f.process.end).toHaveBeenCalledTimes(1);
    expect(
      f.sent.some((wire) => wire.method === "thread/backgroundTerminals/clean"),
    ).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(f.runtime.sessions(pubkey)).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    error.mockRestore();
  }
});
it("starts an agent with its own list on its own server, and the rest on the shared one", async () => {
  const f = fixture();
  const b = second(f);
  env.own.add("9".repeat(64));
  try {
    await f.runtime.run(f.delivery("@Codex first"));
    await f.runtime.run(b.delivery("@Other second"));
    await vi.waitFor(() => expect(servers(f)).toHaveLength(2));
    expect(servers(f).map(([, options]) => options?.envAgent)).toEqual([
      undefined,
      "9".repeat(64),
    ]);
    expect(
      servers(f).every(([, options]) =>
        options?.secrets?.includes("agent-env"),
      ),
    ).toBe(true);
  } finally {
    env.own.clear();
    f.runtime.dispose();
  }
});
it("moves a restarted agent to its own server on its first list, and back on its last", async () => {
  const f = fixture();
  const b = second(f);
  const other = "9".repeat(64);
  const driver = codexRun(f.runtime);
  if (!driver.retire) throw new Error("Codex cannot retire its agents");
  try {
    await f.runtime.run(f.delivery("@Codex first"));
    await f.runtime.run(b.delivery("@Other shared"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(servers(f)).toHaveLength(1);
    await f.complete(1, "SHARED");
    await f.complete(0, "FIRST");
    env.own.add(other);
    await driver.retire(other);
    await f.runtime.run(b.delivery("@Other own"));
    await vi.waitFor(() => expect(servers(f)).toHaveLength(2));
    expect(servers(f)[1]?.[1]?.envAgent).toBe(other);
    env.own.delete(other);
    await driver.retire(other);
    await f.runtime.run(b.delivery("@Other shared again"));
    // Its own server goes; its next start is on one without its list.
    await vi.waitFor(() => expect(servers(f)).toHaveLength(3));
    expect(servers(f).map(([, options]) => options?.envAgent)).toEqual([
      undefined,
      other,
      undefined,
    ]);
  } finally {
    env.own.clear();
    f.runtime.dispose();
  }
});
it("starts an agent's own server only once the disconnected shared process has exited", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const replacement = fixture();
  const silent = deferred<void>();
  // The old process outlives its connection until the test lets it exit.
  f.process.end.mockResolvedValue(undefined);
  f.process.kill.mockResolvedValue(undefined);
  try {
    await f.runtime.run(f.delivery("first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    for (const method of ["thread/unsubscribe", "account/read", "config/read"])
      f.held.set(method, silent.promise);
    await f.complete(0, "FIRST FINISHED");
    await f.runtime.run(f.delivery("queued follow-up"));
    await vi.advanceTimersByTimeAsync(30_000);
    f.spawn.mockImplementation(replacement.spawn);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.process.end).toHaveBeenCalled();
    // Its first list is saved, then new work comes while the old process
    // is still stopping.
    env.own.add(pubkey);
    const b = second(f);
    env.own.add("9".repeat(64));
    await f.runtime.run(b.delivery("@Other new work"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(servers(f).filter(([, options]) => options?.envAgent)).toHaveLength(
      0,
    );
    f.exits.resolve(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() =>
      expect(
        servers(f).filter(
          ([, options]) => options?.envAgent === "9".repeat(64),
        ),
      ).toHaveLength(1),
    );
  } finally {
    silent.resolve();
    env.own.clear();
    f.runtime.dispose();
    vi.useRealTimers();
  }
});
it.each(["dispose", "retire"] as const)(
  "drops a model preview whose presence answer comes after %s",
  async (end) => {
    // Previews route by the agent's live handle, as Buzz gives it.
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        host: undefined as never,
        handle: (key) =>
          key === pubkey ? ({ key, pubkey } as never) : undefined,
      },
    );
    const agent = {
      key: pubkey,
      pubkey,
      config: { workspace: "/tmp/codex-test" },
    } as Agent;
    env.asked = 0;
    const answer = deferred<void>();
    env.gate = answer.promise;
    env.own.add(pubkey);
    try {
      const late = f.runtime.preview(agent);
      late.catch(() => undefined);
      await vi.waitFor(() => expect(env.asked).toBe(1));
      // The ending finishes before the answer comes.
      await (end === "dispose"
        ? f.runtime.dispose()
        : f.runtime.retire(pubkey));
      answer.resolve();
      await expect(late).rejects.toThrow();
      expect(f.spawn).not.toHaveBeenCalled();
      if (end === "retire") {
        // A new preview after the retirement still starts its own server.
        env.gate = undefined;
        await expect(f.runtime.preview(agent)).resolves.toMatchObject({
          current: "test-model",
        });
        expect(f.spawn).toHaveBeenCalledTimes(1);
        expect(f.spawn.mock.calls[0]?.[1]?.envAgent).toBe(pubkey);
      }
    } finally {
      env.gate = undefined;
      env.asked = 0;
      f.runtime.dispose();
    }
  },
);
it("ends a removed agent's turn quietly while its environment read is out", async () => {
  const f = fixture();
  const answer = deferred<void>();
  env.gate = answer.promise;
  env.asked = 0;
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(env.asked).toBe(1));
    f.runtime.sync([]);
    // Retirement and the turn settle while the read is still held.
    await f.runtime.retire(pubkey);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.starts()).toHaveLength(0);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    answer.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.starts()).toHaveLength(0);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  } finally {
    env.gate = undefined;
    env.asked = 0;
    f.runtime.dispose();
  }
});
it("ends a removed agent's run-once quietly while its environment read is out", async () => {
  const f = fixture();
  const answer = deferred<void>();
  env.gate = answer.promise;
  env.asked = 0;
  try {
    const running = f.runtime.runOnce({
      delivery: f.delivery("check"),
      key: "source/check",
      signal: new AbortController().signal,
      prompt: async () => "check",
    });
    await vi.waitFor(() => expect(env.asked).toBe(1));
    f.runtime.sync([]);
    await f.runtime.retire(pubkey);
    await expect(running).resolves.toEqual({
      ok: false,
      error: "Codex was stopped",
    });
    answer.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.starts()).toHaveLength(0);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  } finally {
    env.gate = undefined;
    env.asked = 0;
    f.runtime.dispose();
  }
});
it("ends a run-once at its deadline while its environment read is out", async () => {
  const f = fixture();
  const answer = deferred<void>();
  env.gate = answer.promise;
  env.asked = 0;
  const deadline = new AbortController();
  try {
    const running = f.runtime.runOnce({
      delivery: f.delivery("check"),
      key: "source/check",
      signal: deadline.signal,
      prompt: async () => "check",
    });
    await vi.waitFor(() => expect(env.asked).toBe(1));
    deadline.abort(new Error("Deadline passed"));
    await expect(running).resolves.toEqual({
      ok: false,
      error: "Deadline passed",
    });
    answer.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.spawn).not.toHaveBeenCalled();
  } finally {
    env.gate = undefined;
    env.asked = 0;
    f.runtime.dispose();
  }
});
it("opens no server when the agent is removed just as its route is read", async () => {
  const f = fixture();
  const runtime = f.runtime as unknown as { route: () => Promise<void> };
  const route = vi.spyOn(runtime, "route").mockImplementation(() => {
    const read = Promise.resolve();
    // Runs after the read is taken, before the start continues.
    void read.then(() => {}).then(() => void f.runtime.retire(pubkey));
    return read;
  });
  try {
    await expect(
      f.runtime.runOnce({
        delivery: f.delivery("check"),
        key: "source/check",
        signal: new AbortController().signal,
        prompt: async () => "check",
      }),
    ).resolves.toEqual({ ok: false, error: "Codex was stopped" });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.starts()).toHaveLength(0);
  } finally {
    route.mockRestore();
    f.runtime.dispose();
  }
});
it("still reports a routing failure on a live agent", async () => {
  const f = fixture();
  env.failure = new Error("routing broke");
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(contents(f.publish)[0]).toContain("routing broke");
    expect(f.starts()).toHaveLength(0);
  } finally {
    env.failure = undefined;
    f.runtime.dispose();
  }
});
it("chooses an agent's server again after its own one exits", async () => {
  const f = fixture();
  env.own.add(pubkey);
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(servers(f)[0]?.[1]?.envAgent).toBe(pubkey);
    // Its last list is removed, then its process exits on its own.
    env.own.delete(pubkey);
    f.exits.resolve(3);
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(servers(f)).toHaveLength(2));
    expect(servers(f)[1]?.[1]?.envAgent).toBeUndefined();
  } finally {
    f.runtime.dispose();
  }
});
it("starts on the shared server when presence can't be read, and reads it again next time", async () => {
  const f = fixture();
  env.unknown.add(pubkey);
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(servers(f)[0]?.[1]?.envAgent).toBeUndefined();
    f.exits.resolve(3);
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    env.unknown.delete(pubkey);
    env.own.add(pubkey);
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(servers(f)).toHaveLength(2));
    expect(servers(f)[1]?.[1]?.envAgent).toBe(pubkey);
  } finally {
    env.unknown.clear();
    f.runtime.dispose();
  }
});
it("starts an agent's own server again after its start fails", async () => {
  const f = fixture();
  env.own.add(pubkey);
  const spawn = f.spawn.getMockImplementation();
  f.spawn.mockImplementationOnce(async (id, options) => {
    if (id === "app-server") throw new Error("no Codex");
    return spawn?.(id, options) as never;
  });
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(f.starts()).toHaveLength(0);
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(servers(f).map(([, options]) => options?.envAgent)).toEqual([
      pubkey,
      pubkey,
    ]);
  } finally {
    f.runtime.dispose();
  }
});
it("keeps an agent's own server whose handshake fails tracked until its process exits", async () => {
  const f = fixture();
  env.own.add(pubkey);
  f.failing.add("initialize");
  // The failed process outlives its connection until the test lets it exit.
  f.process.end.mockResolvedValue(undefined);
  f.process.kill.mockResolvedValue(undefined);
  try {
    await f.runtime.run(f.delivery("work"));
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(f.process.end).toHaveBeenCalled());
    let retired = false;
    const retiring = f.runtime.retire(pubkey).then(() => {
      retired = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retired).toBe(false);
    f.exits.resolve(0);
    await retiring;
  } finally {
    f.runtime.dispose();
  }
});
it("reopens the shared server after it exits", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.exits.resolve(3);
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await f.runtime.run(f.delivery("again"));
  await vi.waitFor(() => expect(servers(f)).toHaveLength(2));
});
it("refuses a synced effort its model lacks, where a local one falls back", async () => {
  const f = fixture();
  const xhigh = (content: string) => {
    const delivery = f.delivery(content);
    return {
      ...delivery,
      config: { ...(delivery.config as object), effort: "xhigh" },
    };
  };
  await f.runtime.run({
    ...xhigh("@Codex synced"),
    synced: { effort: "xhigh" },
  });
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: false,
    error:
      "This agent's synced effort \"xhigh\" isn't offered by Codex's test-model. Change it in Settings.",
  });
  expect(f.starts()).toHaveLength(0);
  await f.runtime.run(xhigh("@Codex local"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(f.starts()[0]?.params).toMatchObject({ effort: "medium" });
  f.runtime.dispose();
});
