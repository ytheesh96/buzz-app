import type { McpList } from "./mcp-servers";
import { npubEncode } from "nostr-tools/nip19";
import { expect, it, vi } from "vitest";
import {
  type Agent,
  type AgentsService,
  type AgentType,
  teamPrompt,
} from "./service";
import { fileStore } from "./state";
import { memoryStorage } from "./test-fakes";
import { readTeams, writeTeams, type AgentRecord } from "./store";
import {
  bot,
  channel,
  event,
  type fakeNative,
  other,
  sibling,
  viewer,
} from "./service-testing";
import { type Config, setup } from "./service-setup";
import {
  deploy,
  settle,
  internals,
  published,
  betaTeam,
  alder,
  birch,
  carrow,
  NAMES,
  nightShift,
  savedShift,
  listsTeam,
  importTeam,
  member,
  here,
  nowSeconds,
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

it("creates an agent in the community shown, with its type's defaults, and publishes its profile", async () => {
  const { service, native } = await setup();
  const agent = await service.create({ type: "example/echo", name: " Echo " });
  expect(native.create).toHaveBeenCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Echo",
  );
  expect(native.publishProfile).toHaveBeenCalledWith(member(bot));
  expect(native.setPicture).not.toHaveBeenCalled();
  expect(agent).toMatchObject({
    pubkey: bot,
    name: "Echo",
    type: "example/echo",
    config: { reply: "ok" },
  });
  expect(Object.keys(agent.attention)).toEqual([
    "interest/default",
    "watch/channel",
  ]);
  expect(service.find(bot)).toEqual(agent);
});

it("creates nothing when the selected community is not the one Create was prepared for", async () => {
  const { service, native, second, select } = await setup();
  select(second.origin);
  await expect(
    service.create({
      type: "example/echo",
      name: "Echo",
      picture: "https://images.example/face",
      community: "https://relay.example.test",
    }),
  ).rejects.toMatchObject({ name: "CommunityChanged" });
  expect(native.create).not.toHaveBeenCalled();
  expect(native.setPicture).not.toHaveBeenCalled();
  select("https://relay.example.test");
  await service.create({
    type: "example/echo",
    name: "Echo",
    community: "https://relay.example.test/",
  });
  expect(native.create).toHaveBeenCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Echo",
  );
});

it("brings over an identity not already an agent, with its type's defaults and what it adopts, and publishes its profile", async () => {
  const { service, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const found = await service.portable();
  // `bot` is already an agent here; the warning still shows.
  expect(found.agents.map((agent) => agent.pubkey)).toEqual([sibling]);
  expect(found.warnings).toEqual(["Could not read one store"]);
  const { agent } = await service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
  });
  expect(native.port).toHaveBeenCalledWith(
    "installed",
    sibling,
    "https://relay.example.test",
    viewer,
    "example/echo",
  );
  expect(native.publishProfile).toHaveBeenCalledWith(member(sibling));
  expect(agent).toMatchObject({
    pubkey: sibling,
    name: "Older",
    config: { reply: "Triage." },
  });
  expect(service.find(sibling)?.config).toEqual({ reply: "Triage." });
  expect(Object.keys(agent.attention)).toEqual([
    "interest/default",
    "watch/channel",
  ]);
  await expect(
    service.port({ source: "harness", pubkey: bot, type: "nope/none" }),
  ).rejects.toThrow("That agent type is not available");
});

