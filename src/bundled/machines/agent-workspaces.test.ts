// @vitest-environment jsdom
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  REMOTE_MACHINES_KEY,
  resetRemoteMachinesCache,
} from "../../features/agents/remote-machines";
import type {
  KitRecord,
  PrivateRecord,
} from "../../features/channel-templates/model";
import type { RelayEvent } from "../../features/relay/events";
import { matchesEvent } from "../../features/relay/projection";
import type { RelayData } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import {
  workspaceSectionOrder,
  type SidebarSectionDraft,
} from "../../features/relay/sidebar-preferences";
import {
  keypair,
  metadata,
  roster,
  signed,
  type Key,
} from "../../features/relay/testing";
import { answerAsk, startAgentWorkspaces } from "./agent-workspaces";

const COMMUNITY = "https://relay.example.test";
const owner = keypair();
const agent = keypair();
const friend = keypair();
const relay = keypair();

const disposals: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (
        _name: string,
        _options: unknown,
        run: (lock: object) => unknown,
      ) => run({}),
    },
  });
});
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  Reflect.deleteProperty(navigator, "locks");
});

/** The owner's session, over saved Workspaces and conversations it can change. */
function community({
  sections = [] as SidebarSectionDraft[],
  events = [] as RelayEvent[],
} = {}) {
  const assignments: Record<string, string> = {};
  const templates: KitRecord[] = [];
  const order: string[] = [];
  const groups = () => ({
    sections: sections.map((section, order) => ({ ...section, order })),
    assignments: { ...assignments },
    sectionOrder: [...order],
  });
  const { session, dispose } = createRelaySession(
    {
      viewer: owner.pubkey,
      relayAuthor: relay.pubkey,
      scope: COMMUNITY,
      media: () => undefined,
      query: async (filters) =>
        events.filter((event) =>
          filters.some((filter) => matchesEvent(event, filter)),
        ),
      decodeSidebarPreferences: async () => ({
        ...groups(),
        starred: [],
        muted: [],
      }),
      writeSidebarAssignment: async ({
        channelId,
        sectionId,
        createSection,
      }) => {
        if (createSection) sections.push(createSection);
        if (channelId && sectionId) assignments[channelId] = sectionId;
        return groups();
      },
      writeSidebarStar: async () => [],
      renameSidebarSection: async ({ sectionId, name }) => {
        const at = sections.findIndex(({ id }) => id === sectionId);
        sections[at] = { ...sections[at], id: sectionId, name: name ?? "" };
        return groups();
      },
      // Removal first resets the section's sort.
      writeSidebarSort: async () => ({}),
      removeSidebarSection: async (sectionId) => {
        sections.splice(
          sections.findIndex(({ id }) => id === sectionId),
          1,
        );
        for (const [channel, section] of Object.entries(assignments))
          if (section === sectionId) delete assignments[channel];
        return groups();
      },
      writeSidebarSectionOrder: async (keys) => {
        order.splice(0, order.length, ...keys);
        return groups();
      },
      channelKit: {
        prepare: async (record) => JSON.stringify(record),
        decode: async (rows) =>
          rows.map(({ id, content }) => ({
            eventId: id,
            record: JSON.parse(content) as PrivateRecord,
          })),
      },
      writer: {
        kinds: [30078],
        sign: async (template) => signed(owner, template),
        publish: async (event) => {
          events.push(event);
          templates.push(JSON.parse(event.content) as KitRecord);
        },
      },
    },
    { outboxStorage: { load: async () => [], save: async () => {} } },
  );
  disposals.push(dispose);
  return { session, sections, assignments, templates, order };
}

/** A request as `by`'s machine signs it, with `attestedBy`'s attestation. */
function ask(
  body: object,
  {
    by = agent,
    attestedBy = owner,
    relay: place = "wss://relay.example.test",
    purpose = "buzz-host:workspaces",
  }: { by?: Key; attestedBy?: Key; relay?: string; purpose?: string } = {},
) {
  const digest = sha256(utf8ToBytes(`nostr:agent-auth:${by.pubkey}:`));
  const seal = bytesToHex(schnorr.sign(digest, attestedBy.secret));
  const event = signed(by, {
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    content: JSON.stringify(body),
    tags: [
      ["u", purpose],
      ["relay", place],
      ["auth", attestedBy.pubkey, "", seal],
    ],
  });
  // As it arrives from the machine: no proof but its signature.
  return JSON.parse(JSON.stringify(event)) as RelayEvent;
}

it("acts only for the user's own agents", async () => {
  const { session, sections } = community();
  const create = { op: "create", name: "Work" };
  const good = ask(create);
  for (const request of [
    // A friend's agent, however it arrives.
    ask(create, { attestedBy: friend }),
    // A friend claiming the owner's attestation of another agent.
    { ...ask(create, { by: friend }), tags: good.tags },
    // Someone else's event carrying the owner's agent as its author.
    { ...good, content: JSON.stringify({ op: "create", name: "Other" }) },
    ask(create, { relay: "wss://elsewhere.example.test" }),
    ask(create, { purpose: "https://example.test/upload" }),
    undefined,
  ])
    expect(await answerAsk(request, session, COMMUNITY)).toEqual({
      error: expect.any(String),
    });
  expect(sections).toEqual([]);
  expect(await answerAsk(good, session, COMMUNITY)).toMatchObject({
    status: "created",
    workspace: { name: "Work" },
  });
});

