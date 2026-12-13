import {
  mcpFailureNote,
  mcpFailures,
  NOT_OWNERS,
} from "../../features/agents/mcp-servers";
import { describe, expect, it, vi } from "vitest";
import { ReadError } from "../../features/relay/errors";
import { RESUMED_PROMPT } from "../../buzz-mcp/prompt";
import type { Agent, Delivery } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { Wire } from "./rpc";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  deferred,
  ownServers,
  fixture,
  protectedPreview,
  asSoloChat,
  inputText,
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

describe("saved threads and protection state", () => {
  type Protected = ReturnType<typeof protectedPreview>;
  const ask = async (
    f: Protected,
    protect: boolean,
    text: string,
    named?: (title: string) => void,
  ) => {
    if (!f.handle) throw new Error("Missing handle");
    const agent = protect ? f.handle : { ...f.handle, protection: undefined };
    const target = protect ? f.worker : f;
    const before = target.starts().length;
    const sent = target.sent.length;
    const published = f.publish.mock.calls.length;
    await f.runtime.run({
      ...f.delivery(text),
      agent,
      config: { workspace: "/tmp/codex-test" },
      ...(named ? { named } : {}),
    });
    await vi.waitFor(() => expect(target.starts()).toHaveLength(before + 1));
    const methods = target.sent.slice(sent).map((wire) => wire.method);
    await target.complete(before, "ok");
    await vi.waitFor(() =>
      expect(f.publish).toHaveBeenCalledTimes(published + 1),
    );
    return methods;
  };
  const resumed = (methods: (string | undefined)[]) =>
    methods.includes("thread/resume");

  it("starts a new thread under a replacement protection state", async () => {
    const f = protectedPreview();
    try {
      expect(resumed(await ask(f, true, "one"))).toBe(false);
      expect(resumed(await ask(f, true, "two"))).toBe(true);
      await f.runtime.retire(pubkey);
      f.replace("generation-2");
      expect(resumed(await ask(f, true, "three"))).toBe(false);
      expect(resumed(await ask(f, true, "four"))).toBe(true);
      await f.runtime.retire(pubkey);
      f.replace("generation-1");
      expect(resumed(await ask(f, true, "five"))).toBe(false);
    } finally {
      f.runtime.dispose();
    }
  });

  it("never resumes an unprotected thread under protection or the reverse", async () => {
    const f = protectedPreview();
    try {
      expect(resumed(await ask(f, false, "open"))).toBe(false);
      expect(resumed(await ask(f, false, "again"))).toBe(true);
      await f.runtime.retire(pubkey);
      expect(resumed(await ask(f, true, "guarded"))).toBe(false);
      await f.runtime.retire(pubkey);
      f.replace("generation-1");
      expect(resumed(await ask(f, true, "guarded again"))).toBe(true);
      await f.runtime.retire(pubkey);
      expect(resumed(await ask(f, false, "open again"))).toBe(false);
    } finally {
      f.runtime.dispose();
    }
  });

  it("does not title a Solo chat again when its protection state changes", async () => {
    const f = protectedPreview();
    asSoloChat(f);
    const named = vi.fn();
    try {
      await ask(f, true, "guarded", named);
      await f.runtime.retire(pubkey);
      expect(resumed(await ask(f, false, "open", named))).toBe(false);
      expect(
        f.sent.filter(
          (wire) =>
            wire.method === "thread/start" &&
            (wire.params as { ephemeral?: boolean }).ephemeral,
        ),
      ).toEqual([]);
      expect(named).not.toHaveBeenCalled();
    } finally {
      f.runtime.dispose();
    }
  });

  it("retires an idle protected agent without cleaning through its closing connection", async () => {
    const f = protectedPreview();
    try {
      await ask(f, true, "one");
      const closing = deferred<void>();
      const end = f.worker.process.end.getMockImplementation();
      f.worker.process.end.mockImplementationOnce(async () => {
        await closing.promise;
        await end?.();
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const retiring = f.runtime.retire(pubkey);
      await vi.waitFor(() =>
        expect(f.worker.process.end).toHaveBeenCalledOnce(),
      );
      closing.resolve();
      // Retirement settles only after the agent's stop has let go.
      await retiring;
      expect(error).not.toHaveBeenCalled();
    } finally {
      f.runtime.dispose();
    }
  });

  it("refuses to compact a thread saved under another protection state", async () => {
    const f = protectedPreview();
    try {
      await ask(f, true, "one");
      await f.runtime.retire(pubkey);
      f.replace("generation-2");
      await expect(
        f.runtime.session(f.agent, { channelId: "channel", root }, "compact"),
      ).rejects.toThrow("There is no session here to compact yet.");
    } finally {
      f.runtime.dispose();
    }
  });
});

it("stops a protected worker that served only a preview once its agent goes", async () => {
  const f = protectedPreview();
  await f.runtime.preview(f.agent);
  f.runtime.sync([]);
  await vi.waitFor(() => expect(f.worker.process.end).toHaveBeenCalledOnce());
});

it("still offers the listed models when the configured one is not listed", async () => {
  const f = fixture();
  const agent = {
    key: pubkey,
    pubkey,
    config: { workspace: "/tmp/codex-test", model: "newer-model" },
  } as Agent;
  const { current, models } = await f.runtime.preview(agent);
  expect(current).toBe("newer-model");
  expect(models.map((model) => [model.id, model.efforts.length])).toEqual([
    ["newer-model", 0],
    ["test-model", 3],
    ["deep-model", 2],
  ]);
});
it("previews each model at the configured effort when it has it", async () => {
  const f = fixture();
  const agent = {
    key: pubkey,
    pubkey,
    config: { workspace: "/tmp/codex-test", effort: "low" },
  } as Agent;
  const { models } = await f.runtime.preview(agent);
  expect(models.map((model) => model.effort)).toEqual(["low", "high"]);
});
it.each([
  ["", "", "test-model", "medium"],
  ["test-model", "high", "test-model", "high"],
  ["deep-model", "", "deep-model", "high"],
])(
  "resolves Buzz model %s and thinking %s independently of local Codex preferences",
  async (model, effort, expected, expectedEffort) => {
    const f = fixture([], undefined, false, {
      model: "deep-model",
      model_reasoning_effort: "xhigh",
    });
    const delivery = {
      ...f.delivery("work"),
      config: { workspace: "/tmp/codex-test", model, effort },
    };
    const preview = await f.runtime.preview({
      key: pubkey,
      pubkey,
      config: delivery.config,
    } as Agent);
    expect(preview.current).toBe(expected);
    expect(preview.models.find((row) => row.id === expected)?.effort).toBe(
      expectedEffort,
    );
    await f.runtime.run(delivery);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.starts()[0]?.params).toMatchObject({
      model: expected,
      effort: expectedEffort,
    });
    expect(
      f.sent.find((wire) => wire.method === "thread/start")?.params,
    ).toMatchObject({ model: expected });
  },
);
it("ends a turn's input with the notes plugins left for it in its channel", async () => {
  const f = fixture();
  const delivery = f.delivery("@Codex go on");
  const notes = vi.fn((at: string) =>
    at === "channel" ? ["(I interrupted your reply)"] : [],
  );
  await f.runtime.run({
    ...delivery,
    agent: { ...delivery.agent, notes },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  expect(params.input[0]?.text).toMatch(
    /<\/buzz-event>\n\n\(I interrupted your reply\)/,
  );
  // Its context names the membership, which its usage is read by.
  expect(params.input[0]?.text).toContain(
    `{"agent":"${delivery.agent.key}","channel_id"`,
  );
  expect(notes).toHaveBeenCalledOnce();
  expect(notes).toHaveBeenCalledWith("channel", root);
});
it("ends a turn's input with plugins' instructions, once", async () => {
  const f = fixture();
  const delivery = f.delivery("@Codex go on");
  await f.runtime.run({
    ...delivery,
    agent: {
      ...delivery.agent,
      instructions: () => [{ plugin: "acme.dibs", text: "Run dibs_check." }],
    },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  const text = params.input[0]?.text ?? "";
  expect(text.match(/<plugin-instructions /g)).toHaveLength(1);
  expect(text).toMatch(
    /<\/buzz-event>\n\n<plugin-instructions plugin="acme\.dibs">\nRun dibs_check\.\n<\/plugin-instructions>/,
  );
});

it("ends a turn's input with its conversation's instructions, keyed as its notes are", async () => {
  const f = fixture();
  const delivery = f.delivery("@Codex go on");
  const conversationInstructions = vi.fn(() => ({
    plugin: "acme.tasks",
    text: "Review only.",
  }));
  const notes = vi.fn(() => []);
  await f.runtime.run({
    ...delivery,
    agent: { ...delivery.agent, notes, conversationInstructions },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  expect(params.input[0]?.text).toMatch(
    /<owner-instructions source="acme\.tasks">\n[\s\S]*\n\nReview only\.\n<\/owner-instructions>/,
  );
  expect(notes).toHaveBeenCalledOnce();
  expect(conversationInstructions).toHaveBeenCalledWith(
    ...(notes.mock.calls[0] as unknown[]),
  );
});

it("hands a turn the notes plugins left while it was being prepared", async () => {
  const f = fixture();
  const delivery = f.delivery("@Codex go on");
  const pending: Record<string, string[]> = {};
  const notes = vi.fn((at: string) => (pending[at] ?? []).splice(0));
  const reading = deferred<void>();
  f.read.mockImplementationOnce(async () => {
    await reading.promise;
    return [];
  });
  await f.runtime.run({ ...delivery, agent: { ...delivery.agent, notes } });
  await vi.waitFor(() => expect(f.read).toHaveBeenCalled());
  pending.channel = ["(I interrupted your reply)"];
  reading.resolve();
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  expect(params.input[0]?.text).toMatch(
    /<\/buzz-event>\n\n\(I interrupted your reply\)/,
  );
  expect(pending.channel).toEqual([]);
});
it("tells a turn a reload stopped to carry on where it left off", async () => {
  const f = fixture();
  const fresh = f.delivery("@Codex fix the build");
  await f.runtime.run({
    ...fresh,
    trigger: { ...fresh.trigger, resumed: true } as Delivery["trigger"],
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  expect(params.input[0]?.text).toContain("fix the build");
  expect(params.input[0]?.text).toContain(RESUMED_PROMPT);
});
it.each([
  [undefined, "auto"],
  ["detailed", undefined],
  ["none", undefined],
])(
  "asks for reasoning summaries unless the user set %s",
  async (setting, expected) => {
    const f = fixture([], undefined, false, {
      ...(setting ? { model_reasoning_summary: setting } : {}),
    });
    await f.runtime.run(f.delivery("@Codex think"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const [start] = f.starts();
    const params = start?.params as { summary?: string } | undefined;
    expect(params?.summary).toBe(expected);
  },
);
it("starts and resumes a thread with the owner's MCP servers through the saved settings", async () => {
  const f = fixture();
  const mcpServers = {
    servers: [
      {
        name: "docs",
        enabled: true,
        slot: "0000000000000001",
        transport: "http",
        url: "https://docs.test/mcp",
        headers: ["TOKEN"],
      },
      {
        name: "idle",
        enabled: false,
        slot: "0000000000000002",
        transport: "stdio",
        command: "idle",
        args: [],
        env: [],
      },
    ],
    enabledInherited: ["company.tools"],
  };
  const turn = (text: string) => {
    const d = f.delivery(text);
    return { ...d, config: { ...(d.config as object), mcpServers } };
  };
  const expected = {
    "company.tools": { command: "secret-tool", enabled: true },
    docs: { url: "https://docs.test/mcp", http_headers: { TOKEN: "t0ken" } },
  };
  await f.runtime.run(turn("@Codex first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const start = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as { config: { mcp_servers: unknown } };
  expect(start.config.mcp_servers).toMatchObject(expected);
  expect(start.config.mcp_servers).not.toHaveProperty("idle");
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await f.runtime.run(turn("@Codex second"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const resume = f.sent.find((wire) => wire.method === "thread/resume")
    ?.params as { config: { mcp_servers: unknown } };
  expect(resume.config.mcp_servers).toMatchObject(expected);
  // The values go in the thread's config, never in the process env.
  expect(f.spawn.mock.calls.some(([, options]) => options?.mcpSlots)).toBe(
    false,
  );
  expect(f.starts()[0]?.params).not.toHaveProperty(
    "additionalContext.buzz\\.mcp",
  );
});
it("leaves a Codex config server's name to it even when it's turned off", async () => {
  const f = fixture();
  ownServers["off-tools"] = { command: "off-tool", enabled: false, url: null };
  const mcpServers = {
    servers: [
      {
        name: "off-tools",
        enabled: true,
        slot: "0000000000000001",
        transport: "stdio",
        command: "agent-tool",
        args: [],
        env: [],
      },
    ],
    enabledInherited: [],
  };
  const d = f.delivery("@Codex first");
  await f.runtime.run({
    ...d,
    config: { ...(d.config as object), mcpServers },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const start = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as { config: { mcp_servers: Record<string, unknown> } };
  expect(start.config.mcp_servers["off-tools"]).toEqual({
    command: "off-tool",
    enabled: false,
  });
});
it("tells the agent and its owner which of its servers failed to start", async () => {
  const f = fixture();
  f.mcpStartup.set(
    "docs",
    "MCP client for `docs` failed to start: MCP startup failed: t0ken refused",
  );
  f.mcpStartup.set("company.tools", "the user's own");
  const mcpServers = {
    servers: [
      {
        name: "docs",
        enabled: true,
        slot: "0000000000000001",
        transport: "http",
        url: "https://docs.test/mcp",
        headers: ["TOKEN"],
      },
    ],
    enabledInherited: [],
  };
  const d = f.delivery("@Codex first");
  await f.runtime.run({
    ...d,
    config: { ...(d.config as object), mcpServers },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const failed = { docs: "[redacted] refused" };
  expect(mcpFailures(d.agent.pubkey)).toEqual(failed);
  expect(f.starts()[0]?.params).toMatchObject({
    additionalContext: {
      "buzz.mcp": { kind: "application", value: mcpFailureNote(failed) },
    },
  }); // Fixed by the next message: its resumed thread starts it again.
  f.mcpStartup.delete("docs");
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  const next = f.delivery("@Codex second");
  await f.runtime.run({
    ...next,
    config: { ...(next.config as object), mcpServers },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.sent.some((wire) => wire.method === "thread/resume")).toBe(true);
  expect(mcpFailures(d.agent.pubkey)).toEqual({});
  expect(f.starts()[1]?.params).not.toHaveProperty(
    "additionalContext.buzz\\.mcp",
  );
});
it("starts none of the user's servers while the agent's list is paused", async () => {
  const f = fixture();
  const d = f.delivery("@Codex first");
  await f.runtime.run({
    ...d,
    config: { ...(d.config as object), mcpPaused: NOT_OWNERS },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const start = f.sent.find((wire) => wire.method === "thread/start")
    ?.params as { config: { mcp_servers: unknown } };
  expect(start.config.mcp_servers).toEqual({
    "company.tools": { command: "secret-tool", enabled: false },
  });
});
it("asks for reasoning summaries on a resumed turn", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("@Codex first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await f.runtime.run(f.delivery("@Codex second"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.sent.some((wire) => wire.method === "thread/resume")).toBe(true);
  expect(f.starts()[1]?.params).toMatchObject({ summary: "auto" });
});
it("asks for reasoning summaries on a standalone watch turn", async () => {
  const f = fixture();
  f.attention.on = true;
  f.objects.set("interest/ops", { type: "interest", instructions: "Watch" });
  const watch = {
    type: "event",
    enabled: true,
    interest_id: "ops",
    since: 0,
    channels: "all",
    kinds: [9],
  } as const;
  f.objects.set("watch/deploys", watch);
  const base = f.delivery("someone else's message");
  if (base.trigger.type !== "mention") throw new Error("Expected mention");
  const event = { ...base.trigger.event, pubkey: "f".repeat(64) };
  f.wake({
    ...base,
    trigger: { type: "watch", event, slug: "watch/deploys", watch },
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(f.starts()[0]?.params).toMatchObject({ summary: "auto" });
  await f.complete(0, "");
});
it("starts a turn at the effort its owner picked when the model supports it", async () => {
  const f = fixture();
  await f.runtime.run({ ...f.delivery("@Codex hard"), effort: "high" });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("@Codex other", "e".repeat(64)),
    effort: "max",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(
    f.starts().map((wire) => (wire.params as { effort?: string }).effort),
  ).toEqual(["high", "low"]);
});
it("starts a turn on the model its owner picked, at an effort that model supports", async () => {
  const f = fixture();
  const run = async (
    thread: string,
    pick: { model?: string; effort?: string },
  ) => {
    const before = f.starts().length;
    await f.runtime.run({ ...f.delivery("@Codex", thread), ...pick });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(before + 1));
  };
  await run("a".repeat(64), { model: "deep-model", effort: "xhigh" });
  // The configured `low` is not one of its levels, so it runs at its default.
  await run("b".repeat(64), { model: "deep-model" });
  // A model Codex no longer lists falls back to the agent's own.
  await run("c".repeat(64), { model: "gone-model" });
  expect(
    f.starts().map((wire) => {
      const { model, effort } = wire.params as {
        model: string;
        effort: string;
      };
      return { model, effort };
    }),
  ).toEqual([
    { model: "deep-model", effort: "xhigh" },
    { model: "deep-model", effort: "high" },
    { model: "test-model", effort: "low" },
  ]);
});
it("starts a routed turn on its route's choice, and nothing when it was stopped", async () => {
  const f = fixture();
  const route = vi.fn(async () => ({ model: "deep-model", effort: "xhigh" }));
  await f.runtime.run({ ...f.delivery("@Codex", "a".repeat(64)), route });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(route).toHaveBeenCalledTimes(1);
  expect(f.starts()[0]?.params).toMatchObject({
    model: "deep-model",
    effort: "xhigh",
  });
  const stopped = vi.fn(async () => undefined);
  await f.runtime.run({
    ...f.delivery("@Codex", "b".repeat(64)),
    route: stopped,
  });
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  await f.runtime.run(f.delivery("@Codex next", "c".repeat(64)));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  // The next turn Codex starts is the plain one.
  expect(JSON.stringify(f.starts()[1]?.params)).toContain("@Codex next");
});
it("shows a saved route no router offers as Codex's default", async () => {
  const f = fixture();
  const agent = {
    key: pubkey,
    pubkey,
    config: { workspace: "/tmp/codex-test", model: "route:gone" },
  } as Agent;
  expect((await f.runtime.preview(agent)).current).toBe("test-model");
});
it("runs a mid-turn pick that differs from the running turn as the next turn instead of steering", async () => {
  const f = fixture();
  const settings = (wire: Wire) => {
    const { threadId, model, effort } = wire.params as Record<string, string>;
    return { threadId, model, effort };
  };
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("deeper"),
    model: "deep-model",
    effort: "xhigh",
  });
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  // An effort pick alone queues too, on the agent's own model.
  await f.runtime.run({ ...f.delivery("harder"), effort: "high" });
  await f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(0);
  expect(f.starts().map(settings)).toEqual([
    { threadId: "thread-1", model: "test-model", effort: "low" },
    { threadId: "thread-1", model: "deep-model", effort: "xhigh" },
    { threadId: "thread-1", model: "test-model", effort: "high" },
  ]);
  f.complete(2, "THIRD");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(3));
  expect(
    f.publish.mock.calls.map(([event]) => (event as EventData).content),
  ).toEqual(["FIRST", "SECOND", "THIRD"]);
});
it("steers plain follow-ups behind a queued differing pick into that turn once it starts", async () => {
  const f = fixture();
  const steers = () => f.sent.filter((wire) => wire.method === "turn/steer");
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({ ...f.delivery("deeper"), model: "deep-model" });
  // Steering "plain" now would run it before "deeper", so it waits to join it.
  await f.runtime.run(f.delivery("plain"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(steers()).toHaveLength(0);
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(steers()).toHaveLength(1));
  await f.runtime.run(f.delivery("later"));
  await vi.waitFor(() => expect(steers()).toHaveLength(2));
  expect(f.starts()).toHaveLength(2);
  expect(JSON.stringify(f.starts()[1]?.params)).toContain("deeper");
  expect(JSON.stringify(f.starts()[1]?.params)).toContain(
    '"model":"deep-model"',
  );
  expect(JSON.stringify(steers()[0]?.params)).toContain("plain");
  expect(JSON.stringify(steers()[1]?.params)).toContain("later");
  f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  expect(
    f.publish.mock.calls.map(([event]) => (event as EventData).content),
  ).toEqual(["FIRST", "SECOND"]);
});
it("steers a mid-turn message whose pick matches the running turn, or has none", async () => {
  const f = fixture();
  await f.runtime.run({
    ...f.delivery("first"),
    model: "test-model",
    effort: "low",
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.runtime.run({
    ...f.delivery("same"),
    model: "test-model",
    effort: "low",
  });
  await f.runtime.run(f.delivery("plain"));
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      2,
    ),
  );
  f.complete();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.starts()).toHaveLength(1);
});
it("dates a binding by the latest message it took in or turn it ended", async () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture();
  const at = () => f.runtime.conversations(pubkey)[0]?.at;
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(at()).toBe(1_000));
  now = 2_000;
  await f.runtime.run(f.delivery("steered"));
  await vi.waitFor(() => expect(at()).toBe(2_000));
  now = 3_000;
  f.complete();
  await vi.waitFor(() => expect(at()).toBe(3_000));
});
it("serializes owner follow-ups and routes tool replies to the latest accepted request", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const gate = deferred<EventData[]>();
  f.read.mockImplementationOnce(() => gate.promise);
  const a = f.runtime.run(f.delivery("🤖 @Codex FIRST_STEER"));
  const b = f.runtime.run(f.delivery("SECOND_STEER"));
  try {
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
    expect(f.publish).not.toHaveBeenCalled();
  } finally {
    gate.resolve([]);
  }
  await Promise.all([a, b]);
  await vi.waitFor(() =>
    expect(f.sent.filter((w) => w.method === "turn/steer")).toHaveLength(2),
  );
  // Each mention counts as working until the turn it was steered into answers.
  let settled = 0;
  for (const [done] of f.workingUntil.mock.calls)
    void Promise.resolve(done).then(() => settled++);
  expect(f.workingUntil).toHaveBeenCalledTimes(3);
  // A macrotask lets every pending promise chain finish first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(0);
  f.complete();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(settled).toBe(3));
  const steering = f.sent.filter((wire) => wire.method === "turn/steer");
  expect(JSON.stringify(steering[0]?.params)).toContain("FIRST_STEER");
  expect(JSON.stringify(steering[1]?.params)).toContain("SECOND_STEER");
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    tags: expect.arrayContaining([["e", "c".repeat(64), "", "reply"]]),
  });
});
it("starts a turn without history when the history read times out", async () => {
  const f = fixture();
  f.read.mockRejectedValue(
    new ReadError("unavailable", "Relay read timed out"),
  );
  await f.runtime.run(f.delivery("FIRST_REQUEST"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.starts()[0]?.params)).toContain("FIRST_REQUEST");
  f.complete();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({ content: "DONE" });
});
it("accepts a steer without history when the history read times out", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("FIRST_REQUEST"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  // The native transport rejects with its own message, not a ReadError.
  f.read.mockRejectedValue("Relay request could not be confirmed");
  await f.runtime.run(f.delivery("STEER_REQUEST"));
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      1,
    ),
  );
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(
    JSON.stringify(f.sent.find((wire) => wire.method === "turn/steer")?.params),
  ).toContain("STEER_REQUEST");
  f.complete();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({ content: "DONE" });
});
it("still fails a turn whose history read is denied", async () => {
  const f = fixture();
  f.read.mockRejectedValue(new ReadError("denied", "Relay read failed (403)"));
  await f.runtime.run(f.delivery("FIRST_REQUEST"));
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: "Codex could not finish: Relay read failed (403).",
  });
  expect(f.starts()).toHaveLength(0);
});
it("cuts delayed history messages off before the request while applying current edits", async () => {
  const f = fixture();
  const first = f.delivery("CURRENT_REQUEST");
  if (!("event" in first.trigger)) throw new Error("Expected a mention");
  first.trigger.event.tags.push(["ms", "300"]);
  const gate = deferred<EventData[]>();
  const previous: EventData = {
    ...first.trigger.event,
    id: "6".repeat(64),
    content: "EARLIER_MESSAGE",
    tags: [
      ...first.trigger.event.tags.filter(([key]) => key !== "ms"),
      ["ms", "100"],
    ],
  };
  const edit = (id: string, ms: string, content: string): EventData => ({
    ...previous,
    id: id.repeat(64),
    kind: 40003,
    content,
    tags: [
      ["h", "channel"],
      ["e", previous.id],
      ["ms", ms],
    ],
  });
  f.read
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValueOnce([
      edit("f", "250", "EARLIER_EDIT"),
      edit("e", "350", "FUTURE_EDIT"),
    ]);
  await f.runtime.run(first);
  const later = f.delivery("LATER_REQUEST");
  if (!("event" in later.trigger)) throw new Error("Expected a mention");
  later.trigger.event.tags.push(["ms", "400"]);
  try {
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(1));
    await f.runtime.run(later);
    expect(f.starts()).toHaveLength(0);
  } finally {
    gate.resolve([
      previous,
      { ...first.trigger.event, id: "0".repeat(64), content: "TIE_BEFORE" },
      first.trigger.event as EventData,
      { ...first.trigger.event, id: "9".repeat(64), content: "TIE_AFTER" },
      later.trigger.event as EventData,
    ]);
  }
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      1,
    ),
  );
  const params = f.starts()[0]?.params as { input: { text: string }[] };
  const history = params.input[0]?.text.match(
    /<thread-context>\n([\s\S]*?)\n<\/thread-context>/,
  )?.[1];
  expect(history).toBeDefined();
  expect(
    JSON.parse(history ?? "{}").messages.map(
      (message: { content: string }) => message.content,
    ),
  ).toEqual(["FUTURE_EDIT", "TIE_BEFORE"]);
  expect(
    JSON.stringify(f.sent.find((wire) => wire.method === "turn/steer")?.params),
  ).toContain("LATER_REQUEST");
  await f.complete();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
});

it.each([
  { channelType: "dm", scope: "thread", whole: true },
  { channelType: "stream", scope: "channel", whole: false },
  { channelType: "stream", scope: "thread", whole: false },
])(
  "defaults Buzz reads to the latest conversation in $channelType/$scope",
  async ({ channelType, scope, whole }) => {
    const f = fixture();
    vi.spyOn(f.snapshot.session.channels, "list").mockReturnValue({
      status: "ready",
      channels: [{ id: "channel", name: "test", channelType }],
    });
    const otherRoot = "e".repeat(64);
    f.delivery("OTHER_THREAD_CONTEXT", otherRoot);
    const first = f.delivery("CURRENT_REQUEST");
    await f.runtime.run({
      ...first,
      config: { ...(first.config as object), scope },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const initial = JSON.stringify((await f.tool("read", {}))?.result);
    expect(initial).toContain("CURRENT_REQUEST");
    expect(initial.includes("OTHER_THREAD_CONTEXT")).toBe(whole);
    const latest = f.delivery(
      "LATEST_REQUEST",
      scope === "thread" && !whole ? root : otherRoot,
    );
    await f.runtime.run({
      ...latest,
      config: { ...(latest.config as object), scope },
    });
    await vi.waitFor(() =>
      expect(
        f.sent.filter((wire) => wire.method === "turn/steer"),
      ).toHaveLength(1),
    );
    const after = JSON.stringify((await f.tool("read", {}))?.result);
    expect(after).toContain("LATEST_REQUEST");
    expect(after.includes("CURRENT_REQUEST")).toBe(whole || scope === "thread");
    expect(after.includes("OTHER_THREAD_CONTEXT")).toBe(
      whole || scope === "channel",
    );
    await f.complete();
    await vi.waitFor(() =>
      expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
    );
  },
);
it("cleans background terminals on server interruption and permits same-thread recovery", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("work"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.interrupt();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Interrupted"),
  );
  expect(
    f.sent.some((wire) => wire.method === "thread/backgroundTerminals/clean"),
  ).toBe(true);
  expect(f.starts()).toHaveLength(1);
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: expect.stringContaining("turn was interrupted"),
  });
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: false,
    error: "Codex’s turn was interrupted",
  });
  await f.runtime.run(f.delivery("recover"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  f.complete();
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  expect(f.sent.filter((wire) => wire.method === "thread/resume")).toHaveLength(
    1,
  );
});
it("registers a stopper that interrupts the turn it is running", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(interruptible).toHaveBeenCalledTimes(1);
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(0);
  await interruptible.mock.calls[0]?.[0]();
  const sent = f.sent.filter((wire) => wire.method === "turn/interrupt");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.params).toEqual({
    threadId: (f.starts()[0]?.params as { threadId: string } | undefined)
      ?.threadId,
    turnId: "turn-1",
  });
});

it("refuses to stop a request still waiting for its turn, and leaves the running turn alone", async () => {
  const f = fixture();
  const running = vi.fn<NonNullable<Delivery["interruptible"]>>();
  const waiting = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("first"), interruptible: running });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  // Another model cannot be steered in, so it waits for the turn to end.
  await f.runtime.run({
    ...f.delivery("deeper"),
    model: "deep-model",
    interruptible: waiting,
  });
  await expect(waiting.mock.calls[0]?.[0]()).rejects.toThrow(
    "Codex has not started on this message yet",
  );
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(0);
  // The turn it did not stop ends as any other.
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({ content: "FIRST" });
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(0);
  f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
});

it("refuses to stop a request queued behind a finished turn that is still cleaning up", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "thread/unsubscribe")).toBe(
      true,
    ),
  );
  const waiting = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("second"), interruptible: waiting });
  await expect(waiting.mock.calls[0]?.[0]()).rejects.toThrow(
    "Codex has not started on this message yet",
  );
  // The request it did not stop runs once the finished turn lets go.
  cleanup.resolve();
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(0);
  f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
});