it("binds a dedicated native agent and preserves its target when a provider change is refused", async () => {
  const storage = memoryStorage();
  const { ctx, plugin, service, native } = await setup({ storage });
  const retire = vi.fn(async () => {});
  plugin.agents.register({
    id: "native",
    title: "Native",
    execution: true,
    settingsProposal: { voice: true },
    protection: true,
    retire,
    defaults: () => ({ config: { voice: "cove" } }),
    run: vi.fn(),
  });
  const target = {
    workspace: "/work/task",
    spawn: vi.fn(),
    readFile: vi.fn(),
    resolveDirectory: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const adapter = ctx.extend({
    pluginOwner: {
      id: "internal",
      revision: "one",
      agentExecution: ["example/native"],
    },
  });
  adapter.agents.registerExecution({
    id: "remote",
    harnesses: ["example/native"],
    connect: async () => target,
  });
  const agent = await service.create({
    type: "example/native",
    name: "Dedicated",
  });
  await service.retype(agent.key, "example/native");
  await vi.waitFor(() =>
    expect(plugin.agents.handle(agent.key)?.updateAgent).toBeDefined(),
  );
  const propose = plugin.agents.handle(agent.key)?.updateAgent;
  if (!propose) throw new Error("Missing update handle");
  const { requestId } = await propose({
    agent: agent.pubkey,
    settings: { workspace: "/other/workspace" },
  });
  const { requestId: voiceRequest } = await propose({
    agent: agent.pubkey,
    settings: { voice: "maple" },
  });
  const { requestId: modelRequest } = await propose({
    agent: agent.pubkey,
    settings: { model: "local-model" },
  });
  const beforeBinding = service.local();
  expect(
    beforeBinding.agents.find((item) => item.pubkey === agent.pubkey)
      ?.execution,
  ).toBeUndefined();
  const observed: Agent[] = [];
  const off = service.subscribe(() => {
    const current = service.find(agent.key);
    if (current) observed.push(current);
  });
  const binding = { id: "remote", config: { profile: "scratch" } };
  native.claim.mockResolvedValueOnce(false);
  await expect(
    adapter.agents.bindExecution(agent.key, binding),
  ).rejects.toThrow("Another copy of Buzz is running this agent");
  expect(service.executionBinding(agent.key)).toBeUndefined();
  let finishRetirement = () => {};
  const retiring = new Promise<void>((resolve) => {
    finishRetirement = resolve;
  });
  retire.mockClear();
  retire.mockImplementationOnce(() => retiring);
  const changing = adapter.agents.bindExecution(agent.key, binding);
  try {
    await vi.waitFor(() => expect(retire).toHaveBeenCalledWith(agent.key));
    expect(service.executionBinding(agent.key)).toBeUndefined();
  } finally {
    finishRetirement();
  }
  await changing;
  await vi.waitFor(() =>
    expect(plugin.agents.handle(agent.key)?.updateAgent).toBeDefined(),
  );
  const handle = plugin.agents.handle(agent.key);
  if (!handle?.updateAgent) throw new Error("Missing update handle");
  await expect(
    handle.updateAgent({
      agent: agent.pubkey,
      settings: { workspace: "/other/workspace" },
    }),
  ).rejects.toThrow("execution adapter manages");
  const opened = service.find(agent.key);
  if (!opened) throw new Error("Missing agent");
  await expect(
    service.approveUpdate(
      requestId,
      {
        type: opened.type,
        name: opened.name,
        config: { workspace: "/other/workspace" },
      },
      opened,
    ),
  ).rejects.toThrow("execution adapter manages");
  expect(service.find(agent.key)?.config).toEqual(opened.config);
  expect(service.updateRequests()[0]?.id).toBe(requestId);
  service.dismissUpdate(requestId);
  await expect(
    handle.updateAgent({ agent: agent.pubkey, settings: { voice: "maple" } }),
  ).rejects.toThrow("can only propose the default Huddle voice");
  const approval = { type: opened.type, name: opened.name };
  await expect(
    service.approveUpdate(
      voiceRequest,
      { ...approval, config: { voice: "maple" } },
      opened,
    ),
  ).rejects.toThrow("can only propose the default Huddle voice");
  service.dismissUpdate(voiceRequest);
  for (const settings of [{ model: "target-model" }, { effort: "high" }]) {
    await expect(
      handle.updateAgent({ agent: agent.pubkey, settings }),
    ).rejects.toThrow("does not support model or thinking proposals");
  }
  await expect(
    service.approveUpdate(
      modelRequest,
      { ...approval, config: { model: "local-model" } },
      opened,
    ),
  ).rejects.toThrow("does not support model or thinking proposals");
  expect(service.find(agent.key)?.config).toEqual(opened.config);
  expect(service.updateRequests().map(({ id }) => id)).toEqual([modelRequest]);
  service.dismissUpdate(modelRequest);
  const { requestId: defaultVoiceRequest } = await handle.updateAgent({
    agent: agent.pubkey,
    settings: { voice: "" },
  });
  await service.approveUpdate(
    defaultVoiceRequest,
    { ...approval, config: { voice: "" } },
    opened,
  );
  expect(service.find(agent.key)?.config).toEqual({ voice: "" });
  expect(service.updateRequests()).toEqual([]);

  expect(
    service.local().agents.find((item) => item.pubkey === agent.pubkey)
      ?.execution,
  ).toBe("remote");
  expect(
    beforeBinding.agents.find((item) => item.pubkey === agent.pubkey)
      ?.execution,
  ).toBeUndefined();
  off();
  expect(observed.at(-1)?.executionBinding).toEqual({
    provider: "internal/remote",
    config: { profile: "scratch" },
  });
  expect(service.executionBinding(agent.key)).toEqual({
    provider: "internal/remote",
    config: { profile: "scratch" },
  });
  const setProtection = vi.fn(async () => {});
  Object.assign(native, { setProtection });
  await expect(
    plugin.agentProtection.saveAgent(agent.pubkey, 0, {}),
  ).rejects.toThrow("Plugin execution does not support protected agents");
  expect(setProtection).not.toHaveBeenCalled();
  await plugin.agentProtection.saveAgent(agent.pubkey, 0, null);
  expect(setProtection).toHaveBeenCalledWith(agent.pubkey, 0, "example", null);
  const session = { key: "session-1", intent: "new" as const };
  await expect(adapter.agents.execution(agent.key, session)).rejects.toThrow(
    "Only the native harness",
  );
  expect((await plugin.agents.execution(agent.key, session))?.workspace).toBe(
    "/work/task",
  );
  const get = storage.get;
  const cached = vi
    .spyOn(storage, "get")
    .mockImplementation((key) =>
      key.startsWith("buzz.agent.execution.v1:") ? null : get(key),
    );
  const read = vi.spyOn(storage, "read");
  read.mockRejectedValueOnce(new Error("Saved state is unavailable"));
  await expect(service.retype(agent.key, "example/echo")).rejects.toThrow(
    "Saved state is unavailable",
  );
  await expect(service.retype(agent.key, "example/echo")).rejects.toThrow(
    "does not support the saved execution binding",
  );
  expect(native.setType).not.toHaveBeenCalled();
  cached.mockRestore();
  expect(service.executionBinding(agent.key)?.config).toEqual({
    profile: "scratch",
  });
});

it("brings back unarchived an agent whose Delete cleanup archived it, or says it stays archived", async () => {
  const { service, archives } = await setup();
  archives.archived.add(sibling);
  const port = () =>
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
    });
  const back = await port();
  expect(archives.request).toHaveBeenCalledWith(
    "unarchive",
    sibling,
    expect.any(AbortSignal),
  );
  expect(back.notes).toEqual([]);
  await service.remove(sibling);
  archives.archived.add(sibling);
  archives.request.mockClear();
  archives.consent.mockResolvedValue(null);
  const kept = await port();
  expect(archives.request).not.toHaveBeenCalled();
  expect(kept.notes).toEqual([
    "Older is still archived in this community, so it stays out of member lists and mentions there.",
  ]);
});

