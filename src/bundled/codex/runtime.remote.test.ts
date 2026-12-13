import {
  createToolOperation,
  type AgentToolAuthority,
} from "../../features/agents/tool-operation";
import type { AgentExecution } from "../../features/agents/execution";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ownerReads } from "../../features/agents/reads";
import { fileStore } from "../../features/agents/state";
import type { Agent, Delivery } from "../../features/agents/service";
import type { RelayData } from "../../features/relay/service";
import { eventDto } from "../../features/relay/events";
import { keypair, signed } from "../../features/relay/testing";
import { HANDOVER_MS } from "./runtime";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  owner,
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  savedPrompts,
  guestTarget,
  scoped,
} from "./runtime.test-helpers";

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

it("rejects an execution open that completes after the agent retires", async () => {
  const opened = deferred<AgentExecution>();
  const started = deferred<void>();
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => {
      started.resolve();
      return opened.promise;
    },
  );
  const lifetime = new AbortController();
  const cleanup = deferred<void>();
  const cleaning = deferred<void>();
  const target: AgentExecution = {
    workspace: "/guest/project",
    signal: lifetime.signal,
    spawn: f.spawn,
    resolveDirectory: async (path) => path,
    readFile: async () => new Uint8Array(),
    dispose: vi.fn(async () => {
      lifetime.abort();
      cleaning.resolve();
      await cleanup.promise;
    }),
  };
  const result = f.runtime.run(f.delivery("open"));
  const rejected = expect(result).rejects.toThrow("Codex runtime is retired");
  await started.promise;
  let retired = false;
  const retirement = f.runtime.retire(pubkey).then(() => {
    retired = true;
  });
  opened.resolve(target);
  await cleaning.promise;
  try {
    expect(retired).toBe(false);
  } finally {
    cleanup.resolve();
  }
  await retirement;
  await rejected;
  expect(target.dispose).toHaveBeenCalledOnce();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("runs bound Codex tools in the guest workspace, resumes, and stops on provider unload", async () => {
  vi.useFakeTimers();
  try {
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
      readFile: vi.fn(async () => new TextEncoder().encode("GUEST FILE")),
      dispose: vi.fn(async () => {
        lifetime.abort(new Error("Provider unloaded"));
      }),
    };
    const execution = vi.fn(async () => {
      lifetime.signal.throwIfAborted();
      return target;
    });
    f = fixture([], undefined, false, {}, undefined, undefined, execution);
    const bytes = Buffer.from("GUEST FILE");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    f.upload.mockImplementation(async (data, mime) => {
      expect(data).toBe(bytes.toString("base64"));
      return {
        url: "https://files.test/file",
        sha256,
        size: bytes.length,
        type: mime,
      };
    });
    await f.runtime.run(f.delivery("first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(
      f.sent.find((wire) => wire.method === "thread/start")?.params,
    ).toMatchObject({ cwd: "/guest/project" });
    expect(
      (
        await f.tool("send", {
          audience: "everyone",
          path: "answer.txt",
          // A managed-looking absolute path whose bytes match a hypothetical
          // local save must not trigger managedAttachments forwarding when the
          // reader is a remote execution target.
          files: ["/managed/looking/path.bin"],
        })
      )?.result,
    ).toMatchObject({ success: true });
    expect(target.readFile).toHaveBeenCalledWith("answer.txt", {
      cwd: "/guest/project",
    });
    expect(target.readFile).toHaveBeenCalledWith("/managed/looking/path.bin", {
      cwd: "/guest/project",
    });
    expect(f.fileReads).toEqual([]);
    expect(f.upload).toHaveBeenCalledOnce();
    expect(f.publish).toHaveBeenCalledOnce();
    expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
      content: expect.stringContaining("https://files.test/file"),
      tags: expect.arrayContaining([
        expect.arrayContaining([
          "imeta",
          `x ${sha256}`,
          `size ${bytes.length}`,
        ]),
      ]),
    });
    // Target-bound runs publish normally but never forward managedAttachments
    // hints: localAttachments: !this.target drops them in app-client.
    for (const call of f.publish.mock.calls as unknown as unknown[][]) {
      expect(
        (call[2] as Record<string, unknown> | undefined) ?? {},
      ).not.toHaveProperty("managedAttachments");
    }
    expect(
      (
        await f.tool("send", { audience: "everyone", text: "wrong turn" }, 0, {
          turnId: "wrong",
        })
      )?.result,
    ).toMatchObject({ success: false });
    expect(
      (await f.tool("media_get", { url: "clip.mp4" }))?.result,
    ).toMatchObject({ success: false });
    expect(f.media).not.toHaveBeenCalled();
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
    );
    await f.runtime.run(f.delivery("resume"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.sent.some((wire) => wire.method === "thread/resume")).toBe(true);
    const delivery = f.delivery("unused");
    await f.runtime.session(
      { ...delivery.agent, config: delivery.config } as unknown as Agent,
      { channelId: "channel", root },
      "interrupt",
    );
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Stopped");
    await f.runtime.run(f.delivery("active at unload"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    const observed: unknown[] = [];
    f.runtime.subscribe(() => observed.push(f.runtime.sessions(pubkey)));
    await target.dispose();
    expect(observed.at(-1)).toEqual([]);
    await vi.waitFor(() => expect(f.process.end).toHaveBeenCalled());
    await expect(f.runtime.run(f.delivery("provider missing"))).rejects.toThrow(
      "Provider unloaded",
    );
    expect(target.spawn).toHaveBeenCalledTimes(1);
    expect(f.spawn.mock.calls.every(([id]) => id === "app-server")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["open", "new"])(
  "rejects and retries target cleanup that fails during %s",
  async (operation) => {
    const guest = fixture();
    const execution = guestTarget(guest);
    const gate = deferred<void>();
    const cleaning = deferred<void>();
    const target = {
      ...execution,
      dispose: vi
        .fn(async () => execution.dispose())
        .mockImplementationOnce(async () => {
          cleaning.resolve();
          await gate.promise;
          throw new Error("Target cleanup failed");
        }),
    };
    const opened = deferred<AgentExecution>();
    const connect = vi.fn(async () => opened.promise);
    const f = fixture([], undefined, false, {}, undefined, undefined, connect);
    const delivery = f.delivery("work");
    let result = f.runtime.run(delivery).catch((error) => error);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    if (operation === "new") {
      opened.resolve(target);
      await result;
      await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
      await guest.complete();
      const agent = {
        ...delivery.agent,
        config: delivery.config,
      } as unknown as Agent;
      const place = { channelId: "channel", root };
      await vi.waitFor(() =>
        expect(f.runtime.sessionState(agent, place)).toBe("idle"),
      );
      result = f.runtime.session(agent, place, "new").catch((error) => error);
      await cleaning.promise;
    }
    const retiring = f.runtime.retire(pubkey);
    const rejected = expect(retiring).rejects.toThrow("Target cleanup failed");
    if (operation === "open") opened.resolve(target);
    try {
      await cleaning.promise;
      expect(target.dispose).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
    }
    expect(await result).toEqual(new Error("Target cleanup failed"));
    await rejected;
    await f.runtime.retire(pubkey);
    expect(target.dispose).toHaveBeenCalledTimes(2);
    expect(target.signal.aborted).toBe(true);
  },
);

it("waits for remote turn and target cleanup when an agent retires", async () => {
  const guest = fixture();
  const execution = guestTarget(guest);
  const cleaned = deferred<void>();
  const cleaning = deferred<void>();
  const target = {
    ...execution,
    dispose: vi.fn(async () => {
      cleaning.resolve();
      await cleaned.promise;
      await execution.dispose();
    }),
  };
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => target,
  );
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
  let retired = false;
  const retirement = f.runtime.retire(pubkey).then(() => {
    retired = true;
  });
  await cleaning.promise;
  try {
    expect(retired).toBe(false);
    expect(guest.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
      true,
    );
    expect(
      guest.sent.some((wire) => wire.method === "thread/unsubscribe"),
    ).toBe(true);
    expect(guest.process.end).toHaveBeenCalled();
    expect(f.runtime.sessions(pubkey)).toEqual([]);
    expect(f.publish).not.toHaveBeenCalled();
  } finally {
    cleaned.resolve();
  }
  await retirement;
  expect(target.signal.aborted).toBe(true);
});

/** The hand-over budgets started, which the test expires; other timeouts run
 * on the real clock. */
function handoverBudgets() {
  const budgets: AbortController[] = [];
  const spy = vi.spyOn(AbortSignal, "timeout");
  spy.mockImplementation((ms) => {
    const budget = new AbortController();
    if (ms === HANDOVER_MS) budgets.push(budget);
    else
      setTimeout(
        () => budget.abort(new DOMException("timed out", "TimeoutError")),
        ms,
      );
    return budget.signal;
  });
  return Object.assign(budgets, { restore: () => spy.mockRestore() });
}

/** A remote conversation whose New the test holds, and a workflow's mention
 * in it with `readyReads` on both sides. */
async function heldRemoteNew(readyReads: ReturnType<typeof vi.fn>) {
  const guests: ReturnType<typeof fixture>[] = [];
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => {
      const guest = fixture();
      guests.push(guest);
      return guestTarget(guest);
    },
  );
  const relay = keypair();
  const replacement = {
    snapshot: () => ({
      ...f.snapshot,
      session: { ...f.snapshot.session, workflowAuthority: relay.pubkey },
    }),
  } as unknown as RelayData;
  const reads = ownerReads(replacement, pubkey);
  Object.assign(f.runtime, { readyReads });
  const invocation = "d".repeat(64);
  const placement = { root, parent: invocation };
  const first = {
    ...f.delivery("first"),
    routeConversation: vi.fn(async () => placement),
  };
  await f.runtime.run(first);
  await vi.waitFor(() => expect(guests[0]?.starts()).toHaveLength(1));
  await guests[0]?.complete();
  const agent = { ...first.agent, config: first.config } as unknown as Agent;
  const place = { channelId: "channel", root: invocation };
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, place)).toBe("idle"),
  );
  /** Starts a New that waits for `released`. */
  const holdNew = async () => {
    const started = deferred<void>();
    const released = deferred<void>();
    const reset = f.runtime.session(agent, place, "new", async (change) => {
      started.resolve();
      await released.promise;
      await change();
    });
    await started.promise;
    return { released, reset };
  };
  const handoffs: Promise<unknown>[] = [];
  const resolveRoute = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted();
    return placement;
  });
  const workflow = (signal: AbortSignal) =>
    f.runtime.run({
      ...f.delivery("@Codex workflow"),
      trigger: {
        type: "mention",
        event: eventDto(
          signed(relay, {
            kind: 9,
            content: "@Codex workflow",
            tags: [
              ["h", "channel"],
              ["e", root, "", "reply"],
              ["p", pubkey],
              ["buzz:workflow", "true"],
              ["buzz:workflow-owner", owner],
              ["buzz:workflow-mention", pubkey],
            ],
          }),
        ),
      },
      signal,
      routeConversation: () => resolveRoute(signal),
      workingUntil: (work: Promise<unknown>) => void handoffs.push(work),
    });
  return {
    f,
    guests,
    reads,
    agent,
    place,
    holdNew,
    handoffs,
    workflow,
    resolveRoute,
  };
}

