import { bundledOwner } from "../../plugins/provenance";
import type { AttentionSource } from "./attention-sources";
import { appClient } from "../../buzz-mcp/app-client";
import { ClaudeDefaults } from "../../bundled/claude-code/defaults";
import { CodexProvider } from "../../bundled/codex/tabs";
import type { AgentModelSettingsContext } from "./model-settings";
import { callAttentionTool } from "../../buzz-mcp/attention";
import { callTool } from "../../buzz-mcp/tools";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile as readLocalFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { expect, it, vi } from "vitest";
import type { Subject } from "./agent-config";
import type { RelayEvent } from "../relay/events";
import type { DecisionResult } from "../decisions/service";
import { memoryStorage } from "./test-fakes";
import { bot, channel, event, other, sibling, viewer } from "./service-testing";
import { type Config, echo, setup } from "./service-setup";
import {
  deploy,
  runnerGate,
  settle,
  internals,
  member,
  here,
  fakeJev,
  answered,
  chat,
  posted,
  nowSeconds,
  record,
  hostedKey,
  cloud,
  sourceCommand,
  heldCommand,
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

it("submits an unsaved creation draft and creates only after owner review", async () => {
  const { service, native, plugin, select, second } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle) throw new Error("Missing handle");
  const client = appClient(handle, {
    read: vi.fn(),
    protectionContext: async () => ({ messages: [] }),
    memories: async () => ({ entries: [], partial: false }),
  });
  select(second.origin);
  const result = JSON.parse(
    (await callTool(client, {}, "agent_create", {
      type: "example/echo",
      name: " Child ",
      instructions: "Review PRs.",
    })) as string,
  );
  expect(result).toEqual({ requestId: expect.any(String), saved: false });
  expect(native.create).toHaveBeenCalledTimes(1);
  const [draft] = service.creationRequests();
  expect(draft).toMatchObject({
    id: result.requestId,
    type: "example/echo",
    name: "Child",
    instructions: "Review PRs.",
    requester: bot,
    community: "https://relay.example.test",
  });
  await service.approveCreation(result.requestId, {
    type: "example/echo",
    name: "Reviewed",
    config: { reply: "reviewed" },
  });
  expect(native.create).toHaveBeenLastCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Reviewed",
  );
  expect(service.creationRequests()).toEqual([]);
  await expect(
    service.approveCreation(result.requestId, {
      type: "example/echo",
      name: "Again",
    }),
  ).rejects.toThrow();
  select("https://relay.example.test");
  expect(service.find(sibling)?.config).toEqual({ reply: "reviewed" });
});

it("dismisses a creation draft without creating an identity", async () => {
  const { service, native, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.createAgent) throw new Error("Missing creation handle");
  const result = await handle.createAgent({
    type: "example/echo",
    name: "Child",
  });
  service.dismissCreation(result.requestId);
  expect(service.creationRequests()).toEqual([]);
  expect(native.create).toHaveBeenCalledTimes(1);
});

it("refuses agent creation through a stale handle or an unavailable type", async () => {
  const { service, native, plugin, connect, ctx } = await setup();
  ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register({
      id: "plain",
      title: "Plain",
      defaults: () => ({ config: {} }),
      run: vi.fn(),
    });
  await service.create({ type: "example/echo", name: "Parent" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle) throw new Error("Missing handle");
  await expect(
    handle.createAgent?.({ type: "missing", name: "Child" }),
  ).rejects.toThrow("not available");
  await expect(
    handle.createAgent?.({ type: "example/echo", name: " " }),
  ).rejects.toThrow("Name the agent");
  await expect(
    handle.createAgent?.({
      type: "other/plain",
      name: "Child",
      instructions: "Triage.",
    }),
  ).rejects.toThrow("Plain agents have no instructions to set");
  expect(service.creationRequests()).toEqual([]);
  connect(false);
  await expect(
    handle.createAgent?.({ type: "example/echo", name: "Child" }),
  ).rejects.toThrow();
  expect(native.create).toHaveBeenCalledTimes(1);
});

it("keeps a failed review for retry and rejects concurrent approvals", async () => {
  const { service, native, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.createAgent) throw new Error("Missing creation handle");
  const { requestId } = await handle.createAgent({
    type: "example/echo",
    name: "Child",
  });
  await expect(
    service.approveCreation(requestId, { type: "missing", name: "Child" }),
  ).rejects.toThrow("not available");
  expect(service.creationRequests()).toHaveLength(1);
  const create = native.create;
  if (!create) throw new Error("Missing native creation");
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  native.create = vi.fn(async (...args: Parameters<typeof create>) => {
    await waiting;
    return create(...args);
  });
  const saving = service.approveCreation(requestId, {
    type: "example/echo",
    name: "Child",
  });
  await expect(
    service.approveCreation(requestId, {
      type: "example/echo",
      name: "Duplicate",
    }),
  ).rejects.toThrow("pending");
  release();
  await saving;
  expect(service.creationRequests()).toEqual([]);
});

it("refuses approval after leaving the requesting community", async () => {
  const { service, native, plugin, leave } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.createAgent) throw new Error("Missing creation handle");
  const { requestId } = await handle.createAgent({
    type: "example/echo",
    name: "Child",
  });
  leave("https://relay.example.test");
  await expect(
    service.approveCreation(requestId, { type: "example/echo", name: "Child" }),
  ).rejects.toThrow("community");
  expect(native.create).toHaveBeenCalledTimes(1);
});

it("submits an unsaved change draft and applies only the owner's reviewed changes", async () => {
  const { service, native, plugin, ctx } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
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
      run: vi.fn(),
    });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle) throw new Error("Missing handle");
  const client = appClient(handle, {
    read: vi.fn(),
    protectionContext: async () => ({ messages: [] }),
    memories: async () => ({ entries: [], partial: false }),
  });
  const result = JSON.parse(
    (await callTool(client, {}, "agent_update", {
      agent: "Child",
      name: " Kid ",
      type: "other/relay",
      instructions: "Review PRs.",
    })) as string,
  );
  expect(result).toEqual({ requestId: expect.any(String), saved: false });
  expect(service.updateRequests()).toEqual([
    {
      id: result.requestId,
      requester: bot,
      requesterName: "Parent",
      owner: viewer,
      community: "https://relay.example.test",
      agent: sibling,
      agentName: "Child",
      agentType: "example/echo",
      name: "Kid",
      type: "other/relay",
      instructions: "Review PRs.",
    },
  ]);
  expect(native.setType).not.toHaveBeenCalled();
  expect(service.find(sibling)).toMatchObject({
    name: "Child",
    type: "example/echo",
  });
  await service.approveUpdate(result.requestId, {
    name: "Reviewer",
    type: "other/relay",
    config: { prompt: "Review carefully.", model: "small" },
  });
  expect(service.find(sibling)).toMatchObject({
    name: "Reviewer",
    type: "other/relay",
    config: { prompt: "Review carefully.", model: "small" },
  });
  expect(service.find(bot)).toMatchObject({
    name: "Parent",
    type: "example/echo",
  });
  expect(service.updateRequests()).toEqual([]);
  await expect(
    service.approveUpdate(result.requestId, {
      name: "Again",
      type: "example/echo",
    }),
  ).rejects.toThrow("No such pending");
});

it("changes instructions in place and discards a dismissed change draft", async () => {
  const { service, native, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent) throw new Error("Missing change handle");
  const { requestId } = await handle.updateAgent({
    agent: sibling,
    instructions: "Triage.",
  });
  await service.approveUpdate(requestId, {
    name: "Child",
    type: "example/echo",
    config: { reply: "Triage." },
  });
  expect(service.find(sibling)?.config).toEqual({ reply: "Triage." });
  const draft = await handle.updateAgent({ agent: "Child", name: "Kid" });
  service.dismissUpdate(draft.requestId);
  expect(service.updateRequests()).toEqual([]);
  expect(service.find(sibling)?.name).toBe("Child");
  expect(native.setType).not.toHaveBeenCalled();
});

