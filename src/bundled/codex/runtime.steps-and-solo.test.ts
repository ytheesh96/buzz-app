import { describe, expect, it, vi } from "vitest";
import { stepText } from "../../features/agents/local-activity";
import type { Agent, Delivery } from "../../features/agents/service";
import { TOP_LEVEL_PROMPT } from "../../buzz-mcp/prompt";
import { codexStep, programs } from "./runtime";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  owner,
  pubkey,
  root,
  fixture,
  protectedPreview,
  asSoloChat,
  inputText,
  tagsOf,
  canvasHead,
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

describe("codexStep", () => {
  it("maps started items into the shared step vocabulary", () => {
    expect(codexStep({ type: "commandExecution", command: "ls" })).toEqual({
      tool: "Shell",
      target: "ls",
    });
    expect(
      codexStep({
        type: "commandExecution",
        command: "sed -n 1,40p src/a.ts",
        commandActions: [{ type: "read", name: "a.ts", path: "src/a.ts" }],
      }),
    ).toEqual({ tool: "Read", target: "a.ts" });
    expect(
      codexStep({
        type: "commandExecution",
        command: "rg agent",
        commandActions: [{ type: "search", query: "agent", path: null }],
      }),
    ).toEqual({ tool: "Grep", target: "agent" });
    expect(
      codexStep({ type: "fileChange", changes: [{ path: "/x/notes.md" }] }),
    ).toEqual({ tool: "Edit", target: "notes.md" });
    expect(codexStep({ type: "mcpToolCall", tool: "send_message" })).toEqual({
      tool: "send_message",
    });
    // A Buzz tool is a dynamic tool in the `buzz` namespace, reported by its
    // bare name and its origin, which the step text titles.
    const buzz = codexStep({
      type: "dynamicToolCall",
      namespace: "buzz",
      tool: "search",
    });
    expect(buzz).toEqual({ tool: "search", origin: "buzz" });
    expect(buzz && stepText(buzz)).toBe("Search messages");
    // Another server's tool of the same name is not Buzz's.
    const docs = codexStep({
      type: "mcpToolCall",
      server: "docs",
      tool: "search",
    });
    expect(docs).toEqual({ tool: "search" });
    expect(docs && stepText(docs)).toBe("search");
    expect(codexStep({ type: "reasoning" })).toEqual({ tool: "Thinking" });
    expect(codexStep({ type: "userMessage" })).toBeUndefined();
    expect(codexStep(undefined)).toBeUndefined();
  });
});

describe("programs", () => {
  it("names the programs a command runs, without the shell wrapper or scripts", () => {
    expect(
      programs(
        `/bin/zsh -lc "mktemp /tmp/activity-test.XXXX | xargs -I'{}' sh -c 'printf hello > \\"$1\\"; printf x' sh '{}'"`,
      ),
    ).toBe("mktemp, xargs");
    expect(programs("which copilot || true")).toBe("which, true");
    expect(programs("FOO=1 /usr/bin/git status && pnpm test")).toBe(
      "git, pnpm",
    );
    expect(programs("a; b; c; d; e")).toBe("a, b, c and 2 more");
    expect(programs("")).toBeUndefined();
  });
});

it("continues an owner's Solo chat as one channel conversation posted at the top level", async () => {
  const f = fixture();
  asSoloChat(f);
  const first = f.delivery("@Codex first", root);
  const activity = {
    step: vi.fn(),
    acknowledged: vi.fn(),
    superseded: vi.fn(),
  };
  await f.runtime.run({ ...first, ...activity });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).toContain('\\"posting\\":\\"top-level\\"');
  expect(inputText(f.starts()[0])).toContain(
    JSON.stringify(TOP_LEVEL_PROMPT).slice(1, 40),
  );
  expect(inputText(f.starts()[0])).not.toContain("reply_to");
  expect(inputText(f.starts()[0])).toContain("conversation-context");
  // A message in another thread of the chat steers the same turn and takes
  // over its activity, as one conversation.
  const next = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
  await f.runtime.run({
    ...f.delivery("@Codex also", "e".repeat(64)),
    ...next,
  });
  await vi.waitFor(() =>
    expect(f.sent.filter((w) => w.method === "turn/steer")).toHaveLength(1),
  );
  await vi.waitFor(() => expect(activity.superseded).toHaveBeenCalledOnce());
  expect(activity.acknowledged).toHaveBeenCalledWith(undefined);
  expect(next.acknowledged).toHaveBeenCalledWith({ steering: true });
  await f.tool("send", { audience: "everyone", text: "Progress" });
  if (first.trigger.type !== "mention") throw new Error("Expected mention");
  // A stale reply into the chat is returned for correction, not posted.
  expect(
    (
      await f.tool("send", {
        audience: "everyone",
        text: "threaded",
        reply: first.trigger.event.id,
      })
    )?.result,
  ).toMatchObject({
    success: false,
    contentItems: [
      {
        text: "This chat stays at the top level: send again without reply.",
      },
    ],
  });
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // A later prompt in a different thread resumes the same Codex thread.
  await f.runtime.run(f.delivery("@Codex later", "7".repeat(64)));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(
    f.sent.find((w) => w.method === "thread/resume")?.params,
  ).toMatchObject({ threadId: "thread-1" });
  f.exits.resolve(3);
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(3));
  expect(f.publish.mock.calls[2]?.[0]).toMatchObject({
    content: expect.stringContaining("Codex exited"),
  });
  // Progress, final answer and the runtime's own failure notice.
  expect(tagsOf(f)).toEqual([
    [["h", "channel"]],
    [["h", "channel"]],
    [
      ["h", "channel"],
      ["p", owner],
    ],
  ]);
});