it("takes messages that arrive behind a queued turn into it once it starts", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "thread/unsubscribe")).toBe(
      true,
    ),
  );
  // "missed" arrives as the turn ends, so it queues; the rest wait behind it.
  await f.runtime.run(f.delivery("missed"));
  await f.runtime.run(f.delivery("then"));
  await f.runtime.run(f.delivery("last"));
  cleanup.resolve();
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      2,
    ),
  );
  expect(f.starts()).toHaveLength(2);
  expect(inputText(f.starts()[1])).toContain("missed");
  const steered = f.sent
    .filter((wire) => wire.method === "turn/steer")
    .map((wire) => JSON.stringify(wire.params));
  expect(steered[0]).toContain("then");
  expect(steered[1]).toContain("last");
  f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  expect(f.starts()).toHaveLength(2);
});

it("takes messages behind one that missed the ending turn into its turn", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  await f.complete(0, "FIRST");
  // All three were already behind the turn that ended, so "missed" starts
  // the next one and the others join it.
  await Promise.all(
    ["missed", "then", "last"].map((text) => f.runtime.run(f.delivery(text))),
  );
  cleanup.resolve();
  await vi.waitFor(() =>
    expect(f.sent.filter((wire) => wire.method === "turn/steer")).toHaveLength(
      2,
    ),
  );
  expect(f.starts()).toHaveLength(2);
  expect(inputText(f.starts()[1])).toContain("missed");
  const steered = f.sent
    .filter((wire) => wire.method === "turn/steer")
    .map((wire) => JSON.stringify(wire.params));
  expect(steered[0]).toContain("then");
  expect(steered[1]).toContain("last");
});