it("reads model selections through MCP by name and in lists without exposing config", async () => {
  const f = await setup();
  const defaults = new ClaudeDefaults(memoryStorage());
  f.plugin.agents.register({
    ...f.type,
    id: "models",
    readModelSettings: (config, context) =>
      defaults.readModelSettings(config, context),
  });
  await f.service.create({ type: "example/echo", name: "Reader" });
  await f.service.create({ type: "example/models", name: "Model" });
  await f.service.save(sibling, { config: { reply: "secret config" } });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle?.readAgents) throw new Error("Missing read handle");
  const client = appClient(handle, {
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  const read = async (agent?: string) =>
    JSON.parse((await callTool(client, {}, "agent_read", { agent })) as string);
  try {
    for (const model of ["model-a", "model-b"]) {
      await defaults.save({ model, effort: "high" });
      const expected = {
        pubkey: sibling,
        name: "Model",
        type: "example/models",
        instructions: "secret config",
        synced: false,
        modelSettings: {
          model: {
            source: "default",
            resolved: { value: model, source: "device" },
          },
          effort: {
            source: "default",
            resolved: { value: "high", source: "device" },
          },
        },
      };
      expect(await read("Model")).toEqual(expected);
      expect(await read(sibling)).toEqual(expected);
      expect(await read()).toContainEqual(expected);
      const membership = f.service.find(sibling);
      if (!membership) throw new Error("Missing local agent");
      expect(await f.plugin.agents.readModelSettings?.(membership.key)).toEqual(
        expected.modelSettings,
      );
    }
    expect(await read("Reader")).toMatchObject({
      modelSettings: { unavailable: expect.any(String) },
    });
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("reads execution placement from saved state before projecting native defaults", async () => {
  const storage = memoryStorage();
  const f = await setup({ storage });
  const defaults = new ClaudeDefaults(memoryStorage());
  await defaults.save({ model: "local-model", effort: "high" });
  f.plugin.agents.register({
    ...f.type,
    id: "models",
    execution: true,
    readModelSettings: (config, context) =>
      defaults.readModelSettings(config, context),
  });
  await f.service.create({ type: "example/models", name: "Model" });
  const agent = f.service.find(bot);
  if (!agent) throw new Error("Missing local agent");
  const key = `buzz.agent.execution.v1:${agent.key}`;
  // The synchronous copy can lag another writer; inspect the saved binding.
  const get = storage.get;
  const cached = vi
    .spyOn(storage, "get")
    .mockImplementation((entry) => (entry === key ? null : get(entry)));
  try {
    await storage.set(key, JSON.stringify({ provider: "example/remote" }));
    expect(await f.service.readModelSettings(agent.key)).toEqual({
      model: { source: "default", resolved: { unavailable: "remote" } },
      effort: { source: "default", resolved: { unavailable: "remote" } },
    });
    await storage.set(key, "invalid");
    expect(await f.service.readModelSettings(agent.key)).toEqual({
      model: {
        source: "default",
        resolved: { unavailable: "execution-unavailable" },
      },
      effort: {
        source: "default",
        resolved: { unavailable: "execution-unavailable" },
      },
    });
  } finally {
    cached.mockRestore();
    await storage.set(key, null);
    await f.ctx.fiber.dispose();
  }
});

it("reads an agent a Delete left half done as needing that Delete, not as on another device", async () => {
  const f = await setup({
    listed: [record(sibling)],
    identities: [{ ...here(sibling), name: "Stuck", deleting: true }],
  });
  await f.service.create({ type: "example/echo", name: "Reader" });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle?.readAgents) throw new Error("Missing read handle");
  const unavailable =
    "Stuck's Delete didn't finish. Delete it again to finish.";
  const stuck = {
    pubkey: sibling,
    unavailable,
    modelSettings: { unavailable },
  };
  try {
    expect(await handle.readAgents(sibling)).toMatchObject(stuck);
    const all = await handle.readAgents();
    expect(all).toContainEqual(expect.objectContaining(stuck));
    expect(
      [all].flat().filter(({ pubkey }) => pubkey === sibling),
    ).toHaveLength(1);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("does not infer another device's model settings from its local type", async () => {
  const f = await setup({ listed: [record(sibling)] });
  await f.service.create({ type: "example/echo", name: "Reader" });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle?.readAgents) throw new Error("Missing read handle");
  try {
    expect(await handle.readAgents(sibling)).toMatchObject({
      pubkey: sibling,
      modelSettings: {
        unavailable: "Its model settings are on another device",
      },
    });
    expect(await handle.readAgents()).toContainEqual(
      expect.objectContaining({
        pubkey: sibling,
        modelSettings: {
          unavailable: "Its model settings are on another device",
        },
      }),
    );
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("reads confirmed synced model settings and preserves execution's effort refusal", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: sibling,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.settings",
  };
  const f = await setup({
    binding: (agent) =>
      agent.pubkey === sibling ? { settings: { mode: "synced", subject } } : {},
  });
  const provider = new CodexProvider(async (_id, options) => {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    return {
      exited,
      end: async () => {
        exit(0);
      },
      kill: async () => {
        exit(null);
      },
      write: async (line) => {
        const wire = JSON.parse(line);
        if (wire.id === undefined) return;
        const result =
          wire.method === "account/read"
            ? { requiresOpenaiAuth: false }
            : wire.method === "model/list"
              ? {
                  data: [
                    {
                      model: "synced-model",
                      displayName: "Synced model",
                      description: "",
                      isDefault: true,
                      defaultReasoningEffort: "medium",
                      supportedReasoningEfforts: [
                        { reasoningEffort: "medium", description: "" },
                      ],
                    },
                  ],
                  nextCursor: null,
                }
              : {};
        options?.onStdout?.(`${JSON.stringify({ id: wire.id, result })}\n`);
      },
    };
  }, memoryStorage());
  await provider.check();
  const project = vi.fn((config: Config, context?: AgentModelSettingsContext) =>
    provider.readModelSettings(config, context),
  );
  f.plugin.agents.register({
    ...f.type,
    id: "models",
    readModelSettings: project,
    syncedSettings: {
      schema: { model: "string", effort: "string" },
      withSynced: (config, settings) => ({
        ...config,
        ...settings,
      }),
    },
  });
  await f.service.create({ type: "example/echo", name: "Reader" });
  await f.service.create({ type: "example/models", name: "Model" });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle?.readAgents) throw new Error("Missing read handle");
  const client = appClient(handle, {
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  const read = async (agent?: string) =>
    JSON.parse((await callTool(client, {}, "agent_read", { agent })) as string);
  try {
    expect(await read(sibling)).toMatchObject({
      modelSettings: { unavailable: "Its synced config could not be read" },
    });
    expect(project).not.toHaveBeenCalled();
    const store = internals(f.service).configStore;
    const revise = (settings: object) =>
      store.applyRead(subject, store.capture(subject), {
        kind: "head",
        event: finalizeEvent(
          {
            kind: 45010,
            created_at: 1,
            content: JSON.stringify({
              version: 1,
              agentType: "example/models",
              settings,
            }),
            tags: [["op", "create"]],
          },
          generateSecretKey(),
        ) as RelayEvent,
      });
    for (const effort of ["xhigh", "medium"]) {
      revise({ model: "synced-model", effort });
      const expected = {
        model: {
          source: "configured",
          value: "synced-model",
          resolved: { value: "synced-model", source: "configured" },
        },
        effort: {
          source: "configured",
          value: effort,
          resolved:
            effort === "xhigh"
              ? { unavailable: "unsupported" }
              : { value: "medium", source: "configured" },
        },
      };
      expect(await read("Model")).toMatchObject({ modelSettings: expected });
      expect(await read()).toContainEqual(
        expect.objectContaining({ pubkey: sibling, modelSettings: expected }),
      );
      const agent = f.service.find(sibling);
      if (!agent) throw new Error("Missing local agent");
      expect(await f.plugin.agents.readModelSettings?.(agent.key)).toEqual(
        expected,
      );
    }
    revise({ model: { secret: "invalid config" } });
    expect(await read(sibling)).toMatchObject({
      modelSettings: { unavailable: "Its synced config could not be read" },
    });
  } finally {
    provider.dispose();
    await f.ctx.fiber.dispose();
  }
});

it.each(["edit", "delete"])(
  "keeps instruction text and revision together when %s arrives during placement inspection",
  async (change) => {
    const subject: Subject = {
      owner: viewer,
      community: "https://relay.example.test",
      subject: sibling,
      channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
      type: "buzz.agent.instructions",
    };
    const storage = memoryStorage();
    const f = await setup({
      storage,
      binding: (agent) =>
        agent.pubkey === sibling
          ? { instructions: { mode: "synced", subject } }
          : {},
    });
    f.plugin.agents.register<Config & { instructions?: string }>({
      ...f.type,
      id: "placed",
      execution: true,
      carry: ({ instructions }) => ({ instructions: instructions ?? "" }),
    });
    await f.service.create({ type: "example/echo", name: "Reader" });
    await f.service.create({ type: "example/placed", name: "Placed" });
    await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
    const handle = f.plugin.agents.handle(bot);
    const agent = f.service.find(sibling);
    if (!handle?.readAgents || !agent) throw new Error("Missing read agent");
    const store = internals(f.service).configStore;
    const revise = (text: string, op = "create") => {
      const event = finalizeEvent(
        {
          kind: 45010,
          created_at: 1,
          content: JSON.stringify({ version: 1, text }),
          tags: [["op", op]],
        },
        generateSecretKey(),
      ) as RelayEvent;
      store.applyRead(subject, store.capture(subject), { kind: "head", event });
      return event.id;
    };
    const revision = revise("Before");
    const entered = runnerGate();
    const release = runnerGate();
    const read = storage.read;
    const held = vi.spyOn(storage, "read").mockImplementation(async (key) => {
      if (key === `buzz.agent.execution.v1:${agent.key}`) {
        entered.resolve();
        await release.promise;
      }
      return read(key);
    });
    const pending = handle.readAgents("Placed");
    try {
      await entered.promise;
      const next = revise("After", change === "delete" ? "delete" : "edit");
      release.resolve();
      const result = await pending;
      expect(result).toMatchObject({
        instructions: "Before",
        synced: true,
      });
      expect(
        result,
        "Instruction revision must match captured text",
      ).toMatchObject({ revision });
      const current = (await handle.readAgents()) as unknown[];
      expect(current).toContainEqual(
        expect.objectContaining(
          change === "delete"
            ? { pubkey: sibling, unavailable: expect.any(String) }
            : { pubkey: sibling, instructions: "After", revision: next },
        ),
      );
    } finally {
      release.resolve();
      await pending;
      held.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("reads synced instructions it can't use as unavailable, not empty", async () => {
  const subject: Subject = {
    owner: viewer,
    community: "https://relay.example.test",
    subject: bot,
    channel: "9b353519-f4fe-4757-aef4-bec6cc0ae54c",
    type: "buzz.agent.instructions",
  };
  const f = await setup({
    binding: () => ({ instructions: { mode: "synced", subject } }),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle?.readAgents) throw new Error("Missing read handle");
  const store = internals(f.service).configStore;
  const head = (content: string, op = "create", problem?: string) => {
    const event = finalizeEvent(
      { kind: 45010, created_at: 1, content, tags: [["op", op]] },
      generateSecretKey(),
    ) as RelayEvent;
    store.applyRead(subject, store.capture(subject), {
      kind: "head",
      event,
      ...(problem && { problem }),
    });
    return event;
  };
  const read = () => handle.readAgents?.(bot);
  // Unavailable: nothing confirmed yet.
  expect(await read()).toEqual({
    pubkey: bot,
    name: "Echo",
    type: "example/echo",
    modelSettings: { unavailable: expect.any(String) },
    unavailable: expect.any(String),
  });
  head(JSON.stringify({ version: 1 }), "create", "No instructions text");
  expect(await read()).toMatchObject({ unavailable: expect.any(String) });
  expect(await read()).not.toHaveProperty("revision");
  head("", "delete");
  expect(await read()).toMatchObject({ unavailable: expect.any(String) });
  expect(await read()).not.toHaveProperty("revision");
  // Empty instructions that are valid stay a synced success.
  const empty = head(JSON.stringify({ version: 1, text: "" }));
  expect(await read()).toMatchObject({ synced: true, revision: empty.id });
  expect(await read()).not.toHaveProperty("unavailable");
  await f.ctx.fiber.dispose();
});

it("reads the owner's agents and teams, and saves only a reviewed team draft", async () => {
  const { service, plugin } = await setup();
  plugin.agents.register(cloud().type);
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await service.create({ type: "example/cloud", name: "Sky" });
  const team = await service.saveTeam({
    draft: crypto.randomUUID(),
    name: "Crew",
    instructions: "Ship.",
    members: [bot, sibling],
  });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.readAgents || !handle.readTeams || !handle.updateTeam)
    throw new Error("Missing config handles");
  expect(await handle.readAgents()).toEqual([
    expect.objectContaining({ pubkey: bot, name: "Parent" }),
    expect.objectContaining({ pubkey: sibling, name: "Child" }),
    {
      pubkey: hostedKey,
      name: "Sky",
      type: "example/cloud",
      modelSettings: { unavailable: "Its provider keeps its model settings" },
      unavailable: "Its provider keeps its config",
    },
  ]);
  expect(await handle.readAgents("Child")).toMatchObject({
    pubkey: sibling,
    type: "example/echo",
    synced: false,
  });
  await expect(handle.readAgents("Nobody")).rejects.toThrow("no agent");
  // Synced config the owner can read is returned, read only.
  const internals = service as unknown as {
    callerOrigin(agent: unknown): string;
    communityConfigs: Map<string, unknown>;
  };
  const origin = internals.callerOrigin(service.find(bot));
  const before = internals.communityConfigs.get(origin);
  const readInstructions = vi.fn(async () => ({
    instructions: "Fly.",
    revision: "r1",
  }));
  internals.communityConfigs.set(origin, {
    binding: () => undefined,
    ...(before as object),
    readInstructions,
  });
  try {
    // A named local agent reads no remote one.
    await handle.readAgents("Child");
    expect(readInstructions).not.toHaveBeenCalled();
    expect(await handle.readAgents("Sky")).toEqual({
      pubkey: hostedKey,
      name: "Sky",
      type: "example/cloud",
      modelSettings: { unavailable: "Its provider keeps its model settings" },
      instructions: "Fly.",
      revision: "r1",
      synced: true,
    });
    expect(readInstructions).toHaveBeenCalledWith(hostedKey);
  } finally {
    if (before) internals.communityConfigs.set(origin, before);
    else internals.communityConfigs.delete(origin);
  }
  expect(await handle.readTeams(team.id)).toEqual({
    id: team.id,
    name: "Crew",
    instructions: "Ship.",
    members: [
      { pubkey: bot, name: "Parent" },
      { pubkey: sibling, name: "Child" },
    ],
    synced: false,
  });
  await expect(handle.updateTeam({ team: "Crew" })).rejects.toThrow(
    "at least one change",
  );
  const { requestId } = await handle.updateTeam({
    team: "Crew",
    instructions: "Ship carefully.",
  });
  expect(service.teamUpdateRequests()).toEqual([
    expect.objectContaining({
      id: requestId,
      team: team.id,
      base: { name: "Crew", instructions: "Ship." },
      instructions: "Ship carefully.",
    }),
  ]);
  expect(await handle.readTeams("Crew")).toMatchObject({
    instructions: "Ship.",
  });
  await service.approveTeamUpdate(requestId, {
    name: "Crew",
    instructions: "Ship with care.",
  });
  expect(await handle.readTeams("Crew")).toMatchObject({
    instructions: "Ship with care.",
    members: [{ pubkey: bot }, { pubkey: sibling }],
  });
  expect(service.teamUpdateRequests()).toEqual([]);
  // A draft over a team that changed since is refused, and kept to dismiss.
  const stale = await handle.updateTeam({ team: team.id, name: "Squad" });
  await service.saveTeam({
    id: team.id,
    name: "Crew",
    instructions: "Elsewhere.",
    members: [bot, sibling],
  });
  await expect(
    service.approveTeamUpdate(stale.requestId, {
      name: "Squad",
      instructions: "Elsewhere.",
    }),
  ).rejects.toThrow("changed since");
  service.dismissTeamUpdate(stale.requestId);
  expect(service.teamUpdateRequests()).toEqual([]);
});

it("drafts a proposed picture for the owner to save, and refuses one that is not an HTTPS image", async () => {
  const { service, native, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent || !handle.createAgent)
    throw new Error("Missing request handles");
  const old = "https://relay.example/media/old.png";
  const url = "https://relay.example/media/new.png";
  const uploaded = (value: string) => async () => value;
  await service.save(sibling, { picture: old });
  native.setPicture.mockClear();
  for (const value of ["http://relay.example/media/new.png", "new.png"]) {
    const picture = uploaded(value);
    await expect(
      handle.updateAgent({ agent: "Child", picture }),
    ).rejects.toThrow("HTTPS image URL");
    await expect(
      handle.createAgent({ type: "example/echo", name: "Kid", picture }),
    ).rejects.toThrow("HTTPS image URL");
  }
  await expect(
    handle.updateAgent({ agent: "Child", picture: uploaded(old) }),
  ).rejects.toThrow("at least one change");
  const { requestId } = await handle.updateAgent({
    agent: "Child",
    picture: uploaded(url),
  });
  expect(service.updateRequests()).toMatchObject([
    { id: requestId, agent: sibling, picture: url },
  ]);
  expect(native.setPicture).not.toHaveBeenCalled();
  await service.approveUpdate(requestId, {
    name: "Child",
    type: "example/echo",
    picture: url,
  });
  expect(native.setPicture).toHaveBeenCalledWith(member(sibling), url);
  expect(service.find(sibling)?.picture).toBe(url);
  await handle.createAgent({
    type: "example/echo",
    name: "Kid",
    picture: uploaded(url),
  });
  expect(service.creationRequests()).toMatchObject([
    { name: "Kid", picture: url },
  ]);
});

it("uploads a proposed picture only once its request is valid", async () => {
  const { service, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent || !handle.createAgent)
    throw new Error("Missing request handles");
  const picture = vi.fn(async () => "https://relay.example/media/new.png");
  await expect(
    handle.updateAgent({ agent: "Nobody", picture }),
  ).rejects.toThrow("no agent here");
  await expect(
    handle.createAgent({ type: "example/missing", name: "Kid", picture }),
  ).rejects.toThrow("not available");
  for (let i = 0; i < 16; i++)
    await handle.updateAgent({ agent: sibling, name: `Kid ${i}` });
  await expect(handle.updateAgent({ agent: "Child", picture })).rejects.toThrow(
    "pending agent requests",
  );
  await expect(
    handle.createAgent({ type: "example/echo", name: "Kid", picture }),
  ).rejects.toThrow("pending agent requests");
  expect(picture).not.toHaveBeenCalled();
});

it("keeps a picture proposal's agent when another takes its name during the upload", async () => {
  const { service, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent) throw new Error("Missing change handle");
  const url = "https://relay.example/media/new.png";
  let release = () => {};
  const picture = vi.fn(
    () => new Promise<string>((resolve) => (release = () => resolve(url))),
  );
  const proposal = handle.updateAgent({ agent: "Child", picture });
  await vi.waitFor(() => expect(picture).toHaveBeenCalledOnce());
  await service.save(sibling, { name: "Moved" });
  await service.save(bot, { name: "Child" });
  release();
  await proposal;
  expect(service.updateRequests()).toMatchObject([
    { agent: sibling, agentName: "Moved", picture: url },
  ]);
});

it("releases a deleted agent's pending change requests", async () => {
  const { service, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent) throw new Error("Missing change handle");
  for (let i = 0; i < 16; i++)
    await handle.updateAgent({ agent: sibling, name: `Kid ${i}` });
  await expect(
    handle.updateAgent({ agent: sibling, name: "Kid" }),
  ).rejects.toThrow("pending agent requests");
  await service.remove(sibling);
  expect(service.updateRequests()).toEqual([]);
  await expect(
    handle.createAgent?.({ type: "example/echo", name: "Kid" }),
  ).resolves.toMatchObject({ requestId: expect.any(String) });
});

it("refuses change drafts it cannot apply", async () => {
  const { service, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Parent" });
  await service.create({ type: "example/echo", name: "Child" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const handle = plugin.agents.handle(bot);
  if (!handle?.updateAgent) throw new Error("Missing change handle");
  await expect(
    handle.updateAgent({ agent: "Nobody", name: "Kid" }),
  ).rejects.toThrow("no agent here");
  await expect(handle.updateAgent({ agent: "Child" })).rejects.toThrow(
    "at least one change",
  );
  await expect(
    handle.updateAgent({ agent: "Child", name: " Child " }),
  ).rejects.toThrow("at least one change");
  await expect(
    handle.updateAgent({ agent: "Child", type: "missing" }),
  ).rejects.toThrow("not available");
  await service.save(bot, { name: "Child" });
  await expect(
    handle.updateAgent({ agent: "Child", name: "Kid" }),
  ).rejects.toThrow("use its pubkey");
  expect(service.updateRequests()).toEqual([]);
});

it.each([true, false])(
  "retains an event until destination membership is confirmed (member: %s)",
  async (member) => {
    const { service, run, emit, confirm, session } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const destination = "11111111-1111-1111-1111-111111111111";
    const list = session.channels.list();
    let cached = true;
    let members = [viewer, bot];
    vi.spyOn(session.channels, "list").mockImplementation(() => ({
      ...list,
      channels: [
        ...list.channels,
        {
          id: destination,
          name: "Destination",
          members,
          ...(cached ? { cached: true as const } : {}),
        },
      ],
    }));
    const watch = service.find(bot)?.attention["watch/channel"]?.value;
    if (watch?.type !== "event") throw new Error("fixture");
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": { ...watch, channel: destination } },
    });
    emit({ channelId: channel, events: [deploy("destination-roster")] });
    await settle();
    expect(run).not.toHaveBeenCalled();
    cached = false;
    members = member ? [viewer, bot] : [viewer];
    confirm("saved", [viewer, bot]);
    if (member) await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    else await settle();
    expect(run).toHaveBeenCalledTimes(member ? 1 : 0);
    members = [viewer, bot];
    confirm("saved", [viewer, bot]);
    await settle();
    expect(run).toHaveBeenCalledTimes(member ? 1 : 0);
  },
);

it.each(["other-channel", "missing"])(
  "does not deliver Attention to a root outside its channel (%s)",
  async (where) => {
    const { service, run, emit, native, plugin } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const root = "e".repeat(64);
    native.query.mockResolvedValue(
      where === "missing"
        ? []
        : [
            event(root, {
              tags: [["h", "another-channel"]],
              content: "Private root",
            }),
          ],
    );
    const watch = service.find(bot)?.attention["watch/channel"]?.value;
    if (watch?.type !== "event") throw new Error("fixture");
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": { ...watch, channel, root } },
    });
    emit({ channelId: channel, events: [deploy("mismatched-root")] });
    await settle();
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(native.query).toHaveBeenCalledWith(member(bot), [
      { ids: [root], kinds: [9, 40002], "#h": [channel], limit: 1 },
    ]);
    const attention = plugin.agents.handle(bot)?.attention;
    if (!attention) throw new Error("Missing handle");
    const shown = await attention.show("watch/channel");
    expect(shown).toMatchObject({
      delivery: {
        status: "blocked",
        reason: expect.stringMatching(/root.*channel/i),
      },
    });
    await attention.write(
      "watch/channel",
      { ...watch, channel },
      {
        expected: shown.expected_state,
      },
    );
    expect(await attention.show("watch/channel")).not.toHaveProperty(
      "delivery",
    );
    emit({ channelId: channel, events: [deploy("corrected-root")] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  },
);

it.each(["watch_update", "watch_disable"] as const)(
  "keeps rooted watch status and local %s available when root verification rejects",
  async (operation) => {
    const { service, native, plugin } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const root = "e".repeat(64);
    native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
    const watch = service.find(bot)?.attention["watch/channel"]?.value;
    if (watch?.type !== "event") throw new Error("fixture");
    await service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/channel": { ...watch, channel, root } },
    });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    const handle = plugin.agents.handle(bot);
    if (!handle) throw new Error("Missing handle");
    const before = await handle.attention.show("watch/channel");
    native.query.mockRejectedValue(new Error("Relay read refused"));
    const shown = JSON.parse(
      (await callAttentionTool(handle.attention, "watch_show", {
        id: "channel",
      })) as string,
    );
    expect(shown).toMatchObject({
      object: before.object,
      expected_state: before.expected_state,
      delivery: { status: "held", reason: expect.stringMatching(/verif/i) },
    });
    const result = JSON.parse(
      (await callAttentionTool(handle.attention, operation, {
        id: "channel",
        expected_state: before.expected_state,
        ...(operation === "watch_update" ? { clear: ["root"] } : {}),
      })) as string,
    );
    expect(result.object.enabled).toBe(operation !== "watch_disable");
    if (operation === "watch_update")
      expect(result.object).not.toHaveProperty("root");
    else expect(result.object.root).toBe(root);
  },
);

it("exposes an invalid root on a spent timer and lets its caller correct and rearm it", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { service, run, native, plugin } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const timer = {
    type: "timer" as const,
    interest_id: "default",
    prompt: "Check",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000,
    max_occurrences: 1,
    expires_at: null,
    channel,
    root: "e".repeat(64),
  };
  native.query.mockResolvedValue([]);
  await service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/root": timer },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).not.toHaveBeenCalled();
  const attention = plugin.agents.handle(bot)?.attention;
  if (!attention) throw new Error("Missing handle");
  const shown = await attention.show("watch/root");
  expect(shown).toMatchObject({
    object: { status: "spent" },
    delivery: {
      status: "blocked",
      reason: expect.stringMatching(/root.*channel/i),
    },
  });
  const { root: _, ...corrected } = timer;
  await attention.write(
    "watch/root",
    { ...corrected, armed_at: 1_060, max_occurrences: 2 },
    {
      expected: shown.expected_state,
      rearm: true,
    },
  );
  expect(await attention.show("watch/root")).not.toHaveProperty("delivery");
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
});

it.each([false, true])(
  "delivers confirmed watch matches while another destination waits without replaying them (replay: %s)",
  async (replay) => {
    const { service, run, emit, confirm, session } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    const destination = "11111111-1111-1111-1111-111111111111";
    const list = session.channels.list();
    let cached = true;
    vi.spyOn(session.channels, "list").mockImplementation(() => ({
      ...list,
      channels: [
        ...list.channels,
        {
          id: destination,
          name: "Destination",
          members: [viewer, bot],
          ...(cached ? { cached: true as const } : {}),
        },
      ],
    }));
    const watch = service.find(bot)?.attention["watch/channel"]?.value;
    if (watch?.type !== "event") throw new Error("fixture");
    await service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": watch,
        "watch/report": { ...watch, channel: destination },
      },
    });
    emit({
      ...(replay ? { replay: true as const } : {}),
      channelId: channel,
      events: [
        deploy("mixed-destinations", {
          created_at: Math.floor(Date.now() / 1000),
        }),
      ],
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
      type: "watch",
      slug: "watch/channel",
    });
    confirm("saved", [viewer, bot]);
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    cached = false;
    confirm("saved", [viewer, bot]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
      type: "attention",
      channel: destination,
    });
    confirm("saved", [viewer, bot]);
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
  },
);

it.each(["live", "replay", "catch-up"] as const)(
  "does not revive a rejected destination while another match waits (%s)",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, run, emit, history, recover, confirm, session } =
        await setup({
          identities: [echo],
        });
      const rejected = "11111111-1111-1111-1111-111111111111";
      const pending = "22222222-2222-2222-2222-222222222222";
      const list = session.channels.list();
      let joined = false;
      let cached = true;
      let checked = false;
      vi.spyOn(session.channels, "list").mockImplementation(() => {
        checked = true;
        return {
          ...list,
          channels: [
            ...list.channels,
            {
              id: rejected,
              name: "Rejected",
              members: joined ? [viewer, bot] : [viewer],
            },
            {
              id: pending,
              name: "Pending",
              members: [viewer, bot],
              ...(cached ? { cached: true as const } : {}),
            },
          ],
        };
      });
      const start = nowSeconds();
      vi.setSystemTime(start * 1000);
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/channel": null,
          "watch/rejected": { ...chat["watch/chat"], channel: rejected },
          "watch/pending": { ...chat["watch/chat"], channel: pending },
        },
      });
      await settle();
      checked = false;
      const event = posted("held event", start + 10);
      vi.setSystemTime((start + 60) * 1000);
      if (mode === "catch-up") {
        history.push(event);
        recover();
      } else
        emit({
          channelId: channel,
          events: [event],
          ...(mode === "replay" ? { replay: true as const } : {}),
        });
      await vi.waitFor(() => expect(checked).toBe(true));
      await settle();
      joined = true;
      confirm("saved", [viewer, bot]);
      await settle();
      cached = false;
      confirm("saved", [viewer, bot]);
      await vi.waitFor(() => expect(run).toHaveBeenCalled(), {
        timeout: 5_000,
      });
      await settle();
      expect(
        run.mock.calls.map(([delivery]) =>
          delivery.trigger.type === "attention"
            ? delivery.trigger.channel
            : delivery.trigger.type,
        ),
      ).toEqual([pending]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("sends actual private-file bytes through the app-owned sourceCommand reader and existing attachment publication", async () => {
  const { service, plugin, ctx, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
  const dir = await mkdtemp(join(tmpdir(), "buzz-reader-"));
  const path = join(dir, "private-file");
  const bytes = new Uint8Array([0, 159, 255, 17]);
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  let request!: import("../host/service").McpHandler;
  let stop!: () => void;
  const closed = new Promise<void>((resolve) => {
    stop = resolve;
  });
  // This is the external native read boundary, not an attachment implementation:
  // read the real fixture path, letting AgentsService/appClient/core attach do the rest.
  const readFile = vi.fn(
    async (path: string) => new Uint8Array(await readLocalFile(path)),
  );
  ctx.provide("host", {
    spawn: heldCommand,
    readFile,
    serveMcp: async (handler: import("../host/service").McpHandler) => {
      request = handler;
      return {
        url: "http://127.0.0.1:1234/mcp",
        headers: [],
        close: async () => {
          stop();
        },
        closed,
      };
    },
  } as unknown as import("../host/service").Host);
  const consumer = ctx.extend({
    pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
  });
  const controller = new AbortController();
  const connection = await sourceCommand(service, consumer, {
    signal: controller.signal,
    channel,
  });
  const hash = createHash("sha256").update(bytes).digest("hex");
  native.upload.mockResolvedValue({
    url: "https://files.example.test/bytes",
    sha256: hash,
    size: bytes.length,
    type: "application/octet-stream",
  });
  native.publish.mockClear();
  try {
    const result = await request({
      id: 1,
      method: "tools/call",
      params: {
        name: "send",
        arguments: {
          text: "File attached",
          files: [path],
          audience: "everyone",
        },
      },
    });
    expect(result).not.toHaveProperty("result.isError", true);
    expect(readFile).toHaveBeenCalledExactlyOnceWith(path, undefined);
    expect(native.upload).toHaveBeenCalledExactlyOnceWith(
      member(bot),
      Buffer.from(bytes).toString("base64"),
      "application/octet-stream",
    );
    const published = native.publish.mock.calls.find(
      ([, template]) => template.kind === 9,
    );
    expect(published?.[0]).toEqual(member(bot));
    expect(native.publish).toHaveBeenCalledWith(
      member(bot),
      expect.objectContaining({ kind: 9 }),
      {
        managedAttachments: [
          {
            path,
            sha256: hash,
            size: bytes.length,
            url: "https://files.example.test/bytes",
          },
        ],
      },
    );
    expect(published?.[1].tags).toContainEqual(["h", channel]);
    expect(published?.[1].tags).toContainEqual(
      expect.arrayContaining(["imeta", `x ${hash}`, "filename private-file"]),
    );
    expect(published?.[1].content).toContain(
      "https://files.example.test/bytes",
    );
    // A path with the same label but missing bytes must never synthesize an upload.
    native.upload.mockClear();
    native.publish.mockClear();
    const missing = await request({
      id: 2,
      method: "tools/call",
      params: {
        name: "send",
        arguments: {
          text: "Missing",
          files: [join(dir, "missing")],
          audience: "everyone",
        },
      },
    });
    expect(missing).toHaveProperty("result.isError", true);
    expect(native.upload).not.toHaveBeenCalled();
    expect(native.publish).not.toHaveBeenCalled();
  } finally {
    await connection.close();
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(["close", "unload", "abort"])(
  "connects a different plugin and revokes pending writes on %s",
  async (reason) => {
    const { service, plugin, ctx, native, session } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    let request!: import("../host/service").McpHandler;
    let stop!: () => void;
    const closed = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const close = vi.fn(async () => {
      stop();
    });
    let finishRead!: (bytes: Uint8Array) => void;
    const readFile = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          finishRead = resolve;
        }),
    );
    ctx.provide("host", {
      spawn: heldCommand,
      readFile,
      serveMcp: async (handler: import("../host/service").McpHandler) => {
        request = handler;
        return {
          url: "http://127.0.0.1:1234/mcp",
          headers: [],
          close,
          closed,
        };
      },
    } as unknown as import("../host/service").Host);
    const consumer = ctx.extend({
      pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
    });
    expect(consumer.agents.handle(bot)).toBeUndefined();
    const controller = new AbortController();
    expect(consumer.agents).not.toHaveProperty("connect");
    const connection = await sourceCommand(service, consumer, {
      signal: controller.signal,
      channel,
    });
    await request({
      id: 1,
      method: "tools/call",
      params: { name: "read", arguments: { channel } },
    });
    expect(native.query).toHaveBeenCalledWith(member(bot), expect.any(Array));
    const result = await request({
      id: 2,
      method: "tools/call",
      params: {
        name: "mem_set",
        arguments: { slug: "source-test", text: "agent-owned output" },
      },
    });
    expect(result).not.toHaveProperty("result.isError", true);
    expect(native.remember).toHaveBeenCalledWith(
      member(bot),
      "mem/source-test",
      "agent-owned output",
      expect.any(Number),
    );
    native.remember.mockClear();
    const pending = request({
      id: 3,
      method: "tools/call",
      params: {
        name: "mem_set",
        arguments: { slug: "revoked", path: "pending.txt" },
      },
    });
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    let finishStart!: () => void;
    const starting = new Promise<void>((resolve) => {
      finishStart = resolve;
    });
    const started = vi
      .spyOn(session.channelWrites, "starting")
      .mockImplementation((id) => (id === channel ? starting : undefined));
    native.publish.mockClear();
    const sending = request({
      id: 4,
      method: "tools/call",
      params: {
        name: "send",
        arguments: { text: "revoked message", audience: "everyone" },
      },
    });
    await vi.waitFor(() => expect(started).toHaveBeenCalledWith(channel));
    expect(native.publish).not.toHaveBeenCalled();
    if (reason === "close") await connection.close();
    else if (reason === "abort") controller.abort();
    else {
      stop();
      await closed;
    }
    finishRead(new TextEncoder().encode("revoked output"));
    finishStart();
    await expect(pending).rejects.toThrow();
    await expect(sending).rejects.toThrow();
    expect(native.remember).not.toHaveBeenCalled();
    expect(native.publish).not.toHaveBeenCalled();
    await expect(request({ id: 5, method: "tools/list" })).rejects.toThrow();
  },
);

it.each(["abort", "community"])(
  "refuses an Attention write queued before %s revocation",
  async (reason) => {
    const { service, plugin, storage } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    const handle = plugin.agents.handle(bot);
    if (!handle) throw new Error("Missing agent handle");
    const controller = new AbortController();
    let current = true;
    const client = appClient(handle, {
      signal: controller.signal,
      check: () => {
        if (!current) throw new Error("community changed");
      },
      read: vi.fn(),
      memories: async () => ({ entries: [], partial: false }),
    });
    const attention = client.attention;
    if (!attention) throw new Error("Missing Attention handle");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const set = storage.set.bind(storage);
    const saving = vi
      .spyOn(storage, "set")
      .mockImplementationOnce(async (...args) => {
        await held;
        await set(...args);
      });
    const ownerSave = service.save(bot, { attentionEnabled: true });
    let pending!: ReturnType<typeof attention.write>;
    try {
      await vi.waitFor(() => expect(saving).toHaveBeenCalledTimes(1));
      pending = attention.write(
        "interest/revoked",
        { type: "interest", instructions: "Must not be saved" },
        { expected: "object-v1:absent" },
      );
      if (reason === "abort") controller.abort();
      else current = false;
    } finally {
      release();
    }
    await ownerSave;
    await expect(pending).rejects.toThrow();
    expect(service.find(bot)?.attention["interest/revoked"]).toBeUndefined();
  },
);

it("keeps classifying after source completion storage fails", async () => {
  const jev = fakeJev();
  let answer!: (value: DecisionResult) => void;
  jev.decide.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const { service, plugin, native, storage, run, emit } = await setup({ jev });
  plugin.agents.addAttentionSource({
    id: "command",
    run: async ({ emit }) => {
      emit("classify this");
    },
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
  const classifier = {
    questions: {
      deploy: { question: "Is this a failed build?", threshold: 0.5 },
    },
  };
  const channelWatch = service.find(bot)?.attention["watch/channel"]?.value;
  if (channelWatch?.type !== "event") throw new Error("Missing channel watch");
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": { ...channelWatch, classifier },
      "watch/pr": {
        type: "source",
        interest_id: "default",
        enabled: true,
        provider: "example/command",
        config: {},
        classifier,
      },
    },
  });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(1));
  await vi.waitFor(() =>
    expect(service.find(bot)?.sourceRuns?.["watch/pr"]).toBeDefined(),
  );
  const saving = vi
    .spyOn(storage, "set")
    .mockRejectedValueOnce(new Error("disk full"));
  answer(answered(0.1));
  await vi.waitFor(() => expect(saving).toHaveBeenCalled());
  await settle();
  expect(service.find(bot)?.attention["watch/pr"]).toBeDefined();
  emit({ events: [deploy("after-recovery")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(jev.decide).toHaveBeenCalledTimes(2);
});

it.each(["before", "during"])(
  "withholds connection memory when its agent type changes %s the read",
  async (phase) => {
    const { service, plugin, ctx, session } = await setup();
    ctx
      .extend({
        pluginOwner: Object.freeze({ id: "replacement", revision: "one" }),
      })
      .agents.register({
        id: "echo",
        title: "Replacement",
        defaults: () => ({ config: {} }),
        adopt: () => ({}),
        run: vi.fn(),
      });
    await service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(plugin.agents.handle(bot)).toBeDefined());
    let request!: import("../host/service").McpHandler;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    ctx.provide("host", {
      spawn: heldCommand,
      serveMcp: async (handler: import("../host/service").McpHandler) => {
        request = handler;
        return {
          url: "http://127.0.0.1/mcp",
          headers: [],
          close: async () => {
            close();
          },
          closed,
        };
      },
    } as unknown as import("../host/service").Host);
    const consumer = ctx.extend({
      pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
    });
    const connection = await sourceCommand(service, consumer, {
      signal: new AbortController().signal,
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(session.agentMemories, "read")
      .mockImplementation(async () => {
        if (phase === "during") await held;
        return {
          entries: [
            {
              slug: "core",
              body: "REVOKED-PRIVATE-MEMORY",
              eventId: "f".repeat(64),
              createdAt: 1,
            },
          ],
          partial: false,
        };
      });
    read.mockClear();
    const call = () =>
      request({
        id: 1,
        method: "tools/call",
        params: { name: "mem_get", arguments: { slug: "core" } },
      });
    const pending = phase === "during" ? call() : undefined;
    try {
      if (pending)
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await service.retype(bot, "replacement/echo");
      expect(service.find(bot)?.type).toBe("replacement/echo");
      release();
      await expect(pending ?? call()).rejects.toThrow(/no longer|abort/i);
    } finally {
      release();
      await pending?.catch(() => {});
      await connection.close();
    }
  },
);

it("discovers only active source providers and forgets unloaded registrations", async () => {
  let active = false;
  const listeners: (() => void)[] = [];
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const { service, plugin } = await setup({
    pluginActive: () => active,
    subscribePlugin: (listener) => {
      listeners.push(listener);
      return () => {};
    },
  });
  const configExample = { topic: "releases" };
  const registration = plugin.plugin({
    inject: ["agents"],
    apply: (ctx: Context) =>
      ctx.agents.addAttentionSource({
        id: "unrelated",
        description: "Follow releases",
        configExample,
        run: async () => {},
      }),
  });
  await registration;
  expect(service.attentionProviders()).toEqual([]);
  configExample.topic = "mutated";
  active = true;
  changed();
  const providers = service.attentionProviders();
  expect(providers).toEqual([
    {
      provider: "example/unrelated",
      description: "Follow releases",
      configExample: { topic: "releases" },
    },
  ]);
  expect(providers[0]).not.toHaveProperty("run");
  (providers[0]?.configExample as { topic: string }).topic = "caller mutation";
  expect(service.attentionProviders()[0]?.configExample).toEqual({
    topic: "releases",
  });
  active = false;
  changed();
  expect(service.attentionProviders()).toEqual([]);
  active = true;
  changed();
  await registration.dispose();
  expect(service.attentionProviders()).toEqual([]);
});

it("rejects invalid source discovery metadata", async () => {
  const { plugin } = await setup();
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const metadata of [
    { description: " " },
    { configExample: [] },
    { configExample: { value: 1n } },
    { configExample: circular },
    { present: "GitHub PR" },
  ])
    expect(() =>
      plugin.agents.addAttentionSource({
        id: "bad",
        run: async () => {},
        ...metadata,
      } as unknown as AttentionSource),
    ).toThrow(/plugin source/);
});

// Opt in with scripts/test-agent-command.mjs, which builds the actual bundled
// helper. The service owns agent identity; this fixture substitutes native custody
// and HTTP transport, not scheduling, MCP dispatch or the command/child binaries.
it.runIf(process.env.BUZZ_AGENT_COMMAND_BINARY)(
  "runs a scheduled command and its child through the scheduling agent's MCP identity",
  async () => {
    const binary = process.env.BUZZ_AGENT_COMMAND_BINARY;
    if (!binary) throw new Error("The command helper binary is required");
    const { createServer } = await import("node:http");
    const { spawn } = await import("node:child_process");
    const { apply } = await import(
      "../../../tests/fixtures/agent-command/plugin.js"
    );
    const { ctx, service, native, run, watching } = await setup();
    let initialize = 0;
    let closed!: () => void;
    const stopped = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const children: import("node:child_process").ChildProcess[] = [];
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error("fixture address");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    ctx.provide("host", {
      serveMcp: async (handler: import("../host/service").McpHandler) => {
        server.on("request", async (request, response) => {
          try {
            if (request.headers.authorization !== "Bearer command-agent") {
              response.writeHead(401).end();
              return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const message = JSON.parse(Buffer.concat(chunks).toString());
            if (message.method === "initialize") {
              initialize++;
              response.setHeader("Mcp-Session-Id", "command-session");
            } else if (
              request.headers["mcp-session-id"] !== "command-session"
            ) {
              response.writeHead(400).end();
              return;
            }
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify(await handler(message)));
          } catch {
            response.writeHead(500).end();
          }
        });
        return {
          url,
          headers: [{ name: "Authorization", value: "Bearer command-agent" }],
          close: async () => {
            server.close();
            closed();
          },
          closed: stopped,
        };
      },
      spawn: async (
        _id: string,
        options: import("../host/service").HostProcessOptions,
      ) => {
        const child = spawn(
          binary,
          [
            "--launch",
            "bash",
            "-c",
            'exec "$@"',
            "command",
            ...(options.args ?? []),
          ],
          {
            env: {
              PATH: process.env.PATH,
              ...options.env,
              BUZZ_AGENT_CONNECTION: JSON.stringify(options.mcp),
            },
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
          },
        );
        children.push(child);
        child.stdout.on("data", (chunk) =>
          options.onStdout?.(chunk.toString()),
        );
        child.stderr.on("data", (chunk) =>
          options.onStderr?.(chunk.toString()),
        );
        return {
          write: async () => {},
          end: async () => {
            child.stdin.end();
          },
          kill: async () => {
            if (child.exitCode === null && child.pid)
              process.kill(-child.pid, "SIGTERM");
          },
          exited: new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
          }),
        };
      },
    } as unknown as import("../host/service").Host);
    const consumer = ctx.extend({
      pluginOwner: Object.freeze({
        id: "buzz.agent-command-example",
        revision: "one",
      }),
    });
    apply({ agents: consumer.agents });
    try {
      await service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          "interest/identity": {
            type: "interest",
            instructions: "Check command identity",
          },
          "watch/identity": {
            type: "source",
            provider: "buzz.agent-command-example/command",
            interest_id: "identity",
            enabled: true,
            channel,
            config: {
              command: [
                "bash",
                "-c",
                `buzz mem_set --slug command-parent --text parent && bash -c 'buzz mem_set --slug command-child --text child' && echo identity-complete`,
              ],
            },
          },
        },
      });
      await vi.waitFor(
        () => {
          expect(native.remember).toHaveBeenCalledWith(
            member(bot),
            "mem/command-parent",
            "parent",
            expect.any(Number),
          );
          expect(native.remember).toHaveBeenCalledWith(
            member(bot),
            "mem/command-child",
            "child",
            expect.any(Number),
          );
        },
        { timeout: 10_000 },
      );
      await vi.waitFor(() => expect(run).toHaveBeenCalled(), {
        timeout: 10_000,
      });
      expect(initialize).toBe(1);
      expect(
        native.remember.mock.calls.every(([agent]) => agent.pubkey === bot),
      ).toBe(true);
      expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: "attention",
        text: expect.stringContaining("identity-complete"),
      });
    } finally {
      await watching?.dispose();
      for (const child of children)
        if (child.exitCode === null && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* Already reaped. */
          }
        }
      server.closeAllConnections();
      server.close();
    }
  },
  20_000,
);