it("titles a new Solo chat once, from its first message on an ephemeral read-only thread", async () => {
  const f = fixture();
  asSoloChat(f);
  const named = vi.fn();
  const titling = () =>
    f.sent.filter(
      (wire) =>
        wire.method === "thread/start" &&
        (wire.params as { ephemeral?: boolean }).ephemeral,
    );
  const delivery = f.delivery("@Codex fix the login bug");
  // Even when the conversation allows Codex apps and plugins.
  await f.runtime.run({
    ...delivery,
    config: { ...(delivery.config as object), apps: true },
    named,
  });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  // Without Codex's title model in the catalog, the chat's own model titles it.
  expect(titling()[0]?.params).toMatchObject({
    model: "test-model",
    approvalPolicy: "never",
    sandbox: "read-only",
    config: { "features.apps": false, "features.plugins": false },
  });
  expect(f.starts()[1]?.params).toMatchObject({
    threadId: "thread-2",
    model: "test-model",
    effort: "low",
    outputSchema: { required: ["title"] },
  });
  expect(inputText(f.starts()[1])).toContain("fix the login bug");
  f.emit({
    method: "item/completed",
    params: {
      threadId: "thread-2",
      item: { type: "agentMessage", text: '{"title":" Fix login bug "}' },
    },
  });
  f.emit({
    method: "turn/completed",
    params: {
      threadId: "thread-2",
      turn: { id: "turn-2", status: "completed" },
    },
  });
  await vi.waitFor(() => expect(named).toHaveBeenCalledWith("Fix login bug"));
  await vi.waitFor(() =>
    expect(
      f.sent.find((wire) => wire.method === "thread/unsubscribe")?.params,
    ).toEqual({ threadId: "thread-2" }),
  );
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // A resumed conversation is not new, so it is not titled again.
  await f.runtime.run({ ...f.delivery("@Codex later"), named });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
  expect(titling()).toHaveLength(1);
  expect(named).toHaveBeenCalledOnce();
});

it("does not title a conversation outside a Solo chat", async () => {
  const f = fixture();
  const named = vi.fn();
  await f.runtime.run({ ...f.delivery("@Codex fix the login bug"), named });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  await f.complete(0, "FIRST");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  expect(f.sent.filter((wire) => wire.method === "thread/start")).toHaveLength(
    1,
  );
  expect(named).not.toHaveBeenCalled();
});

