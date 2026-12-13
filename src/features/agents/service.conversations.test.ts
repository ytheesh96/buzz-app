import { describe, expect, it, vi } from "vitest";
import { huddleDescription } from "../huddle/lifecycle";
import type { AgentIdentity } from "./native";
import type { Agent, AgentSession } from "./service";
import { fileStore } from "./state";
import { saveOwnerSections } from "./prompt-sections";
import { startingFolder } from "./conversation-folders";
import { memoryStorage } from "./test-fakes";
import { bot, channel, event, sibling, viewer } from "./service-testing";
import { setup } from "./service-setup";
import { settle } from "./service.test-helpers";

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

describe("a conversation folder", () => {
  const root = "e".repeat(64);
  const thread = { channelId: channel, root };
  const ready = async (options: Parameters<typeof setup>[0] = {}) => {
    const f = await setup(options);
    const agent = await f.service.create({
      type: "example/echo",
      name: "Echo",
    });
    await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalledWith(bot, 0));
    await settle();
    const resolveDirectory = vi.fn(
      async (path: string, _options?: { create?: boolean }) => {
        if (path === "/gone") throw new Error("Could not find /gone");
        return path.replace(/^~/, "/home/me");
      },
    );
    f.ctx.provide("host", { resolveDirectory });
    return { ...f, agent, resolveDirectory };
  };

  it("is given once, resolved by the host without creating it", async () => {
    const f = await ready({ conversationFolders: true });
    const { agents } = f.plugin;
    await expect(
      f.service.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow("Only a desktop plugin");
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).resolves.toBe("/home/me/work");
    expect(f.resolveDirectory).toHaveBeenCalledWith("~/work", {
      create: false,
    });
    expect(agents.conversationFolder(f.agent.key, thread)).toBe(
      "/home/me/work",
    );
    // The same folder again is a no-op; another is refused.
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "/home/me/work"),
    ).resolves.toBe("/home/me/work");
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "/elsewhere"),
    ).rejects.toThrow("This conversation already works in /home/me/work");
    // A folder that does not exist is refused, and given to nobody.
    const other = { channelId: channel, root: "f".repeat(64) };
    await expect(
      agents.assignConversationFolder(f.agent.key, other, "/gone"),
    ).rejects.toThrow("Could not find /gone");
    expect(agents.conversationFolder(f.agent.key, other)).toBeUndefined();
    expect(
      agents.conversationFolder(f.agent.key, { channelId: channel }),
    ).toBeUndefined();
    // Kept on this device, never published.
    expect(JSON.stringify(f.native.publish.mock.calls)).not.toContain(
      "/home/me/work",
    );
  });

  it("allows a conversation folder when only a community session exists", async () => {
    const list = vi.fn((): readonly AgentSession[] => [
      { channelId: channel, community: true } as AgentSession,
    ]);
    const f = await ready({
      conversationFolders: true,
      sessions: { list, subscribe: () => () => {} },
    });
    await expect(
      f.plugin.agents.assignConversationFolder(
        f.agent.key,
        { channelId: channel },
        "~/work",
      ),
    ).resolves.toBe("/home/me/work");
  });

  it("is refused for a conversation that already has a session", async () => {
    const list = vi.fn((): readonly AgentSession[] => [thread]);
    const f = await ready({
      conversationFolders: true,
      sessions: { list, subscribe: () => () => {} },
    });
    const { agents } = f.plugin;
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow(
      "This conversation already started in the agent's workspace",
    );
    expect(agents.conversationFolder(f.agent.key, thread)).toBeUndefined();
    // Another conversation of the agent still gets one, and keeps it once
    // its session starts there.
    const other = { channelId: channel, root: "f".repeat(64) };
    await expect(
      agents.assignConversationFolder(f.agent.key, other, "~/work"),
    ).resolves.toBe("/home/me/work");
    list.mockReturnValue([thread, other]);
    await expect(
      agents.assignConversationFolder(f.agent.key, other, "~/work"),
    ).resolves.toBe("/home/me/work");
    expect(list).toHaveBeenCalledWith(f.agent.key);
  });

  it("waits for a harness that reads its sessions in the background, and is refused when it cannot read them", async () => {
    let listed: readonly AgentSession[] = [];
    const loaded = vi.fn(async () => {
      listed = [thread];
    });
    const f = await ready({
      conversationFolders: true,
      sessions: {
        list: () => listed,
        ready: loaded,
        subscribe: () => () => {},
      },
    });
    const { agents } = f.plugin;
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow(
      "This conversation already started in the agent's workspace",
    );
    expect(loaded).toHaveBeenCalledWith(f.agent.key, `${channel}/${root}`);
    // Sessions it cannot read may hold the conversation.
    loaded.mockRejectedValue(new Error("The agent is not running"));
    const other = { channelId: channel, root: "f".repeat(64) };
    await expect(
      agents.assignConversationFolder(f.agent.key, other, "~/work"),
    ).rejects.toThrow("The agent is not running");
    expect(agents.conversationFolder(f.agent.key, other)).toBeUndefined();
  });

  it("is refused when the conversation's first session starts while the check waits on another's sessions", async () => {
    const storage = memoryStorage();
    let hold: Promise<void> | undefined;
    const entered = vi.fn();
    const f = await ready({
      storage,
      conversationFolders: true,
      sessions: {
        // Nothing lists a session that is starting, as a harness reads them.
        list: () => [],
        ready: async () => {
          entered();
          await hold;
        },
        subscribe: () => () => {},
      },
    });
    const { agents } = f.plugin;
    // The community's storage scope, from a folder given first.
    const first = { channelId: channel, root: "f".repeat(64) };
    await agents.assignConversationFolder(f.agent.key, first, "~/work");
    const [scope] = JSON.parse(
      (
        storage.keys().find((key) => key.includes("conversation-folder")) ?? ""
      ).replace(/^[^:]*:/, ""),
    ) as string[];
    let start!: () => void;
    hold = new Promise<void>((resolve) => {
      start = resolve;
    });
    entered.mockClear();
    const assigning = agents.assignConversationFolder(
      f.agent.key,
      thread,
      "~/work",
    );
    const refused = expect(assigning).rejects.toThrow(
      "This conversation already started in the agent's workspace",
    );
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
    // The conversation's first launch picks the workspace before the check
    // ends, and no session lists it yet.
    await expect(
      startingFolder(storage, scope ?? "", f.agent.key, `${channel}/${root}`),
    ).resolves.toBeUndefined();
    start();
    await refused;
    expect(agents.conversationFolder(f.agent.key, thread)).toBeUndefined();
  });

  it("is refused for a conversation the harness itself holds history for, and when that cannot be read", async () => {
    const history = vi.fn(async (_agent: Agent, _conversation: string) => true);
    const f = await ready({
      conversationFolders: true,
      sessions: { list: () => [], history, subscribe: () => () => {} },
    });
    const { agents } = f.plugin;
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow(
      "This conversation already started in the agent's workspace",
    );
    expect(history).toHaveBeenCalledWith(
      expect.objectContaining({ key: f.agent.key }),
      `${channel}/${root}`,
    );
    expect(agents.conversationFolder(f.agent.key, thread)).toBeUndefined();
    // History it cannot read may hold the conversation.
    history.mockRejectedValue(new Error("goose is unavailable"));
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow("goose is unavailable");
    // Without any, the conversation is given its folder.
    history.mockResolvedValue(false);
    await expect(
      agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).resolves.toBe("/home/me/work");
  });

  it.each(["solo", "dm"] as const)(
    "is given to a %s conversation whole, refusing a root",
    async (channelType) => {
      const f = await ready({ conversationFolders: true });
      const list = f.session.channels.list();
      vi.spyOn(f.session.channels, "list").mockReturnValue({
        ...list,
        channels: list.channels.map((row) =>
          row.id === channel ? { ...row, channelType } : row,
        ),
      });
      const { agents } = f.plugin;
      await expect(
        agents.assignConversationFolder(f.agent.key, thread, "~/work"),
      ).rejects.toThrow(
        "A DM or Solo chat is one conversation: give its folder without a root",
      );
      expect(agents.conversationFolder(f.agent.key, thread)).toBeUndefined();
      await expect(
        agents.assignConversationFolder(
          f.agent.key,
          { channelId: channel },
          "~/work",
        ),
      ).resolves.toBe("/home/me/work");
    },
  );

  it("is refused in a huddle room", async () => {
    const f = await ready({ conversationFolders: true });
    const list = f.session.channels.list();
    vi.spyOn(f.session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel
          ? { ...row, description: huddleDescription(crypto.randomUUID()) }
          : row,
      ),
    });
    for (const place of [thread, { channelId: channel }])
      await expect(
        f.plugin.agents.assignConversationFolder(f.agent.key, place, "~/work"),
      ).rejects.toThrow("Conversation folders are unavailable in a huddle");
  });

  it("is refused by a harness without folders", async () => {
    const f = await ready();
    await expect(
      f.plugin.agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow("Echo agents do not support conversation folders");
    expect(f.resolveDirectory).not.toHaveBeenCalled();
  });

  it("is refused for an agent on an execution target, or one not here", async () => {
    const f = await ready({ conversationFolders: true });
    const executions = (
      f.service as unknown as {
        executions: { inspect(key: string): Promise<unknown> };
      }
    ).executions;
    vi.spyOn(executions, "inspect").mockResolvedValue({ provider: "x/y" });
    await expect(
      f.plugin.agents.assignConversationFolder(f.agent.key, thread, "~/work"),
    ).rejects.toThrow("unavailable for agents on an execution target");
    await expect(
      f.plugin.agents.assignConversationFolder(sibling, thread, "~/work"),
    ).rejects.toThrow("No such local agent on this device");
    expect(f.resolveDirectory).not.toHaveBeenCalled();
  });
});