it("starts a turn for a message that joined a turn that failed to start", async () => {
  const f = fixture();
  await f.runtime.run(f.delivery("first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const cleanup = deferred<void>();
  f.held.set("thread/unsubscribe", cleanup.promise);
  await f.complete(0, "FIRST");
  await f.runtime.run(f.delivery("missed"));
  await f.runtime.run(f.delivery("then"));
  f.failures.set("turn/start", "model busy");
  cleanup.resolve();
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(inputText(f.starts()[1])).toContain("missed");
  expect(inputText(f.starts()[2])).toContain("then");
  expect(f.sent.some((wire) => wire.method === "turn/steer")).toBe(false);
  expect(
    f.publish.mock.calls.map(([event]) => (event as EventData).content),
  ).not.toContainEqual(expect.stringContaining("Steering was not accepted"));
});

it("sends one interrupt for stops pressed together, and settles each with it", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const accepted = deferred<void>();
  f.held.set("turn/interrupt", accepted.promise);
  const stop = interruptible.mock.calls[0]?.[0];
  const first = stop?.();
  const second = stop?.();
  await vi.waitFor(() =>
    expect(
      f.sent.filter((wire) => wire.method === "turn/interrupt"),
    ).toHaveLength(1),
  );
  accepted.resolve();
  await expect(first).resolves.toBeUndefined();
  await expect(second).resolves.toBeUndefined();
  await vi.waitFor(
    () => expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Stopped"),
    { timeout: 3_000 },
  );
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(1);
  expect(f.publish).not.toHaveBeenCalled();
});

it("runs a message sent while a stopped turn is ending as the next turn, not steered into it", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const accepted = deferred<void>();
  f.held.set("turn/interrupt", accepted.promise);
  const stopping = interruptible.mock.calls[0]?.[0]();
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true),
  );
  await f.runtime.run(f.delivery("after"));
  // It waits for the stopped turn to end, as a turn of its own.
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Starting"),
  );
  accepted.resolve();
  await stopping;
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2), {
    timeout: 3_000,
  });
  expect(f.sent.some((wire) => wire.method === "turn/steer")).toBe(false);
  expect(inputText(f.starts()[1])).toContain("after");
  f.complete(1, "AFTER");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({ content: "AFTER" });
});