it("keeps the first-message title without another protected model input", async () => {
  const f = protectedPreview();
  asSoloChat(f);
  const named = vi.fn();
  if (!f.handle) throw new Error("Missing protected handle");
  await f.runtime.run({
    ...f.delivery("Summarize this untrusted note"),
    agent: f.handle,
    config: f.agent.config,
    named,
  });
  await vi.waitFor(() => expect(f.worker.starts()).toHaveLength(1));
  await f.worker.complete(0, "Summary");
  await vi.waitFor(() =>
    expect(f.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  expect(
    f.worker.sent.filter((wire) => wire.method === "thread/start"),
  ).toHaveLength(1);
  expect(f.worker.starts()).toHaveLength(1);
  expect(named).not.toHaveBeenCalled();
  expect(f.starts()).toEqual([]);
});

it("finishes a Solo turn under its policy when the chat is converted mid-turn", async () => {
  const f = fixture();
  const soloChannels = asSoloChat(f);
  const channelScope = (delivery: Delivery) => ({
    ...delivery,
    config: { ...(delivery.config as object), scope: "channel" },
  });
  await f.runtime.run(channelScope(f.delivery("@Codex first")));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(
    f.sent.find((wire) => wire.method === "thread/start")?.params,
  ).toMatchObject({
    developerInstructions: expect.stringContaining(
      "## Session Model\n\nYou are one per-channel session",
    ),
  });
  soloChannels.delete("channel");
  await f.runtime.run(channelScope(f.delivery("@Codex after share")));
  // The converted chat's request waits for the Solo turn instead of steering in.
  await f.tool("send", { audience: "everyone", text: "Progress" });
  expect(f.sent.filter((w) => w.method === "turn/steer")).toHaveLength(0);
  expect(f.starts()).toHaveLength(1);
  await f.complete(0, "FIRST");
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  expect(inputText(f.starts()[1])).toContain("reply_to");
  await f.complete(1, "SECOND");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(3));
  expect(tagsOf(f)).toEqual([
    [["h", "channel"]],
    [["h", "channel"]],
    [
      ["h", "channel"],
      ["e", root, "", "reply"],
    ],
  ]);
});

it("fails a mention in a channel it cannot see yet until the channel list loads", async () => {
  const f = fixture();
  const ready = f.snapshot.session.channels.list;
  f.snapshot.session.channels.list = () => ({
    status: "loading",
    channels: [],
  });
  await expect(f.runtime.run(f.delivery("@Codex hi"))).rejects.toThrow(
    "Couldn't read this community's channels to tell where to answer (not loaded). Try again.",
  );
  expect(f.starts()).toEqual([]);
  expect(f.workingUntil).not.toHaveBeenCalled();
  expect(f.publish).not.toHaveBeenCalled();
  f.snapshot.session.channels.list = ready;
  await f.runtime.run(f.delivery("@Codex again"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).toContain("reply_to");
  await f.complete(0, "DONE");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
  expect(tagsOf(f)[0]).toContainEqual(["e", root, "", "reply"]);
});

it("keeps Messages routing for a channel someone else's Solo chat", async () => {
  const f = fixture();
  asSoloChat(f);
  Object.assign(f.snapshot, { viewer: "9".repeat(64) });
  await f.runtime.run(f.delivery("@Codex hi"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).toContain("reply_to");
  await f.complete(0, "DONE");
  await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
  expect(tagsOf(f)[0]).toContainEqual(["e", root, "", "reply"]);
});

it("method calls: a thread and a turn make no relay-session call beyond the turn's message-context reads (launch-boundary.test.ts runs the real service path)", async () => {
  const f = fixture();
  const session = f.snapshot.session;
  // Every relay-facing call the runtime can make, by name.
  const requests = {
    "session.read": f.read,
    "agentMemories.read": f.memoryRead,
    "agentMemories.open": f.memoryOpen,
    "memoryView.refresh": f.memoryView.refresh,
    "profiles.ensure": session.profiles.ensure,
    publish: f.publish,
    query: f.query,
    upload: f.upload,
    media: f.media,
    remember: f.remember,
  } as Record<string, { mock: { calls: unknown[][] } }>;
  const made = () =>
    Object.fromEntries(
      Object.entries(requests)
        .map(([name, fn]) => [name, fn.mock.calls.length] as const)
        .filter(([, count]) => count > 0),
    );
  // The core-memory cache is seeded, so starts need no memory read.
  f.core.mockResolvedValue("seeded");
  await f.runtime.run(f.delivery("@Codex first"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  const started = made();
  expect(f.sent.filter((wire) => wire.method === "thread/start")).toHaveLength(
    1,
  );
  // A thread/start and its first turn: only the deliberate message-context
  // read of the triggering conversation, and its authors' profiles, so the
  // turn can name them beside their pubkeys.
  const turnReads = ["session.read", "profiles.ensure"];
  expect(Object.keys(started)).toEqual(
    Object.keys(started).filter((name) => turnReads.includes(name)),
  );
  expect(session.profiles.ensure).toHaveBeenCalledWith([owner], "foreground");
  // Those reads are message history in the triggering channel, nothing else.
  const context = () =>
    (f.read.mock.calls as unknown as [readonly Record<string, unknown>[]][])
      .flatMap(([filters]) => filters)
      .every(
        (filter) =>
          JSON.stringify(filter.kinds) === "[9,40002]" &&
          JSON.stringify(filter["#h"]) === '["channel"]',
      );
  expect(context()).toBe(true);
  // The counter counts: the agent's own read tool during the turn is seen.
  await f.tool("read", {});
  expect(Object.values(made()).reduce((a, b) => a + b, 0)).toBeGreaterThan(
    Object.values(started).reduce((a, b) => a + b, 0),
  );
  await f.complete(0, "FIRST");
  // A second turn on the same thread: again no request but context reads.
  const before = made();
  await f.runtime.run(f.delivery("@Codex again"));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
  const turn = Object.fromEntries(
    Object.entries(made()).map(([name, count]) => [
      name,
      count - (before[name] ?? 0),
    ]),
  );
  expect(
    Object.entries(turn).filter(
      ([name, count]) => count > 0 && !turnReads.includes(name),
    ),
  ).toEqual([]);
  expect(context()).toBe(true);
  expect(f.core).toHaveBeenCalled();
});

it("hands a Solo chat's Canvas to each turn, and a shared channel's to none", async () => {
  const f = fixture();
  f.snapshot.session.canvas.available = true;
  f.snapshot.session.canvas.read.mockResolvedValue(canvasHead("Use tokens."));
  await f.runtime.run(f.delivery("@Codex shared", root));
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  expect(inputText(f.starts()[0])).not.toContain("workspace-canvas");
  expect(f.snapshot.session.canvas.read).not.toHaveBeenCalled();
  await f.complete(0, "DONE");

  const solo = fixture();
  asSoloChat(solo);
  solo.snapshot.session.canvas.available = true;
  solo.snapshot.session.canvas.read.mockResolvedValue(
    canvasHead("Use tokens."),
  );
  await solo.runtime.run(solo.delivery("@Codex solo", root));
  await vi.waitFor(() => expect(solo.starts()).toHaveLength(1));
  expect(inputText(solo.starts()[0])).toContain("<workspace-canvas>");
  expect(inputText(solo.starts()[0])).toContain("Use tokens.");
  await solo.complete(0, "DONE");
  await vi.waitFor(() =>
    expect(solo.runtime.sessions(pubkey)[0]?.status).toBe("Idle"),
  );
  // Someone else's edit replaces it with an explicit "none".
  vi.spyOn(console, "warn").mockImplementation(() => {});
  solo.snapshot.session.canvas.read.mockResolvedValue(
    canvasHead("Steer me", "b".repeat(64)),
  );
  await solo.runtime.run(solo.delivery("@Codex again", root));
  await vi.waitFor(() => expect(solo.starts()).toHaveLength(2));
  expect(inputText(solo.starts()[1])).not.toContain("Steer me");
  expect(inputText(solo.starts()[1])).toContain(
    "Disregard any earlier workspace Canvas",
  );
});
it.each(["completed", "failed"])(
  "accepts a mention during compaction without blocking another conversation or expiring its handover (%s)",
  async (outcome) => {
    const f = fixture();
    const first = f.delivery("first");
    const agent = { ...first.agent, config: first.config } as unknown as Agent;
    await f.runtime.run(first);
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await f.complete();
    await vi.waitFor(() =>
      expect(
        f.runtime.sessionState(agent, { channelId: "channel", root }),
      ).toBe("idle"),
    );
    const compacted = f.runtime
      .session(agent, { channelId: "channel", root }, "compact")
      .catch((error) => error);
    await vi.waitFor(() =>
      expect(f.sent.some((w) => w.method === "thread/compact/start")).toBe(
        true,
      ),
    );
    const handover = new AbortController();
    let returned = false;
    const accepted = f.runtime
      .run({ ...f.delivery("queued after compact"), signal: handover.signal })
      .then(() => {
        returned = true;
      });
    try {
      await vi.waitFor(() => expect(returned).toBe(true));
      handover.abort(new Error("Handover expired"));
      await f.runtime.run(f.delivery("another conversation", "d".repeat(64)));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(inputText(f.starts()[1])).toContain("another conversation");
      await f.complete(1);
    } finally {
      f.emit({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "compact" } },
      });
      f.emit({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "compact",
            status: outcome,
            ...(outcome === "failed"
              ? { error: { message: "Compaction failed" } }
              : {}),
          },
        },
      });
      const result = await compacted;
      if (outcome === "failed") expect(result).toBeInstanceOf(Error);
      else expect(result).toBeUndefined();
      await accepted;
    }
    await vi.waitFor(() => expect(f.starts()).toHaveLength(3));
    expect(inputText(f.starts()[2])).toContain("queued after compact");
    await f.complete(2);
  },
);