describe("a conversation's instructions", () => {
  const root = "e".repeat(64);
  const thread = { channelId: channel, root };
  const ready = async (options: Parameters<typeof setup>[0] = {}) => {
    const f = await setup(options);
    const agent = await f.service.create({
      type: "example/echo",
      name: "Echo",
    });
    await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalledWith(bot, 0));
    await settle();
    return { ...f, agent };
  };
  /** The handle of the agent's first run. */
  const handle = async (f: Awaited<ReturnType<typeof ready>>) => {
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
    });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const [delivery] = f.run.mock.calls[0] ?? [];
    if (!delivery) throw new Error("no run");
    return delivery.agent;
  };

  it("are set, replaced and cleared by a plugin, and shown to the agent's turns there", async () => {
    const f = await ready();
    const { agents } = f.plugin;
    await expect(
      f.service.setConversationInstructions(f.agent.key, thread, "x"),
    ).rejects.toThrow("Only a plugin");
    await agents.setConversationInstructions(f.agent.key, thread, "  Review. ");
    await expect(
      agents.conversationInstructions(f.agent.key, thread),
    ).resolves.toBe("Review.");
    await expect(
      agents.conversationInstructions(f.agent.key, { channelId: channel }),
    ).resolves.toBeUndefined();
    const agent = await handle(f);
    // Read as each turn's prompt is built, keyed as the session is.
    expect(agent.conversationInstructions?.(channel, root)).toEqual({
      plugin: "example",
      text: "Review.",
    });
    expect(agent.conversationInstructions?.(channel)).toBeUndefined();
    await agents.setConversationInstructions(f.agent.key, thread, "Build.");
    expect(agent.conversationInstructions?.(channel, root)?.text).toBe(
      "Build.",
    );
    // Cleared, the turns say none apply now.
    await agents.setConversationInstructions(f.agent.key, thread, " ");
    await expect(
      agents.conversationInstructions(f.agent.key, thread),
    ).resolves.toBeUndefined();
    expect(agent.conversationInstructions?.(channel, root)).toEqual({
      plugin: "example",
      text: "",
    });
    // Kept on this device, never published.
    expect(JSON.stringify(f.native.publish.mock.calls)).not.toContain(
      "Review.",
    );
  });

  it("take at most 8 KiB of UTF-8 text, after trimming", async () => {
    const f = await ready();
    const { agents } = f.plugin;
    for (const text of ["x".repeat(8193), "é".repeat(4097)])
      await expect(
        agents.setConversationInstructions(f.agent.key, thread, text),
      ).rejects.toThrow(/over 8192 bytes/);
    await expect(
      agents.setConversationInstructions(f.agent.key, thread, null as never),
    ).rejects.toThrow("need text");
    await agents.setConversationInstructions(
      f.agent.key,
      thread,
      ` ${"é".repeat(4096)} `,
    );
    await expect(
      agents.conversationInstructions(f.agent.key, thread),
    ).resolves.toHaveLength(4096);
  });

  it.each(["solo", "dm"] as const)(
    "are given to a %s conversation whole, refusing a root",
    async (channelType) => {
      const f = await ready();
      const list = f.session.channels.list();
      vi.spyOn(f.session.channels, "list").mockReturnValue({
        ...list,
        channels: list.channels.map((row) =>
          row.id === channel ? { ...row, channelType } : row,
        ),
      });
      const { agents } = f.plugin;
      await expect(
        agents.setConversationInstructions(f.agent.key, thread, "x"),
      ).rejects.toThrow("runs the channel as one conversation");
      await agents.setConversationInstructions(
        f.agent.key,
        { channelId: channel },
        "Whole.",
      );
      await expect(
        agents.conversationInstructions(f.agent.key, { channelId: channel }),
      ).resolves.toBe("Whole.");
    },
  );

  it("refuse a root for a channel-scoped agent", async () => {
    const f = await ready({
      sessionControls: {
        state: () => "idle",
        run: async () => {},
        scope: () => "channel",
      } as never,
    });
    await expect(
      f.plugin.agents.setConversationInstructions(f.agent.key, thread, "x"),
    ).rejects.toThrow("runs the channel as one conversation");
  });

  it("are refused for an agent not here", async () => {
    const f = await ready();
    await expect(
      f.plugin.agents.setConversationInstructions(sibling, thread, "x"),
    ).rejects.toThrow("No such local agent on this device");
    await expect(
      f.plugin.agents.conversationInstructions(sibling, thread),
    ).resolves.toBeUndefined();
  });

  it("are refused in a huddle room", async () => {
    const f = await ready();
    const list = f.session.channels.list();
    vi.spyOn(f.session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel
          ? { ...row, description: huddleDescription(crypto.randomUUID()) }
          : row,
      ),
    });
    for (const place of [thread, { channelId: channel }])
      await expect(
        f.plugin.agents.setConversationInstructions(f.agent.key, place, "Do."),
      ).rejects.toThrow(
        "Conversation instructions are unavailable in a huddle",
      );
  });

  it("say none apply while the agent is not in the channel", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationInstructions(
      f.agent.key,
      thread,
      "Review.",
    );
    const agent = await handle(f);
    f.confirm(channel, [viewer]);
    // Any it was shown there no longer apply.
    expect(agent.conversationInstructions?.(channel, root)).toEqual({
      plugin: "example",
      text: "",
    });
    f.confirm(channel, [viewer, bot]);
    expect(agent.conversationInstructions?.(channel, root)?.text).toBe(
      "Review.",
    );
  });

  it("are dropped when the agent is deleted", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationInstructions(
      f.agent.key,
      thread,
      "Review.",
    );
    const saved = () =>
      f.storage
        .keys()
        .filter((key) =>
          key.startsWith("buzz.agents.conversation-instructions"),
        );
    expect(saved()).toHaveLength(1);
    await f.service.remove(bot);
    expect(saved()).toEqual([]);
  });
});