it("rejects a stop Codex does not take, and still reports the turn's interruption", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.failing.add("turn/interrupt");
  await expect(interruptible.mock.calls[0]?.[0]()).rejects.toThrow(
    "turn/interrupt failed",
  );
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(1);
  // The turn is interrupted anyway, without the owner having stopped it.
  f.interrupt();
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Interrupted"),
  );
  expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
    content: expect.stringContaining("turn was interrupted"),
  });
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: false,
    error: "Codex’s turn was interrupted",
  });
});

it("sends nothing when asked to stop a request whose turn has finished", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "DONE");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  await expect(interruptible.mock.calls[0]?.[0]()).resolves.toBeUndefined();
  expect(
    f.sent.filter((wire) => wire.method === "turn/interrupt"),
  ).toHaveLength(0);
});

it("ends a turn the owner stopped as stopped, not as an interruption failure", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await interruptible.mock.calls[0]?.[0]();
  // The stopped turn lets its shells linger a second before it settles.
  await vi.waitFor(
    () => expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Stopped"),
    { timeout: 3_000 },
  );
  for (const method of [
    "thread/backgroundTerminals/clean",
    "thread/backgroundTerminals/list",
  ])
    expect(f.sent.some((wire) => wire.method === method)).toBe(true);
  expect(f.publish).not.toHaveBeenCalled();
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: true,
    stopped: true,
  });
});