it("passes on what native says did not come over", async () => {
  const { service, native } = await setup();
  native.port.mockImplementationOnce(
    async (_, pubkey, destination, owner, type) => ({
      agent: {
        pubkey,
        relay: destination,
        owner,
        type,
        name: "Older",
        deleted: false,
      },
      carry: { instructions: "Triage." },
      notes: ["Older came over without its picture."],
    }),
  );
  const { notes } = await service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
  });
  expect(notes).toEqual(["Older came over without its picture."]);
});

it("imports a shared agent as a new identity with its name and picture, adopting its instructions", async () => {
  const { service, native } = await setup();
  const { agent } = await service.port({
    source: "shared",
    type: "example/echo",
    name: " Baymax ",
    picture: "https://example.test/baymax.png",
    instructions: "Open drafts only.",
  });
  expect(native.create).toHaveBeenCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Baymax",
  );
  expect(native.port).not.toHaveBeenCalled();
  expect(native.setPicture).toHaveBeenCalledWith(
    member(agent.pubkey),
    "https://example.test/baymax.png",
  );
  expect(agent).toMatchObject({
    name: "Baymax",
    picture: "https://example.test/baymax.png",
    config: { reply: "Open drafts only." },
  });
  // Without instructions it starts from the type's defaults, or the given config.
  const { agent: plain } = await service.port({
    source: "shared",
    type: "example/echo",
    name: "Plain",
  });
  expect(plain.config).toEqual({ reply: "ok" });
  const { agent: configured } = await service.port({
    source: "shared",
    type: "example/echo",
    name: "Configured",
    config: { reply: "Shared model configuration" },
  });
  expect(configured.config).toEqual({ reply: "Shared model configuration" });
  await expect(
    service.port({ source: "shared", type: "example/echo", name: "  " }),
  ).rejects.toThrow("Name the agent");
});
const importOld = (service: AgentsService, pubkey: string) =>
  service.port({ source: "installed", pubkey, type: "example/echo" });
const portedKeys = (native: ReturnType<typeof fakeNative>) =>
  native.port.mock.calls.map(([, pubkey]) => pubkey);

it("imports a team with the members that came, names the rest, and leaves later single imports off it", async () => {
  const { service, native, storage } = await setup();
  listsTeam(native, nightShift([alder, birch, carrow]));
  const port = native.port.getMockImplementation() as NonNullable<
    ReturnType<typeof native.port.getMockImplementation>
  >;
  native.port.mockImplementation(async (...args) => {
    if (args[1] === birch) throw new Error("Keychain access was denied");
    return port(...args);
  });
  const result = await importTeam(service);
  expect(result.team).toEqual(savedShift([alder, carrow]));
  expect(result.imported.map((agent) => agent.pubkey)).toEqual([alder, carrow]);
  expect(result.failed).toEqual([
    { name: "Birch", error: "Keychain access was denied" },
  ]);
  expect(result.teamError).toBeUndefined();
  // Imported on its own afterwards, it never joins the team.
  native.port.mockImplementation(port);
  const stored = storage.get("buzz.agents.teams.v1");
  await importOld(service, birch);
  expect(service.find(birch)).toBeDefined();
  expect(storage.get("buzz.agents.teams.v1")).toBe(stored);
  expect(service.snapshot().teams).toEqual([savedShift([alder, carrow])]);
});

it("puts members imported one by one on the team without importing them again", async () => {
  const { service, native } = await setup();
  listsTeam(native, nightShift([alder, birch]));
  await importOld(service, alder);
  const result = await importTeam(service);
  expect(result.team).toEqual(savedShift([alder, birch]));
  expect(result.imported.map((agent) => agent.pubkey)).toEqual([birch]);
  expect(portedKeys(native)).toEqual([alder, birch]);
});

it("imports a team again without duplicates, keeping its edits here", async () => {
  const { service, native } = await setup();
  listsTeam(native, nightShift([alder, birch]));
  await importTeam(service);
  await service.saveTeam({
    id: betaTeam("old-night-shift"),
    name: "Renamed",
    instructions: "Mine.",
    members: [alder, birch],
  });
  const again = await importTeam(service);
  expect(again.imported).toEqual([]);
  expect(service.snapshot().teams).toEqual([
    {
      id: betaTeam("old-night-shift"),
      name: "Renamed",
      instructions: "Mine.",
      members: [alder, birch],
    },
  ]);
  expect(portedKeys(native)).toEqual([alder, birch]);
});