it("creates a Workspace with its setup once, and leaves one already there alone", async () => {
  const { session, sections, templates } = community({
    sections: [{ id: "mine", name: "Taxes" }],
  });
  const request = ask({
    op: "create",
    name: "Work",
    icon: "🛠️",
    folders: ["/home/me/project"],
    instructions: "Run the tests.",
  });
  const answers = [
    await answerAsk(request, session, COMMUNITY),
    // The machine asks again: the first answer was lost, or went elsewhere.
    await answerAsk(request, session, COMMUNITY),
  ];
  expect(answers[0]).toEqual({
    status: "created",
    workspace: { id: expect.any(String), name: "Work" },
  });
  expect(answers[1]).toEqual(answers[0]);
  expect(sections.map(({ name, icon }) => ({ name, icon }))).toEqual([
    { name: "Taxes", icon: undefined },
    { name: "Work", icon: "🛠️" },
  ]);
  expect(templates).toHaveLength(1);
  const canvas = JSON.stringify(templates[0]);
  expect(canvas).toContain("/home/me/project");
  expect(canvas).toContain("Run the tests.");

  expect(
    await answerAsk(
      ask({ op: "create", name: "taxes", instructions: "Mine now." }),
      session,
      COMMUNITY,
    ),
  ).toEqual({ status: "exists", workspace: { id: "mine", name: "Taxes" } });
  expect(templates).toHaveLength(1);
});

it("files only a conversation the owner can see, and leaves one they filed", async () => {
  const { session, assignments } = community({
    sections: [
      { id: "work", name: "Work" },
      { id: "home", name: "Home" },
    ],
    events: [
      metadata(relay, "chat", "Chat", undefined, [["private"]]),
      roster(relay, "chat", [owner.pubkey, agent.pubkey]),
      metadata(relay, "theirs", "Theirs", undefined, [["private"]]),
      roster(relay, "theirs", [friend.pubkey, agent.pubkey]),
    ],
  });
  const file = (channel: string, workspace: string, rest: object = {}) =>
    answerAsk(
      ask({ op: "file", channel, workspace, ...rest }),
      session,
      COMMUNITY,
    );

  expect(await file("theirs", "work")).toEqual({ error: expect.any(String) });
  expect(await file("chat", "Nowhere")).toEqual({ error: expect.any(String) });
  expect(assignments).toEqual({});

  expect(await file("chat", "WORK", { keep: true })).toMatchObject({
    status: "filed",
  });
  expect(assignments).toEqual({ chat: "work" });
  // A new chat's filing arriving late doesn't undo where the owner put it,
  // or say where that is.
  expect(await file("chat", "home", { keep: true })).toEqual({
    status: "kept",
  });
  expect(assignments).toEqual({ chat: "work" });
  expect(await file("chat", "home")).toMatchObject({ status: "filed" });
  expect(assignments).toEqual({ chat: "home" });
});

it("names the Workspaces only where no one else can read", async () => {
  const { session } = community({
    sections: [{ id: "work", name: "Secret plan" }],
    events: [
      metadata(relay, "chat", "Chat", undefined, [["private"]]),
      roster(relay, "chat", [owner.pubkey, agent.pubkey]),
      metadata(relay, "shared", "Shared", undefined, [["private"]]),
      roster(relay, "shared", [owner.pubkey, agent.pubkey, friend.pubkey]),
      metadata(relay, "open", "Open", undefined, [["public"]]),
      roster(relay, "open", [owner.pubkey, agent.pubkey]),
    ],
  });
  const list = (channel: string) =>
    answerAsk(ask({ op: "list", channel }), session, COMMUNITY);
  expect(await list("chat")).toEqual({
    status: "listed",
    workspaces: [{ id: "work", name: "Secret plan" }],
  });
  for (const channel of ["shared", "open", "missing"])
    expect(await list(channel)).toEqual({ error: expect.any(String) });
});

