import { forwardRef, lazy, memo } from "react";
import { UnattestedProfile } from "../relay/identity-archives";
import { createAgentChoices } from "./choices";
import { createAgentLibrary } from "./library";
import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import {
  clearDeletedDefaultAgent,
  forgetDefaultAgent,
} from "../solo/default-agent";
import type { RelayEvent } from "../relay/events";
import { createRelayReader } from "../relay/reader";
import {
  type AgentAvatarSource,
  AgentsService,
  HOSTED_INSTRUCTIONS_CHANGED,
} from "./service";
import { fileStore } from "./state";
import { memoryStorage } from "./test-fakes";
import {
  bot,
  channel,
  dm,
  event,
  fakeCommunities,
  fakeNative,
  fakeRelay,
  other,
  sibling,
  steps,
  viewer,
} from "./service-testing";
import { ControlUnanswered } from "./agent-control";
import { setup } from "./service-setup";
import { settle, here, record, hostedKey, cloud } from "./service.test-helpers";
import { records } from "./service.test-mocks";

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

it("lists each agent here in the owner's agent records, with its type as the runtime", async () => {
  const { service, session } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() =>
    expect(records.publish).toHaveBeenCalledWith(
      session,
      { pubkey: bot, name: "Echo", runtime: "example/echo" },
      expect.any(AbortSignal),
    ),
  );
  // Listed once: later syncs see the record it wrote.
  await service.save(bot, { config: { reply: "hi" } });
  await settle();
  expect(records.publish).toHaveBeenCalledTimes(1);
  // A rename replaces it.
  await service.save(bot, { name: "Echo Two" });
  await vi.waitFor(() =>
    expect(records.publish).toHaveBeenLastCalledWith(
      session,
      { pubkey: bot, name: "Echo Two", runtime: "example/echo" },
      expect.any(AbortSignal),
    ),
  );
});

it("leaves an agent already listed under its name and type as it is", async () => {
  const identity = {
    pubkey: bot,
    relay: "wss://relay.example.test",
    owner: viewer,
    type: "example/echo",
    name: "Echo",
    deleted: false,
  };
  const { service } = await setup({
    identities: [identity],
    listed: [record(bot, { content: JSON.stringify({ name: "Echo" }) })],
  });
  await vi.waitFor(() => expect(service.find(bot)?.place).toBe("here"));
  await settle();
  expect(records.publish).not.toHaveBeenCalled();
  expect(service.snapshot().agents).toHaveLength(1);
});

it("never relists an agent being deleted whose record is already gone", async () => {
  const { service } = await setup({
    identities: [{ ...here(bot), name: "Echo", deleting: true }],
    listed: [],
  });
  await vi.waitFor(() => expect(service.find(bot)?.deleting).toBe(true));
  await settle();
  expect(records.publish).not.toHaveBeenCalled();
});

it("shows the owner's agents on other devices without running them, and leaves earlier systems' records alone", async () => {
  const { service, emit, run, native } = await setup({
    listed: [
      record(sibling),
      record(other, { tags: [["d", other]], content: '{"name":"Old"}' }),
    ],
  });
  await vi.waitFor(() =>
    expect(service.find(sibling)).toMatchObject({
      name: "Far",
      type: "example/echo",
      place: "elsewhere",
      relay: "wss://relay.example.test",
      attention: {},
    }),
  );
  expect(service.find(other)).toBeUndefined();
  emit({
    events: [
      event("hey", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", sibling],
        ],
      }),
    ],
  });
  await settle();
  expect(run).not.toHaveBeenCalled();
  expect(native.claim).not.toHaveBeenCalledWith(sibling, 0);
  await expect(service.remove(sibling)).rejects.toThrow(/device that runs it/);
  await expect(service.save(sibling, { name: "Near" })).rejects.toThrow();
});

it("shows hosted agents while a slow background read holds the relay's background slot", async () => {
  const { service, plugin, session, connect } = await setup();
  plugin.agents.register(cloud().type);
  const listing = record(hostedKey, {
    content: JSON.stringify({ name: "Sky" }),
    tags: [
      ["d", hostedKey],
      ["runtime", "example/cloud"],
    ],
  });
  let release: ((events: RelayEvent[]) => void) | undefined;
  // The session's actual reader, which admits one background read at a time.
  const { reader } = createRelayReader({
    viewer,
    relayAuthor: other,
    media: () => undefined,
    query: async (filters) =>
      filters[0]?.kinds?.includes(30078)
        ? new Promise<RelayEvent[]>((resolve) => (release = resolve))
        : filters[0]?.kinds?.includes(30177)
          ? [listing]
          : [],
  });
  const background = reader.read(
    [{ kinds: [30078], authors: [viewer], limit: 1 }],
    { priority: "background", deadlineMs: 30_000 },
  );
  try {
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    Object.assign(session, { read: reader.read });
    // A new session reads the community's agent records again.
    connect(false);
    connect(true);
    await vi.waitFor(() =>
      expect(service.find(hostedKey)).toMatchObject({
        name: "Sky",
        place: "hosted",
      }),
    );
  } finally {
    release?.([]);
    await background;
  }
});

it("creates a hosted agent through its provider, attesting the key it returns", async () => {
  const { service, plugin, session, authorize, native, storage } =
    await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  const agent = await service.create({ type: "example/cloud", name: " Sky " });
  expect(remote.provision).toHaveBeenCalledWith({
    name: "Sky",
    community: "wss://relay.example.test",
    signal: expect.any(AbortSignal),
  });
  expect(authorize).toHaveBeenCalledWith(hostedKey, expect.any(AbortSignal));
  expect(remote.activate).toHaveBeenCalledWith({
    pubkey: hostedKey,
    name: "Sky",
    community: "wss://relay.example.test",
    auth: ["auth", viewer, "", "f".repeat(128)],
    signal: expect.any(AbortSignal),
  });
  expect(records.publish).toHaveBeenCalledWith(
    session,
    { pubkey: hostedKey, name: "Sky", runtime: "example/cloud" },
    expect.any(AbortSignal),
  );
  // Its record is its only agent choice, reread once it is written.
  expect(session.agentChoices.refresh).toHaveBeenCalledWith(true, {
    fresh: true,
  });
  expect(
    vi.mocked(records.publish).mock.invocationCallOrder.at(-1),
  ).toBeLessThan(
    vi.mocked(session.agentChoices.refresh).mock.invocationCallOrder[0] ?? 0,
  );
  expect(agent).toMatchObject({ pubkey: hostedKey, place: "hosted" });
  expect(agent.unfinished).toBeUndefined();
  expect(native.create).not.toHaveBeenCalled();
  expect(native.claim).not.toHaveBeenCalledWith(hostedKey, 0);
  const choices = createAgentChoices({
    scope: `https://relay.example.test:${viewer}`,
    library: createAgentLibrary(undefined).queries,
    native: {
      snapshot: service.local,
      subscribe: service.subscribe,
      refresh: () => service.refresh(),
    },
    signal: new AbortController().signal,
  });
  expect(service.local().agents).toEqual([]);
  expect(choices.snapshot().identities).toEqual([
    {
      pubkey: hostedKey,
      name: "Sky",
      managed: false,
      messageable: true,
      execution: "remote",
      runtime: "example/cloud",
    },
  ]);
  expect(storage.get("buzz.agents.unfinished.v1")).toContain('"agents":[]');
});