it("never takes over a same-name team the owner made before importing", async () => {
  const { service, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const own = await service.saveTeam({
    name: "Night Shift",
    instructions: "Mine.",
    members: [bot],
  });
  listsTeam(native, nightShift([carrow]));
  await importTeam(service);
  expect(service.snapshot().teams).toEqual([own, savedShift([carrow])]);
});

it("recreates a deleted imported team when it is imported again", async () => {
  const { service, native } = await setup();
  listsTeam(native, nightShift([alder]));
  await importTeam(service);
  await service.removeTeam(betaTeam("old-night-shift"));
  const text = { name: "Late Shift", instructions: "Ship smaller." };
  listsTeam(native, nightShift([alder, birch], text));
  await importTeam(service);
  expect(service.snapshot().teams).toEqual([
    { ...savedShift([alder, birch]), ...text },
  ]);
});

it("saves the team as old Buzz has it at import, not as the list showed it", async () => {
  const { service, native } = await setup();
  listsTeam(
    native,
    nightShift([alder, birch], { name: "Listed", instructions: "Stale." }),
  );
  await service.portable();
  listsTeam(native, nightShift([alder, birch, carrow]));
  const result = await importTeam(service);
  expect(result.team).toEqual(savedShift([alder, birch, carrow]));
  expect(portedKeys(native)).toEqual([alder, birch, carrow]);
});

it("imports members one at a time, in order, then saves the team once", async () => {
  const storage = memoryStorage();
  const { service, native } = await setup({ storage });
  listsTeam(native, nightShift([alder, birch, carrow]));
  const steps: string[] = [];
  const port = native.port.getMockImplementation() as NonNullable<
    ReturnType<typeof native.port.getMockImplementation>
  >;
  native.port.mockImplementation(async (...args) => {
    steps.push(`start ${NAMES[args[1]]}`);
    const done = await port(...args);
    steps.push(`end ${NAMES[args[1]]}`);
    return done;
  });
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    if (key === "buzz.agents.teams.v1") steps.push("team");
    setItem(key, value);
  };
  await importTeam(service);
  expect(steps).toEqual([
    "start Alder",
    "end Alder",
    "start Birch",
    "end Birch",
    "start Carrow",
    "end Carrow",
    "team",
  ]);
});

it("names a member old Buzz no longer lists, and never imports it", async () => {
  const { service, native } = await setup();
  listsTeam(native, nightShift([alder, birch]));
  const found = await native.portable();
  native.portable.mockResolvedValue({
    ...found,
    agents: found.agents.filter((agent) => agent.pubkey !== birch),
  });
  const result = await importTeam(service);
  expect(result.failed).toEqual([
    { name: "Birch", error: "No longer available in old Buzz" },
  ]);
  expect(portedKeys(native)).toEqual([alder]);
  expect(result.team).toEqual(savedShift([alder]));
});

it("names a member with no name by its short npub", async () => {
  const { service, native } = await setup();
  const team = nightShift([birch]);
  listsTeam(native, {
    ...team,
    members: team.members.map((member) => ({ ...member, name: "  " })),
  });
  native.port.mockRejectedValue(new Error("Keychain access was denied"));
  const result = await importTeam(service);
  expect(result.failed).toEqual([
    {
      name: `npub…${npubEncode(birch).slice(-3)}`,
      error: "Keychain access was denied",
    },
  ]);
});

it("imports every member into the community and owner the import started with", async () => {
  const { service, native, signIn } = await setup();
  listsTeam(native, nightShift([alder, birch]));
  const listed = native.portable.getMockImplementation() as NonNullable<
    ReturnType<typeof native.portable.getMockImplementation>
  >;
  const other = "e".repeat(64);
  native.portable.mockImplementationOnce(async () => {
    // Same community, so the import carries on; a new owner signed in.
    signIn(other);
    return listed();
  });
  const result = await importTeam(service);
  for (const pubkey of [alder, birch])
    expect(native.port).toHaveBeenCalledWith(
      "installed",
      pubkey,
      "https://relay.example.test",
      viewer,
      "example/echo",
    );
  const stored = (await native.list()).map(({ pubkey, relay, owner }) => ({
    pubkey,
    relay,
    owner,
  }));
  expect(stored).toEqual(
    [alder, birch].map((pubkey) => ({
      pubkey,
      relay: "wss://relay.example.test",
      owner: viewer,
    })),
  );
  expect(result.team).toEqual(savedShift([alder, birch]));
});

it("keeps an agent of the import's owner on the team when another owner signs in meanwhile", async () => {
  const { service, native, signIn } = await setup({
    identities: [here(birch)],
  });
  listsTeam(native, nightShift([alder, birch]));
  const listed = native.portable.getMockImplementation() as NonNullable<
    ReturnType<typeof native.portable.getMockImplementation>
  >;
  native.portable.mockImplementationOnce(async () => {
    signIn("e".repeat(64));
    return listed();
  });
  const result = await importTeam(service);
  expect(result.team).toEqual(savedShift([alder, birch]));
  expect(result.elsewhere).toEqual([]);
  expect(result.foreign).toEqual([]);
});

it("imports nothing when the community changes while old Buzz is read", async () => {
  const { service, native, second, select } = await setup();
  listsTeam(native, nightShift([alder]));
  const listed = native.portable.getMockImplementation() as NonNullable<
    ReturnType<typeof native.portable.getMockImplementation>
  >;
  native.portable.mockImplementationOnce(async () => {
    select(second.origin);
    return listed();
  });
  await expect(importTeam(service)).rejects.toThrow("Community changed");
  expect(native.port).not.toHaveBeenCalled();
  expect(service.snapshot().teams).toEqual([]);
});

