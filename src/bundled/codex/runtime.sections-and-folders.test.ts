import { openVoice } from "./voice";
import { describe, expect, it, vi } from "vitest";
import {
  assignConversationFolder,
  conversationKey,
} from "../../features/agents/conversation-folders";
import type { Agent, Delivery } from "../../features/agents/service";
import { composeBase } from "../../features/agent-harness/sections/compose";
import { workspaceCanvas } from "../../features/solo/workspace";
import type { Wire } from "./rpc";
import type { GatewayRoute } from "../../features/agents/gateway/route";
import {
  pubkey,
  root,
  scope,
  deferred,
  fixture,
  protectedPreview,
  savedPrompts,
  asSoloChat,
  inputText,
  canvasHead,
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

describe("a thread that keeps the base sections it started with", () => {
  const conversation = JSON.stringify(["channel", root]);
  const bindings = `buzz.codex.sessions.v22:${scope}:${pubkey}`;
  const current = composeBase({ scope: "thread", place: "thread" });
  const context = (wire: Wire | undefined) =>
    Object.values(
      (
        wire?.params as
          | { additionalContext?: Record<string, { value: string }> }
          | undefined
      )?.additionalContext ?? {},
    )
      .map(({ value }) => value)
      .join("");
  const binding = (f: ReturnType<typeof fixture>) =>
    JSON.parse(f.storage.get(bindings) ?? "{}")[conversation];
  const resumed = (sections?: unknown) => {
    const f = fixture();
    f.storage.set(
      bindings,
      JSON.stringify({
        [conversation]: {
          threadId: "kept",
          workspace: "/tmp/codex-test",
          ...(sections ? { sections } : {}),
        },
      }),
    );
    return f;
  };

  it("reports whether saved local conversations may restart for custom instructions", () => {
    const empty = fixture();
    const key = empty.delivery("check").agent.key;
    expect(empty.runtime.mayRestartForBaseInstructions(key, scope)).toBe(false);
    expect(resumed().runtime.mayRestartForBaseInstructions(key, scope)).toBe(
      true,
    );
    expect(
      resumed({
        layout: 1,
        parts: current.parts,
      }).runtime.mayRestartForBaseInstructions(key, scope),
    ).toBe(false);
    const reconnecting = resumed();
    reconnecting.snapshot.status = "connecting";
    expect(reconnecting.runtime.mayRestartForBaseInstructions(key, scope)).toBe(
      true,
    );
    empty.snapshot.status = "connecting";
    expect(empty.runtime.mayRestartForBaseInstructions(key, scope)).toBe(false);
  });

  it("saves them with a new thread and sends no update while they are current", async () => {
    const f = fixture();
    await f.runtime.run(f.delivery("first"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(binding(f).sections).toEqual({ layout: 1, parts: current.parts });
    expect(context(f.starts()[0])).not.toContain("base-section-updates");
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(context(f.starts()[1])).not.toContain("base-section-updates");
    expect(binding(f).sections).toEqual({ layout: 1, parts: current.parts });
  });

  it("sends a resumed thread the sections that changed, never a locked one, and shows them in its saved prompt", async () => {
    const started = {
      layout: 1,
      parts: { ...current.parts, progress: "older", trust: "older" },
    };
    const f = resumed(started);
    f.storage.set(
      `buzz.session-prompts.v1:codex:${pubkey}`,
      JSON.stringify({
        version: 1,
        texts: ["The first prompt."],
        sessions: [["kept", [["base", 0]]]],
      }),
    );
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
    expect(
      f.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject({ threadId: "kept" });
    const sent = context(f.starts()[0]);
    expect(sent).toContain(
      "<base-section-updates>\nThese sections replace the sections with the same titles in your base instructions. An empty section is off now.\n\n## Progress\n\n",
    );
    expect(sent.match(/^## /gm)).toEqual(["## "]);
    expect(sent).not.toContain("## Trust");
    // The thread keeps what it started with, so the next turn gets them too.
    expect(binding(f).sections).toEqual({ ...started, shown: current.key });
    const [[, parts]] = savedPrompts(f.storage) as [
      [string, [string, string][]],
    ];
    expect(parts).toHaveLength(2);
    expect(parts[1]?.[0]).toMatch(/^base-section-updates \d{4}-/);
    expect(parts[1]?.[1]).toMatch(
      /^These sections replace.*\n\n## Progress\n\n/,
    );
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(context(f.starts()[1])).toContain("## Progress");
    // Shown once: nothing changed since.
    expect(savedPrompts(f.storage)[0]?.[1]).toHaveLength(2);
  });

  it("tells a thread that a section it was sent is as it started again", async () => {
    // An earlier turn sent it other sections, which its saved prompt showed.
    const f = resumed({
      layout: 1,
      parts: current.parts,
      shown: "the sections of an earlier turn",
    });
    f.storage.set(
      `buzz.session-prompts.v1:codex:${pubkey}`,
      JSON.stringify({
        version: 1,
        texts: ["The first prompt."],
        sessions: [["kept", [["base", 0]]]],
      }),
    );
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const sent = context(f.starts()[0]);
    expect(sent).not.toContain("<base-section-updates>");
    expect(sent).toContain(
      "Current base section updates replace all prior base section updates. None means your base instructions apply as written.",
    );
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(binding(f).sections.shown).toBe(current.key);
    const [[, parts]] = savedPrompts(f.storage) as [
      [string, [string, string][]],
    ];
    expect(parts.at(-1)?.[0]).toMatch(/^base-section-updates \d{4}-/);
    expect(parts.at(-1)?.[1]).toBe(
      "Every section is as the thread's base instructions give it.",
    );
  });

  it("tells a thread and its saved prompt about the same choices when the owner saves during its resume", async () => {
    const f = resumed({ layout: 1, parts: current.parts });
    f.storage.set(
      `buzz.session-prompts.v1:codex:${pubkey}`,
      JSON.stringify({
        version: 1,
        texts: ["The first prompt."],
        sessions: [["kept", [["base", 0]]]],
      }),
    );
    let choices = {};
    const naming = deferred<void>();
    f.held.set("thread/name/set", naming.promise);
    const turn = (text: string) => {
      const d = f.delivery(text);
      return f.runtime.run({
        ...d,
        agent: { ...d.agent, promptSections: () => choices },
      } as Delivery);
    };
    await turn("hello");
    await vi.waitFor(() =>
      expect(f.sent.some((wire) => wire.method === "thread/name/set")).toBe(
        true,
      ),
    );
    choices = { owner: { progress: { mode: "off" } } };
    naming.resolve();
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    // This turn was composed before the save, so it is told nothing.
    expect(context(f.starts()[0])).not.toContain("<base-section-updates>");
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(savedPrompts(f.storage)[0]?.[1]).toHaveLength(1);
    // The next turn is told, and its saved prompt shows it.
    await turn("again");
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(context(f.starts()[1])).toContain(
      "## Progress\n</base-section-updates>",
    );
    expect(savedPrompts(f.storage)[0]?.[1]).toHaveLength(2);
  });

  it("gives a voice seat's resumed thread the sections that changed in its injected message, and shows them in its saved prompt", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const started = {
      layout: 1,
      parts: { ...current.parts, progress: "older" },
    };
    // A room's conversation is keyed by the room twice.
    const room = JSON.stringify(["channel", "channel"]);
    const f = fixture();
    f.storage.set(
      bindings,
      JSON.stringify({
        [room]: {
          threadId: "kept",
          workspace: "/tmp/codex-test",
          sections: started,
        },
      }),
    );
    f.storage.set(
      `buzz.session-prompts.v1:codex:${pubkey}`,
      JSON.stringify({
        version: 1,
        texts: ["The first prompt."],
        sessions: [["kept", [["base", 0]]]],
      }),
    );
    f.huddleChannels.add("channel");
    const d = f.delivery("unused");
    const connection = await f.runtime.voice(
      {
        config: d.config,
        agent: { ...d.agent, config: d.config } as unknown as Agent,
        conversation: { channelId: "channel" },
        signal: new AbortController().signal,
        async output() {},
        async transcript() {},
        ended() {},
      },
      d.agent,
    );
    expect(
      f.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject({ threadId: "kept" });
    const injected = (
      f.sent.find((wire) => wire.method === "thread/inject_items")?.params as
        | { items: { content: { text: string }[] }[] }
        | undefined
    )?.items[0]?.content[0]?.text;
    expect(injected).toContain(
      "<base-section-updates>\nThese sections replace",
    );
    // Realtime start has a size limit and adds its instructions as a later
    // developer message, so they say nothing of the sections.
    const start = vi.mocked(openVoice).mock.calls.at(-1)?.[5];
    expect(start).toContain("Voice work acts for owner");
    expect(start).not.toContain("base section updates");
    const [[, parts]] = savedPrompts(f.storage) as [
      [string, [string, string][]],
    ];
    expect(parts.at(-1)?.[0]).toMatch(/^base-section-updates \d{4}-/);
    // The thread keeps what it started with.
    expect(JSON.parse(f.storage.get(bindings) ?? "{}")[room].sections).toEqual({
      ...started,
      // A room is a whole conversation.
      shown: composeBase({ scope: "thread", place: "conversation" }).key,
    });
    await connection.close();
  });

  it("does not carry what an old thread's saved prompt showed to its fresh replacement", async () => {
    const f = resumed({
      layout: 1,
      parts: { ...current.parts, progress: "older" },
      shown: "the sections of an earlier turn",
    });
    // The kept thread's rollout is gone, so a fresh thread replaces it.
    f.failures.set("thread/resume", "no rollout found for thread id kept");
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(binding(f).threadId).not.toBe("kept");
    expect(binding(f).sections).toEqual({ layout: 1, parts: current.parts });
  });

  it("continues a thread saved before its sections were kept, with no update", async () => {
    const f = resumed();
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
    expect(context(f.starts()[0])).not.toContain("base-section-updates");
    // The binding is saved again once the turn is accepted.
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(binding(f)).toMatchObject({ threadId: "kept" });
    expect(binding(f)).not.toHaveProperty("sections");
  });

  describe("when the owner chose other sections", () => {
    const choices = {
      owner: {
        progress: { mode: "off" },
        etiquette: { mode: "custom", text: "Be brief." },
      },
    } as const;
    const chosen = composeBase({ scope: "thread", place: "thread" }, choices);
    /** A delivery to the agent as the host hands it the owner's choices. */
    const delivery = (f: ReturnType<typeof fixture>, content: string) => {
      const result = f.delivery(content);
      return {
        ...result,
        agent: { ...result.agent, promptSections: () => choices },
      } as Delivery;
    };
    const instructions = (f: ReturnType<typeof fixture>) =>
      String(
        (
          f.sent.find((wire) => wire.method === "thread/start")?.params as
            | { developerInstructions?: string }
            | undefined
        )?.developerInstructions,
      );

    it("starts a new thread on them", async () => {
      const f = fixture();
      await f.runtime.run(delivery(f, "first"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(instructions(f)).toContain(
        '\n\n## Etiquette\n<owner-section id="etiquette">\nBe brief.\n</owner-section>\n\n## ',
      );
      expect(instructions(f)).not.toContain("## Progress");
      expect(binding(f).sections).toEqual({ layout: 1, parts: chosen.parts });
      expect(context(f.starts()[0])).not.toContain("base-section-updates");
    });

    it("sends them to a thread that started on the default ones", async () => {
      const f = resumed({ layout: 1, parts: current.parts });
      await f.runtime.run(delivery(f, "hello"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
      expect(context(f.starts()[0])).toContain(
        '\n\n## Progress\n\n## Etiquette\n<owner-section id="etiquette">\nBe brief.\n</owner-section>\n</base-section-updates>',
      );
      expect(binding(f).sections).toEqual({
        layout: 1,
        parts: current.parts,
        shown: chosen.key,
      });
    });

    // Its prompt has no sections for an update to name, so it cannot be
    // told which ones are off or replaced.
    it("starts a thread saved before its sections were kept over, once", async () => {
      const f = resumed();
      await f.runtime.run(delivery(f, "hello"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(f.sent.some((wire) => wire.method === "thread/resume")).toBe(
        false,
      );
      expect(instructions(f)).toContain('<owner-section id="etiquette">');
      expect(binding(f).threadId).not.toBe("kept");
      expect(binding(f).sections).toEqual({ layout: 1, parts: chosen.parts });
      f.complete(0, "DONE");
      await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
      await f.runtime.run(delivery(f, "again"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      expect(
        f.sent.filter((wire) => wire.method === "thread/start"),
      ).toHaveLength(1);
    });
  });

  describe("when a plugin manages the conversation", () => {
    const managed = {
      plugin: {
        id: "example.plugin",
        sections: { "working-location": "Work in the task's folder." },
      },
    };
    const wrapper =
      '## Working location\n<plugin-section id="working-location" plugin="example.plugin">\nWork in the task\'s folder.\n</plugin-section>';
    /** A delivery to the agent as the host hands it the choices: the
     * plugin's only in the conversation it manages. */
    const delivery = (
      f: ReturnType<typeof fixture>,
      content: string,
      threadRoot = root,
    ) => {
      const result = f.delivery(content, threadRoot);
      return {
        ...result,
        agent: {
          ...result.agent,
          promptSections: (channelId?: string, thread?: string) =>
            channelId === "channel" && thread === root ? managed : {},
        },
      } as Delivery;
    };
    const instructions = (f: ReturnType<typeof fixture>) =>
      f.sent
        .filter((wire) => wire.method === "thread/start")
        .map((wire) =>
          String(
            (wire.params as { developerInstructions?: string })
              .developerInstructions,
          ),
        );

    it("starts that conversation's thread on the plugin's sections, and no other's", async () => {
      const f = fixture();
      await f.runtime.run(delivery(f, "first"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.runtime.run(delivery(f, "elsewhere", "d".repeat(64)));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      const [here, there] = instructions(f);
      expect(here).toContain(wrapper);
      expect(here).not.toContain("Make file changes on a new branch");
      expect(there).not.toContain("<plugin-section id=");
      expect(there).toContain("Make file changes on a new branch");
    });

    it("sends them to a thread that started before the plugin managed it", async () => {
      const f = resumed({ layout: 1, parts: current.parts });
      await f.runtime.run(delivery(f, "hello"));
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
      expect(context(f.starts()[0])).toContain(
        `\n\n${wrapper}\n</base-section-updates>`,
      );
    });

    it("tells a Solo chat to read its Canvas's folders, not to make a worktree", async () => {
      const f = fixture();
      asSoloChat(f);
      f.snapshot.session.canvas.available = true;
      f.snapshot.session.canvas.read.mockResolvedValue(
        canvasHead(
          workspaceCanvas({
            folders: ["/repos/app"],
            worktree: { location: "/repos/trees", baseBranch: "main" },
            canvas: "Use tokens.",
          }),
        ),
      );
      const result = f.delivery("@Codex solo");
      await f.runtime.run({
        ...result,
        agent: {
          ...result.agent,
          // A Solo chat is one conversation, with no thread root.
          promptSections: (channelId?: string, thread?: string) =>
            channelId === "channel" && !thread ? managed : {},
        },
      } as Delivery);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      expect(instructions(f)[0]).toContain(wrapper);
      const turn = inputText(f.starts()[0]);
      expect(turn).toContain(
        "These folders hold code that is relevant to this chat: `/repos/app`, `/repos/trees`. They are for reading.",
      );
      expect(turn).toContain("which your owner wrote");
      expect(turn).not.toContain("create a new worktree");
    });
  });
});

describe("a conversation given its own folder", () => {
  const folders = (missing = new Set<string>()) =>
    vi.fn(async (path: string, options?: { create?: boolean }) => {
      if (options?.create === false && missing.has(path))
        throw new Error(`Could not find ${path}`);
      return path;
    });
  const withFolder = async (
    resolveDirectory: ReturnType<typeof folders>,
    folder: string,
    conversation = `channel/${root}`,
  ) => {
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
      undefined,
      resolveDirectory,
    );
    await assignConversationFolder(
      f.store,
      scope,
      pubkey,
      conversation,
      folder,
    );
    return f;
  };

  it("refuses a folder once the conversation's first thread started in the workspace", async () => {
    const f = fixture();
    await f.runtime.run(f.delivery("@Codex hi", root));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    await expect(
      assignConversationFolder(
        f.store,
        scope,
        pubkey,
        `channel/${root}`,
        "/repos/worktree",
      ),
    ).rejects.toThrow("already started in the agent's workspace");
  });

  it("tells a Solo chat that works there to read its Canvas's folders, not to make a worktree", async () => {
    const f = await withFolder(folders(), "/repos/worktree", "channel");
    asSoloChat(f);
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead(
        workspaceCanvas({
          folders: ["/repos/app"],
          worktree: { location: "/repos/trees", baseBranch: "main" },
          canvas: "Use tokens.",
        }),
      ),
    );
    await f.runtime.run(f.delivery("@Codex solo", root));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(
      String(
        (
          f.sent.find((wire) => wire.method === "thread/start")?.params as
            | { developerInstructions?: string }
            | undefined
        )?.developerInstructions,
      ),
    ).toContain(
      "This conversation has its own folder, and it is your working directory.",
    );
    const turn = inputText(f.starts()[0]);
    expect(turn).toContain(
      "These folders hold code that is relevant to this chat: `/repos/app`, `/repos/trees`. They are for reading.",
    );
    expect(turn).not.toContain("create a new worktree");
  });

  it("states the Canvas's rule from a folder that the chat's admission assigned", async () => {
    // Another conversation's folder: this chat has none when its Canvas is read.
    const f = await withFolder(folders(), "/repos/other", `other/${root}`);
    asSoloChat(f);
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead(
        workspaceCanvas({
          folders: ["/repos/app"],
          worktree: { location: "/repos/trees", baseBranch: "main" },
          canvas: "Use tokens.",
        }),
      ),
    );
    await f.runtime.run({
      ...f.delivery("@Codex solo", root),
      prepareSession: async () => {
        await assignConversationFolder(
          f.store,
          scope,
          pubkey,
          "channel",
          "/repos/worktree",
        );
        return undefined;
      },
    });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const turn = inputText(f.starts()[0]);
    expect(turn).toContain(
      "These folders hold code that is relevant to this chat: `/repos/app`, `/repos/trees`. They are for reading.",
    );
    expect(turn).not.toContain("create a new worktree");
  });

  it("steers a Solo chat's running turn with the Canvas rule of where it works", async () => {
    // Another conversation's folder: this chat has none as its turn starts.
    const f = await withFolder(folders(), "/repos/other", `other/${root}`);
    asSoloChat(f);
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead(
        workspaceCanvas({
          folders: ["/repos/app"],
          worktree: { location: "/repos/trees", baseBranch: "main" },
          canvas: "Use tokens.",
        }),
      ),
    );
    await f.runtime.run(f.delivery("@Codex first", root));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(inputText(f.starts()[0])).toContain("create a new worktree");
    // Assigned while that turn runs in the agent's workspace, as another
    // program that does not see the conversation's start would.
    for (const key of f.store.keys())
      if (f.store.get(key) === "workspace") await f.store.set(key, null);
    await assignConversationFolder(
      f.store,
      scope,
      pubkey,
      "channel",
      "/repos/worktree",
    );
    await f.runtime.run(f.delivery("@Codex more", root));
    const steer = () => f.sent.find((wire) => wire.method === "turn/steer");
    await vi.waitFor(() => expect(steer()).toBeDefined());
    expect(inputText(steer())).toContain("create a new worktree");
    expect(inputText(steer())).not.toContain("They are for reading.");
  });

  it("keeps the Canvas's worktree rule for a community session when the chat kept a folder", async () => {
    // Assigned while the agent's sessions were per conversation: a community
    // session works in the agent's workspace instead.
    const f = await withFolder(folders(), "/repos/worktree", "channel");
    asSoloChat(f);
    f.snapshot.session.canvas.available = true;
    f.snapshot.session.canvas.read.mockResolvedValue(
      canvasHead(
        workspaceCanvas({
          folders: ["/repos/app"],
          worktree: { location: "/repos/trees", baseBranch: "main" },
          canvas: "Use tokens.",
        }),
      ),
    );
    const d = f.delivery("@Codex solo", root);
    await f.runtime.run({ ...d, config: scoped(d).config });
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    const turn = inputText(f.starts()[0]);
    expect(turn).toContain("create a new worktree");
    expect(turn).not.toContain("They are for reading.");
  });

  it("starts its thread there and names the agent's workspace", async () => {
    const resolveDirectory = folders();
    const f = await withFolder(resolveDirectory, "/repos/worktree");
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(resolveDirectory).toHaveBeenCalledWith("/repos/worktree", {
      create: false,
    });
    for (const method of ["config/read", "thread/start"])
      expect(
        f.sent.find((wire) => wire.method === method)?.params,
      ).toMatchObject({ cwd: "/repos/worktree" });
    expect(
      String(
        (
          f.sent.find((wire) => wire.method === "thread/start")?.params as
            | { developerInstructions?: string }
            | undefined
        )?.developerInstructions,
      ),
    ).toContain(
      "Your persistent workspace is at `/tmp/codex-test`, not in your working directory",
    );
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    // Its next turn resumes the thread in the same folder.
    await f.runtime.run(f.delivery("again"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(
      f.sent.find((wire) => wire.method === "thread/resume")?.params,
    ).toMatchObject({ cwd: "/repos/worktree" });
    f.complete(1, "DONE AGAIN");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(2));
  });

  it("starts a Solo chat's one thread in the folder it was given", async () => {
    const f = await withFolder(folders(), "/repos/solo", "channel");
    f.soloChannels.add("channel");
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(
      f.sent.find((wire) => wire.method === "thread/start")?.params,
    ).toMatchObject({ cwd: "/repos/solo" });
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  });

  it("starts a protected agent's thread there, reading files under its policy", async () => {
    const f = protectedPreview(folders());
    const handle = f.handle;
    if (!handle?.protection) throw new Error("Missing protected handle");
    await assignConversationFolder(
      f.store,
      scope,
      pubkey,
      `channel/${root}`,
      "/repos/worktree",
    );
    try {
      await f.runtime.run({
        ...f.delivery("post a file"),
        agent: handle,
        config: f.agent.config,
      });
      await vi.waitFor(() => expect(f.worker.starts()).toHaveLength(1));
      expect(
        f.worker.sent.find((wire) => wire.method === "thread/start")?.params,
      ).toMatchObject({ cwd: "/repos/worktree" });
      await f.worker.tool("send", {
        audience: "everyone",
        path: "answer.txt",
      });
      // The policy's containment names no folder; a file the agent sends
      // is read from the folder, contained as in the workspace.
      expect(f.spawn).toHaveBeenCalledWith(
        "read-protected",
        expect.objectContaining({
          cwd: "/repos/worktree",
          args: ["answer.txt"],
          protection: handle.protection.processProtection,
        }),
      );
      await f.worker.complete(0, "");
    } finally {
      f.runtime.dispose();
    }
  });

  it("refuses its turn, naming the folder, once the folder is gone", async () => {
    const f = await withFolder(
      folders(new Set(["/repos/removed"])),
      "/repos/removed",
    );
    await f.runtime.run(f.delivery("hello"));
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
    expect(f.publish.mock.calls[0]?.[0]).toMatchObject({
      content: expect.stringContaining(
        "This conversation's folder /repos/removed no longer exists",
      ),
    });
    // It never falls back to the agent's workspace.
    expect(f.sent.some((wire) => wire.method === "thread/start")).toBe(false);
    expect(f.starts()).toHaveLength(0);
  });

  it("leaves other conversations in the workspace", async () => {
    const resolveDirectory = folders();
    const f = await withFolder(resolveDirectory, "/repos/worktree");
    await f.runtime.run(f.delivery("elsewhere", "d".repeat(64)));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(
      f.sent.find((wire) => wire.method === "thread/start")?.params,
    ).toMatchObject({ cwd: "/tmp/codex-test" });
    expect(resolveDirectory).not.toHaveBeenCalled();
    // Listed from its first turn, so Agents gives it no folder later.
    await vi.waitFor(() =>
      expect(
        f.runtime
          .conversations(pubkey)
          .map(({ channelId, root }) => conversationKey(channelId, root)),
      ).toEqual([`channel/${"d".repeat(64)}`]),
    );
    f.complete(0, "DONE");
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledTimes(1));
  });
});