it("gives a workflow mention held behind a remote New a fresh hand-over deadline that does not bound its turn", async () => {
  const readyReads = vi.fn();
  const held = await heldRemoteNew(readyReads);
  // Here the community is ready; on the target it first keeps retrying.
  readyReads.mockImplementation(async () => held.reads);
  readyReads.mockImplementationOnce(async () => held.reads);
  readyReads.mockImplementationOnce(
    (_agent: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new Error("did not reconnect")),
          { once: true },
        ),
      ),
  );
  const budgets = handoverBudgets();
  try {
    let hold = await held.holdNew();
    const expired = new AbortController();
    await held.workflow(expired.signal);
    const handoff = held.handoffs[0] as Promise<unknown>;
    handoff.catch(() => {});
    // The original deadline passes while the hand-over waits for New.
    expired.abort(new Error("delivery deadline"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(budgets).toHaveLength(0);
    hold.released.resolve();
    await hold.reset;
    await vi.waitFor(() => expect(readyReads).toHaveBeenCalledTimes(2));
    expect(budgets).toHaveLength(1);
    expect(readyReads.mock.calls[1]?.[1]?.aborted).toBe(false);
    budgets[0]?.abort(new DOMException("timed out", "TimeoutError"));
    await expect(handoff).rejects.toThrow("did not reconnect");
    expect(held.guests.flatMap((guest) => guest.starts())).toHaveLength(1);
    // New works again; a turn that outlives its hand-over budget finishes.
    hold = await held.holdNew();
    await held.workflow(new AbortController().signal);
    hold.released.resolve();
    await hold.reset;
    const guest = () => held.guests.find((g, i) => i > 0 && g.starts().length);
    await vi.waitFor(() => expect(guest()).toBeDefined());
    for (const budget of budgets) budget.abort();
    await guest()?.complete();
    await held.handoffs[1];
    await vi.waitFor(() => expect(held.f.publish).toHaveBeenCalledTimes(2));
    expect(held.resolveRoute).toHaveBeenCalledTimes(2);
  } finally {
    budgets.restore();
    await held.f.runtime.retire(pubkey);
  }
});