it("keeps a hosted agent whose setup failed, and finishes it without making another", async () => {
  const storage = memoryStorage();
  const { service, plugin } = await setup({ storage });
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow("provider down");
  expect(service.find(hostedKey)).toMatchObject({
    place: "hosted",
    unfinished: true,
    name: "Sky",
  });
  expect(service.local().hosted).toBeUndefined();
  expect(records.publish).not.toHaveBeenCalled();
  await expect(service.save(hostedKey, { name: "Sea" })).rejects.toThrow(
    /Finish the agent's setup/,
  );
  // A restart keeps it.
  const again = await setup({ storage });
  again.plugin.agents.register(cloud().type);
  await vi.waitFor(() =>
    expect(again.service.find(hostedKey)?.unfinished).toBe(true),
  );
  const agent = await service.finish(hostedKey);
  expect(remote.provision).toHaveBeenCalledTimes(1);
  expect(remote.activate).toHaveBeenCalledTimes(2);
  expect(agent.unfinished).toBeUndefined();
  expect(records.publish).toHaveBeenCalledTimes(1);
  expect(storage.getItem("buzz.agents.unfinished.v1")).not.toContain(hostedKey);
});

it("opens owner review for a CLI draft from the owner's own hosted agent (local patch)", async () => {
  const { service, plugin, session, connect } = await setup({
    listed: [
      record(hostedKey, {
        content: JSON.stringify({ name: "Sky" }),
        tags: [
          ["d", hostedKey],
          ["runtime", "example/cloud"],
        ],
      }),
    ],
  });
  const { type, remote } = cloud();
  plugin.agents.register(type);
  type Listener = (agent: string, request: Record<string, unknown>) => void;
  const listeners = new Set<Listener>();
  const release = vi.fn();
  Object.assign(session, {
    agentActivity: {
      managementRequests: (listener: Listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      activate: () => release,
    },
  });
  connect(false);
  connect(true);
  await vi.waitFor(() => expect(listeners.size).toBe(1));
  await vi.waitFor(() =>
    expect(service.find(hostedKey)).toMatchObject({ place: "hosted" }),
  );
  const requestId = "34aeaccc-c83b-4422-beac-a4b8661f9f59";
  const draft = (
    from: string,
    request: Record<string, unknown>,
    action = "create",
  ) => {
    for (const listener of listeners)
      listener(from, {
        kind: "agent_management_request",
        channelId: channel,
        payload: {
          type: "agent_management_request",
          action,
          requestId,
          request: { channelId: channel, ...request },
        },
      });
  };
  // Not the owner's agent, no name, or an unknown action: dropped.
  draft(other, { displayName: "Nope", systemPrompt: "x" });
  draft(hostedKey, { systemPrompt: "x" });
  draft(hostedKey, { agentName: "Sky", displayName: "Nope" }, "delete");
  expect(service.creationRequests()).toEqual([]);
  draft(hostedKey, { displayName: " Otter ", systemPrompt: "Scout jobs." });
  draft(hostedKey, { displayName: "Otter", systemPrompt: "Scout jobs." });
  expect(service.creationRequests()).toEqual([
    {
      id: requestId,
      requester: hostedKey,
      requesterName: "Sky",
      owner: viewer,
      community: "https://relay.example.test",
      type: "example/cloud",
      name: "Otter",
      instructions: "Scout jobs.",
    },
  ]);
  // Approving makes it at the provider, as a manual create does.
  remote.provision.mockResolvedValueOnce({ pubkey: "d".repeat(64) });
  await service.approveCreation(requestId, {
    type: "example/cloud",
    name: "Otter",
  });
  expect(remote.provision).toHaveBeenLastCalledWith({
    name: "Otter",
    community: "wss://relay.example.test",
    signal: expect.any(AbortSignal),
  });
  expect(service.creationRequests()).toEqual([]);
  connect(false);
  expect(release).toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it("reviews a CLI draft-update to the owner's hosted agent and saves it through its provider (local patch)", async () => {
  const { service, plugin, session, connect } = await setup({
    listed: [
      record(hostedKey, {
        content: JSON.stringify({ name: "Sky" }),
        tags: [
          ["d", hostedKey],
          ["runtime", "example/cloud"],
        ],
      }),
    ],
  });
  const { type, remote } = cloud();
  let held = "Old instructions.";
  const instructions = {
    get: vi.fn(async () => held),
    set: vi.fn(async ({ instructions }: { instructions: string }) => {
      held = instructions;
    }),
  };
  plugin.agents.register({
    ...type,
    carry: (config: { instructions?: string }) => ({
      instructions: config.instructions,
    }),
    adopt: (carry: { instructions?: string }) => ({
      instructions: carry.instructions,
    }),
    remote: { ...remote, instructions },
  } as unknown as typeof type);
  type Listener = (agent: string, request: Record<string, unknown>) => void;
  const listeners = new Set<Listener>();
  Object.assign(session, {
    agentActivity: {
      managementRequests: (listener: Listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      activate: () => () => {},
    },
  });
  connect(false);
  connect(true);
  await vi.waitFor(() => expect(listeners.size).toBe(1));
  await vi.waitFor(() =>
    expect(service.find(hostedKey)).toMatchObject({ place: "hosted" }),
  );
  let n = 0;
  const update = (from: string, request: Record<string, unknown>) => {
    for (const listener of listeners)
      listener(from, {
        kind: "agent_management_request",
        channelId: channel,
        payload: {
          type: "agent_management_request",
          action: "update",
          requestId: `34aeaccc-c83b-4422-beac-a4b8661f9f${(n++).toString().padStart(2, "0")}`,
          request: { channelId: channel, ...request },
        },
      });
  };
  // Another's agent, an unknown target, or no change: dropped.
  update(other, { agentName: "Sky", systemPrompt: "x" });
  update(hostedKey, { agentName: "Nobody", systemPrompt: "x" });
  update(hostedKey, { agentName: "Sky", displayName: "Sky" });
  expect(service.updateRequests()).toEqual([]);
  update(hostedKey, {
    agentName: "Sky",
    displayName: "Sky Two",
    systemPrompt: "New instructions.",
    model: "ignored",
  });
  const [request] = service.updateRequests();
  expect(request).toMatchObject({
    requester: hostedKey,
    agent: hostedKey,
    agentName: "Sky",
    agentType: "example/cloud",
    name: "Sky Two",
    instructions: "New instructions.",
  });
  if (!request) throw new Error("fixture");
  await expect(
    service.approveUpdate(request.id, {
      type: "example/echo",
      name: "Sky Two",
    }),
  ).rejects.toThrow("A hosted agent's type can't change here");
  // The owner edited the proposed instructions before saving.
  await service.approveUpdate(request.id, {
    type: "example/cloud",
    name: "Sky Two",
    config: { instructions: "Reviewed instructions." },
  });
  expect(instructions.set).toHaveBeenCalledWith(
    expect.objectContaining({
      pubkey: hostedKey,
      instructions: "Reviewed instructions.",
    }),
  );
  expect(remote.profile).toHaveBeenCalledWith(
    expect.objectContaining({ pubkey: hostedKey, name: "Sky Two" }),
  );
  expect(service.updateRequests()).toEqual([]);
  // A rename alone leaves the instructions as they are, whatever the form held.
  instructions.set.mockClear();
  update(hostedKey, { agentName: "Sky Two", displayName: "Sky Three" });
  const [rename] = service.updateRequests();
  if (!rename) throw new Error("fixture");
  expect(rename.instructions).toBeUndefined();
  await service.approveUpdate(rename.id, {
    type: "example/cloud",
    name: "Sky Three",
    config: { instructions: "" },
  });
  expect(instructions.set).not.toHaveBeenCalled();
  expect(held).toBe("Reviewed instructions.");
});

it("retains hosted creation settings across restart and retries without provisioning another agent", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  const { type, remote } = cloud();
  first.plugin.agents.register(type);
  const config = {
    modelId: "chosen",
    reasoningEffort: "high",
    instructions: "Keep me.",
  };
  remote.activate.mockRejectedValueOnce(new Error("configuration save failed"));
  await expect(
    first.service.create({ type: "example/cloud", name: "Sky", config }),
  ).rejects.toThrow("configuration save failed");
  expect(remote.provision).toHaveBeenCalledWith(
    expect.objectContaining({ config }),
  );
  expect(records.publish).not.toHaveBeenCalled();
  const again = await setup({ storage });
  const restarted = cloud();
  again.plugin.agents.register(restarted.type);
  await vi.waitFor(() =>
    expect(again.service.find(hostedKey)?.unfinished).toBe(true),
  );
  restarted.remote.activate.mockRejectedValueOnce(new Error("still offline"));
  await expect(again.service.finish(hostedKey)).rejects.toThrow(
    "still offline",
  );
  expect(restarted.remote.activate).toHaveBeenCalledWith(
    expect.objectContaining({ config }),
  );
  const revised = { ...config, instructions: "Revised." };
  const picture = "https://example.test/revised.png";
  const agent = await again.service.create({
    type: "example/cloud",
    name: "Sky",
    config: revised,
    picture,
  });
  expect(agent.unfinished).toBeUndefined();
  expect(agent.picture).toBe(picture);
  expect(records.publish).toHaveBeenLastCalledWith(
    again.session,
    { pubkey: hostedKey, name: "Sky", picture, runtime: "example/cloud" },
    expect.any(AbortSignal),
  );
  expect(restarted.remote.activate).toHaveBeenLastCalledWith(
    expect.objectContaining({ config: revised }),
  );
  expect(restarted.remote.provision).not.toHaveBeenCalled();
  expect(storage.get("buzz.agents.unfinished.v1")).not.toContain("Keep me.");
  expect(storage.get("buzz.agents.unfinished.v1")).not.toContain("Revised.");
});

it("makes a hosted agent with its picture and lists it with that picture", async () => {
  const { service, plugin, session } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  const picture = "https://example.test/sky.png";
  const agent = await service.create({
    type: "example/cloud",
    name: "Sky",
    picture,
  });
  expect(remote.provision).toHaveBeenCalledExactlyOnceWith({
    name: "Sky",
    picture,
    community: "wss://relay.example.test",
    signal: expect.any(AbortSignal),
  });
  expect(records.publish).toHaveBeenCalledExactlyOnceWith(
    session,
    { pubkey: hostedKey, name: "Sky", picture, runtime: "example/cloud" },
    expect.any(AbortSignal),
  );
  // The provider publishes the picture it was made with when it activates.
  expect(remote.profile).not.toHaveBeenCalled();
  expect(agent).toMatchObject({ pubkey: hostedKey, place: "hosted", picture });
  expect(service.find(hostedKey)?.picture).toBe(picture);
});

it("lists a hosted agent with the picture the provider made it with", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  const original = "https://example.test/sky.png";
  remote.provision.mockResolvedValueOnce({
    pubkey: hostedKey,
    picture: original,
  });
  const agent = await service.create({
    type: "example/cloud",
    name: "Sky",
    picture: "https://example.test/sea.png",
  });
  expect(agent).toMatchObject({ pubkey: hostedKey, picture: original });
  expect(service.find(hostedKey)?.picture).toBe(original);
});

it("keeps a hosted agent's picture through a setup that failed, and lists it once finished", async () => {
  const storage = memoryStorage();
  const { service, plugin, session } = await setup({ storage });
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  const picture = "https://example.test/sky.png";
  await expect(
    service.create({ type: "example/cloud", name: "Sky", picture }),
  ).rejects.toThrow("provider down");
  expect(service.find(hostedKey)).toMatchObject({ unfinished: true, picture });
  expect(remote.profile).not.toHaveBeenCalled();
  // A restart keeps it.
  const again = await setup({ storage });
  again.plugin.agents.register(cloud().type);
  await vi.waitFor(() =>
    expect(again.service.find(hostedKey)).toMatchObject({
      unfinished: true,
      picture,
    }),
  );
  const agent = await service.finish(hostedKey);
  expect(agent).toMatchObject({ picture });
  expect(agent.unfinished).toBeUndefined();
  expect(records.publish).toHaveBeenCalledExactlyOnceWith(
    session,
    { pubkey: hostedKey, name: "Sky", picture, runtime: "example/cloud" },
    expect.any(AbortSignal),
  );
});

it("makes a hosted agent without a picture that is not an HTTPS image URL", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const agent = await service.create({
    type: "example/cloud",
    name: "Sky",
    picture: "data:image/png;base64,AAAA",
  });
  expect(agent.picture).toBeUndefined();
  expect(remote.profile).not.toHaveBeenCalled();
  warn.mockRestore();
});

it("renames a hosted agent through its provider and relists it; its settings are the provider's", async () => {
  const { service, plugin, session } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  await service.save(hostedKey, {
    name: "Sea",
    picture: "https://example.test/sea.png",
  });
  expect(remote.profile).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    name: "Sea",
    picture: "https://example.test/sea.png",
    signal: expect.any(AbortSignal),
  });
  expect(records.publish).toHaveBeenLastCalledWith(
    session,
    {
      pubkey: hostedKey,
      name: "Sea",
      picture: "https://example.test/sea.png",
      runtime: "example/cloud",
    },
    expect.any(AbortSignal),
  );
  expect(service.find(hostedKey)).toMatchObject({
    name: "Sea",
    picture: "https://example.test/sea.png",
  });
  await expect(service.save(hostedKey, { config: {} })).rejects.toThrow(
    /through its provider/,
  );
});