it("keeps a team import in the community it started in, stopping when another is opened", async () => {
  const { service, native, second, select } = await setup();
  listsTeam(native, nightShift([alder, birch]));
  const port = native.port.getMockImplementation() as NonNullable<
    ReturnType<typeof native.port.getMockImplementation>
  >;
  native.port.mockImplementationOnce(async (...args) => {
    select(second.origin);
    return port(...args);
  });
  const result = await importTeam(service);
  expect(native.port).toHaveBeenCalledTimes(1);
  expect(native.port).toHaveBeenCalledWith(
    "installed",
    alder,
    "https://relay.example.test",
    viewer,
    "example/echo",
  );
  expect(result.failed).toEqual([
    { name: "Birch", error: "Community changed" },
  ]);
  expect(result.team).toEqual(savedShift([alder]));
  expect(service.snapshot().teams).toEqual([savedShift([alder])]);
  const relays = new Map(
    (await native.list()).map((identity) => [identity.pubkey, identity.relay]),
  );
  expect([...relays]).toEqual([[alder, "wss://relay.example.test"]]);
});

it("leaves a member that lives in another community off the team, and never moves it", async () => {
  const { service, native } = await setup({
    identities: [here(birch, "wss://other.example.test")],
  });
  listsTeam(native, nightShift([alder, birch]));
  expect((await service.portable()).here).toEqual([]);
  const result = await importTeam(service);
  expect(result.elsewhere).toEqual(["Birch"]);
  expect(result.team).toEqual(savedShift([alder]));
  expect(portedKeys(native)).toEqual([alder]);
});

it("leaves a member another account on this device has off the team, and names it", async () => {
  const { service, native } = await setup({
    identities: [{ ...here(birch), owner: "e".repeat(64) }],
  });
  listsTeam(native, nightShift([alder, birch]));
  expect((await service.portable()).here).toEqual([]);
  const result = await importTeam(service);
  expect(result.foreign).toEqual(["Birch"]);
  expect(result.elsewhere).toEqual([]);
  expect(result.team).toEqual(savedShift([alder]));
  expect(portedKeys(native)).toEqual([alder]);
});

it("drops another account's agents an earlier import left on the team, keeping its edits", async () => {
  const storage = memoryStorage();
  const other = "f".repeat(64);
  writeTeams(storage, [
    { ...savedShift([birch, carrow]), name: "Renamed", instructions: "Mine." },
  ]);
  const { service, native } = await setup({
    storage,
    identities: [
      { ...here(birch), owner: other },
      { ...here(carrow), owner: other },
    ],
  });
  listsTeam(native, nightShift([alder, birch]));
  const result = await importTeam(service);
  const team = {
    ...savedShift([alder]),
    name: "Renamed",
    instructions: "Mine.",
  };
  expect(result.foreign).toEqual(["Birch", "Carrow"]);
  expect(result.team).toEqual(team);
  expect(service.snapshot().teams).toEqual([team]);
  expect(readTeams(storage)).toEqual([team]);
});

it("drops another account's agents from a saved team even when no member imports", async () => {
  const storage = memoryStorage();
  const other = "f".repeat(64);
  writeTeams(storage, [
    { ...savedShift([carrow, birch]), name: "Renamed", instructions: "Mine." },
  ]);
  const { service, native } = await setup({
    storage,
    identities: [here(carrow), { ...here(birch), owner: other }],
  });
  listsTeam(native, nightShift([alder, birch]));
  native.port.mockRejectedValue(new Error("Keychain access was denied"));
  const result = await importTeam(service);
  const team = {
    ...savedShift([carrow]),
    name: "Renamed",
    instructions: "Mine.",
  };
  expect(result.foreign).toEqual(["Birch"]);
  expect(result.failed).toEqual([
    { name: "Alder", error: "Keychain access was denied" },
  ]);
  expect(service.snapshot().teams).toEqual([team]);
  expect(readTeams(storage)).toEqual([team]);
});

it("keeps each account's import of the same old team apart on one device", async () => {
  const { service, native, signIn } = await setup();
  const other = "f".repeat(64);
  const importAs = async (owner: string, member: string) => {
    signIn(owner);
    // The new account's relay support check settles first.
    await settle();
    listsTeam(native, nightShift([member]));
    const { team } = await importTeam(service);
    if (!team) throw new Error("The team was not saved");
    return team;
  };
  const first = await importAs(viewer, alder);
  const mine = await service.saveTeam({
    ...first,
    name: "Renamed",
    instructions: "Mine.",
  });
  const theirs = await importAs(other, birch);
  expect(theirs).toEqual({
    ...savedShift([birch]),
    id: betaTeam("old-night-shift", undefined, other),
  });
  expect(service.snapshot().teams).toEqual([mine, theirs]);
  expect(await importAs(viewer, alder)).toEqual(mine);
  expect(service.snapshot().teams).toEqual([mine, theirs]);
});

it("creates no team when no member imports and none was saved", async () => {
  const storage = memoryStorage();
  const { service, native } = await setup({ storage });
  listsTeam(native, nightShift([alder]));
  native.port.mockRejectedValue(new Error("Keychain access was denied"));
  const result = await importTeam(service);
  expect(result.team).toBeUndefined();
  expect(service.snapshot().teams).toEqual([]);
  expect(readTeams(storage)).toEqual([]);
});