it("gives each conversation a durable target key and rotates only its New session", async () => {
  vi.useFakeTimers();
  const guests: ReturnType<typeof fixture>[] = [];
  const execution = vi.fn(async () => {
    const guest = fixture();
    guests.push(guest);
    return guestTarget(guest);
  });
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  const first = f.delivery("first");
  const otherRoot = "e".repeat(64);
  expect(await f.runtime.listConversations(pubkey)).toEqual([]);
  let listed: string[] = [];
  f.runtime.subscribeSessions(() => {
    listed = f.runtime.conversations(pubkey).map((row) => row.root ?? "");
  });
  await f.runtime.run(first);
  await vi.waitFor(() => expect(guests[0]?.starts()).toHaveLength(1));
  await f.runtime.run(f.delivery("second conversation", otherRoot));
  await vi.waitFor(() => expect(guests[1]?.starts()).toHaveLength(1));
  expect(f.runtime.conversations(pubkey).map(({ root }) => root)).toEqual(
    expect.arrayContaining([root, otherRoot]),
  );
  await vi.waitFor(() =>
    expect(listed).toEqual(expect.arrayContaining([root, otherRoot])),
  );
  const calls = execution.mock.calls as unknown as [
    string,
    { key: string; intent: string },
  ][];
  const firstKey = calls[0]?.[1].key;
  expect(firstKey).toBeTruthy();
  expect(calls[1]?.[1].key).not.toBe(firstKey);
  expect(calls.map((call) => call[1].intent)).toEqual(["new", "new"]);
  await vi.waitFor(() =>
    expect(savedPrompts(f.storage).map(([id]) => id)).toEqual([
      JSON.stringify([calls[0]?.[1].key, "thread-1"]),
      JSON.stringify([calls[1]?.[1].key, "thread-1"]),
    ]),
  );
  const agent = { ...first.agent, config: first.config } as unknown as Agent;
  await f.runtime.session(agent, { channelId: "channel", root }, "interrupt");
  expect(guests[0]?.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
    true,
  );
  expect(guests[1]?.sent.some((wire) => wire.method === "turn/interrupt")).toBe(
    false,
  );
  await guests[1]?.complete();
  await vi.waitFor(() =>
    expect(
      f.runtime.sessionState(agent, { channelId: "channel", root: otherRoot }),
    ).toBe("idle"),
  );
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  await f.runtime.session(agent, { channelId: "channel", root }, "new");
  expect(listed).toEqual([otherRoot]);
  await f.runtime.run(f.delivery("after new"));
  await vi.waitFor(() => expect(guests[2]?.starts()).toHaveLength(1));
  expect(calls[2]?.[1]).toMatchObject({ intent: "new" });
  expect(calls[2]?.[1].key).not.toBe(firstKey);
  await guests[2]?.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  await f.runtime.run(f.delivery("same session"));
  await vi.waitFor(() => expect(guests[2]?.starts()).toHaveLength(2));
  expect(execution).toHaveBeenCalledTimes(3);
  await guests[2]?.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  const saved = new Map(f.storage);
  f.runtime.dispose();
  const restored = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    execution,
  );
  expect(await restored.runtime.listConversations(pubkey)).toEqual([]);
  let restoredRoots: (string | undefined)[] = [];
  restored.runtime.subscribeSessions(() => {
    restoredRoots = restored.runtime
      .conversations(pubkey)
      .map((row) => row.root);
  });
  for (const [key, value] of saved) restored.storage.set(key, value);
  await restored.runtime.listConversations(pubkey);
  expect(restoredRoots).toEqual(expect.arrayContaining([root, otherRoot]));
  await restored.runtime.run(restored.delivery("after restart"));
  await vi.waitFor(() => expect(guests[3]?.starts()).toHaveLength(1));
  expect(calls[3]?.[1]).toMatchObject({
    key: calls[2]?.[1].key,
    intent: "existing",
  });
  expect(guests[3]?.sent.some((wire) => wire.method === "thread/resume")).toBe(
    true,
  );
  await guests[3]?.complete();
});