it("refuses to remove a hosted agent's picture, but still renames one that has none", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  const picture = "https://example.test/sky.png";
  await service.create({ type: "example/cloud", name: "Sky", picture });
  remote.profile.mockClear();
  records.publish.mockClear();
  for (const removal of ["", null]) {
    await expect(service.save(hostedKey, { picture: removal })).rejects.toThrow(
      /can't be removed yet/,
    );
  }
  expect(remote.profile).not.toHaveBeenCalled();
  expect(records.publish).not.toHaveBeenCalled();
  expect(service.find(hostedKey)).toMatchObject({ picture });

  await service.remove(hostedKey);
  await service.create({ type: "example/cloud", name: "Sky" });
  await service.save(hostedKey, { name: "Sea", picture: "" });
  expect(remote.profile).toHaveBeenLastCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    name: "Sea",
    signal: expect.any(AbortSignal),
  });
  expect(service.find(hostedKey)).toMatchObject({ name: "Sea" });
});

it("says a hosted agent wasn't archived when its community advertises no archive authority and its provider fails", async () => {
  const { service, plugin, archives } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  archives.unavailable = true;
  remote.remove.mockRejectedValueOnce(new Error("provider down"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Couldn't delete Sky: provider down. It may still be running. Try deleting it again, or remove it from Buzz anyway.",
  );
  expect(archives.request).not.toHaveBeenCalled();
  expect(service.find(hostedKey)?.place).toBe("hosted");
  await service.remove(hostedKey);
  expect(service.find(hostedKey)).toBeUndefined();
});

it("deletes an unfinished setup with no profile without archiving it, but not one whose profile names no owner", async () => {
  const { service, plugin, archives } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow();
  // A profile that names no owner still needs its archive.
  archives.request.mockRejectedValueOnce(new UnattestedProfile(false));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Couldn't delete Sky because this community can't verify that you own it. Ask a community admin to remove it.",
  );
  expect(remote.remove).not.toHaveBeenCalled();
  // With no profile at all there is nothing of it to archive.
  // Once for Delete, once for Remove from Buzz anyway.
  archives.request
    .mockRejectedValueOnce(new UnattestedProfile(true))
    .mockRejectedValueOnce(new UnattestedProfile(true));
  remote.remove.mockRejectedValueOnce(new Error("provider down"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    new Error(
      "Couldn't delete Sky: provider down. Try deleting it again, or remove it from Buzz anyway.",
    ),
  );
  steps.length = 0;
  await service.removeFromBuzz(hostedKey);
  expect(steps).toEqual(["unshare", "leave"]);
  expect(service.find(hostedKey)).toBeUndefined();
});

it("never skips the archive of a finished hosted agent with no profile", async () => {
  const { service, plugin, archives } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  archives.request.mockRejectedValueOnce(new UnattestedProfile(true));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Couldn't delete Sky because this community can't verify that you own it. Ask a community admin to remove it.",
  );
  expect(remote.remove).not.toHaveBeenCalled();
  expect(service.find(hostedKey)?.place).toBe("hosted");
});