it("takes requests from the user's own machines, never one shared with them", async () => {
  const { session, sections } = community();
  const machine = (id: string, role: "admin" | "guest", token = "") => ({
    id,
    name: id,
    url: `wss://${id}.example.test`,
    token,
    routes: [],
    source: "manual" as const,
    role,
  });
  localStorage.setItem(
    REMOTE_MACHINES_KEY,
    JSON.stringify([
      machine("own", "admin"),
      machine("shared", "guest"),
      machine("invited", "admin", "bhg_example"),
    ]),
  );
  resetRemoteMachinesCache();
  disposals.push(resetRemoteMachinesCache);
  const requests = [
    { id: "1", lease: "l", event: ask({ op: "create", name: "Work" }) },
  ];
  const call = vi.fn(
    async (
      method: string,
      _params: unknown,
      { signal }: { machineId: string; signal: AbortSignal },
    ) => {
      if (method !== "workspaces.next") return {};
      const request = requests.shift();
      if (!request)
        await new Promise((done) => signal.addEventListener("abort", done));
      return { request };
    },
  );
  const stop = startAgentWorkspaces({
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: owner.pubkey,
        origin: COMMUNITY,
        session,
      }),
    } as unknown as RelayData,
    client: { call } as never,
  });
  disposals.push(stop);
  await vi.waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "workspaces.answer",
      {
        owner: owner.pubkey,
        id: "1",
        lease: "l",
        result: expect.objectContaining({ status: "created" }),
      },
      expect.objectContaining({ machineId: "own" }),
    ),
  );
  expect(sections).toHaveLength(1);
  expect(new Set(call.mock.calls.map(([, , to]) => to.machineId))).toEqual(
    new Set(["own"]),
  );
});

/** Creates `name` as `by`, returning its ID and the request that proves it. */
async function created(
  session: ReturnType<typeof community>["session"],
  name: string,
  by = agent,
) {
  const proof = ask({ op: "create", name }, { by });
  const answer = await answerAsk(proof, session, COMMUNITY);
  if (!("workspace" in answer)) throw new Error("not created");
  return { id: answer.workspace.id, proof };
}

it("renames and removes only a Workspace the agent created, keeping its chats", async () => {
  const { session, sections, assignments } = community({
    sections: [{ id: "mine", name: "Taxes" }],
    events: [
      metadata(relay, "chat", "Chat", undefined, [["private"]]),
      roster(relay, "chat", [owner.pubkey, agent.pubkey]),
    ],
  });
  const other = keypair();
  const work = await created(session, "Work");
  const theirs = await created(session, "Theirs", other);
  const call = (body: object) => answerAsk(ask(body), session, COMMUNITY);

  for (const [workspace, proof] of [
    // The owner's own, with a proof for another.
    ["mine", work.proof],
    // Another agent's, with its creating request.
    [theirs.id, theirs.proof],
    [work.id, undefined],
  ] as const) {
    expect(await call({ op: "rename", workspace, name: "X", proof })).toEqual({
      error: expect.any(String),
    });
    expect(await call({ op: "remove", workspace, proof })).toEqual({
      error: expect.any(String),
    });
  }
  expect(sections.map(({ name }) => name)).toEqual(["Taxes", "Work", "Theirs"]);

  expect(
    await call({
      op: "rename",
      workspace: work.id,
      name: "Jobs",
      proof: work.proof,
    }),
  ).toEqual({ status: "renamed", workspace: { id: work.id, name: "Jobs" } });
  expect(sections.map(({ name }) => name)).toEqual(["Taxes", "Jobs", "Theirs"]);

  await call({ op: "file", channel: "chat", workspace: work.id });
  expect(assignments).toEqual({ chat: work.id });
  const remove = { op: "remove", workspace: work.id, proof: work.proof };
  expect(await call(remove)).toEqual({ status: "removed" });
  // Asked again, after a lost answer.
  expect(await call(remove)).toEqual({ status: "removed" });
  expect(sections.map(({ name }) => name)).toEqual(["Taxes", "Theirs"]);
  expect(assignments).toEqual({});
});

it("orders the agent's Workspaces among the others, leaving the sidebar's own sections", async () => {
  const { session, order } = community({
    sections: [{ id: "mine", name: "Taxes" }],
  });
  const a = await created(session, "A");
  const b = await created(session, "B");
  const call = (body: object) => answerAsk(ask(body), session, COMMUNITY);
  await session.sidebarPreferences.refresh();
  const before = workspaceSectionOrder(
    session.sidebarPreferences.snapshot().data,
  );
  const workspaces = () => order.filter((key) => key.startsWith("group:"));

  expect(
    await call({ op: "order", workspaces: ["mine"], proofs: [a.proof] }),
  ).toEqual({ error: expect.any(String) });
  expect(order).toEqual([]);

  // No names in the answer: the agent may ask where others can read.
  expect(
    await call({
      op: "order",
      workspaces: [b.id, a.id],
      proofs: [a.proof, b.proof],
    }),
  ).toEqual({ status: "ordered" });
  expect(workspaces()).toEqual([
    `group:${b.id}`,
    `group:${a.id}`,
    "group:mine",
  ]);
  const groupsAt = (keys: readonly string[]) =>
    keys.flatMap((key, index) => (key.startsWith("group:") ? [index] : []));
  expect(groupsAt(order)).toEqual(groupsAt(before));
  expect(order.filter((key) => !key.startsWith("group:"))).toEqual(
    before.filter((key) => !key.startsWith("group:")),
  );

  await call({
    op: "order",
    workspaces: [b.id],
    proofs: [b.proof],
    at: "bottom",
  });
  expect(workspaces()).toEqual([
    `group:${a.id}`,
    "group:mine",
    `group:${b.id}`,
  ]);
});