it("does not open execution when the session key cannot be saved", async () => {
  const execution = vi.fn(async () => undefined);
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  vi.spyOn(f.storage, "set").mockImplementationOnce(() => {
    throw new Error("State write failed");
  });
  await expect(f.runtime.run(f.delivery("first"))).rejects.toThrow(
    "State write failed",
  );
  expect(execution).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("keeps discovery and saved session reads free of execution allocation", async () => {
  const execution = vi.fn(async () => undefined);
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  const delivery = f.delivery("unused");
  await f.runtime.preview({
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent);
  await f.runtime.find(
    { key: pubkey, name: "Codex" },
    { channelId: "channel", root },
    new AbortController().signal,
  );
  expect(f.runtime.conversations(pubkey)).toEqual([]);
  expect(execution).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.storage.size).toBe(0);
});

it("keeps New disabled during an open and lets Stop cancel that open", async () => {
  const opened = deferred<AgentExecution>();
  const started = deferred<void>();
  const execution = vi.fn(async () => {
    started.resolve();
    return opened.promise;
  });
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  const delivery = f.delivery("first");
  const run = f.runtime.run(delivery);
  const failed = expect(run).rejects.toThrow("Codex runtime is retired");
  await started.promise;
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  await expect(
    f.runtime.session(agent, { channelId: "channel", root }, "new"),
  ).rejects.toThrow("Wait for the active turn");
  await f.runtime.session(agent, { channelId: "channel", root }, "interrupt");
  const guest = fixture();
  const target = guestTarget(guest);
  opened.resolve(target);
  await failed;
  expect(target.signal.aborted).toBe(true);
  expect(guest.spawn).not.toHaveBeenCalled();
});

it("carries the first invocation context into connected Codex execution", async () => {
  const guest = fixture();
  const target = guestTarget(guest);
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => target,
  );
  const placement = { root, parent: "d".repeat(64) };
  const routeConversation = vi
    .fn<NonNullable<Delivery["routeConversation"]>>()
    .mockResolvedValue(placement)
    .mockResolvedValueOnce({
      ...placement,
      turnContext: "Use only the task role",
    });
  try {
    await f.runtime.run({ ...f.delivery("Do the task"), routeConversation });
    await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
    expect(JSON.stringify(guest.starts()[0]?.params)).toContain(
      "Use only the task role",
    );
    expect(routeConversation).toHaveBeenCalledOnce();
    await guest.complete();
  } finally {
    await f.runtime.retire(pubkey);
  }
});

it("retries a refused first turn but requires New when an accepted remote rollout is missing", async () => {
  const guest = fixture();
  const target = guestTarget(guest);
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => target,
  );
  const delivery = f.delivery("first attempt");
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  guest.failing.add("turn/start");
  await f.runtime.run(delivery);
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Needs attention");
  guest.failing.delete("turn/start");
  guest.failures.set(
    "thread/resume",
    "no rollout found for thread id thread-1",
  );
  await f.runtime.run(f.delivery("retry first turn"));
  await vi.waitFor(() => expect(guest.starts()).toHaveLength(2));
  expect(
    guest.sent.filter((wire) => wire.method === "thread/start"),
  ).toHaveLength(2);
  await guest.complete(1);
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  guest.failures.set(
    "thread/resume",
    "no rollout found for thread id thread-2",
  );
  await f.runtime.run(f.delivery("resume accepted turn"));
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  expect(guest.starts()).toHaveLength(2);
  expect(
    guest.sent.filter((wire) => wire.method === "thread/start"),
  ).toHaveLength(2);
  expect(f.runtime.sessions(pubkey)[0]?.detail).toContain(
    "Start a new session",
  );
});