it("deletes a hosted agent from its provider, then from its community", async () => {
  const { service, plugin, session, archives, authorize } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  // An archive not confirmed stops it before its provider removes anything.
  archives.request.mockRejectedValueOnce(new Error("refused"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Couldn't delete Sky from this community. Try again.",
  );
  expect(remote.remove).not.toHaveBeenCalled();
  expect(service.find(hostedKey)?.place).toBe("hosted");
  // A provider that fails leaves it archived and listed, to delete again.
  steps.length = 0;
  remote.remove.mockRejectedValueOnce(new Error("provider down"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Sky was hidden in this community, but couldn't be shut down: provider down. It may still be running. Try deleting it again, or remove it from Buzz anyway.",
  );
  expect(steps).toEqual(["archive"]);
  expect(archives.request).toHaveBeenLastCalledWith(
    "archive",
    hostedKey,
    expect.any(AbortSignal),
    authorize,
    undefined,
  );
  expect(records.removeAgent).not.toHaveBeenCalled();
  expect(service.find(hostedKey)?.place).toBe("hosted");
  // A retry reads it archived, archives nothing again, and asks the provider.
  archives.request.mockClear();
  archives.refresh.mockClear();
  // So does a share still listed: its record, which lists it, stays.
  records.unshare.mockRejectedValueOnce(new Error("still listed"));
  await expect(service.remove(hostedKey)).rejects.toThrow("still listed");
  expect(records.removeAgent).not.toHaveBeenCalled();
  expect(service.find(hostedKey)?.place).toBe("hosted");
  steps.length = 0;
  await service.remove(hostedKey);
  expect(records.removeAgent).toHaveBeenCalledWith(
    session,
    viewer,
    hostedKey,
    expect.any(AbortSignal),
    { issue: authorize },
    false,
  );
  expect(archives.refresh).toHaveBeenCalled();
  expect(archives.request).not.toHaveBeenCalled();
  expect(steps).toEqual(["provider", "unshare", "leave"]);
  expect(remote.remove).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    signal: expect.any(AbortSignal),
  });
  expect(service.find(hostedKey)).toBeUndefined();
});

it("deletes an unfinished hosted agent from its community too, as its profile may be out", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow();
  await service.remove(hostedKey);
  expect(steps).toEqual(["archive", "provider", "unshare", "leave"]);
  expect(service.find(hostedKey)).toBeUndefined();
});

it("removes a hosted agent from Buzz anyway once its provider can't, with the provider's error shown", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  // Only after a Delete archived it and its provider failed.
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Delete Sky first",
  );
  remote.remove.mockRejectedValueOnce(
    new Error("Agent not found in this Builderlab account."),
  );
  const failure =
    "Sky was hidden in this community, but couldn't be shut down: Agent not found in this Builderlab account. It may still be running. Try deleting it again, or remove it from Buzz anyway.";
  await expect(service.remove(hostedKey)).rejects.toThrow(failure);
  expect(service.find(hostedKey)?.strandedError).toBe(failure);
  // A step that fails keeps it listed, to try again.
  records.unshare.mockRejectedValueOnce(new Error("still listed"));
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Sky wasn't removed from Buzz: still listed. Try again.",
  );
  expect(service.find(hostedKey)?.strandedError).toBe(failure);
  steps.length = 0;
  remote.remove.mockClear();
  await service.removeFromBuzz(hostedKey);
  expect(remote.remove).not.toHaveBeenCalled();
  expect(steps).toEqual(["unshare", "leave"]);
  expect(records.removeAgent).toHaveBeenCalled();
  expect(service.find(hostedKey)).toBeUndefined();
});

it("clears a hosted agent removed from Buzz anyway as Bestie, and says so when that fails", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  for (const failing of [false, true]) {
    await service.create({ type: "example/cloud", name: "Sky" });
    remote.remove.mockRejectedValueOnce(new Error("provider down"));
    await expect(service.remove(hostedKey)).rejects.toThrow("provider down");
    vi.mocked(forgetDefaultAgent).mockClear();
    if (failing)
      vi.mocked(clearDeletedDefaultAgent).mockRejectedValueOnce(
        new Error("account offline"),
      );
    const removed = service.removeFromBuzz(hostedKey);
    if (failing)
      await expect(removed).rejects.toThrow(
        "Sky was deleted, but Buzz couldn't clear it as your Bestie",
      );
    else await removed;
    expect(forgetDefaultAgent).toHaveBeenCalledWith(hostedKey);
    expect(service.find(hostedKey)).toBeUndefined();
  }
});

it("offers no Remove from Buzz anyway when its community disconnects while its provider removes it", async () => {
  const { service, plugin, connect } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  remote.remove.mockImplementationOnce(
    (call) =>
      new Promise((_, reject) =>
        call.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        ),
      ),
  );
  const removing = service.remove(hostedKey);
  await vi.waitFor(() => expect(remote.remove).toHaveBeenCalled());
  connect(false);
  await expect(removing).rejects.toThrow(
    new Error(
      "Sky was hidden in this community, but couldn't be shut down: aborted. It may still be running. Try deleting it again.",
    ),
  );
  connect(true);
  await settle();
  // This fixture's relay keeps no records, so its provider lists it again.
  await service.create({ type: "example/cloud", name: "Sky" });
  expect(service.find(hostedKey)?.strandedError).toBeUndefined();
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Delete Sky first",
  );
});

it("offers no Remove from Buzz anyway once a setup whose Delete failed is finished", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow();
  remote.remove.mockRejectedValueOnce(new Error("provider down"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "remove it from Buzz anyway",
  );
  expect(service.find(hostedKey)?.strandedError).toBeDefined();
  // Live at its provider once activated, even when its record then fails.
  records.publish.mockRejectedValueOnce(new Error("refused"));
  await expect(service.finish(hostedKey)).rejects.toThrow("refused");
  expect(remote.activate).toHaveBeenCalledTimes(2);
  expect(service.find(hostedKey)?.strandedError).toBeUndefined();
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Delete Sky first",
  );
  await service.finish(hostedKey);
  expect(service.find(hostedKey)?.unfinished).toBeFalsy();
  expect(service.find(hostedKey)?.strandedError).toBeUndefined();
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Delete Sky first",
  );
});

it("offers no Remove from Buzz anyway when a hosted agent's archive fails", async () => {
  const { service, plugin, archives } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  remote.remove.mockRejectedValueOnce(new Error("provider down"));
  await expect(service.remove(hostedKey)).rejects.toThrow("provider down");
  // A Delete that stops at the archive clears what the last one offered.
  archives.refresh.mockRejectedValueOnce(new Error("offline"));
  archives.request.mockRejectedValueOnce(new Error("refused"));
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Couldn't delete Sky from this community. Try again.",
  );
  expect(service.find(hostedKey)?.strandedError).toBeUndefined();
  await expect(service.removeFromBuzz(hostedKey)).rejects.toThrow(
    "Delete Sky first",
  );
});