it("lists a team whose members are all here, and imports it from them", async () => {
  const { service, native } = await setup({
    identities: [here(alder), here(birch)],
  });
  listsTeam(native, nightShift([alder, birch]));
  const found = await service.portable();
  expect(found.agents).toEqual([]);
  expect(found.teams).toEqual([nightShift([alder, birch])]);
  expect(found.here).toEqual([alder, birch]);
  const result = await importTeam(service);
  expect(result).toEqual({
    team: savedShift([alder, birch]),
    imported: [],
    failed: [],
    elsewhere: [],
    foreign: [],
    notes: [],
  });
  expect(native.port).not.toHaveBeenCalled();
});

it("keeps a team's imported members when the team cannot be saved, and changes no team", async () => {
  const storage = memoryStorage();
  const { service, native } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  await service.saveTeam({ name: "Crew", instructions: "", members: [bot] });
  const stored = storage.getItem("buzz.agents.teams.v1");
  const teams = service.snapshot().teams;
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    if (key === "buzz.agents.teams.v1") throw new Error("Quota exceeded");
    setItem(key, value);
  };
  listsTeam(native, nightShift([carrow]));
  const result = await importTeam(service);
  expect(result.teamError).toEqual({ name: "Night Shift" });
  expect(result.team).toBeUndefined();
  expect(service.find(carrow)).toBeDefined();
  expect(storage.getItem("buzz.agents.teams.v1")).toBe(stored);
  expect(service.snapshot().teams).toEqual(teams);
});

it("saves MCP servers without config sync for a type with no synced settings", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const list: McpList = { servers: [], enabledInherited: ["tools"] };
  await service.setMcp(bot, list);
  expect(
    (service.find(bot)?.config as { mcpServers?: unknown } | undefined)
      ?.mcpServers,
  ).toEqual(list);
});

it("refuses MCP servers for a synced type until its settings are bound", async () => {
  const f = await setup();
  f.plugin.agents.register({
    id: "synced",
    title: "Synced",
    defaults: () => ({ config: { reply: "" } }),
    syncedSettings: { schema: {}, withSynced: (config) => config },
    run: vi.fn(),
  } satisfies AgentType<Config>);
  await f.service.create({ type: "example/synced", name: "Echo" });
  // The community's config channels are here, but the settings aren't bound.
  const save = vi.fn(async () => ({}));
  internals(f.service).communityConfigs.set("https://relay.example.test", {
    save,
    binding: () => ({}),
  } as never);
  await expect(
    f.service.setMcp(bot, { servers: [], enabledInherited: ["tools"] }),
  ).rejects.toThrow("MCP servers can be set once this agent's config syncs");
  expect(save).not.toHaveBeenCalled();
  expect(f.service.find(bot)?.config).not.toHaveProperty("mcpServers");
  await f.ctx.fiber.dispose();
});

it("rejects a stale interest pause without overwriting a newer edit", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const expected = service.find(bot)?.attention["interest/default"];
  if (expected?.value.type !== "interest") throw new Error("fixture");
  await service.save(bot, {
    attention: {
      "interest/default": {
        ...expected.value,
        instructions: "New instructions",
      },
    },
  });
  const before = service.find(bot)?.attention;
  await expect(
    service.save(bot, {
      attentionExpected: { "interest/default": expected },
      attention: { "interest/default": { ...expected.value, paused: true } },
    }),
  ).rejects.toThrow(/changed/);
  expect(service.find(bot)?.attention).toEqual(before);
});

it("rejects deleting a displayed interest when a new child was added without saving a partial deletion", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const interest = service.find(bot)?.attention["interest/default"];
  const watch = service.find(bot)?.attention["watch/channel"];
  if (!interest || watch?.value.type !== "event") throw new Error("fixture");
  await service.save(bot, { attention: { "watch/new": { ...watch.value } } });
  const before = service.find(bot)?.attention;
  await expect(
    service.save(bot, {
      attentionExpected: {
        "interest/default": interest,
        "watch/channel": watch,
      },
      attention: { "watch/channel": null, "interest/default": null },
    }),
  ).rejects.toThrow(/Remove or move/);
  expect(service.find(bot)?.attention).toEqual(before);
});

it("sets a watch's target enabled value without changing its configuration", async () => {
  const { service } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const expected = service.find(bot)?.attention["watch/channel"];
  if (!expected) throw new Error("fixture");
  await service.save(bot, {
    watchEnabled: { "watch/channel": { enabled: false, expected } },
  });
  expect(service.find(bot)?.attention["watch/channel"]?.value).toEqual({
    ...expected.value,
    enabled: false,
  });
  const paused = service.find(bot)?.attention["watch/channel"];
  if (!paused) throw new Error("fixture");
  await service.save(bot, {
    watchEnabled: { "watch/channel": { enabled: false, expected: paused } },
  });
  expect(service.find(bot)?.attention["watch/channel"]).toBe(paused);
});