it("resumes the durably saved thread even when the host cache has no thread", async () => {
  const conversation = JSON.stringify(["channel", root]);
  const key = `buzz.codex.sessions.execution.v1:${scope}:${pubkey}:${conversation}`;
  const savedKey = `buzz.codex.sessions.v22:${scope}:${pubkey}:session:durable-session`;
  const durable = new Map([
    [key, JSON.stringify({ key: "durable-session", intent: "existing" })],
    [
      savedKey,
      JSON.stringify({
        [conversation]: {
          threadId: "external-thread",
          workspace: "/guest/project",
        },
      }),
    ],
  ]);
  const store = fileStore(
    new Map(),
    async (key, value) => {
      if (value === null) durable.delete(key);
      else durable.set(key, value);
    },
    undefined,
    async (key) => durable.get(key) ?? null,
  );
  const guest = fixture();
  const execution = vi.fn(async () => guestTarget(guest));
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    execution,
    store,
  );
  await f.runtime.session(
    {
      ...f.delivery("unused").agent,
      config: f.delivery("unused").config,
    } as unknown as Agent,
    { channelId: "channel", root },
    "interrupt",
  );
  expect(execution).not.toHaveBeenCalled();
  await f.runtime.run(f.delivery("resume"));
  await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
  expect(
    guest.sent.find((wire) => wire.method === "thread/resume")?.params,
  ).toMatchObject({ threadId: "external-thread" });
  expect(guest.sent.some((wire) => wire.method === "thread/start")).toBe(false);
  await guest.complete();
});