it("removes an unfinished setup whose provider isn't installed from Buzz, without saying it may be running", async () => {
  const storage = memoryStorage();
  {
    const { service, plugin } = await setup({ storage });
    const { type, remote } = cloud();
    plugin.agents.register(type);
    remote.activate.mockRejectedValueOnce(new Error("provider down"));
    await expect(
      service.create({ type: "example/cloud", name: "Sky" }),
    ).rejects.toThrow();
  }
  const { service } = await setup({ storage });
  expect(service.find(hostedKey)).toMatchObject({
    place: "hosted",
    unfinished: true,
  });
  await expect(service.remove(hostedKey)).rejects.toThrow(
    "Sky was hidden in this community, but couldn't be deleted remotely: its plugin isn't installed in this app. Try deleting it again, or remove it from Buzz anyway.",
  );
  await service.removeFromBuzz(hostedKey);
  expect(service.find(hostedKey)).toBeUndefined();
  expect(storage.get("buzz.agents.unfinished.v1") ?? "").not.toContain(
    hostedKey,
  );
});

it("offers Stop for a finished hosted agent whose provider can stop its turns", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register({
    ...type,
    remote: { ...remote, interrupt: vi.fn(async () => true) },
  });
  await service.create({ type: "example/cloud", name: "Sky" });
  expect(service.interruptible(hostedKey)).toBe(true);
  // Its provider stops a thread, not a channel's top level.
  expect(service.interruptible(hostedKey, undefined, dm)).toBe(false);
  // A local agent has no provider to ask.
  await service.create({ type: "example/echo", name: "Echo" });
  expect(service.interruptible(bot)).toBe(false);
  expect(service.interruptible("f".repeat(64))).toBe(false);
});

it("offers no Stop for a hosted agent whose provider cannot stop its turns", async () => {
  const { service, plugin } = await setup();
  plugin.agents.register(cloud().type);
  await service.create({ type: "example/cloud", name: "Sky" });
  expect(service.interruptible(hostedKey)).toBe(false);
});

it("does not offer Stop for a hosted agent whose setup is unfinished", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register({
    ...type,
    remote: { ...remote, interrupt: vi.fn(async () => true) },
  });
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow("provider down");
  expect(service.interruptible(hostedKey)).toBe(false);
});

it("has a hosted agent's provider stop its turn in one conversation", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  const interrupt = vi.fn(
    async (_: {
      pubkey: string;
      community: string;
      channelId: string;
      threadRootId: string;
      signal: AbortSignal;
    }) => false,
  );
  plugin.agents.register({ ...type, remote: { ...remote, interrupt } });
  await service.create({ type: "example/cloud", name: "Sky" });
  await expect(
    service.interrupt(hostedKey, {
      channelId: "channel-1",
      threadRootId: "m1",
    }),
  ).resolves.toBe(false);
  expect(interrupt).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    channelId: "channel-1",
    threadRootId: "m1",
    signal: expect.any(AbortSignal),
  });
  interrupt.mockResolvedValueOnce(true);
  await expect(
    service.interrupt(hostedKey, {
      channelId: "channel-1",
      threadRootId: "m1",
    }),
  ).resolves.toBe(true);
});

it("lets a hosted type offer models and run session controls through its provider", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  const models = vi.fn(async () => ({
    current: "fast",
    models: [
      { id: "fast", label: "Fast", efforts: [] },
      {
        id: "big",
        label: "Provider · Big",
        group: "Provider",
        efforts: [{ id: "high", label: "High" }],
      },
    ],
  }));
  let state: "idle" | "active" | "compacting" = "idle";
  const run = vi.fn(async () => {});
  const sessionControls = {
    scope: () => "thread" as const,
    state: vi.fn(() => state),
    run,
    subscribe: () => () => {},
  };
  plugin.agents.register({ ...type, models, sessionControls, remote });
  await service.create({ type: "example/cloud", name: "Sky" });
  const hosted = service.types().find((item) => item.key === "example/cloud");
  const agent = service.snapshot().agents.find((a) => a.key === hostedKey);
  const place = { channelId: "channel-1", root: "m1" };
  await expect(hosted?.models?.(agent as never, place)).resolves.toMatchObject({
    current: "fast",
  });
  expect(models).toHaveBeenCalledWith(agent, place);
  await hosted?.models?.(agent as never, place, "hermes:career-lead");
  expect(models).toHaveBeenLastCalledWith(agent, place, "hermes:career-lead");
  // No runner on this device holds it: its provider answers.
  expect(service.sessionState(hostedKey, place)).toBe("idle");
  state = "compacting";
  expect(service.sessionState(hostedKey, place)).toBe("compacting");
  state = "idle";
  await service.session(hostedKey, place, "compact");
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ key: hostedKey }),
    expect.objectContaining({ channelId: "channel-1" }),
    "compact",
  );
});

it("still refuses a hosted type that runs its own turns", async () => {
  const { plugin } = await setup();
  const { type } = cloud();
  expect(() =>
    plugin.agents.register({ ...type, run: async () => {} }),
  ).toThrow("no run or timeoutMs");
});

it("reads and replaces a hosted agent's instructions through its provider", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  const instructions = {
    get: vi.fn(
      async (_: { pubkey: string; community: string; signal: AbortSignal }) =>
        "Be brief.",
    ),
    set: vi.fn(
      async (_: {
        pubkey: string;
        community: string;
        instructions: string;
        signal: AbortSignal;
      }) => {},
    ),
  };
  plugin.agents.register({ ...type, remote: { ...remote, instructions } });
  await service.create({ type: "example/cloud", name: "Sky" });
  const hosted = service.hostedInstructions(hostedKey);
  await expect(hosted?.get()).resolves.toBe("Be brief.");
  await hosted?.set("Be kind.", "Be brief.");
  expect(instructions.get).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    signal: expect.any(AbortSignal),
  });
  expect(instructions.set).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    instructions: "Be kind.",
    signal: expect.any(AbortSignal),
  });
  // An edit saved elsewhere since the caller read is never replaced.
  instructions.set.mockClear();
  await expect(hosted?.set("Be kind.", "Be terse.")).rejects.toThrow(
    HOSTED_INSTRUCTIONS_CHANGED,
  );
  expect(instructions.set).not.toHaveBeenCalled();
  // A caller's own signal stops the call too.
  const stop = new AbortController();
  await hosted?.get(stop.signal);
  const signal = instructions.get.mock.calls.at(-1)?.[0].signal;
  if (!signal) throw new Error("The provider was not called.");
  expect(signal.aborted).toBe(false);
  stop.abort();
  expect(signal.aborted).toBe(true);
  // A local agent, or one nobody has, has none.
  await service.create({ type: "example/echo", name: "Echo" });
  expect(service.hostedInstructions(bot)).toBeUndefined();
  expect(service.hostedInstructions("f".repeat(64))).toBeUndefined();
});

it("offers no instructions for a hosted agent whose provider has none", async () => {
  const { service, plugin } = await setup();
  plugin.agents.register(cloud().type);
  await service.create({ type: "example/cloud", name: "Sky" });
  expect(service.hostedInstructions(hostedKey)).toBeUndefined();
  expect(service.hostedAttention(hostedKey)).toBeUndefined();
});