it.each([
  "Attention turns off",
  "the community reconnects",
  "the watch is removed",
])("kills a source command when %s", async (reason) => {
  const { ctx, service, native, connect, watching } = await setup();
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const kill = vi.fn(async () => {});
  const spawn = vi.fn(async () => ({
    exited: new Promise<number | null>(() => {}),
    kill,
    write: async () => {},
    end: async () => {},
  }));
  ctx.provide("host", {
    spawn,
    serveMcp: async () => ({
      url: "http://127.0.0.1:1234/mcp",
      headers: [],
      closed,
      close: async () => {
        close();
      },
    }),
  } as unknown as import("../host/service").Host);
  const consumer = ctx.extend({
    pluginOwner: Object.freeze({ id: "consumer", revision: "one" }),
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalledWith(bot, 0));
  const controller = new AbortController();
  expect(spawn).not.toHaveBeenCalled();
  await sourceCommand(service, consumer, { signal: controller.signal });
  if (reason === "Attention turns off") await watching?.dispose();
  else if (reason === "the watch is removed")
    await service.save(bot, { attention: { "watch/command": null } });
  else connect(true);
  await vi.waitFor(() => expect(kill).toHaveBeenCalledTimes(1));
});

it("exposes agent execution only inside an Attention source run", async () => {
  const { service, plugin } = await setup();
  expect(plugin.agents).not.toHaveProperty("connect");
  expect(plugin.agents).not.toHaveProperty("spawn");
  let finish!: () => void;
  let input!: Parameters<
    import("./attention-sources").AttentionSource["run"]
  >[0];
  plugin.agents.addAttentionSource({
    id: "bound",
    run: async (value) => {
      input = value;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/bound": {
        type: "source",
        provider: "example/bound",
        interest_id: "default",
        enabled: true,
        config: {},
      },
    },
  });
  await vi.waitFor(() => expect(input).toBeDefined());
  expect(input.spawn).toBeTypeOf("function");
  finish();
  await settle();
  await expect(input.spawn("command", {})).rejects.toThrow();
});