it("requires rearming a paused timer after its deadline passes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const now = nowSeconds();
    const { service } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, {
      attention: {
        "watch/timer": {
          type: "timer",
          interest_id: "task",
          enabled: true,
          prompt: "Check",
          armed_at: now,
          interval_secs: 60,
          max_occurrences: 5,
          expires_at: null,
        },
      },
    });
    const armed = service.find(bot)?.attention["watch/timer"];
    if (!armed) throw new Error("Missing timer");
    await service.save(bot, {
      watchEnabled: { "watch/timer": { enabled: false, expected: armed } },
    });
    const paused = service.find(bot)?.attention["watch/timer"];
    if (!paused) throw new Error("Missing paused timer");
    const progress = service.find(bot)?.timers["watch/timer"];
    vi.setSystemTime((now + 120) * 1000);
    await expect(
      service.save(bot, {
        watchEnabled: { "watch/timer": { enabled: true, expected: paused } },
      }),
    ).rejects.toThrow(/rearm/);
    expect(service.find(bot)?.attention["watch/timer"]).toEqual(paused);
    expect(service.find(bot)?.timers["watch/timer"]).toEqual(progress);
  } finally {
    vi.useRealTimers();
  }
});

it("checks a watch toggle after a queued edit commits", async () => {
  let hold: Promise<void> | undefined;
  let entered = () => {};
  const storage = fileStore(new Map(), async () => {
    entered();
    await hold;
  });
  const { service } = await setup({ storage });
  await service.create({ type: "example/echo", name: "Echo" });
  const expected = service.find(bot)?.attention["watch/channel"];
  if (!expected) throw new Error("fixture");
  if (expected.value.type !== "event") throw new Error("fixture");
  let release = () => {};
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const edited = { ...expected.value, channels: "all" as const };
  const edit = service.save(bot, { attention: { "watch/channel": edited } });
  await started;
  const toggle = service.save(bot, {
    watchEnabled: { "watch/channel": { enabled: false, expected } },
  });
  const rejected = expect(toggle).rejects.toThrow(/changed/);
  release();
  await edit;
  await rejected;
  expect(service.find(bot)?.attention["watch/channel"]?.value).toEqual(edited);
});