it("reads and changes a hosted agent's attention through its provider", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  const held = {
    attention: {
      "interest/x": {
        slug: "interest/x",
        value: { type: "interest" as const, instructions: "Watch x." },
        modifiedAt: 1,
      },
    },
    enabled: true,
  };
  const attention = {
    get: vi.fn(
      async (_: { pubkey: string; community: string; signal: AbortSignal }) =>
        held,
    ),
    set: vi.fn(async (_: unknown) => {}),
  };
  plugin.agents.register({ ...type, remote: { ...remote, attention } });
  await service.create({ type: "example/cloud", name: "Sky" });
  const hosted = service.hostedAttention(hostedKey);
  await expect(hosted?.get()).resolves.toBe(held);
  const change = { "interest/x": null };
  const expected = { "interest/x": held.attention["interest/x"] };
  await hosted?.set(change, expected);
  expect(attention.set).toHaveBeenCalledWith({
    pubkey: hostedKey,
    community: "wss://relay.example.test",
    attention: change,
    expected,
    signal: expect.any(AbortSignal),
  });
  // An agent here keeps its attention in its own record.
  await service.create({ type: "example/echo", name: "Echo" });
  expect(service.hostedAttention(bot)).toBeUndefined();
});

it("refuses to stop a hosted agent whose provider cannot", async () => {
  const { service, plugin } = await setup();
  const { type } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  await expect(
    service.interrupt(hostedKey, {
      channelId: "channel-1",
      threadRootId: "m1",
    }),
  ).rejects.toThrow("This agent can't be stopped here");
});

it("stops an agent on another of the owner's devices by asking that device", async () => {
  const { service, session } = await setup({ listed: [record(sibling)] });
  await vi.waitFor(() =>
    expect(service.find(sibling)?.place).toBe("elsewhere"),
  );
  // The conversation's own session; this agent's telemetry doesn't reach it.
  const here = { reports: () => false } as never;
  Object.assign(session, { agentActivity: here });
  // A host that can't send control frames offers no Stop.
  expect(service.interruptible(sibling, here)).toBe(false);
  const cancelTurn = vi.fn(async (..._: unknown[]) => "sent");
  Object.assign(session, { agentControl: { cancelTurn } });
  expect(service.interruptible(sibling, here)).toBe(true);
  // Stop goes only through the conversation's own community.
  expect(service.interruptible(sibling)).toBe(false);
  expect(service.interruptible(sibling, { reports: () => true } as never)).toBe(
    false,
  );
  const thread = { channelId: channel, threadRootId: "m1" };
  await expect(service.interrupt(sibling, thread, here)).resolves.toBe(true);
  expect(cancelTurn).toHaveBeenLastCalledWith(
    sibling,
    thread,
    expect.any(AbortSignal),
  );
  // A DM is one conversation, so the request names no thread.
  cancelTurn.mockResolvedValueOnce("no_active_turn");
  await expect(
    service.interrupt(sibling, { channelId: dm, threadRootId: "m1" }, here),
  ).resolves.toBe(false);
  expect(cancelTurn).toHaveBeenLastCalledWith(
    sibling,
    { channelId: dm },
    expect.any(AbortSignal),
  );
  // A turn confirmed at a DM's top level stops there.
  expect(service.interruptible(sibling, here, dm)).toBe(true);
  await expect(
    service.interrupt(sibling, { channelId: dm, threadRootId: null }, here),
  ).resolves.toBe(true);
  expect(cancelTurn).toHaveBeenLastCalledWith(
    sibling,
    { channelId: dm },
    expect.any(AbortSignal),
  );
  // Elsewhere a stop with no thread would reach every thread's turn.
  const calls = cancelTurn.mock.calls.length;
  expect(service.interruptible(sibling, here, channel)).toBe(false);
  await expect(
    service.interrupt(
      sibling,
      { channelId: channel, threadRootId: null },
      here,
    ),
  ).rejects.toThrow("This agent can't be stopped here");
  expect(cancelTurn).toHaveBeenCalledTimes(calls);
  cancelTurn.mockResolvedValueOnce("ambiguous_target");
  await expect(service.interrupt(sibling, thread, here)).rejects.toThrow(
    "too old to stop one thread",
  );
  cancelTurn.mockRejectedValueOnce(new ControlUnanswered());
  await expect(service.interrupt(sibling, thread, here)).rejects.toThrow(
    "Far didn't respond. Its device may be offline or need an update.",
  );
});

it("offers Stop for an unlisted agent only once its telemetry proves it the owner's", async () => {
  const { service, session } = await setup();
  const remote = "e".repeat(64);
  const reports = vi.fn((agent: string) => agent === remote || agent === bot);
  const here = { ...session.agentActivity, reports };
  Object.assign(session, {
    agentControl: { cancelTurn: vi.fn() },
    agentActivity: here,
  });
  expect(service.interruptible(remote, here)).toBe(true);
  expect(service.interruptible("f".repeat(64), here)).toBe(false);
  // An agent here stops its own way, whatever telemetry says.
  await service.create({ type: "example/echo", name: "Echo" });
  expect(service.interruptible(bot, here)).toBe(false);
});

it("keeps an unfinished hosted agent whose Delete agent storage could not save", async () => {
  let failing = false;
  const storage = fileStore(new Map(), async (key) => {
    if (failing && key === "buzz.agents.unfinished.v1")
      throw new Error("disk full");
  });
  const { service, plugin } = await setup({ storage });
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow();
  failing = true;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(service.remove(hostedKey)).rejects.toThrow("disk full");
  error.mockRestore();
  // Still listed with what is saved, so a restart shows no other state and
  // Delete can be tried again.
  expect(service.find(hostedKey)?.unfinished).toBe(true);
  expect(storage.get("buzz.agents.unfinished.v1")).toContain(hostedKey);
});

it("refuses to finish a hosted agent's setup while it is being deleted", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  remote.activate.mockRejectedValueOnce(new Error("provider down"));
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow();
  let release = () => {};
  remote.remove.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      }),
  );
  const removing = service.remove(hostedKey);
  await expect(service.finish(hostedKey)).rejects.toThrow(/Wait for/);
  release();
  await removing;
  expect(remote.activate).toHaveBeenCalledTimes(1);
});

it("keeps an earlier system's settings when it lists an agent here under that record", async () => {
  const identity = {
    pubkey: bot,
    relay: "wss://relay.example.test",
    owner: viewer,
    type: "example/echo",
    name: "Echo",
    deleted: false,
  };
  const content = { name: "Old", parallelism: 2, respond_to: "anyone" };
  const tags = [
    ["d", bot],
    ["a", "30175:x:y"],
  ];
  const { service, session } = await setup({
    identities: [identity],
    listed: [record(bot, { tags, content: JSON.stringify(content) })],
  });
  await vi.waitFor(() =>
    expect(records.publish).toHaveBeenCalledWith(
      session,
      {
        pubkey: bot,
        name: "Echo",
        runtime: "example/echo",
        prior: { content, tags },
      },
      expect.any(AbortSignal),
    ),
  );
  expect(service.snapshot().agents).toHaveLength(1);
});

it("keeps what it lists while the community's records are read, and reads again after a failure", async () => {
  const { service, plugin, session, connect } = await setup();
  const { type } = cloud();
  plugin.agents.register(type);
  const read = vi.mocked(session.read);
  read.mockRejectedValueOnce(new Error("offline"));
  connect(false);
  connect(true);
  await settle();
  // The failed read lists nothing, and a sync reads again, held this time.
  let respond = (_: RelayEvent[]) => {};
  read.mockImplementationOnce(
    () =>
      new Promise<RelayEvent[]>((resolve) => {
        respond = resolve;
      }) as never,
  );
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  // Made meanwhile, it shows at once and stays once the read returns.
  await service.create({ type: "example/cloud", name: "Sky" });
  expect(service.find(hostedKey)).toMatchObject({ place: "hosted" });
  respond([]);
  await settle();
  expect(service.find(hostedKey)).toMatchObject({ place: "hosted" });
  // Then the agent here is listed too.
  await vi.waitFor(() =>
    expect(records.publish).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ pubkey: bot }),
      expect.any(AbortSignal),
    ),
  );
});