it.each([
  "",
  "https://other.example.test",
  "https://relay.example.test.evil.test",
  "https://relay.example.test:8443",
])(
  "refuses external grants outside the enabled communities (%s)",
  async (enabled) => {
    vi.stubEnv("VITE_BUZZ_EXTERNAL_MCP_COMMUNITIES", enabled);
    const f = await setup();
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
      const serveMcp = vi.fn();
      f.ctx.provide("host", {
        serveMcp,
      } as unknown as import("../host/service").Host);
      const owner = f.ctx.extend({
        pluginOwner: bundledOwner({ id: "buzz.agents", revision: "one" }),
      });
      expect(f.service.canConnectExternal(bot)).toBe(false);
      await expect(
        owner.agents.connectExternal(
          bot,
          new AbortController().signal,
          () => {},
          ["agent"],
        ),
      ).rejects.toThrow("External apps are not enabled for this community.");
      expect(serveMcp).not.toHaveBeenCalled();
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["disabled runtime", "lost custody"])(
  "reports external connection availability after %s and recovery",
  async (reason) => {
    vi.stubEnv(
      "VITE_BUZZ_EXTERNAL_MCP_COMMUNITIES",
      "https://relay.example.test",
    );
    let active = true;
    const listeners = new Set<() => void>();
    const f = await setup({
      pluginActive: () => active,
      subscribePlugin: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
      expect(f.service.canConnectExternal(bot)).toBe(true);
      if (reason === "disabled runtime") {
        active = false;
        for (const listener of listeners) listener();
      } else {
        f.native.claim.mockResolvedValue(false);
        f.emit({
          events: [event("1", { pubkey: viewer, tags: [["p", bot]] })],
        });
      }
      await vi.waitFor(() =>
        expect(f.plugin.agents.handle(bot)).toBeUndefined(),
      );
      expect(f.service.find(bot)?.place).toBe("here");
      expect(f.service.canConnectExternal(bot)).toBe(false);
      active = true;
      f.native.claim.mockResolvedValue(true);
      for (const listener of listeners) listener();
      f.emit({ events: [event("2", { pubkey: viewer, tags: [["p", bot]] })] });
      await vi.waitFor(() =>
        expect(f.service.canConnectExternal(bot)).toBe(true),
      );
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["community selection", "reconnect", "identity", "runtime", "revoke"])(
  "ends an external grant on %s and refuses later tool calls",
  async (reason) => {
    vi.stubEnv(
      "VITE_BUZZ_EXTERNAL_MCP_COMMUNITIES",
      "https://relay.example.test",
    );
    const f = await setup();
    Object.assign(f.session.agentChoices, {
      snapshot: () => ({ selectable: [{ pubkey: bot }] }),
      subscribe: () => () => {},
    });
    let handler: import("../host/service").McpHandler | undefined;
    const closed = runnerGate();
    const close = vi.fn(async () => {
      closed.resolve();
    });
    f.ctx.provide("host", {
      serveMcp: async (receive: import("../host/service").McpHandler) => {
        handler = receive;
        return {
          url: "http://127.0.0.1:1234/mcp",
          headers: [],
          closed: closed.promise,
          close,
        };
      },
    } as unknown as import("../host/service").Host);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
    // Any plugin can name the agents plugin's id; only the bundled one counts.
    const forged = f.ctx.extend({
      pluginOwner: { id: "buzz.agents", revision: "one" },
    });
    await expect(
      forged.agents.connectExternal(
        bot,
        new AbortController().signal,
        () => {},
        ["agent"],
      ),
    ).rejects.toThrow("Authorize external apps in Buzz.");
    const owner = f.ctx.extend({
      pluginOwner: bundledOwner({ id: "buzz.agents", revision: "one" }),
    });
    const controller = new AbortController();
    const admitted = vi.fn();
    const server = await owner.agents.connectExternal(
      bot,
      controller.signal,
      admitted,
      ["agent"],
    );
    const call = handler;
    if (!call) throw new Error("Missing server handler");
    expect(
      await call({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    ).toHaveProperty("result.protocolVersion", "2025-06-18");
    const post = {
      id: 2,
      method: "tools/call",
      params: {
        name: "send",
        arguments: { channel, text: "External test", audience: "everyone" },
      },
    };
    expect(await call(post)).toHaveProperty(
      "result.content.0.text",
      expect.stringContaining("sent "),
    );
    expect(f.native.publish).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: bot }),
      expect.objectContaining({ content: "External test" }),
    );
    const published = f.native.publish.mock.calls.length;
    const entered = runnerGate(),
      release = runnerGate();
    const starting = vi
      .spyOn(f.session.channelWrites, "starting")
      .mockImplementation(() => {
        entered.resolve();
        return release.promise;
      });
    const outcome = call(post).catch((error) => error);
    try {
      await entered.promise;
      if (reason === "community selection")
        f.select("https://other.example.test");
      else if (reason === "reconnect") f.connect(true);
      else if (reason === "identity") f.signIn(other);
      else if (reason === "runtime") {
        f.plugin.agents.register({ ...f.type, id: "replacement" });
        await f.service.retype(bot, "example/replacement");
      } else controller.abort();
    } finally {
      release.resolve();
      starting.mockRestore();
    }
    expect(await outcome).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    await expect(call(post)).rejects.toThrow();
    expect(f.native.publish).toHaveBeenCalledTimes(published);
    await server.close();
  },
);
