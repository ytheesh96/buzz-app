import { createSidebarPreferencesStore } from "../relay/sidebar-preferences-store";
import type {
  SidebarAssignmentIntent,
  SidebarPreferences,
} from "../relay/sidebar-preferences";
import { appClient } from "../../buzz-mcp/app-client";
import { callTool } from "../../buzz-mcp/tools";
import { expect, it, vi } from "vitest";
import { channelTemplates } from "../channel-templates/local";
import type { ReadFilter } from "../relay/events";
import { bot, channel, event, other, sibling, viewer } from "./service-testing";
import { projectTemplateId, workspaceCanvas } from "../solo/workspace";
import { setup } from "./service-setup";
import { runnerGate, handleOf } from "./service.test-helpers";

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

it("gives a run its owner's channel templates with the owner's agents each adds", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.create({ type: "example/echo", name: "Sib" });
  const team = await service.saveTeam({
    name: "Crew",
    instructions: "",
    members: [sibling],
  });
  vi.spyOn(channelTemplates, "snapshot").mockReturnValueOnce([
    {
      id: "t",
      name: "Launch",
      teams: [team.id],
      agents: [other, bot],
      canvas: "# Plan",
    },
  ]);
  const { templates } = await handleOf(run, emit);
  expect(templates()).toEqual([
    { name: "Launch", canvas: "# Plan", agents: [bot, sibling] },
  ]);
});

/** A new private conversation that names the owner. */
const withOwner = { members: [viewer], open: false };