it("lists only an HTTPS picture of a hosted agent", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  await expect(
    service.save(hostedKey, { picture: "data:image/png;base64,AAAA" }),
  ).rejects.toThrow(/HTTPS image URL/);
  expect(remote.profile).not.toHaveBeenCalled();
});

it("adds plugins' tools to every session, each name once", async () => {
  const { service, plugin, ctx } = await setup();
  const tool = {
    name: "tasks_create",
    description: "Create a task.",
    inputSchema: { type: "object" },
    call: async () => "created",
  };
  // Installed plugins add tools as bundled ones do.
  plugin.agents.addTool({ ...tool, name: "notes_add" });
  expect(service.tools()).toMatchObject([
    { name: "notes_add", pluginId: "example" },
  ]);
  const bundled = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "bundled" }) });
  const tasks = bundled("buzz.tasks");
  for (const bad of [
    { ...tool, name: "send" },
    { ...tool, name: "Tasks-Create" },
    { ...tool, description: "" },
    { ...tool, inputSchema: { type: "string" } },
    { ...tool, inputSchema: { type: "object", default: 1n } },
    { ...tool, name: "owner_channel_list" },
    { ...tool, name: "owner_message_list" },
  ])
    expect(() => tasks.agents.addTool(bad)).toThrow(/Agent tools need/);
  expect(service.tools()).toHaveLength(1);
  tasks.agents.addTool(tool);
  expect(() =>
    bundled("buzz.other").agents.addTool({
      ...tool,
      call: async () => "other",
    }),
  ).toThrow(/Another plugin/);
  expect(service.tools()).toMatchObject([
    { name: "notes_add", pluginId: "example" },
    { name: "tasks_create", pluginId: "buzz.tasks" },
  ]);
});

it("reserves a tool name while its plugin is still starting", async () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => false,
    subscribe: () => () => {},
  });
  const service = new AgentsService(
    ctx,
    fakeCommunities(fakeRelay()).communities,
    fakeNative(),
    memoryStorage(),
  );
  const tool = {
    name: "tasks_create",
    description: "Create a task.",
    inputSchema: { type: "object" },
    call: async () => "created",
  };
  const owner = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "bundled" }) });
  const first = owner("buzz.tasks").plugin({
    inject: ["agents"],
    apply: (plugin: Context) => plugin.agents.addTool(tool),
  });
  await first;
  // Neither plugin is active yet, and still the name is taken.
  expect(service.tools()).toEqual([]);
  expect(() => owner("buzz.other").agents.addTool(tool)).toThrow(
    /Another plugin/,
  );
  await first.dispose();
  owner("buzz.other").agents.addTool(tool);
});

it("adds a plugin's tab to every agent's settings until the plugin goes", async () => {
  const { service, ctx } = await setup();
  const owner = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "bundled" }) });
  const tab = { id: "watching", title: "Watching", component: () => null };
  const before = service.snapshot();
  const listener = vi.fn();
  service.subscribe(listener);
  const first = owner("buzz.watching").plugin({
    inject: ["agents"],
    apply: (plugin: Context) => plugin.agents.registerTab(tab),
  });
  await first;
  expect(service.addedTabs()).toMatchObject([
    {
      key: "buzz.watching/watching",
      pluginId: "buzz.watching",
      title: "Watching",
    },
  ]);
  // Views that read the tabs render again.
  expect(service.snapshot()).not.toBe(before);
  expect(listener).toHaveBeenCalled();
  for (const bad of [
    { ...tab, id: "Not An Id" },
    { ...tab, title: "" },
    { ...tab, component: undefined as never },
  ])
    expect(() => owner("buzz.other").agents.registerTab(bad)).toThrow(
      /Agent tabs need/,
    );
  expect(() => owner("buzz.watching").agents.registerTab(tab)).toThrow(
    /already registered/,
  );
  await first.dispose();
  expect(service.addedTabs()).toEqual([]);
});

it("lists plugins' avatar sources in key order while each plugin is on", async () => {
  const { service, ctx } = await setup();
  const owner = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "bundled" }) });
  const source = {
    id: "faces",
    title: "Faces",
    icon: null,
    image: async () => "",
    component: () => null,
  };
  const listener = vi.fn();
  service.subscribe(listener);
  const later = owner("buzz.zeta").plugin({
    inject: ["agents"],
    apply: (plugin: Context) => plugin.agents.registerAvatarSource(source),
  });
  const earlier = owner("buzz.alpha").plugin({
    inject: ["agents"],
    apply: (plugin: Context) => plugin.agents.registerAvatarSource(source),
  });
  await Promise.all([later, earlier]);
  // Activation order never moves a tab.
  expect(service.avatarSources().map(({ key }) => key)).toEqual([
    "buzz.alpha/faces",
    "buzz.zeta/faces",
  ]);
  expect(listener).toHaveBeenCalled();
  const stable = service.avatarSources();
  expect(service.avatarSources()).toBe(stable);
  for (const bad of [
    { ...source, id: "Not An Id" },
    { ...source, id: "x".repeat(65) },
    { ...source, title: " " },
    { ...source, title: "x".repeat(65) },
    { ...source, component: undefined as never },
    { ...source, component: {} as never },
    { ...source, image: undefined as never },
    { ...source, image: "data:image/png;base64,AA" as never },
    { ...source, id: ["faces"] as never },
  ])
    expect(() => owner("buzz.other").agents.registerAvatarSource(bad)).toThrow(
      /Avatar sources need/,
    );
  await earlier.dispose();
  expect(service.avatarSources().map(({ key }) => key)).toEqual([
    "buzz.zeta/faces",
  ]);
  await later.dispose();
  expect(service.avatarSources()).toEqual([]);
  // Any ComponentType is admitted, as the public type says.
  const wrapped: [string, AgentAvatarSource["component"]][] = [
    ["memo", memo(() => null)],
    ["forward", forwardRef(() => null)],
    ["lazy", lazy(async () => ({ default: () => null }))],
  ];
  for (const [id, component] of wrapped)
    expect(() =>
      owner("buzz.wrapped").agents.registerAvatarSource({
        ...source,
        id,
        component,
      }),
    ).not.toThrow();
});