describe("a conversation's sections", () => {
  const root = "e".repeat(64);
  const thread = { channelId: channel, root };
  const DECLARED = ["working-location", "progress", "publishing", "routing"];
  const ready = async (options: Parameters<typeof setup>[0] = {}) => {
    const f = await setup({
      conversationSections: true,
      promptSections: DECLARED,
      ...options,
    });
    const agent = await f.service.create({
      type: "example/echo",
      name: "Echo",
    });
    await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalledWith(bot, 0));
    await settle();
    return { ...f, agent };
  };
  /** The handle of the agent's first run. */
  const handle = async (f: Awaited<ReturnType<typeof ready>>) => {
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
    });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    const [delivery] = f.run.mock.calls[0] ?? [];
    if (!delivery) throw new Error("no run");
    return delivery.agent;
  };
  /** Another plugin that is on and declares the same sections. */
  const another = (f: Awaited<ReturnType<typeof ready>>) => {
    const pluginOwner = Object.freeze({
      id: "other",
      revision: "one",
      agentPromptSections: DECLARED,
    });
    f.owners.set(pluginOwner.id, pluginOwner);
    return f.ctx.extend({ pluginOwner }).agents;
  };
  const saved = (f: Awaited<ReturnType<typeof ready>>) =>
    f.storage
      .keys()
      .filter((key) => key.startsWith("buzz.agents.conversation-sections"));

  it("are built into a turn's prompt while its community reconnects", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      "working-location": "Work in the task's folder.",
    });
    const agent = await handle(f);
    // A reconnect keeps the community's storage scope, as the conversation's
    // folder lookup does.
    vi.spyOn(f.relay, "snapshot").mockReturnValue({
      ...f.relay.snapshot(),
      status: "connecting",
    });
    expect(agent.promptSections?.(channel, root)?.plugin?.sections).toEqual({
      "working-location": "Work in the task's folder.",
    });
  });

  it("refuses a verified-name authority while its community session is not ready", async () => {
    const f = await ready();
    const agent = await handle(f);
    vi.spyOn(f.relay, "snapshot").mockReturnValue({
      ...f.relay.snapshot(),
      status: "connecting",
    });
    expect(() => agent.verifiedProfileAuthority?.()).toThrow(
      "The community session is not ready",
    );
  });

  it("are set, replaced and cleared by a plugin, and built into the agent's prompt there", async () => {
    const f = await ready();
    const { agents } = f.plugin;
    await expect(
      f.service.setConversationSections(f.agent.key, thread, { progress: "x" }),
    ).rejects.toThrow("Only a plugin");
    await agents.setConversationSections(f.agent.key, thread, {
      "working-location": "  Work in the task's folder. ",
      progress: "Report to the task.",
    });
    await expect(
      agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      "working-location": { text: "Work in the task's folder.", applied: true },
      progress: { text: "Report to the task.", applied: true },
    });
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)).toEqual({
      owner: {},
      plugin: {
        id: "example",
        sections: {
          "working-location": "Work in the task's folder.",
          progress: "Report to the task.",
        },
      },
    });
    // Only that conversation's prompt: no other thread's, and no turn's
    // outside any conversation, such as a watch's or a timer's.
    expect(agent.promptSections?.(channel, "f".repeat(64))).toEqual({
      owner: {},
    });
    expect(agent.promptSections?.(channel)).toEqual({ owner: {} });
    expect(agent.promptSections?.()).toEqual({ owner: {} });
    // The whole set is replaced.
    await agents.setConversationSections(f.agent.key, thread, {
      progress: "Report once.",
    });
    expect(agent.promptSections?.(channel, root)?.plugin?.sections).toEqual({
      progress: "Report once.",
    });
    await agents.setConversationSections(f.agent.key, thread, {});
    await expect(
      agents.conversationSections(f.agent.key, thread),
    ).resolves.toBeUndefined();
    expect(agent.promptSections?.(channel, root)).toEqual({ owner: {} });
    expect(saved(f)).toEqual([]);
  });

  it("refuse a section the plugin may not replace, and save nothing of a call with one", async () => {
    const f = await ready();
    const set = (sections: Record<string, string>) =>
      f.plugin.agents.setConversationSections(f.agent.key, thread, sections);
    // The plugin's manifest lists four others.
    await expect(set({ autonomy: "Ask first." })).rejects.toThrow(
      'does not declare the agent prompt section "autonomy"',
    );
    await expect(set({ progress: "Fine.", trust: "x" })).rejects.toThrow(
      'A plugin cannot replace the agent prompt section "trust"',
    );
    expect(saved(f)).toEqual([]);
    await set({ progress: "Fine." });
    expect(saved(f)).toHaveLength(1);
  });

  it("are refused by a harness without them", async () => {
    const f = await ready({ conversationSections: undefined });
    await expect(
      f.plugin.agents.setConversationSections(f.agent.key, thread, {
        progress: "x",
      }),
    ).rejects.toThrow("Echo agents do not support conversation sections");
  });

  it("are not used once the agent has a type without them", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    const run = vi.fn();
    f.plugin.agents.register({
      id: "plain",
      title: "Plain",
      defaults: () => ({ config: {} }),
      run,
    });
    await f.service.retype(f.agent.key, "example/plain");
    await expect(
      f.plugin.agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      progress: { text: "Report to the task.", applied: false },
    });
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
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const [delivery] = run.mock.calls[0] ?? [];
    expect(delivery.agent.promptSections?.(channel, root)?.plugin).toBe(
      undefined,
    );
  });

  it("are refused for one community session, and unused once an agent has one", async () => {
    let scope: "thread" | "community" = "thread";
    const f = await ready({
      sessionControls: {
        state: () => "idle",
        run: async () => {},
        scope: () => scope,
      } as never,
    });
    const { agents } = f.plugin;
    await agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    const agent = await handle(f);
    // The owner gives the agent one session for its whole community, which
    // takes in every conversation's turns.
    scope = "community";
    expect(agent.promptSections?.(channel, root)).toEqual({ owner: {} });
    await expect(
      agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      progress: {
        text: "Report to the task.",
        applied: false,
        reason: "community",
      },
    });
    await expect(
      agents.setConversationSections(f.agent.key, thread, { progress: "x" }),
    ).rejects.toThrow("A community session has one prompt");
    scope = "thread";
    expect(agent.promptSections?.(channel, root)?.plugin?.sections).toEqual({
      progress: "Report to the task.",
    });
  });

  it("follow the place rules of a conversation's instructions", async () => {
    const whole = await ready({
      sessionControls: {
        state: () => "idle",
        run: async () => {},
        scope: () => "channel",
      } as never,
    });
    await expect(
      whole.plugin.agents.setConversationSections(whole.agent.key, thread, {
        progress: "x",
      }),
    ).rejects.toThrow("give its sections without a root");
    const f = await ready();
    await expect(
      f.plugin.agents.setConversationSections(sibling, thread, {
        progress: "x",
      }),
    ).rejects.toThrow("No such local agent on this device");
    await expect(
      f.plugin.agents.conversationSections(sibling, thread),
    ).resolves.toBeUndefined();
    const list = f.session.channels.list();
    vi.spyOn(f.session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel
          ? { ...row, description: huddleDescription(crypto.randomUUID()) }
          : row,
      ),
    });
    await expect(
      f.plugin.agents.setConversationSections(f.agent.key, thread, {
        progress: "x",
      }),
    ).rejects.toThrow("Conversation sections are unavailable in a huddle");
  });

  it("have one managing plugin, until that plugin is off", async () => {
    const f = await ready();
    const other = another(f);
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    for (const sections of [{ progress: "Mine." }, {}])
      await expect(
        other.setConversationSections(f.agent.key, thread, sections),
      ).rejects.toThrow("Another plugin manages this conversation");
    // Nor does it read what the managing plugin gave.
    await expect(
      other.conversationSections(f.agent.key, thread),
    ).resolves.toBeUndefined();
    // It manages another conversation of the same agent.
    await other.setConversationSections(
      f.agent.key,
      { channelId: channel, root: "f".repeat(64) },
      { progress: "Mine." },
    );
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)?.plugin?.id).toBe("example");
    // While it restarts or after it failed to start, its record is not used,
    // and stays its own: it is still on.
    const example = f.owners.get("example");
    f.owners.delete("example");
    f.inactive.add("example");
    expect(agent.promptSections?.(channel, root)).toEqual({ owner: {} });
    await expect(
      f.plugin.agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      progress: { text: "Report to the task.", applied: false },
    });
    for (const sections of [{ progress: "Mine." }, {}])
      await expect(
        other.setConversationSections(f.agent.key, thread, sections),
      ).rejects.toThrow("Another plugin manages this conversation");
    if (example) f.owners.set("example", example);
    f.inactive.delete("example");
    expect(agent.promptSections?.(channel, root)?.plugin?.id).toBe("example");
    // Turned off, its record is not used, and the other plugin takes over.
    f.owners.delete("example");
    expect(agent.promptSections?.(channel, root)).toEqual({ owner: {} });
    await other.setConversationSections(f.agent.key, thread, {
      progress: "Mine.",
    });
    expect(agent.promptSections?.(channel, root)?.plugin).toEqual({
      id: "other",
      sections: { progress: "Mine." },
    });
  });

  it("are claimed by the plugin whose first save is still being written", async () => {
    const f = await ready();
    const other = another(f);
    // The first save shows at once and is held while it is written.
    const set = f.storage.set.bind(f.storage);
    let release = () => {};
    const written = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(f.storage, "set").mockImplementationOnce(async (key, value) => {
      const done = set(key, value);
      await written;
      return done;
    });
    const first = f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    await vi.waitFor(() => expect(saved(f)).toHaveLength(1));
    try {
      for (const sections of [{ progress: "Mine." }, {}])
        await expect(
          other.setConversationSections(f.agent.key, thread, sections),
        ).rejects.toThrow("Another plugin manages this conversation");
      // A turn still takes no text that is not saved yet.
      const agent = await handle(f);
      expect(agent.promptSections?.(channel, root)?.plugin).toBeUndefined();
    } finally {
      release();
    }
    await first;
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)?.plugin).toEqual({
      id: "example",
      sections: { progress: "Report to the task." },
    });
  });

  it("stay claimed by their plugin until its removal is saved", async () => {
    // The device's file write for the removal is held, then fails.
    let write: Promise<void> | undefined;
    let entered = () => {};
    const storage = fileStore(new Map(), async () => {
      if (!write) return;
      entered();
      await write;
    });
    const f = await ready({ storage });
    const other = another(f);
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    let fail = () => {};
    write = new Promise<void>((_, reject) => {
      fail = () => reject(new Error("Disk full"));
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const clear = f.plugin.agents.setConversationSections(
      f.agent.key,
      thread,
      {},
    );
    await started;
    try {
      // The removal shows at once, and the other plugin still may not take over.
      expect(saved(f)).toHaveLength(0);
      for (const sections of [{ progress: "Mine." }, {}])
        await expect(
          other.setConversationSections(f.agent.key, thread, sections),
        ).rejects.toThrow("Another plugin manages this conversation");
    } finally {
      fail();
    }
    await expect(clear).rejects.toThrow("Disk full");
    write = undefined;
    expect(saved(f)).toHaveLength(1);
    // It still manages the conversation, and its record is still used.
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)?.plugin).toEqual({
      id: "example",
      sections: { progress: "Report to the task." },
    });
    await expect(
      other.setConversationSections(f.agent.key, thread, { progress: "Mine." }),
    ).rejects.toThrow("Another plugin manages this conversation");
    // Once its removal is saved, the other plugin can take over.
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {});
    await other.setConversationSections(f.agent.key, thread, {
      progress: "Mine.",
    });
    expect(agent.promptSections?.(channel, root)?.plugin).toEqual({
      id: "other",
      sections: { progress: "Mine." },
    });
  });

  it("use only the sections the plugin's manifest declares now", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      "working-location": "Work in the task's folder.",
      progress: "Report to the task.",
    });
    // The plugin's update declares one section fewer.
    const pluginOwner = Object.freeze({
      id: "example",
      revision: "two",
      agentPromptSections: ["progress"],
    });
    f.owners.set(pluginOwner.id, pluginOwner);
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)?.plugin?.sections).toEqual({
      progress: "Report to the task.",
    });
    await expect(
      f.ctx
        .extend({ pluginOwner })
        .agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      "working-location": {
        text: "Work in the task's folder.",
        applied: false,
      },
      progress: { text: "Report to the task.", applied: true },
    });
  });

  it("say when the owner's choice for a section wins", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      "working-location": "Work in the task's folder.",
      progress: "Report to the task.",
    });
    await saveOwnerSections(f.storage, { progress: { mode: "off" } });
    await expect(
      f.plugin.agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      "working-location": { text: "Work in the task's folder.", applied: true },
      progress: {
        text: "Report to the task.",
        applied: false,
        reason: "owner",
      },
    });
    // The builder gets both, and prints the owner's.
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)).toEqual({
      owner: { progress: { mode: "off" } },
      plugin: {
        id: "example",
        sections: {
          "working-location": "Work in the task's folder.",
          progress: "Report to the task.",
        },
      },
    });
  });

  it("keep Working location from an agent on an execution target, which has no conversation folders", async () => {
    const f = await ready({ execution: true, retire: vi.fn(async () => {}) });
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      "working-location": "Work in the task's folder.",
      progress: "Report to the task.",
    });
    const adapter = f.ctx.extend({
      pluginOwner: {
        id: "internal",
        revision: "one",
        agentExecution: ["example/echo"],
      },
    });
    adapter.agents.registerExecution({
      id: "remote",
      harnesses: ["example/echo"],
      connect: vi.fn(),
    });
    await adapter.agents.bindExecution(f.agent.key, { id: "remote" });
    await expect(
      f.plugin.agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      "working-location": {
        text: "Work in the task's folder.",
        applied: false,
        reason: "target",
      },
      progress: { text: "Report to the task.", applied: true },
    });
    const agent = await handle(f);
    expect(agent.promptSections?.(channel, root)?.plugin?.sections).toEqual({
      progress: "Report to the task.",
    });
  });

  it("are kept for a protected agent, whose prompt uses none", async () => {
    const identities: AgentIdentity[] = [];
    const f = await ready({ identities, protection: true });
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    const sections = () =>
      f.plugin.agents.handle(bot)?.promptSections?.(channel, root);
    expect(sections()?.plugin?.id).toBe("example");
    const identity = identities[0];
    if (!identity) throw new Error("Missing native identity");
    identities[0] = {
      ...identity,
      protection: { provider: "example", policy: {} },
      protectionRevision: 1,
    };
    await f.service.refresh();
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.protection).toBeDefined(),
    );
    expect(sections()).toEqual({ owner: {} });
    expect(saved(f)).toHaveLength(1);
    await expect(
      f.plugin.agents.conversationSections(f.agent.key, thread),
    ).resolves.toEqual({
      progress: {
        text: "Report to the task.",
        applied: false,
        reason: "protected",
      },
    });
  });

  it("are dropped when the agent is deleted", async () => {
    const f = await ready();
    await f.plugin.agents.setConversationSections(f.agent.key, thread, {
      progress: "Report to the task.",
    });
    expect(saved(f)).toHaveLength(1);
    await f.service.remove(bot);
    expect(saved(f)).toEqual([]);
  });
});