it("delivers mentions and matching watches once, and never the agent's own events", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const mention = event("m", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  const carol = "7".repeat(64);
  const dave = "8".repeat(64);
  const erin = "9".repeat(64);
  const watched = deploy("w", {
    tags: [
      ["p", carol],
      ["p", carol],
      ["p", "not-a-pubkey"],
      ["mention", dave],
      ["mention", erin, "extra"],
    ],
  });
  emit({ events: [mention, mention, event("x"), watched], channelId: channel });
  emit({ events: [deploy("own", { pubkey: bot })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  const [first, second] = run.mock.calls.map(([delivery]) => delivery);
  expect(first?.trigger).toEqual({ type: "mention", event: mention });
  expect(second?.trigger).toMatchObject({
    type: "watch",
    event: watched,
    slug: "watch/channel",
    interest: { instructions: "Be brief." },
  });
  await vi.waitFor(() =>
    expect(
      service.find(bot)?.attentionHistory?.["watch/channel"]?.events,
    ).toEqual([
      {
        id: watched.id,
        at: watched.created_at,
        author: watched.pubkey,
        channel,
        text: watched.content,
        // Only signed, well-formed tags name who it mentions.
        mentions: [carol],
        mentionReferences: [dave],
      },
    ]),
  );
  const history = service.find(bot)?.attentionHistory?.["watch/channel"];
  for (const enabled of [false, true]) {
    const expected = service.find(bot)?.attention["watch/channel"];
    if (!expected) throw new Error("fixture");
    await service.save(bot, {
      watchEnabled: { "watch/channel": { enabled, expected } },
    });
    expect(service.find(bot)?.attentionHistory?.["watch/channel"]).toEqual(
      history,
    );
  }
  expect(first?.channelId).toBe(channel);
  expect(first?.config).toEqual({ reply: "ok" });
});

it("hears someone else's mention as its watches hear their untagged message, and the owner's only as a mention", async () => {
  const { service, run, emit, relay } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const theirs = deploy("theirs", { tags: [["p", bot]] });
  const mine = deploy("mine", { pubkey: viewer, tags: [["p", bot]] });
  // A workflow another of the owner's agents made, naming this one.
  const delegated = deploy("delegated", {
    tags: [
      ["p", bot],
      ["buzz:workflow", "true"],
      ["buzz:workflow-owner", sibling],
      ["buzz:workflow-mention", bot],
    ],
  });
  // Unnamed: a read sibling's, for the owner's note, and a stranger's.
  const profile = event("p", {
    pubkey: sibling,
    kind: 0,
    tags: [["auth", viewer]],
  });
  Object.assign(relay.snapshot().session, {
    profiles: { event: () => profile },
  });
  const unnamed = [sibling, other].map((key) =>
    deploy(key, {
      tags: [
        ["p", bot],
        ["buzz:workflow", "true"],
        ["buzz:workflow-owner", key],
      ],
    }),
  );
  emit({ events: [theirs, mine, delegated, ...unnamed], channelId: channel });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(5));
  await settle();
  expect(run).toHaveBeenCalledTimes(5);
  expect(
    run.mock.calls.map(([{ trigger }]) => [
      trigger.type,
      trigger.type === "mention" || trigger.type === "watch"
        ? trigger.event.id.replace(/0+$/, "")
        : undefined,
    ]),
  ).toEqual(
    expect.arrayContaining([
      ["watch", "theirs"],
      ["mention", "mine"],
      ["mention", "delegated"],
      ["mention", sibling],
      ["watch", other],
    ]),
  );
});

it("records an event wake without a body in place of the history a watch kept before", async () => {
  const { service, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  const records = (
    service as unknown as { records: Record<string, AgentRecord> }
  ).records;
  const record = records[bot];
  if (!record) throw new Error("fixture");
  records[bot] = {
    ...record,
    attentionHistory: { "watch/channel": { lastWokeAt: 1, output: "before" } },
  };
  const blank = deploy("blank", { content: "" });
  emit({ events: [blank], channelId: channel });
  await vi.waitFor(() =>
    expect(service.find(bot)?.attentionHistory?.["watch/channel"]).toEqual({
      lastWokeAt: expect.any(Number),
      events: [
        {
          id: blank.id,
          at: blank.created_at,
          author: blank.pubkey,
          channel,
          text: "",
        },
      ],
    }),
  );
});

it("gives each member its teams' roster and instructions, and drops a deleted agent from its teams", async () => {
  const { service, run, emit, storage } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.create({ type: "example/echo", name: "Sib" });
  await expect(
    service.saveTeam({ name: "Crew", instructions: "", members: [other] }),
  ).rejects.toThrow("not an agent");
  const team = await service.saveTeam({
    name: " Crew ",
    instructions: "Echo leads.",
    members: [bot, sibling, bot],
  });
  expect(team).toMatchObject({ name: "Crew", members: [bot, sibling] });
  await service.saveTeam({
    name: "Solo",
    instructions: "",
    members: [sibling],
  });
  expect(service.snapshot().teams.map((saved) => saved.name)).toEqual([
    "Crew",
    "Solo",
  ]);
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
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const prompt = run.mock.calls[0]?.[0].team ?? "";
  expect(prompt).toContain('"Crew"');
  expect(prompt).toContain(`- Echo (${npubEncode(bot)}), you`);
  expect(prompt).toContain(`- Sib (${npubEncode(sibling)})\n`);
  expect(prompt).toContain("Echo leads.");
  expect(prompt).not.toContain("Solo");

  await service.remove(sibling);
  await vi.waitFor(() =>
    expect(service.snapshot().teams.map((saved) => saved.members)).toEqual([
      [bot],
      [],
    ]),
  );
  expect(storage.get("buzz.agents.teams.v1")).not.toContain(sibling);
  await service.removeTeam(team.id);
  expect(service.snapshot().teams.map((saved) => saved.name)).toEqual(["Solo"]);
});

it("leaves the team section out for an agent on no team", () => {
  const agents = [{ pubkey: bot, name: "Echo" }];
  expect(teamPrompt([], agents, bot)).toBe("");
  expect(
    teamPrompt(
      [{ id: "t", name: "Crew", instructions: " ", members: [sibling] }],
      agents,
      bot,
    ),
  ).toBe("");
});

it("keeps handed-off activity local, and pulses typing in the thread until the turn ends", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { service, run, emit, native, activity } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  let finish = () => {};
  const turn = new Promise<void>((resolve) => {
    finish = resolve;
  });
  run.mockImplementationOnce(async ({ workingUntil }) => workingUntil(turn));
  const mention = event("m", {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  emit({ events: [mention], channelId: channel });
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await settle();
    expect(activity.reader.work()[0]?.state).toBe("working");
    expect(activity.reader.work()[0]).toMatchObject({
      messageId: mention.id,
      // In the thread its turn and typing are in, before any reply.
      thread: true,
      threadRootId: mention.id,
    });
    expect(activity.reader.work()[0]).not.toHaveProperty("syntheticMessage");
    expect(activity.reader.work()[0]).not.toHaveProperty("requestText");
    expect(native.publish).toHaveBeenCalledWith(member(bot), {
      kind: 20002,
      content: "",
      tags: [
        ["h", channel],
        ["e", mention.id, "", "reply"],
      ],
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await published(native, 20002)).toHaveLength(2);
    expect(await published(native, 7)).toEqual([]);
    finish();
    await vi.waitFor(() =>
      expect(activity.reader.work()[0]?.state).toBe("done"),
    );
    // Pulses stop with the turn.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await published(native, 20002)).toHaveLength(2);
    expect(await published(native, 7)).toEqual([]);
    expect(await published(native, 5)).toEqual([]);
  } finally {
    finish();
  }
});

it("keeps the Mac awake while a turn works and for the chosen time after it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ mode: "auto", after: 30 }),
  });
  let finish = () => {};
  try {
    const { service, run, emit, native } = await setup();
    const held = () => native.keepAwake.mock.calls.at(-1)?.[0];
    // Starting the app starts the wait as a finished turn does.
    expect(held()).toBe(true);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(held()).toBe(false);
    await service.create({ type: "example/echo", name: "Echo" });
    const turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    run.mockImplementationOnce(async ({ workingUntil }) => workingUntil(turn));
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
    await vi.waitFor(() => expect(held()).toBe(true));
    // A turn working longer than the wait still holds.
    await vi.advanceTimersByTimeAsync(45 * 60_000);
    expect(held()).toBe(true);
    finish();
    await settle();
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(held()).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(held()).toBe(false);
  } finally {
    finish();
    vi.unstubAllGlobals();
  }
});

it.each([
  [{ ok: true, stopped: true }, "stopped"],
  [{ ok: false, error: "Broke", stopped: true }, "error"],
])(
  "records the outcome a handed-off turn reports: %o",
  async (outcome, state) => {
    const { service, run, emit, activity } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    run.mockImplementationOnce(async ({ workingUntil }) =>
      workingUntil(Promise.resolve(outcome)),
    );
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
      expect(activity.reader.work()[0]?.state).toBe(state),
    );
  },
);