it.each([
  ["keeps", { owner: { progress: { mode: "off" } } }],
  [
    "requires New for",
    {
      plugin: {
        id: "example.plugin",
        sections: { progress: "Report to the task." },
      },
    },
  ],
] as const)(
  "%s a remote thread saved before its sections were kept, once the conversation's sections change",
  async (outcome, choices) => {
    const conversation = JSON.stringify(["channel", root]);
    const durable = new Map([
      [
        `buzz.codex.sessions.execution.v1:${scope}:${pubkey}:${conversation}`,
        JSON.stringify({ key: "durable-session", intent: "existing" }),
      ],
      [
        `buzz.codex.sessions.v22:${scope}:${pubkey}:session:durable-session`,
        JSON.stringify({
          [conversation]: { threadId: "kept", workspace: "/guest/project" },
        }),
      ],
    ]);
    const store = fileStore(
      new Map(),
      async (key, value) => {
        if (value === null) durable.delete(key);
        else durable.set(key, value);
      },
      undefined,
      async (key) => durable.get(key) ?? null,
    );
    const guest = fixture();
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      async () => guestTarget(guest),
      store,
    );
    const result = f.delivery("hello");
    const delivery = {
      ...result,
      agent: { ...result.agent, promptSections: () => choices },
    } as Delivery;
    const agent = {
      ...delivery.agent,
      config: delivery.config,
    } as unknown as Agent;
    await f.runtime.run(delivery);
    if (outcome === "keeps") {
      await vi.waitFor(() => expect(guest.starts()).toHaveLength(1));
      expect(
        guest.sent.find((wire) => wire.method === "thread/resume")?.params,
      ).toMatchObject({ threadId: "kept" });
      await guest.complete();
      return;
    }
    // Its prompt cannot be told about the plugin's text, and a remote
    // thread does not start over unasked.
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.detail).toContain(
        "The base instructions of this conversation changed. Start a new session to continue.",
      ),
    );
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    );
    expect(
      guest.sent.some(
        (wire) =>
          wire.method === "thread/resume" || wire.method === "thread/start",
      ),
    ).toBe(false);
  },
);

it("saves accepted thread state after its first durable write fails", async () => {
  const durable = new Map<string, string>();
  let failed = false;
  const store = fileStore(new Map(), async (key, value) => {
    if (
      !failed &&
      value?.includes('"threadId"') &&
      !value.includes('"pending":true')
    ) {
      failed = true;
      throw new Error("Accepted state write failed");
    }
    if (value === null) durable.delete(key);
    else durable.set(key, value);
  });
  const guest = fixture();
  const target = guestTarget(guest);
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    async () => target,
    store,
  );
  const delivery = f.delivery("first");
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  await f.runtime.run(delivery);
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  expect(failed).toBe(true);
  const savedKey = [...durable.keys()].find((key) => key.includes(":session:"));
  if (!savedKey) throw new Error("No thread state was saved");
  const saved = JSON.parse((await store.read(savedKey)) ?? "{}");
  expect(saved[JSON.stringify(["channel", root])]).toMatchObject({
    threadId: "thread-1",
  });
  expect(saved[JSON.stringify(["channel", root])].pending).toBeUndefined();
});