it("binds run-only placement to the owner, community and just-created confirmed chat", async () => {
  const f = await setup();
  const preferences = {
    refresh: vi.fn(async () => {}),
    writable: true,
    snapshot: () => ({
      status: "ready",
      data: { sections: [{ id: "work", name: "Work" }] },
    }),
    assign: vi.fn(async () => {}),
  };
  const authority = "f".repeat(64);
  const read = vi.fn(async () => [
    event("meta", {
      kind: 39000,
      pubkey: authority,
      tags: [
        ["d", "new-chat"],
        ["t", "stream"],
        ["t", "buzz.solo"],
        ["P", bot],
      ],
    }),
    event("roster", {
      kind: 39002,
      pubkey: authority,
      tags: [
        ["d", "new-chat"],
        ["p", bot],
        ["p", viewer],
      ],
    }),
  ]);
  Object.assign(f.session, {
    channelKit: { refresh: vi.fn(async () => {}) },
    sidebarPreferences: preferences,
    relayAuthor: authority,
    snapshotRead: read,
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  const workspace = handle.workspaces;
  if (!workspace) throw new Error("Missing run workspace capability");
  try {
    expect(f.plugin.agents.handle(bot)?.workspaces).toBeUndefined();
    expect(await workspace.list()).toEqual([{ id: "work", name: "Work" }]);
    await expect(
      workspace.prepare("work", { members: [], open: false }, "new-chat"),
    ).rejects.toThrow("Your owner can't see");
    await expect(
      workspace.prepare("unknown", withOwner, "new-chat"),
    ).rejects.toThrow("No such workspace");
    const file = await workspace.prepare("work", withOwner, "new-chat");
    await expect(file("old-chat")).rejects.toThrow("No new chat from this run");
    await handle.publish({
      kind: 9007,
      content: "",
      tags: [
        ["h", "new-chat"],
        ["t", "buzz.solo"],
        ["p", viewer],
      ],
    });
    await file("new-chat");
    expect(preferences.assign).toHaveBeenCalledExactlyOnceWith(
      "new-chat",
      "work",
      expect.any(AbortSignal),
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(
      [
        {
          kinds: [39000, 39002],
          authors: [authority],
          "#d": ["new-chat"],
          limit: 2,
          consistency: "strong",
        },
      ],
      { signal: expect.any(AbortSignal) },
    );
    await expect(file("new-chat")).rejects.toThrow("already attempted");
    const stale = await workspace.prepare("work", withOwner, "new-chat");
    f.connect(false);
    await expect(stale("new-chat")).rejects.toThrow();
    await expect(workspace.list()).rejects.toThrow();
    expect(preferences.assign).toHaveBeenCalledTimes(1);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("lets a local agent find filing while keeping workspace assignments off the wire", async () => {
  const f = await setup();
  const authority = "f".repeat(64);
  const workspace = { id: "work", name: "Work" };
  const filed = [
    channel,
    "public",
    "private",
    "dm",
    "other-dm",
    "regional",
    "left",
    "archived",
    "unlisted",
    "forged",
  ];
  const metadata = (id: string, type: string, ...flags: string[][]) =>
    event(`meta-${id}`, {
      kind: 39000,
      pubkey: authority,
      tags: [["d", id], ["name", id], ["t", type], ...flags],
    });
  const discovery = [
    metadata(channel, "stream", ["private"], ["t", "buzz.solo"]),
    {
      ...metadata("public", "stream", ["public"]),
      content: JSON.stringify({ name: "Public display name" }),
    },
    metadata("private", "stream", ["private"]),
    metadata("dm", "dm", ["private"]),
    metadata("other-dm", "dm", ["private"]),
    metadata(
      "regional",
      "stream",
      ["private"],
      ["t", "buzz.solo"],
      ["t", "buzz.region:example:work"],
    ),
    metadata("left", "stream", ["private"]),
    metadata("archived", "forum", ["public"], ["archived"]),
    metadata("unlisted", "stream", ["public"], ["unlisted"]),
    { ...metadata("forged", "stream", ["public"]), pubkey: other },
  ];
  const members = new Set([channel, "dm", "regional", "left"]);
  f.native.query.mockImplementation(async (_agent, filters) =>
    filters.flatMap((raw) => {
      const filter = raw as ReadFilter;
      const rows = filter.kinds?.includes(39000) ? discovery : [];
      const rosters = filter.kinds?.includes(39002)
        ? [...members].map((id) =>
            event(`roster-${id}`, {
              kind: 39002,
              pubkey: authority,
              tags: [
                ["d", id],
                ["p", bot],
                ...(id === "left" ? [] : [["p", viewer]]),
              ],
            }),
          )
        : [];
      return [...rows, ...rosters].filter(
        (row) =>
          filter["#d"] === undefined ||
          filter["#d"].includes(row.tags[0]?.[1] ?? ""),
      );
    }),
  );
  Object.assign(f.session, {
    relayAuthor: authority,
    snapshotRead: async () => {
      throw new Error("Conversation lookup must read as the agent");
    },
    sidebarPreferences: {
      refresh: async () => {},
      writable: true,
      snapshot: () => ({
        status: "ready",
        data: {
          sections: [workspace],
          assignments: Object.fromEntries(
            filed.map((id) => [id, workspace.id]),
          ),
        },
      }),
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  const client = appClient(handle, {
    read: async () => new Uint8Array(),
    memories: async () => ({ entries: [], partial: false }),
  });
  const call = async (
    tool: "conversation_workspace" | "workspace_conversations",
    args: Record<string, unknown>,
  ) => {
    const response = await callTool(client, { channel }, tool, args);
    if (typeof response !== "string")
      throw new Error("Expected a JSON response");
    return JSON.parse(response);
  };
  const inventory = async (include_archived = false) =>
    call("workspace_conversations", {
      workspace: workspace.id,
      include_archived,
    });
  try {
    expect(await call("conversation_workspace", {})).toEqual(workspace);
    expect(
      await call("conversation_workspace", { channel: "unlisted" }),
    ).toEqual(workspace);
    expect(
      await call("conversation_workspace", { channel: "other-dm" }),
    ).toBeNull();
    expect(
      await call("conversation_workspace", { channel: "private" }),
    ).toBeNull();

    for (const hidden of ["regional", "left"])
      expect(
        await call("conversation_workspace", { channel: hidden }),
      ).toBeNull();

    f.native.query.mockClear();
    expect(await inventory()).toEqual({
      workspace,
      complete: true,
      conversations: [
        {
          id: channel,
          name: channel,
          type: "solo",
          archived: false,
          url: `buzz://channel/${channel}`,
        },
        {
          id: "public",
          name: "Public display name",
          type: "stream",
          archived: false,
          url: "buzz://channel/public",
        },
        {
          id: "dm",
          name: "dm",
          type: "dm",
          archived: false,
          url: "buzz://channel/dm",
        },
      ],
    });
    for (const [agent, filters] of f.native.query.mock.calls) {
      expect(agent.pubkey).toBe(bot);
      expect(JSON.stringify(filters)).not.toContain('"#d"');
      expect(JSON.stringify(filters)).not.toContain(workspace.id);
    }
    expect((await inventory(true)).conversations).toContainEqual(
      expect.objectContaining({ id: "archived", archived: true }),
    );

    members.add("private");
    expect(
      await call("conversation_workspace", { channel: "private" }),
    ).toEqual(workspace);
    expect((await inventory()).conversations).toContainEqual(
      expect.objectContaining({ id: "private" }),
    );
    members.delete("private");
    expect(
      await call("conversation_workspace", { channel: "private" }),
    ).toBeNull();
    expect((await inventory()).conversations).not.toContainEqual(
      expect.objectContaining({ id: "private" }),
    );
  } finally {
    await f.ctx.fiber.dispose();
  }
});

/** A session with workspace `work` and relay state for conversation `chat`. */
function workspaceSession(
  f: Awaited<ReturnType<typeof setup>>,
  members: readonly string[] = [bot, viewer],
) {
  const authority = "f".repeat(64);
  const assign = vi.fn(async () => {});
  const kit = { status: "ready", entries: [] as unknown[] };
  Object.assign(f.session.agentChoices, {
    snapshot: () => ({ identities: [] }),
  });
  Object.assign(f.session, {
    channelKit: {
      available: true,
      refresh: async () => {},
      snapshot: () => kit,
    },
    relayAuthor: authority,
    snapshotRead: vi.fn(async (filters: readonly ReadFilter[]) => {
      const d = ["d", filters[0]?.["#d"]?.[0] ?? ""];
      return [
        event("meta", {
          kind: 39000,
          pubkey: authority,
          tags: [d, ["t", "stream"], ["private"], ["P", bot]],
        }),
        event("roster", {
          kind: 39002,
          pubkey: authority,
          tags: [d, ...members.map((key) => ["p", key])],
        }),
      ];
    }),
    sidebarPreferences: {
      refresh: async () => {},
      writable: true,
      snapshot: () => ({
        status: "ready",
        data: { sections: [{ id: "work", name: "Work" }], assignments: {} },
      }),
      assign,
    },
  });
  return { assign, kit };
}

it("keeps a workspace's local folders out of a Solo chat with anyone else", async () => {
  const f = await setup();
  const { kit } = workspaceSession(f);
  const marked = workspaceCanvas({ folders: ["/repo"], canvas: "Rules" });
  kit.entries = [
    {
      eventId: "head",
      record: {
        value: {
          type: "template",
          id: await projectTemplateId("work"),
          canvas: marked,
          agents: [],
          teamIds: [],
        },
      },
    },
  ];
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  try {
    const canvas = async (members: string[]) =>
      (await handle.workspaces?.defaults("work", { solo: true, members }))
        ?.canvas;
    expect(await canvas([viewer, bot])).toBe(marked);
    expect(await canvas([viewer, other])).toBe("Rules");
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["a channel its owner is in", [bot, viewer], "filed"],
  ["a private channel its owner isn't in", [bot], "Your owner can't see"],
])(
  "moves only conversations its owner can see: %s",
  async (_, members, outcome) => {
    const f = await setup();
    const { assign } = workspaceSession(f, members);
    await f.service.create({ type: "example/echo", name: "Echo" });
    const handle = await handleOf(f.run, f.emit);
    try {
      const moving = handle.workspaces?.move("chat", "work");
      if (outcome === "filed") {
        await expect(moving).resolves.toEqual({ status: "filed" });
        expect(assign).toHaveBeenCalledOnce();
      } else {
        await expect(moving).rejects.toThrow(outcome);
        expect(assign).not.toHaveBeenCalled();
      }
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

/** A session whose sidebar has workspace `work` among the built-in sections. */
function arrangeSession(
  f: Awaited<ReturnType<typeof setup>>,
  sectionOrder: readonly string[] | null = [
    "pages",
    "solo",
    "starred",
    "group:work",
    "channels",
    "dms",
  ],
) {
  let data = {
    sections: [{ id: "work", name: "Work", order: 0 }],
    assignments: {},
    ...(sectionOrder ? { sectionOrder } : {}),
  };
  const preferences = {
    refresh: vi.fn(async () => {}),
    writable: true,
    snapshot: () => ({ status: "ready", data }),
    createSection: vi.fn(async (section: { id: string; name: string }) => {
      data = {
        ...data,
        sections: [...data.sections, { ...section, order: 1 }],
      };
    }),
    renameSection: vi.fn(async () => {}),
    removeSection: vi.fn(async () => {}),
    reorderSections: vi.fn(async (_: string, keys: readonly string[]) => {
      const rest = (data.sectionOrder ?? []).filter(
        (key) => !keys.includes(key),
      );
      data = { ...data, sectionOrder: [...keys, ...rest] };
    }),
  };
  Object.assign(f.session, {
    relayAuthor: "f".repeat(64),
    snapshotRead: vi.fn(async () => []),
    sidebarPreferences: preferences,
  });
  return { preferences };
}

it("creates, renames and removes only the owner's known workspaces", async () => {
  const f = await setup();
  const { preferences } = arrangeSession(f);
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  const workspace = handle.workspaces;
  if (!workspace) throw new Error("Missing run workspace capability");
  try {
    const id = await workspace.create("  Credit work ");
    expect(preferences.createSection).toHaveBeenCalledExactlyOnceWith(
      { id, name: "Credit work" },
      expect.any(AbortSignal),
    );
    await expect(workspace.create(" ")).rejects.toThrow("1 to 256");
    await workspace.rename("work", "Team");
    expect(preferences.renameSection).toHaveBeenCalledExactlyOnceWith(
      "work",
      "Team",
      undefined,
      expect.any(AbortSignal),
    );
    await workspace.remove("work");
    expect(preferences.removeSection).toHaveBeenCalledExactlyOnceWith(
      "work",
      expect.any(AbortSignal),
    );
    await expect(workspace.rename("gone", "X")).rejects.toThrow(
      "No such workspace",
    );
    await expect(workspace.remove("gone")).rejects.toThrow("No such workspace");
    expect(preferences.renameSection).toHaveBeenCalledOnce();
    expect(preferences.removeSection).toHaveBeenCalledOnce();
    expect(preferences.createSection).toHaveBeenCalledOnce();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("reports a workspace created when the store saved it before failing", async () => {
  const f = await setup();
  const { preferences } = arrangeSession(f);
  const save = preferences.createSection.getMockImplementation();
  preferences.createSection.mockImplementationOnce(async (section) => {
    await save?.(section);
    throw new Error("confirmation timed out");
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  try {
    await expect(handle.workspaces?.create("New")).resolves.toEqual(
      expect.any(String),
    );
    preferences.createSection.mockRejectedValueOnce(new Error("refused"));
    await expect(handle.workspaces?.create("Other")).rejects.toThrow("refused");
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("reads the sidebar order by name and puts listed sections first", async () => {
  const f = await setup();
  const { preferences } = arrangeSession(f);
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  try {
    expect(await handle.workspaces?.order(undefined)).toEqual([
      { key: "pages", name: "Pages" },
      { key: "solo", name: "Solo" },
      { key: "starred", name: "Starred" },
      { key: "group:work", name: "Work" },
      { key: "channels", name: "Channels" },
      { key: "dms", name: "Direct messages" },
    ]);
    const moved = await handle.workspaces?.order(["pages", "solo", "dms"]);
    expect(preferences.reorderSections).toHaveBeenCalledExactlyOnceWith(
      "pages",
      ["pages", "solo", "dms", "starred", "group:work", "channels"],
      expect.any(AbortSignal),
    );
    expect(moved?.map(({ key }) => key)).toEqual([
      "pages",
      "solo",
      "dms",
      "starred",
      "group:work",
      "channels",
    ]);
    await expect(handle.workspaces?.order(["group:gone"])).rejects.toThrow(
      "Not in the sidebar: group:gone",
    );
    await expect(handle.workspaces?.order(["dms", "dms"])).rejects.toThrow(
      "once each",
    );
    expect(preferences.reorderSections).toHaveBeenCalledOnce();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("refuses the sidebar order of a layout that orders only workspaces", async () => {
  const f = await setup();
  const { preferences } = arrangeSession(f, null);
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  try {
    await expect(handle.workspaces?.order(["dms"])).rejects.toThrow(
      "Sidebar order is unavailable",
    );
    expect(preferences.reorderSections).not.toHaveBeenCalled();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it.each([
  "cached preferences",
  "read-only preferences",
  "owner missing",
  "caller missing",
  "wrong creator",
  "region",
  "wrong authority",
  "wrong coordinate",
])("refuses placement for unconfirmed authority: %s", async (failure) => {
  const f = await setup();
  const authority = "f".repeat(64);
  const assign = vi.fn(async () => {});
  const metadata = event("meta", {
    kind: 39000,
    pubkey: authority,
    tags: [
      ["d", "new-chat"],
      ["t", "stream"],
      ["t", "buzz.solo"],
      ["P", bot],
    ],
  });
  const roster = event("roster", {
    kind: 39002,
    pubkey: authority,
    tags: [
      ["d", "new-chat"],
      ["p", bot],
      ["p", viewer],
    ],
  });
  if (failure === "owner missing")
    roster.tags = roster.tags.filter(([, value]) => value !== viewer);
  if (failure === "caller missing")
    roster.tags = roster.tags.filter(([, value]) => value !== bot);
  if (failure === "wrong creator")
    metadata.tags = metadata.tags.map((tag) =>
      tag[0] === "P" ? ["P", other] : tag,
    );
  if (failure === "region")
    metadata.tags.push(["t", "buzz.region:example:work"]);
  if (failure === "wrong authority") roster.pubkey = other;
  if (failure === "wrong coordinate") roster.tags[0] = ["d", "other-chat"];
  Object.assign(f.session, {
    channelKit: { refresh: vi.fn(async () => {}) },
    relayAuthor: authority,
    snapshotRead: vi.fn(async () => [metadata, roster]),
    sidebarPreferences: {
      refresh: async () => {},
      writable: failure !== "read-only preferences",
      snapshot: () => ({
        status: "ready",
        ...(failure === "cached preferences" ? { cached: true } : {}),
        data: { sections: [{ id: "work", name: "Work" }] },
      }),
      assign,
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  try {
    if (
      failure === "cached preferences" ||
      failure === "read-only preferences"
    ) {
      await expect(handle.workspaces?.list()).rejects.toThrow(
        "Workspaces are unavailable",
      );
      await expect(
        handle.workspaces?.prepare("work", withOwner, "new-chat"),
      ).rejects.toThrow("Workspaces are unavailable");
      expect(f.session.snapshotRead).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      return;
    }
    const file = await handle.workspaces?.prepare(
      "work",
      withOwner,
      "new-chat",
    );
    await handle.publish({
      kind: 9007,
      content: "",
      tags: [
        ["h", "new-chat"],
        ["t", "buzz.solo"],
        ["p", viewer],
      ],
    });
    await expect(file?.("new-chat")).resolves.toMatchObject({
      status: "not-filed",
      error: expect.stringContaining("not confirmed"),
    });
    expect(assign).not.toHaveBeenCalled();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("fences workspace discovery when its community binding changes during the read", async () => {
  const f = await setup();
  const gate = runnerGate();
  const started = runnerGate();
  Object.assign(f.session, {
    channelKit: { refresh: vi.fn(async () => {}) },
    relayAuthor: "f".repeat(64),
    snapshotRead: vi.fn(),
    sidebarPreferences: {
      refresh: async () => {
        started.resolve();
        await gate.promise;
      },
      writable: true,
      snapshot: () => ({
        status: "ready",
        data: { sections: [{ id: "work", name: "Private name" }] },
      }),
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  const pending = handle.workspaces?.list();
  const refused = expect(pending).rejects.toThrow();
  try {
    await started.promise;
    f.signIn(other);
    gate.resolve();
    await refused;
  } finally {
    gate.resolve();
    await f.ctx.fiber.dispose();
  }
});

it("keeps overlapping prepared creates independently fileable through the run", async () => {
  const f = await setup();
  const authority = "f".repeat(64);
  const firstStarted = runnerGate(),
    releaseFirst = runnerGate();
  const assign = vi.fn(async (_id: string) => {});
  Object.assign(f.session, {
    channelKit: { refresh: async () => {} },
    relayAuthor: authority,
    sidebarPreferences: {
      refresh: async () => {},
      writable: true,
      snapshot: () => ({
        status: "ready",
        data: { sections: [{ id: "work", name: "Work" }] },
      }),
      assign,
    },
    snapshotRead: async (filters: readonly ReadFilter[]) => {
      const id = filters[0]?.["#d"]?.[0] ?? "";
      if (id === "first") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return [
        event("meta", {
          kind: 39000,
          pubkey: authority,
          tags: [
            ["d", id],
            ["t", "stream"],
            ["t", "buzz.solo"],
            ["P", bot],
          ],
        }),
        event("roster", {
          kind: 39002,
          pubkey: authority,
          tags: [
            ["d", id],
            ["p", bot],
            ["p", viewer],
          ],
        }),
      ];
    },
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  const handle = await handleOf(f.run, f.emit);
  const ws = handle.workspaces;
  if (!ws) throw new Error("Missing run capability");
  const create = (id: string) =>
    handle.publish({
      kind: 9007,
      content: "",
      tags: [
        ["h", id],
        ["t", "buzz.solo"],
        ["p", viewer],
      ],
    });
  try {
    const first = await ws.prepare("work", withOwner, "first");
    await create("first");
    // First tool is still confirming metadata when the second publishes.
    const second = await ws.prepare("work", withOwner, "second");
    await create("second");
    const pending = first("first");
    await Promise.race([
      firstStarted.promise,
      pending.then(() => {
        throw new Error("First placement finished before its authority read");
      }),
    ]);
    await expect(second("second")).resolves.toEqual({ status: "filed" });
    releaseFirst.resolve();
    await expect(pending).resolves.toEqual({ status: "filed" });
    expect(assign.mock.calls.map(([id]) => id)).toEqual(["second", "first"]);
    await expect(first("first")).rejects.toThrow("already attempted");
  } finally {
    releaseFirst.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each(["authority", "assignment"])(
  "retains truthful status when retired during pending %s",
  async (boundary) => {
    const f = await setup();
    const authority = "f".repeat(64);
    const started = runnerGate(),
      release = runnerGate();
    const signal = new AbortController();
    let durable = false;
    const assign = vi.fn(async () => {
      durable = true;
      started.resolve();
      await release.promise;
    });
    Object.assign(f.session, {
      channelKit: { refresh: async () => {} },
      relayAuthor: authority,
      sidebarPreferences: {
        refresh: async () => {},
        writable: true,
        snapshot: () => ({
          status: "ready",
          data: { sections: [{ id: "work", name: "Work" }] },
        }),
        assign,
      },
      snapshotRead: async () => {
        if (boundary === "authority") {
          started.resolve();
          await release.promise;
        }
        return [
          event("meta", {
            kind: 39000,
            pubkey: authority,
            tags: [
              ["d", "chat"],
              ["t", "stream"],
              ["t", "buzz.solo"],
              ["P", bot],
            ],
          }),
          event("roster", {
            kind: 39002,
            pubkey: authority,
            tags: [
              ["d", "chat"],
              ["p", bot],
              ["p", viewer],
            ],
          }),
        ];
      },
    });
    await f.service.create({ type: "example/echo", name: "Echo" });
    const handle = await handleOf(f.run, f.emit);
    try {
      const file = await handle.workspaces?.prepare(
        "work",
        withOwner,
        "chat",
        signal.signal,
      );
      await handle.publish({
        kind: 9007,
        content: "",
        tags: [
          ["h", "chat"],
          ["t", "buzz.solo"],
          ["p", viewer],
        ],
      });
      const pending = file?.("chat");
      await started.promise;
      signal.abort(new Error("retired"));
      release.resolve();
      await expect(pending).resolves.toMatchObject({
        status: boundary === "authority" ? "not-filed" : "unconfirmed",
      });
      expect(durable).toBe(boundary === "assignment");
    } finally {
      release.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["filed", "deleted", "retired"])(
  "uses the shared workspace writer across placement outcome: %s",
  async (outcome) => {
    const f = await setup();
    const call = new AbortController();
    const saved = runnerGate();
    const release = runnerGate();
    let head: SidebarPreferences = {
      sections: [{ id: "work", name: "Work", order: 0 }],
      assignments: {},
      sectionOrder: [],
      legacyTemplates: { work: "do-not-copy" },
      starred: [],
      muted: [],
    };
    const save = vi.fn(
      async ({ channelId, sectionId }: SidebarAssignmentIntent) => {
        if (!head.sections.some(({ id }) => id === sectionId))
          throw new Error("Sidebar group no longer exists");
        if (channelId && sectionId)
          head = {
            ...head,
            assignments: { ...head.assignments, [channelId]: sectionId },
          };
        if (outcome === "retired") {
          saved.resolve();
          await release.promise;
        }
        return head;
      },
    );
    const preferences = createSidebarPreferencesStore({
      available: true,
      read: async () => head,
      write: save,
      writeStar: async () => [],
    });
    const authority = "f".repeat(64);
    Object.assign(f.session, {
      channelKit: { refresh: async () => {} },
      sidebarPreferences: preferences.queries,
      relayAuthor: authority,
      snapshotRead: async () => [
        event("meta", {
          kind: 39000,
          pubkey: authority,
          tags: [
            ["d", "new-chat"],
            ["t", "stream"],
            ["t", "buzz.solo"],
            ["P", bot],
          ],
        }),
        event("roster", {
          kind: 39002,
          pubkey: authority,
          tags: [
            ["d", "new-chat"],
            ["p", bot],
            ["p", viewer],
          ],
        }),
      ],
    });
    await f.service.create({ type: "example/echo", name: "Echo" });
    const handle = await handleOf(f.run, f.emit);
    try {
      const file = await handle.workspaces?.prepare(
        "work",
        withOwner,
        "new-chat",
        call.signal,
      );
      await handle.publish({
        kind: 9007,
        content: "",
        tags: [
          ["h", "new-chat"],
          ["t", "buzz.solo"],
          ["p", viewer],
        ],
      });
      if (outcome === "deleted") head = { ...head, sections: [] };
      if (outcome === "deleted") {
        await expect(file?.("new-chat")).resolves.toMatchObject({
          status: "unconfirmed",
          error: expect.stringContaining("Sidebar group no longer exists"),
        });
        expect(head.assignments).toEqual({});
      } else {
        const pending = file?.("new-chat");
        if (outcome === "retired") {
          await saved.promise;
          // The real preference writer's save has committed its fixture head.
          call.abort(new Error("retired after save"));
          release.resolve();
        }
        await expect(pending).resolves.toMatchObject({
          status: outcome === "retired" ? "unconfirmed" : "filed",
        });
        expect(save).toHaveBeenCalledExactlyOnceWith(
          { channelId: "new-chat", sectionId: "work" },
          expect.any(AbortSignal),
        );
        await preferences.queries.refresh();
        expect(preferences.queries.snapshot().data?.assignments).toEqual({
          "new-chat": "work",
        });
      }
    } finally {
      release.resolve();
      preferences.dispose();
      await f.ctx.fiber.dispose();
    }
  },
);