it("renders a tab's views again when its `when` may answer differently", async () => {
  const { service, ctx } = await setup();
  const owner = ctx.extend({
    pluginOwner: Object.freeze({ id: "buzz.bestie", revision: "bundled" }),
  });
  const listeners = new Set<() => void>();
  const tab = {
    id: "bestie",
    title: "Bestie",
    component: () => null,
    when: () => true,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const plugin = owner.plugin({
    inject: ["agents"],
    apply: (child: Context) => child.agents.registerTab(tab),
  });
  await plugin;
  expect(listeners.size).toBe(1);
  const before = service.snapshot();
  const listener = vi.fn();
  service.subscribe(listener);
  for (const changed of listeners) changed();
  expect(service.snapshot()).not.toBe(before);
  expect(listener).toHaveBeenCalled();
  for (const bad of [
    { ...tab, id: "other", when: true as never },
    { ...tab, id: "other", subscribe: "soon" as never },
  ])
    expect(() => owner.agents.registerTab(bad)).toThrow(/Agent tabs need/);
  // The host stops listening when the plugin goes.
  await plugin.dispose();
  expect(listeners.size).toBe(0);
});

it("adds a plugin's card actions and marks until the plugin goes", async () => {
  const { service, ctx } = await setup();
  const owner = ctx.extend({
    pluginOwner: Object.freeze({ id: "buzz.viewport", revision: "bundled" }),
  });
  const listeners = new Set<() => void>();
  const action = {
    id: "open-desktop",
    label: "Open desktop",
    run: vi.fn(),
    appliesTo: () => true,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const status = { id: "live", component: () => null };
  const before = service.snapshot();
  const plugin = owner.plugin({
    inject: ["agents"],
    apply: (child: Context) => {
      child.agents.registerAction(action);
      child.agents.registerCardStatus(status);
    },
  });
  await plugin;
  expect(service.addedActions()).toMatchObject([
    { key: "buzz.viewport/open-desktop", label: "Open desktop" },
  ]);
  expect(service.cardStatuses()).toMatchObject([
    { key: "buzz.viewport/live", pluginId: "buzz.viewport" },
  ]);
  expect(service.snapshot()).not.toBe(before);
  // Cards ask `appliesTo` again when the plugin says it may differ.
  const listener = vi.fn();
  service.subscribe(listener);
  const seen = service.snapshot();
  for (const changed of listeners) changed();
  expect(service.snapshot()).not.toBe(seen);
  expect(listener).toHaveBeenCalled();
  for (const bad of [
    { ...action, id: "Not An Id" },
    { ...action, id: "other", label: " " },
    { ...action, id: "other", run: undefined as never },
    { ...action, id: "other", icon: "dot" as never },
    { ...action, id: "other", appliesTo: true as never },
    { ...action, id: "other", subscribe: "soon" as never },
  ])
    expect(() => owner.agents.registerAction(bad)).toThrow(
      /Agent card actions need/,
    );
  for (const bad of [
    { ...status, id: "" },
    { ...status, id: "other", component: undefined as never },
  ])
    expect(() => owner.agents.registerCardStatus(bad)).toThrow(
      /Agent card statuses need/,
    );
  await plugin.dispose();
  expect(service.addedActions()).toEqual([]);
  expect(service.cardStatuses()).toEqual([]);
  expect(listeners.size).toBe(0);
});

it("refuses a hosted type that also runs here", async () => {
  const { plugin } = await setup();
  const { type } = cloud();
  expect(() => plugin.agents.register({ ...type, run: () => {} })).toThrow(
    /hosted agent type/,
  );
});

it("brings over no identity as a hosted type, whose key stays with its provider", async () => {
  const { service, plugin, native } = await setup();
  plugin.agents.register(cloud().type);
  await expect(
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/cloud",
    }),
  ).rejects.toThrow(/stays with its provider/);
  expect(native.port).not.toHaveBeenCalled();
});

it("refuses a key from the provider that the owner already lists", async () => {
  const { service, plugin } = await setup({ listed: [record(sibling)] });
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await vi.waitFor(() =>
    expect(service.find(sibling)?.place).toBe("elsewhere"),
  );
  remote.provision.mockResolvedValueOnce({ pubkey: sibling });
  await expect(
    service.create({ type: "example/cloud", name: "Sky" }),
  ).rejects.toThrow(/already in use/);
  expect(remote.activate).not.toHaveBeenCalled();
  expect(service.find(sibling)).toMatchObject({
    name: "Far",
    place: "elsewhere",
  });
});

it("lists a rename made while the agent's earlier record was being written", async () => {
  const { service, session } = await setup();
  let release = () => {};
  records.publish.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      }) as never,
  );
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(records.publish).toHaveBeenCalledTimes(1));
  await service.save(bot, { name: "Echo Two" });
  await settle();
  expect(records.publish).toHaveBeenCalledTimes(1);
  release();
  await vi.waitFor(() =>
    expect(records.publish).toHaveBeenLastCalledWith(
      session,
      expect.objectContaining({ pubkey: bot, name: "Echo Two" }),
      expect.any(AbortSignal),
    ),
  );
  await settle();
  expect(records.publish).toHaveBeenCalledTimes(2);
});

it("refuses to delete a hosted agent while its new name is being saved", async () => {
  const { service, plugin } = await setup();
  const { type, remote } = cloud();
  plugin.agents.register(type);
  await service.create({ type: "example/cloud", name: "Sky" });
  let release = () => {};
  remote.profile.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      }),
  );
  const saving = service.save(hostedKey, { name: "Sea" });
  await vi.waitFor(() => expect(remote.profile).toHaveBeenCalled());
  await expect(service.remove(hostedKey)).rejects.toThrow(/Wait for/);
  release();
  await saving;
  expect(remote.remove).not.toHaveBeenCalled();
  expect(service.find(hostedKey)).toMatchObject({ name: "Sea" });
});

it("keeps what it lists when the community's records cannot be read", async () => {
  const { service, plugin, session, connect } = await setup();
  plugin.agents.register(cloud().type);
  const read = vi.mocked(session.read);
  read.mockRejectedValueOnce(new Error("offline"));
  connect(false);
  connect(true);
  await settle();
  // Set up after the read failed, it is listed and shown.
  const agent = await service.create({ type: "example/cloud", name: "Sky" });
  expect(agent).toMatchObject({ pubkey: hostedKey, place: "hosted" });
  // Renamed while a read is under way that then fails, it keeps the new name.
  let fail = () => {};
  read.mockImplementationOnce(
    () =>
      new Promise<RelayEvent[]>((_, reject) => {
        fail = () => reject(new Error("offline"));
      }) as never,
  );
  const reads = read.mock.calls.length;
  await service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(read.mock.calls.length).toBe(reads + 1));
  await service.save(hostedKey, { name: "Sea" });
  fail();
  await settle();
  expect(service.find(hostedKey)).toMatchObject({
    name: "Sea",
    place: "hosted",
  });
  // The next read that succeeds keeps it too.
  await service.save(bot, { name: "Echo Two" });
  await vi.waitFor(() => expect(read.mock.calls.length).toBe(reads + 2));
  await settle();
  expect(service.find(hostedKey)).toMatchObject({
    name: "Sea",
    place: "hosted",
  });
});

it.each([
  ["confirmed Solo", { channelType: "solo" }, true],
  ["DM", { channelType: "dm" }, false],
  ["cached Solo", { channelType: "solo", cached: true }, false],
  ["pending Solo", { channelType: "solo", pending: true }, false],
  [
    "metadata-pending Solo",
    { channelType: "solo", metadataPending: true },
    false,
  ],
] as const)(
  "captures completion metadata for %s agent work",
  async (_kind, channelPatch, eligible) => {
    const f = await setup();
    const list = f.session.channels.list();
    vi.spyOn(f.session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel
          ? { ...row, name: " Launch planning ", ...channelPatch }
          : row,
      ),
    });
    await f.service.create({ type: "example/echo", name: "Echo" });
    f.emit({
      events: [
        event("completion-metadata", {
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
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      // A Solo chat or DM answers a top-level mention at its top level.
      expect(f.activity.reader.work()[0]).not.toHaveProperty("thread");
      expect(f.activity.reader.work()[0]).toMatchObject({
        channelId: channel,
        ...(eligible
          ? { soloChat: true, conversationName: "Launch planning" }
          : {}),
      });
      if (!eligible) {
        expect(f.activity.reader.work()[0]).not.toHaveProperty("soloChat");
        expect(f.activity.reader.work()[0]).not.toHaveProperty(
          "conversationName",
        );
      }
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);