it("keeps restored history when the next turn is refused after a lost first response", async () => {
  const guest = fixture();
  const f = fixture([], undefined, false, {}, undefined, undefined, async () =>
    guestTarget(guest),
  );
  const conversation = JSON.stringify(["channel", root]);
  f.storage.set(
    `buzz.codex.sessions.execution.v1:${scope}:${pubkey}:${conversation}`,
    JSON.stringify({ key: "restored", intent: "existing" }),
  );
  const savedKey = `buzz.codex.sessions.v22:${scope}:${pubkey}:session:restored`;
  f.storage.set(
    savedKey,
    JSON.stringify({
      [conversation]: {
        threadId: "accepted-history",
        workspace: "/guest/project",
        pending: true,
      },
    }),
  );
  guest.failing.add("turn/start");
  const delivery = f.delivery("next turn");
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  await f.runtime.run(delivery);
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  expect(
    JSON.parse(f.storage.get(savedKey) ?? "{}")[conversation],
  ).toMatchObject({ threadId: "accepted-history" });
  expect(guest.sent.some((wire) => wire.method === "thread/start")).toBe(false);
  guest.failing.delete("turn/start");
  await f.runtime.run(f.delivery("retry"));
  await vi.waitFor(() => expect(guest.starts()).toHaveLength(2));
  expect(
    guest.sent
      .filter((wire) => wire.method === "thread/resume")
      .map((wire) => wire.params),
  ).toEqual([
    expect.objectContaining({ threadId: "accepted-history" }),
    expect.objectContaining({ threadId: "accepted-history" }),
  ]);
  expect(guest.sent.some((wire) => wire.method === "thread/start")).toBe(false);
  await guest.complete(1);
});

it("keeps existing intent after restart when the first target opens but its turn is refused", async () => {
  const guests: ReturnType<typeof fixture>[] = [];
  const execution = vi.fn(async () => {
    const guest = fixture();
    if (!guests.length) guest.failing.add("turn/start");
    guests.push(guest);
    return guestTarget(guest);
  });
  const f = fixture([], undefined, false, {}, undefined, undefined, execution);
  const delivery = f.delivery("first attempt");
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  await f.runtime.run(delivery);
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, { channelId: "channel", root })).toBe(
      "idle",
    ),
  );
  const saved = new Map(f.storage);
  f.runtime.dispose();
  const restored = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    execution,
  );
  for (const [key, value] of saved) restored.storage.set(key, value);
  await restored.runtime.run(restored.delivery("retry after restart"));
  await vi.waitFor(() => expect(guests[1]?.starts()).toHaveLength(1));
  const calls = execution.mock.calls as unknown as [
    string,
    { key: string; intent: string },
  ][];
  expect(calls[0]?.[1].intent).toBe("new");
  expect(calls[1]?.[1]).toMatchObject({
    key: calls[0]?.[1].key,
    intent: "existing",
  });
  await guests[1]?.complete();
});