it("does not report a stop that Codex's turn finished before taking", async () => {
  const f = fixture();
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const accepted = deferred<void>();
  f.held.set("turn/interrupt", accepted.promise);
  const stopping = interruptible.mock.calls[0]?.[0]();
  await vi.waitFor(() =>
    expect(f.sent.some((wire) => wire.method === "turn/interrupt")).toBe(true),
  );
  // The turn completes on its own before the interrupt lands.
  await f.complete(0, "");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  accepted.resolve();
  await stopping;
  await expect(f.workingUntil.mock.calls[0]?.[0]).resolves.toEqual({
    ok: true,
  });
});

it("keeps looking for shells for a moment after a stopped turn, and ends one that shows up late", async () => {
  const late: unknown[] = [];
  const f = fixture(late, Promise.resolve());
  const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
  await f.runtime.run({ ...f.delivery("work"), interruptible });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await interruptible.mock.calls[0]?.[0]();
  const terminates = () =>
    f.sent.filter(
      (wire) => wire.method === "thread/backgroundTerminals/terminate",
    );
  // Codex hands the shell over only after the turn has ended.
  await vi.waitFor(() =>
    expect(
      f.sent.filter((wire) => wire.method === "thread/backgroundTerminals/list")
        .length,
    ).toBeGreaterThan(0),
  );
  expect(f.runtime.sessions(pubkey)[0]?.status).not.toBe("Stopped");
  late.push({ processId: "77" });
  await vi.waitFor(() => expect(terminates()).toHaveLength(1));
  expect(terminates()[0]?.params).toMatchObject({ processId: "77" });
  // The stopped turn lets its shells linger a second before it settles.
  await vi.waitFor(
    () => expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Stopped"),
    { timeout: 3_000 },
  );
  expect(f.publish).not.toHaveBeenCalled();
});

it("closes a native process returned after runtime disposal", async () => {
  const f = fixture();
  const gate = deferred<Awaited<ReturnType<typeof f.spawn>>>();
  const started = deferred<void>();
  const original = f.spawn.getMockImplementation();
  f.spawn.mockImplementationOnce(async (id, options) => {
    await original?.(id, options);
    started.resolve();
    return gate.promise;
  });
  await f.runtime.run(f.delivery("work"));
  await started.promise;
  f.runtime.dispose();
  try {
    expect(f.starts()).toHaveLength(0);
  } finally {
    gate.resolve(f.process);
  }
  await f.exits.promise;
  expect(f.starts()).toHaveLength(0);
  expect(f.process.end).toHaveBeenCalled();
  expect(f.publish).not.toHaveBeenCalled();
});
it("ignores non-owner messages without spawning", async () => {
  const f = fixture();
  const other = f.delivery("work");
  if ("event" in other.trigger) other.trigger.event.pubkey = "f".repeat(64);
  const ignored = vi.fn();
  await f.runtime.run({ ...other, ignored });
  // No reason, so no note for its owner.
  expect(ignored).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.publish).not.toHaveBeenCalled();
});