it("uses the default local flow without opening or claiming execution", async () => {
  const execution = vi.fn(async (): Promise<AgentExecution | undefined> => {
    throw new Error("A local turn must not open an execution target");
  });
  const inspect = vi.fn(async () => undefined);
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    execution,
    undefined,
    inspect,
  );
  await f.runtime.run(f.delivery("local turn"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(
    f.sent.find((wire) => wire.method === "thread/start")?.params,
  ).toMatchObject({ cwd: "/tmp/codex-test" });
  expect(inspect).toHaveBeenCalledWith(pubkey);
  expect(execution).not.toHaveBeenCalled();
  expect(
    [...f.storage.keys()].some(
      (key) =>
        key.startsWith("buzz.agent.execution.") ||
        key.startsWith("buzz.codex.sessions.execution."),
    ),
  ).toBe(false);
  await f.complete();
});

it.each(["conversation", "standalone", "community wake", "preview"])(
  "does not revive disposed local work after %s inspection",
  async (mode) => {
    const inspected = deferred<undefined>();
    const started = deferred<void>();
    const execution = vi.fn(async () => undefined);
    const f = fixture(
      [],
      undefined,
      false,
      {},
      undefined,
      undefined,
      execution,
      undefined,
      async () => {
        started.resolve();
        return inspected.promise;
      },
    );
    const base = f.delivery("local work");
    const delivery =
      mode === "community wake"
        ? {
            ...base,
            config: scoped(base).config,
          }
        : base;
    const result =
      mode === "preview"
        ? f.runtime.preview({
            ...delivery.agent,
            config: delivery.config,
          } as unknown as Agent)
        : mode === "conversation"
          ? f.runtime.run(delivery)
          : f.runtime.runOnce({
              delivery,
              key: "watch",
              signal: delivery.signal,
              prompt: async () => undefined,
            });
    const rejected = expect(result).rejects.toThrow(
      "Codex runtime is disposed",
    );
    await started.promise;
    f.runtime.dispose();
    inspected.resolve(undefined);
    await rejected;
    expect(f.spawn).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
  },
);

// The owner-read tools #2745 and #2881 added, listed here rather than taken
// from the catalog under test.
const RETIRED_OWNER_TOOLS = [
  "owner_channel_list",
  "owner_channel_get",
  "owner_member_list",
  "owner_read",
  "owner_canvas_get",
  "owner_canvas_history",
];

it("neither lists nor runs the retired owner-read tools, while its own reads work", async () => {
  const f = fixture();
  // A handle that still carries the old capability must not make it usable.
  const ownerRead = vi.fn();
  const ownerAccess = new Proxy({}, { get: () => ownerRead });
  const delivery = f.delivery("OWN_CONVERSATION");
  await f.runtime.run({
    ...delivery,
    agent: { ...delivery.agent, ownerAccess } as typeof delivery.agent,
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const thread = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as {
    dynamicTools: { description: string; tools: { name: string }[] }[];
  };
  const listed = JSON.stringify(thread.dynamicTools);
  for (const name of RETIRED_OWNER_TOOLS) {
    expect(listed).not.toContain(name);
    // A name the model remembers from an earlier build is refused.
    const reply = (await f.tool(name, { channel: "channel" }))?.result as {
      success: boolean;
      contentItems: { text: string }[];
    };
    expect(reply.success).toBe(false);
    expect(reply.contentItems[0]?.text).toContain("No active Buzz tool");
  }
  expect(ownerRead).not.toHaveBeenCalled();
  expect(JSON.stringify((await f.tool("read", {}))?.result)).toContain(
    "OWN_CONVERSATION",
  );
  await f.complete();
});

it("supplies an operation proof only while the native Codex call is active", async () => {
  const f = fixture();
  const provider = createToolOperation("example/proposal", () => ({
    viewer: "a".repeat(64),
    community: "https://relay.example.test",
    check: () => {},
    release: () => {},
  }));
  let authority: AgentToolAuthority | undefined;
  f.added.push({
    name: "consumer_propose",
    description: "Propose a question.",
    inputSchema: { type: "object" },
    operation: provider.operation,
    async call(_client, _context, args, proof) {
      if (!proof) throw new Error("Expected operation proof");
      authority = provider.resolve(proof, args);
      authority.check();
      expect(authority.context.channel).toBe("channel");
      return "accepted";
    },
  });
  await f.runtime.run(f.delivery("Propose a question"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(
    JSON.stringify(await f.tool("consumer_propose", { question: "Question" })),
  ).toContain("accepted");
  expect(authority).toBeDefined();
  expect(() => authority?.check()).toThrow("call has ended");
  await f.complete();
});

it("keeps thread session context and defers its admission during New", async () => {
  const f = fixture();
  const session = {
    sessionKey: "logical-one",
    router: "example/tasks",
    association: { task: "child" },
  };
  const prepare: NonNullable<Delivery["prepareSession"]> = vi.fn(
    async (placement) => {
      expect(placement.source).toEqual({ channelId: "channel", root });
      expect(placement.conversation).toEqual({ channelId: "channel", root });
      return { session };
    },
  );
  const call = vi.fn(async () => "bound");
  f.added.push({
    name: "session_probe",
    description: "Read session context",
    inputSchema: { type: "object" },
    call,
  });
  const delivery = f.delivery("first thread turn");
  await f.runtime.run({ ...delivery, prepareSession: prepare });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.tool("session_probe", {});
  expect(call.mock.calls[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ channel: "channel", root, session }),
    ]),
  );
  await f.complete();
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    tags: expect.arrayContaining([["e", root, "", "reply"]]),
  });
  const agent = {
    ...delivery.agent,
    config: delivery.config,
  } as unknown as Agent;
  const place = { channelId: "channel", root };
  await vi.waitFor(() =>
    expect(f.runtime.sessionState(agent, place)).toBe("idle"),
  );
  const started = deferred<void>();
  const released = deferred<void>();
  const reset = f.runtime.session(agent, place, "new", async (change) => {
    started.resolve();
    await released.promise;
    await change();
  });
  await started.promise;
  await f.runtime.run({ ...f.delivery("during New"), prepareSession: prepare });
  expect(prepare).toHaveBeenCalledOnce();
  released.resolve();
  await reset;
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(prepare).toHaveBeenLastCalledWith(
    {
      source: { channelId: "channel", root },
      conversation: { channelId: "channel", root },
    },
    true,
  );
  await f.complete();
});
