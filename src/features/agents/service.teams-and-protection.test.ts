import * as destinations from "../communities/destination";
import { appClient } from "../../buzz-mcp/app-client";
import { callSessionTool } from "../../buzz-mcp/session-tools";
import { npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigStore, Subject } from "./agent-config";
import { channelTemplates } from "../channel-templates/local";
import type { RelayEvent } from "../relay/events";
import type { AgentIdentity } from "./native";
import type { AgentHandle } from "./service";
import { loadAgentStorage } from "./state";
import { memoryStorage } from "./test-fakes";
import { SyncedTeams } from "./team-config";
import { TEAM_MOVES_KEY, TeamMoves } from "./team-migration";
import { NoTeamChannel, type TeamSent } from "./team-ops";
import { importedTeamId } from "./config-channels";
import { writeTeams } from "./store";
import { createPluginRequests } from "../../plugins/requests";
import {
  createDeviceSettings,
  type SettingValue,
} from "../../shared/device-settings";
import { bot, channel, event, other, sibling, viewer } from "./service-testing";
import { echo, setup } from "./service-setup";
import {
  deploy,
  runnerGate,
  settle,
  alder,
  birch,
  nightShift,
  savedShift,
  listsTeam,
  importTeam,
  member,
  here,
  record,
  hostedKey,
  cloud,
  handleOf,
  sourceCommand,
  RETIRED_OWNER_TOOLS,
} from "./service.test-helpers";
import { coordinators } from "./service.test-mocks";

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

describe("synced teams", () => {
  const home = "https://relay.example.test";
  /** Each community's config channels; `saveTeam` answers as `answer`. */
  function teamChannels(
    answer: (edit: {
      saving?: (sent: TeamSent) => Promise<void>;
    }) => Promise<unknown> = async () => {},
  ) {
    const saveTeam = vi.fn(
      (edit: { saving?: (sent: TeamSent) => Promise<void> }) => answer(edit),
    );
    const removeTeam = vi.fn(async (_id: string) => {});
    const made = new Set<string>();
    const stores = new Map<string, AgentConfigStore>();
    coordinators.make = (community, store) => {
      made.add(community);
      stores.set(community, store);
      return {
        attach: vi.fn(async () => {}),
        binding: () => undefined,
        remove: vi.fn(async () => {}),
        history: () => [],
        dispose: vi.fn(),
        removeTeam,
        saveTeam: (edit: { saving?: (sent: TeamSent) => Promise<void> }) =>
          saveTeam(edit).then(
            (result) =>
              result ?? { ok: true, added: [], removed: [], skipped: [] },
          ),
      };
    };
    return { saveTeam, removeTeam, made, stores };
  }
  async function ready(
    identities: AgentIdentity[],
    storage?: ReturnType<typeof memoryStorage>,
    listed: RelayEvent[] = [],
  ) {
    const channels = teamChannels();
    const f = await setup({ identities, storage, listed });
    await vi.waitFor(() => expect(channels.made.has(home)).toBe(true));
    return { ...f, ...channels };
  }
  afterEach(() => {
    coordinators.make = undefined;
  });
  const draft = "6f1c2b9e-3d4a-4f5b-8c7d-1e2f3a4b5c6d";
  const crew = (members: string[]) => ({
    draft,
    name: "Crew",
    instructions: "Ship it",
    members,
  });

  const CH = "9b353519-f4fe-4757-aef4-bec6cc0ae54c";
  /** A synced team `owner` has in home, with `members`, as discovery saved
   * it; `confirm` gives it its confirmed copy. */
  function stored(owner: string, members: string[]) {
    const storage = memoryStorage();
    new SyncedTeams(storage).set(owner, home, [
      { id: draft, channel: CH, archived: false, members },
    ]);
    const confirm = (store: AgentConfigStore | undefined) => {
      const subject: Subject = {
        owner,
        community: home,
        subject: draft,
        channel: CH,
        type: "buzz.team",
      };
      store?.applyRead(subject, store.capture(subject), {
        kind: "head",
        event: finalizeEvent(
          {
            kind: 45010,
            created_at: 1,
            content: JSON.stringify({
              version: 1,
              name: "Crew",
              instructions: "Ship it",
            }),
            tags: [["op", "create"]],
          },
          generateSecretKey(),
        ) as RelayEvent,
      });
    };
    return { storage, confirm };
  }

  it("edits a team whose members run on another device, naming them by npub", async () => {
    const away = "9".repeat(64);
    const team = stored(viewer, [away]);
    const f = await ready([here(alder)], team.storage);
    team.confirm(f.stores.get(home));
    const opened = f.service.snapshot().teams.find((t) => t.id === draft);
    expect(opened?.members).toEqual([away]);
    f.saveTeam.mockResolvedValueOnce({
      ok: false,
      added: [alder],
      removed: [],
      skipped: [],
      failed: away,
      error: "Its owner couldn't be checked",
    });
    const error = await f.service
      .saveTeam({
        id: draft,
        name: "Renamed",
        instructions: "Ship it",
        members: [alder],
        ...(opened && { opened }),
      })
      .catch((error: Error) => error.message);
    expect(f.saveTeam.mock.calls[0]?.[0]).toMatchObject({
      base: { members: [away] },
    });
    expect(error).toMatch(
      /Added Alder\. Stopped at npub…\w+\. Reopen the team to continue\./,
    );
    expect(error).not.toContain(away);
  });

  it("puts set-up hosted agents on a team and names them in its roster", async () => {
    const unfinished = "d".repeat(64);
    const team = stored(viewer, [bot, hostedKey, unfinished]);
    const f = await ready([], team.storage);
    const { type, remote } = cloud();
    f.plugin.agents.register(type);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await f.service.create({ type: "example/cloud", name: "Sky" });
    remote.provision.mockResolvedValueOnce({ pubkey: unfinished });
    remote.activate.mockRejectedValueOnce(new Error("provider down"));
    await expect(
      f.service.create({ type: "example/cloud", name: "Bo" }),
    ).rejects.toThrow("provider down");
    expect(f.service.teamHere({ draft })).toBe(true);
    await f.service.saveTeam(crew([bot, hostedKey]));
    expect(f.saveTeam).toHaveBeenCalledWith(
      expect.objectContaining({ members: [bot, hostedKey] }),
    );
    await expect(f.service.saveTeam(crew([unfinished]))).rejects.toThrow(
      /^Add .+ to relay\.example\.test first$/,
    );
    team.confirm(f.stores.get(home));
    await vi.waitFor(() =>
      expect(f.service.snapshot().teams.map((t) => t.name)).toEqual(["Crew"]),
    );
    await handleOf(f.run, f.emit);
    const roster = f.run.mock.calls.at(-1)?.[0].team;
    expect(roster).toContain(`- Sky (${npubEncode(hostedKey)})\n`);
    expect(roster).not.toContain(npubEncode(unfinished));
  });

  it("refuses a new member on another device, and leaves it out of rosters", async () => {
    const team = stored(viewer, [bot, hostedKey, sibling]);
    const f = await ready([], team.storage, [record(sibling)]);
    f.plugin.agents.register(cloud().type);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await f.service.create({ type: "example/cloud", name: "Sky" });
    await vi.waitFor(() =>
      expect(f.service.find(sibling)?.place).toBe("elsewhere"),
    );
    await expect(f.service.saveTeam(crew([bot, sibling]))).rejects.toThrow(
      /^Add npub…\w+ to relay\.example\.test first$/,
    );
    expect(f.saveTeam).not.toHaveBeenCalled();
    team.confirm(f.stores.get(home));
    await vi.waitFor(() =>
      expect(f.service.snapshot().teams.map((t) => t.name)).toEqual(["Crew"]),
    );
    await handleOf(f.run, f.emit);
    const roster = f.run.mock.calls.at(-1)?.[0].team;
    expect(roster).toContain(`- Sky (${npubEncode(hostedKey)})\n`);
    expect(roster).not.toContain(npubEncode(sibling));
  });

  it("names a hosted teammate by npub while the community's agent list is unread", async () => {
    const team = stored(viewer, [bot, hostedKey]);
    const sky = record(hostedKey, {
      content: JSON.stringify({ name: "Sky" }),
      tags: [
        ["d", hostedKey],
        ["runtime", "example/cloud"],
      ],
    });
    const f = await ready([], team.storage, [sky]);
    f.plugin.agents.register(cloud().type);
    await f.service.create({ type: "example/echo", name: "Echo" });
    team.confirm(f.stores.get(home));
    await vi.waitFor(() =>
      expect(f.service.find(hostedKey)?.place).toBe("hosted"),
    );
    const roster = async (id: string) => {
      const runs = f.run.mock.calls.length;
      f.emit({
        events: [
          event(id, {
            pubkey: viewer,
            tags: [
              ["h", channel],
              ["p", bot],
            ],
          }),
        ],
      });
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(runs + 1));
      return f.run.mock.calls.at(-1)?.[0].team;
    };
    const echo = `- Echo (${npubEncode(bot)}), you\n`;
    expect(await roster("listed")).toContain(
      `${echo}- Sky (${npubEncode(hostedKey)})\n`,
    );
    // As after a restart, its agent list is read again, and the read is held.
    const read = vi.mocked(f.session.read);
    const answer = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let fail = () => {};
    const listing = new Promise<never>((_, reject) => {
      fail = () => reject(new Error("offline"));
    });
    let held = 0;
    read.mockImplementation((filters, settings) => {
      if (filters[0]?.kinds?.includes(30177)) {
        held++;
        return listing;
      }
      return answer(filters, settings);
    });
    f.connect(false);
    f.connect(true);
    await vi.waitFor(() => expect(held).toBe(1));
    expect(f.service.find(hostedKey)).toBeUndefined();
    const unread = `${echo}- ${npubEncode(hostedKey)}\n`;
    expect(await roster("held")).toContain(unread);
    fail();
    await settle();
    expect(await roster("failed")).toContain(unread);
  });

  it("refuses a hosted member until the community's agent list is read again", async () => {
    const sky = record(hostedKey, {
      content: JSON.stringify({ name: "Sky" }),
      tags: [
        ["d", hostedKey],
        ["runtime", "example/cloud"],
      ],
    });
    const f = await ready([], undefined, [sky]);
    f.plugin.agents.register(cloud().type);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() =>
      expect(f.service.find(hostedKey)?.place).toBe("hosted"),
    );
    // A reconnect reads its agent list again; the read is held, then fails.
    const read = vi.mocked(f.session.read);
    const answer = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    let fail = () => {};
    const listing = new Promise<never>((_, reject) => {
      fail = () => reject(new Error("offline"));
    });
    let held = 0;
    read.mockImplementation((filters, settings) => {
      if (filters[0]?.kinds?.includes(30177)) {
        held++;
        return listing;
      }
      return answer(filters, settings);
    });
    f.connect(false);
    f.connect(true);
    await vi.waitFor(() => expect(held).toBe(1));
    // Its config channels are up again first.
    await vi.waitFor(() => expect(f.service.snapshot().syncsTeams).toBe(true));
    const unread =
      /^Can't tell yet whether npub…\w+ is in relay\.example\.test; try again shortly$/;
    await expect(f.service.saveTeam(crew([bot, hostedKey]))).rejects.toThrow(
      unread,
    );
    fail();
    await settle();
    await expect(f.service.saveTeam(crew([bot, hostedKey]))).rejects.toThrow(
      unread,
    );
    expect(f.saveTeam).not.toHaveBeenCalled();
    // Once a later read succeeds, the same draft takes it.
    read.mockImplementation(answer);
    f.connect(false);
    f.connect(true);
    await vi.waitFor(() => {
      expect(f.service.find(hostedKey)?.place).toBe("hosted");
      expect(f.service.snapshot().syncsTeams).toBe(true);
    });
    await f.service.saveTeam(crew([bot, hostedKey]));
    expect(f.saveTeam).toHaveBeenCalledWith(
      expect.objectContaining({ members: [bot, hostedKey] }),
    );
  });

  it("keeps a new team, hosted agents and all, off a relay without config channels", async () => {
    const make = vi.fn((_community: string) => null);
    coordinators.make = make;
    const f = await setup();
    f.plugin.agents.register(cloud().type);
    await f.service.create({ type: "example/echo", name: "Echo" });
    await f.service.create({ type: "example/cloud", name: "Sky" });
    await vi.waitFor(() =>
      expect(make).toHaveBeenCalledWith(
        home,
        expect.anything(),
        expect.any(Function),
      ),
    );
    await settle();
    expect(f.service.teamHere({ draft })).toBe(false);
    await expect(f.service.saveTeam(crew([bot, hostedKey]))).rejects.toThrow(
      "A member is not an agent on this device",
    );
  });

  it("puts a synced team in the selected community only while it is home", async () => {
    const team = stored(viewer, [alder]);
    const local = { id: "local", name: "Local", instructions: "", members: [] };
    writeTeams(team.storage, [local]);
    const f = await ready([here(alder)], team.storage);
    team.confirm(f.stores.get(home));
    expect(f.service.snapshot().teams.map((t) => t.id)).toEqual([
      "local",
      draft,
    ]);
    expect(f.service.teamHere({ id: draft })).toBe(true);
    expect(f.service.teamHere({ id: "local" })).toBe(false);
    f.select(f.second.origin);
    expect(f.service.teamHere({ id: draft })).toBe(false);
  });

  it("shows only the signed-in account's synced teams", async () => {
    const team = stored(other, []);
    const f = await ready([here(alder)], team.storage);
    team.confirm(f.stores.get(home));
    expect(f.service.snapshot().teams).toEqual([]);
    await expect(f.service.removeTeam(draft)).resolves.toBeUndefined();
    expect(f.saveTeam).not.toHaveBeenCalled();
  });

  it("refuses New team until a failed support check succeeds again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const channels = teamChannels();
    const make = coordinators.make;
    coordinators.make = () => Promise.reject(new Error("discovery failed"));
    const f = await setup({ identities: [here(alder)] });
    await settle();
    await expect(f.service.saveTeam(crew([alder]))).rejects.toThrow(
      "Can't tell yet whether relay.example.test syncs teams",
    );
    expect(f.storage.get("buzz.agents.teams.v1")).toBeFalsy();
    coordinators.make = make;
    await vi.advanceTimersByTimeAsync(40_000);
    await vi.waitFor(() => expect(channels.made.has(home)).toBe(true));
    await f.service.saveTeam(crew([alder]));
    expect(channels.saveTeam).toHaveBeenCalledOnce();
  });

  it("tells subscribers when a new team made here starts to sync", async () => {
    const channels = teamChannels();
    const make = coordinators.make;
    let discover = () => {};
    coordinators.make = (community, store) =>
      new Promise((resolve) => {
        discover = () => resolve(make?.(community, store));
      });
    const f = await setup();
    f.plugin.agents.register(cloud().type);
    // Its hosted agent is listed while the support check is still running.
    await f.service.create({ type: "example/cloud", name: "Sky" });
    expect(f.service.find(hostedKey)?.place).toBe("hosted");
    await settle();
    expect(f.service.snapshot().syncsTeams).toBeFalsy();
    expect(f.service.teamHere({ draft })).toBe(false);
    const changed = vi.fn();
    f.service.subscribe(changed);
    discover();
    await vi.waitFor(() => expect(channels.made.has(home)).toBe(true));
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(f.service.snapshot().syncsTeams).toBe(true);
    expect(f.service.teamHere({ draft })).toBe(true);
  });

  it("refuses Import until a failed support check succeeds again", async () => {
    coordinators.make = () => Promise.reject(new Error("discovery failed"));
    const f = await setup({ identities: [here(alder)] });
    await settle();
    listsTeam(f.native, nightShift([alder]));
    await expect(importTeam(f.service)).rejects.toThrow(
      "Can't tell yet whether relay.example.test syncs teams",
    );
    expect(f.storage.get("buzz.agents.teams.v1")).toBeFalsy();
  });

  it("notifies subscribers when a synced team arrives from elsewhere", async () => {
    const team = stored(viewer, [alder]);
    const f = await ready([here(alder)], team.storage);
    const changed = vi.fn();
    f.service.subscribe(changed);
    team.confirm(f.stores.get(home));
    expect(f.service.snapshot().teams.map((t) => t.id)).toEqual([draft]);
    expect(changed).toHaveBeenCalled();
  });

  it("creates a new team in its home community with the agents there", async () => {
    const f = await ready([here(alder)]);
    await f.service.saveTeam(crew([alder]));
    expect(f.saveTeam).toHaveBeenCalledWith({
      id: draft,
      name: "Crew",
      instructions: "Ship it",
      members: [alder],
    });
    // Not written as a local team.
    expect(f.storage.get("buzz.agents.teams.v1")).toBeFalsy();
  });

  it("refuses a member with no membership in the team's home community", async () => {
    const f = await ready([
      here(alder),
      here(birch, "wss://other.example.test"),
    ]);
    await expect(f.service.saveTeam(crew([alder, birch]))).rejects.toThrow(
      "Add Birch to relay.example.test first",
    );
    expect(f.saveTeam).not.toHaveBeenCalled();
  });

  it("retries a stopped Create as the same team in the same home", async () => {
    const f = await ready([here(alder)]);
    f.saveTeam.mockResolvedValueOnce({
      ok: false,
      added: [],
      removed: [],
      skipped: [],
      error: "No answer",
      uncertain: true,
    });
    await expect(f.service.saveTeam(crew([alder]))).rejects.toThrow(
      "may still take effect",
    );
    // Even with another community selected, the retry stays home.
    f.select(f.second.origin);
    await f.service.saveTeam(crew([alder]));
    expect(f.saveTeam).toHaveBeenCalledTimes(2);
    for (const [edit] of f.saveTeam.mock.calls)
      expect(edit).toMatchObject({ id: draft });
    expect(f.saveTeam.mock.calls[1]?.[0]).not.toHaveProperty("base");
  });

  it("imports an old Buzz team synced, reporting members it couldn't add", async () => {
    const f = await ready([
      here(alder),
      here(birch, "wss://other.example.test"),
    ]);
    listsTeam(f.native, nightShift([alder, birch]));
    const result = await importTeam(f.service);
    expect(f.saveTeam).toHaveBeenCalledOnce();
    expect(f.saveTeam.mock.calls[0]?.[0]).toMatchObject({
      name: "Night Shift",
      instructions: "Ship small.",
      members: [alder],
      adopt: true,
    });
    expect(result.notes).toContain("Add Birch to relay.example.test first.");
    expect(result.teamError).toBeUndefined();
    expect(f.storage.get("buzz.agents.teams.v1")).toBeFalsy();
  });

  describe("moving local teams", () => {
    const mine = {
      id: "local-1",
      name: "Mine",
      instructions: "Go.",
      members: [] as string[],
    };
    // What a move's first save sent.
    const sent = { name: "Mine", instructions: "Go.", members: [alder] };
    const teamsKey = "buzz.agents.teams.v1";
    let templates: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      templates = vi
        .spyOn(channelTemplates, "replaceTeam")
        .mockImplementation(() => {});
    });
    afterEach(() => templates.mockRestore());
    const movedId = (localId = "local-1") =>
      importedTeamId({
        owner: viewer,
        community: home,
        source: "local-team",
        sourceId: localId,
      });
    /** Local `teams` and, for each id given, the relay copy an earlier move
     * left, which `confirm` gives its head with `body`. */
    async function local(teams: (typeof mine)[], copies: string[] = []) {
      const storage = memoryStorage();
      await writeTeams(storage, teams);
      const ids = await Promise.all(copies.map((id) => movedId(id)));
      new SyncedTeams(storage).set(
        viewer,
        home,
        ids.map((id, n) => ({
          id,
          channel: `${CH.slice(0, -1)}${n}`,
          archived: false,
          members: [alder],
        })),
      );
      const confirm = (
        store: AgentConfigStore | undefined,
        body = { name: "Mine", instructions: "Go." },
      ) =>
        ids.forEach((id, n) => {
          const subject: Subject = {
            owner: viewer,
            community: home,
            subject: id,
            channel: `${CH.slice(0, -1)}${n}`,
            type: "buzz.team",
          };
          store?.applyRead(subject, store.capture(subject), {
            kind: "head",
            event: finalizeEvent(
              {
                kind: 45010,
                created_at: 1,
                content: JSON.stringify({ version: 1, ...body }),
                tags: [["op", "create"]],
              },
              generateSecretKey(),
            ) as RelayEvent,
          });
        });
      return { storage, confirm };
    }
    const moves = (f: { storage: { get(key: string): string | null } }) =>
      JSON.parse(f.storage.get(TEAM_MOVES_KEY) ?? "{}").moves;
    const fail = {
      ok: false,
      added: [],
      removed: [],
      skipped: [],
      error: "No answer",
    };

    it("moves a team of one community's agents there, then repoints templates and drops the local copy", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const channels = teamChannels();
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      t.confirm(channels.stores.get(home));
      f.recover();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      const id = await movedId();
      expect(channels.saveTeam.mock.calls[0]?.[0]).toMatchObject({
        id,
        name: "Mine",
        instructions: "Go.",
        members: [alder],
        adopt: true,
      });
      expect(templates).toHaveBeenCalledWith("local-1", id);
      expect(moves(f)).toEqual({});
    });

    it("after a partial move fails, retries on a socket recovery with this device's later edit winning over the relay copy", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      // Its create landed before a member add failed.
      const answers: unknown[] = [{ ...fail, created: true }];
      const channels = teamChannels(async () => answers.shift());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true, created: true },
      });
      // The earlier try left the old text there; then it was edited here.
      t.confirm(channels.stores.get(home));
      await f.service.saveTeam({
        id: "local-1",
        name: "Edited",
        instructions: "Go.",
        members: [alder],
      });
      f.recover();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Edited"),
      );
      const id = await movedId();
      expect(channels.saveTeam.mock.calls.at(-1)?.[0]).toMatchObject({
        id,
        name: "Edited",
        base: { members: [alder] },
      });
    });

    it("after its first save goes unanswered, retries by resuming its own partial relay copy", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const answers = [
        async (edit: { saving?: (sent: TeamSent) => Promise<void> }) => {
          await edit.saving?.(sent);
          return { ...fail, uncertain: true };
        },
        // The retry finds that copy, with no members yet, and finishes it.
        async () => ({
          ok: true,
          added: [alder],
          removed: [],
          skipped: [],
          created: true,
        }),
      ];
      const channels = teamChannels(async (edit) => answers.shift()?.(edit));
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true, attempted: sent },
      });
      t.confirm(channels.stores.get(home));
      f.recover();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      expect(channels.saveTeam.mock.calls[1]?.[0]).toMatchObject({
        id: await movedId(),
        fresh: true,
        resume: sent,
      });
      expect(moves(f)).toEqual({});
    });

    it("retries a move its community reconnects during, once that try ends", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const first = runnerGate<unknown>();
      const answers = [
        async (edit: { saving?: (sent: TeamSent) => Promise<void> }) => {
          await edit.saving?.(sent);
          return first.promise;
        },
        async () => ({
          ok: true,
          added: [alder],
          removed: [],
          skipped: [],
          created: true,
        }),
      ];
      const channels = teamChannels(async (edit) => answers.shift()?.(edit));
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalledOnce());
      // Reconnected while the first try is still out.
      f.recover();
      t.confirm(channels.stores.get(home));
      first.resolve({ ...fail, uncertain: true });
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      expect(channels.saveTeam).toHaveBeenCalledTimes(2);
    });

    it("doesn't retry a move for another community's reconnect or another team's hold", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const first = runnerGate<unknown>();
      const channels = teamChannels(async (edit) => {
        await edit.saving?.(sent);
        return first.promise;
      });
      const f = await setup({
        identities: [here(alder), here(birch, "wss://other.example.test")],
        storage: t.storage,
      });
      await vi.waitFor(() =>
        expect(channels.made.has(f.second.origin)).toBe(true),
      );
      await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalledOnce());
      // Another community reconnecting, or another team's hold being
      // released, asks for moves; neither is this move's own reconnect.
      f.second.recover();
      f.service.holdTeam("other")();
      first.resolve({ ...fail, uncertain: true });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      // A retry would start straight away; let anything queued run.
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(channels.saveTeam).toHaveBeenCalledOnce();
    });

    it("records the attempt durably before its first relay save", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const stored: unknown[] = [];
      const held = runnerGate<unknown>();
      const channels = teamChannels(async (edit) => {
        await edit.saving?.(sent);
        stored.push(new TeamMoves(t.storage).get("local-1"));
        return held.promise;
      });
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() => expect(stored).toHaveLength(1));
      expect(stored[0]).toEqual({ community: home, attempted: sent });
      held.resolve({ ...fail, uncertain: true });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(channels.saveTeam).toHaveBeenCalledTimes(1);
    });

    it("records its own copy before resumed member changes, so a stop after them still finishes the move", async () => {
      // Birch was added here after the first try sent only Alder.
      const t = await local(
        [{ ...mine, members: [alder, birch] }],
        ["local-1"],
      );
      const stored: unknown[] = [];
      type Edit = {
        fresh?: boolean;
        saving?: (sent: TeamSent) => Promise<void>;
        owned?: () => Promise<void>;
      };
      const answers = [
        async (edit: Edit) => {
          await edit.saving?.(sent);
          return { ...fail, uncertain: true };
        },
        // The resume takes its own copy, adds Birch, then stops before
        // reporting: the relay now has a member the record doesn't.
        async (edit: Edit) => {
          await edit.owned?.();
          stored.push(new TeamMoves(t.storage).get("local-1"));
          return { ...fail, added: [alder, birch], uncertain: true };
        },
        // Its next try finishes; a fresh one would find a conflict.
        async (edit: Edit) =>
          edit.fresh
            ? { ...fail, error: "A different copy", conflict: true }
            : { ok: true, added: [], removed: [], skipped: [] },
      ];
      const channels = teamChannels(async (edit) => answers.shift()?.(edit));
      const f = await setup({
        identities: [here(alder), here(birch)],
        storage: t.storage,
      });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      t.confirm(channels.stores.get(home));
      f.recover();
      await vi.waitFor(() => expect(stored).toHaveLength(1));
      expect(stored[0]).toMatchObject({ community: home, created: true });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      f.recover();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      expect(channels.saveTeam.mock.calls[2]?.[0]).not.toHaveProperty("fresh");
      expect(f.service.teamSync("local-1")).not.toEqual({ conflict: home });
      expect(moves(f)).toEqual({});
    });

    it("keeps no attempt record after a definitely refused first save, so another copy stays a conflict", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const answers = [
        async (edit: { saving?: (sent: TeamSent) => Promise<void> }) => {
          await edit.saving?.(sent);
          return { ...fail, error: "Refused", refused: true };
        },
        // Another install's copy, with fewer members, is there now.
        async () => ({ ...fail, error: "A different copy", conflict: true }),
      ];
      const channels = teamChannels(async (edit) => answers.shift()?.(edit));
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true },
      });
      t.confirm(channels.stores.get(home));
      f.recover();
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ conflict: home }),
      );
      expect(channels.saveTeam.mock.calls[1]?.[0]).not.toHaveProperty("resume");
      expect(f.storage.get(teamsKey)).toContain("Mine");
    });

    it("saves nothing to the relay when the attempt record is refused", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const relay = vi.fn();
      teamChannels(async (edit) => {
        await edit.saving?.(sent);
        relay();
      });
      const set = t.storage.set.bind(t.storage);
      vi.spyOn(t.storage, "set").mockImplementation(async (key, value) => {
        if (String(value).includes('"attempted":'))
          throw new Error("Storage refused");
        return set(key, value);
      });
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(relay).not.toHaveBeenCalled();
      expect(
        new TeamMoves(t.storage).get("local-1")?.attempted,
      ).toBeUndefined();
    });

    it("after a crash between its first save and recording the create, resumes the move, and Delete then archives the copy", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      await new TeamMoves(t.storage).set("local-1", {
        community: home,
        attempted: sent,
      });
      // The resumed copy is this device's, though a member add fails.
      const channels = teamChannels(async () => ({ ...fail, created: true }));
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(channels.saveTeam.mock.calls[0]?.[0]).toMatchObject({
        fresh: true,
        resume: sent,
      });
      expect(moves(f)).toEqual({
        "local-1": {
          community: home,
          failed: true,
          attempted: sent,
          created: true,
        },
      });
      await f.service.removeTeam("local-1");
      expect(channels.removeTeam).toHaveBeenCalledWith(await movedId());
      expect(moves(f)).toEqual({});
    });

    it("leaves a different relay copy another app made untouched, keeping the local team as a conflict", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      // The first try fails offline before any create landed; the next finds
      // the copy another app moved first, and edited since.
      const answers: unknown[] = [
        fail,
        { ...fail, error: "A different copy", conflict: true },
      ];
      const channels = teamChannels(async () => answers.shift());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true },
      });
      t.confirm(channels.stores.get(home), {
        name: "Mine",
        instructions: "Newer.",
      });
      f.recover();
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ conflict: home }),
      );
      expect(channels.saveTeam).toHaveBeenCalledTimes(2);
      // No try reached a save, so nothing proves the copy is this device's.
      expect(channels.saveTeam.mock.calls[1]?.[0]).toMatchObject({
        adopt: true,
        fresh: true,
      });
      expect(channels.saveTeam.mock.calls[1]?.[0]).not.toHaveProperty("resume");
      expect(channels.saveTeam.mock.calls[1]?.[0]).not.toHaveProperty("base");
      expect(templates).not.toHaveBeenCalled();
      expect(f.storage.get(teamsKey)).toContain("Mine");
      expect(moves(f)).toEqual({});
      // Deleting the local copy leaves the relay's alone.
      await f.service.removeTeam("local-1");
      expect(channels.removeTeam).not.toHaveBeenCalled();
    });

    it("moves no team while it is held, and moves it once released", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const answers: unknown[] = [fail];
      const channels = teamChannels(async () => answers.shift());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      t.confirm(channels.stores.get(home));
      const release = f.service.holdTeam("local-1");
      f.recover();
      await settle();
      expect(channels.saveTeam).toHaveBeenCalledOnce();
      release();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      expect(channels.saveTeam).toHaveBeenCalledTimes(2);
    });

    it("refuses edits and Delete of a local team while it moves, and Delete after a partial move removes its copy", async () => {
      // No confirmed head of the copy is cached here.
      const t = await local([{ ...mine, members: [alder] }]);
      let release!: (value: unknown) => void;
      const answers: Promise<unknown>[] = [
        new Promise((resolve) => {
          release = resolve;
        }),
      ];
      const channels = teamChannels(() => answers.shift() ?? Promise.resolve());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      try {
        await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalled());
        await expect(
          f.service.saveTeam({
            id: "local-1",
            name: "Edited",
            instructions: "Go.",
            members: [alder],
          }),
        ).rejects.toThrow("moving");
        await expect(f.service.removeTeam("local-1")).rejects.toThrow("moving");
      } finally {
        // Its create landed before a member add failed.
        release({ ...fail, created: true });
      }
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      // An archive that can't be confirmed refuses Delete and keeps it all.
      channels.removeTeam.mockRejectedValueOnce(
        new Error("The team's deletion couldn't be confirmed"),
      );
      await expect(f.service.removeTeam("local-1")).rejects.toThrow(
        "couldn't be confirmed",
      );
      expect(f.storage.get(teamsKey)).toContain("Mine");
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true, created: true },
      });
      await f.service.removeTeam("local-1");
      expect(channels.removeTeam).toHaveBeenLastCalledWith(await movedId());
      expect(f.storage.get(teamsKey)).not.toContain("Mine");
      expect(moves(f)).toEqual({});
    });

    it("Delete with no proof of this device's create leaves the relay copy alone", async () => {
      // The first try failed offline before creating anything; another app
      // may since have moved the team, before this one finds the conflict.
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      const channels = teamChannels(async () => fail);
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(moves(f)).toEqual({
        "local-1": { community: home, failed: true },
      });
      await f.service.removeTeam("local-1");
      expect(channels.removeTeam).not.toHaveBeenCalled();
      expect(f.storage.get(teamsKey)).not.toContain("Mine");
      expect(moves(f)).toEqual({});
    });

    it("after a partial move and recovery from fallback storage, Delete still archives its own relay copy", async () => {
      const local = memoryStorage();
      const saved = new Map<string, string>();
      const native = {
        load: vi.fn(async () => Object.fromEntries(saved)),
        set: vi.fn(async (key: string, value: string | null) => {
          if (value === null) saved.delete(key);
          else saved.set(key, value);
        }),
      };
      await loadAgentStorage(local, native);
      native.load.mockRejectedValueOnce(new Error("denied"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const fallback = await loadAgentStorage(local, native);
      error.mockRestore();
      await writeTeams(fallback, [{ ...mine, members: [alder] }]);
      await new TeamMoves(fallback).set("local-1", {
        community: home,
        failed: true,
        created: true,
      });
      const storage = await loadAgentStorage(local, native);
      expect(local.length).toBe(0);
      const channels = teamChannels(async () => fail);
      const f = await setup({ identities: [here(alder)], storage });
      await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      await f.service.removeTeam("local-1");
      expect(channels.removeTeam).toHaveBeenCalledWith(await movedId());
      expect(f.storage.get(teamsKey)).not.toContain("Mine");
      expect(moves(f)).toEqual({});
    });

    it("a hold released while a move saves its journal still moves the team", async () => {
      const t = await local([{ ...mine, members: [alder] }], ["local-1"]);
      let answer!: (value: unknown) => void;
      const answers: Promise<unknown>[] = [
        new Promise((resolve) => {
          answer = resolve;
        }),
      ];
      const channels = teamChannels(() => answers.shift() ?? Promise.resolve());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalled());
      t.confirm(channels.stores.get(home));
      // A draft begun mid-write; its journal save is held back.
      const release = f.service.holdTeam("local-1");
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const set = t.storage.set.bind(t.storage);
      const saving = vi
        .spyOn(t.storage, "set")
        .mockImplementation(async (key, value) => {
          if (key === TEAM_MOVES_KEY) await gate;
          return set(key, value);
        });
      answer(undefined);
      await vi.waitFor(() =>
        expect(saving).toHaveBeenCalledWith(TEAM_MOVES_KEY, expect.anything()),
      );
      release();
      open();
      await vi.waitFor(() =>
        expect(f.storage.get(teamsKey)).not.toContain("Mine"),
      );
      expect(moves(f)).toEqual({});
    });

    it("starts no retry while a Delete is looking for the relay copy", async () => {
      const t = await local([{ ...mine, members: [alder] }]);
      const channels = teamChannels(async () => ({ ...fail, created: true }));
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      let release!: () => void;
      channels.removeTeam.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            release = () => reject(new NoTeamChannel());
          }),
      );
      const deleting = f.service.removeTeam("local-1");
      await vi.waitFor(() => expect(channels.removeTeam).toHaveBeenCalled());
      // A reconnect during the lookup tries no move of the team going away.
      f.recover();
      await settle();
      release();
      await deleting;
      await settle();
      expect(channels.saveTeam).toHaveBeenCalledOnce();
      expect(f.storage.get(teamsKey)).not.toContain("Mine");
    });

    it("skips a queued team deleted while an earlier one moves", async () => {
      const t = await local([
        { ...mine, members: [alder] },
        { ...mine, id: "local-2", name: "Next", members: [alder] },
      ]);
      let release!: (value: unknown) => void;
      const answers: Promise<unknown>[] = [
        new Promise((resolve) => {
          release = resolve;
        }),
      ];
      const channels = teamChannels(() => answers.shift() ?? Promise.resolve());
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() => expect(channels.saveTeam).toHaveBeenCalledOnce());
      await f.service.removeTeam("local-2");
      release(fail);
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "failed" }),
      );
      expect(channels.saveTeam).toHaveBeenCalledOnce();
    });

    it("starts no move when its journal entry can't be saved", async () => {
      const t = await local([{ ...mine, members: [alder] }]);
      const set = t.storage.set.bind(t.storage);
      vi.spyOn(t.storage, "set").mockImplementation((key, value) =>
        key === TEAM_MOVES_KEY
          ? Promise.reject(new Error("disk full"))
          : set(key, value),
      );
      const channels = teamChannels();
      const f = await setup({ identities: [here(alder)], storage: t.storage });
      await vi.waitFor(() => expect(channels.made.has(home)).toBe(true));
      f.recover();
      await settle();
      expect(channels.saveTeam).not.toHaveBeenCalled();
      expect(f.storage.get(teamsKey)).toContain("Mine");
    });

    it("notifies when an agent's first copy is refused, with no row changing", async () => {
      let mode: "migrating" | "local" = "migrating";
      let changed!: () => void;
      const channels = teamChannels();
      const make = coordinators.make;
      coordinators.make = (community, store, notify) => {
        if (notify) changed = notify;
        return {
          ...(make?.(community, store, notify) as object),
          binding: () => ({
            instructions: {
              mode,
              subject: {
                owner: viewer,
                community: home,
                subject: alder,
                channel: CH,
                type: "buzz.agent.instructions",
              },
            },
          }),
        };
      };
      const f = await setup({ identities: [here(alder)] });
      await vi.waitFor(() => expect(channels.made.has(home)).toBe(true));
      expect(f.service.agentSync(alder)).toBeUndefined();
      const heard = vi.fn();
      f.service.subscribe(heard);
      mode = "local";
      changed();
      expect(heard).toHaveBeenCalled();
      expect(f.service.agentSync(alder)).toEqual({ local: "failed" });
    });

    it("keeps a team whose agents are in different communities local, saying so", async () => {
      const t = await local([{ ...mine, members: [alder, birch] }]);
      const f = await ready(
        [here(alder), here(birch, "wss://other.example.test")],
        t.storage,
      );
      await vi.waitFor(() =>
        expect(f.service.teamSync("local-1")).toEqual({ local: "communities" }),
      );
      expect(f.saveTeam).not.toHaveBeenCalled();
      expect(f.storage.get(TEAM_MOVES_KEY)).toBeFalsy();
    });

    it("keeps a team local when an agent's other saved community is blocked by the relay policy", async () => {
      const resolve = destinations.communityDestination;
      const policy = destinations.parseRelayPolicy(
        JSON.stringify({ pinned: "relay.example.test", allowlist: [] }),
      );
      const gate = vi
        .spyOn(destinations, "communityDestination")
        .mockImplementation((value) => resolve(value, undefined, policy));
      try {
        const t = await local([{ ...mine, members: [alder] }]);
        const f = await ready(
          [here(alder), here(alder, "wss://blocked.example")],
          t.storage,
        );
        await vi.waitFor(() =>
          expect(f.service.teamSync("local-1")).toEqual({
            local: "communities",
          }),
        );
        await settle();
        expect(f.saveTeam).not.toHaveBeenCalled();
        expect(f.storage.get(TEAM_MOVES_KEY)).toBeFalsy();
        expect(f.storage.get(teamsKey)).toContain("Mine");
      } finally {
        gate.mockRestore();
      }
    });
  });

  it("imports over an edited local copy with its edits, moving templates before removing it", async () => {
    const storage = memoryStorage();
    const local = {
      ...savedShift([alder]),
      name: "Renamed",
      instructions: "Mine.",
    };
    writeTeams(storage, [local]);
    // Kept from moving on its own, so Import is what takes it there.
    await new TeamMoves(storage).set(local.id, {
      community: "https://elsewhere.example.test",
    });
    const f = await ready([here(alder)], storage);
    listsTeam(f.native, nightShift([alder]));
    const moved = vi
      .spyOn(channelTemplates, "replaceTeam")
      .mockImplementation(() =>
        // The local copy is still there when its templates move.
        expect(f.storage.get("buzz.agents.teams.v1")).toContain("Renamed"),
      );
    const result = await importTeam(f.service);
    expect(f.saveTeam.mock.calls[0]?.[0]).toMatchObject({
      name: "Renamed",
      instructions: "Mine.",
      members: [alder],
    });
    const synced = f.saveTeam.mock.calls[0]?.[0] as { id: string } | undefined;
    expect(moved).toHaveBeenCalledWith(local.id, synced?.id);
    expect(result.teamError).toBeUndefined();
    expect(f.storage.get("buzz.agents.teams.v1")).not.toContain("Renamed");
  });
});

it("revoking the runner while a protected shared tool waits cancels it before any side effect", async () => {
  const identities: AgentIdentity[] = [];
  const f = await setup({ identities, protection: true });
  await f.service.create({ type: "example/echo", name: "Worker" });
  const identity = identities[0];
  if (!identity) throw new Error("Expected native identity");
  identities[0] = {
    ...identity,
    protection: { provider: "example", policy: {} },
    protectionRevision: 1,
  };
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const allow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let checking: AbortSignal | undefined;
  f.plugin.agentProtection.register({
    processProtection: {
      readOnlyPaths: ["/provider"],
      hiddenPaths: ["/reviews"],
    },
    checkEvidence: async (_request, evidence, signal) => {
      for await (const _part of evidence.read()) {
        /* consume before deciding */
      }
      checking = signal;
      entered();
      await allow;
      return true;
    },
  });
  await f.service.refresh();
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const handle = f.plugin.agents.handle(bot);
  if (!handle) throw new Error("Expected active handle");
  const client = appClient(handle, {
    read: vi.fn(),
    protectionContext: async () => ({ messages: [] }),
    memories: async () => ({ entries: [], partial: false }),
  });
  const call = vi.fn(async () => "done");
  const result = callSessionTool(client, {}, "test_write", {}, [
    {
      name: "test_write",
      description: "Writes",
      inputSchema: { type: "object" },
      call,
    },
  ]);
  const denied = expect(result).rejects.toThrow();
  await started;
  identities[0] = {
    ...identity,
    protection: { provider: "example", policy: {} },
    protectionRevision: 2,
  };
  await f.service.refresh();
  expect(checking?.aborted).toBe(true);
  release();
  await denied;
  expect(call).not.toHaveBeenCalled();
});

it.each([
  [undefined, "does not support"],
  [
    "This type can't enforce protection policies yet.",
    "This type can't enforce protection policies yet.",
  ],
])(
  "fails a protected delivery before calling a runtime that has no protection integration (type's reason: %s)",
  async (reason, shown) => {
    const identities: AgentIdentity[] = [];
    const f = await setup({ identities, protectionUnavailable: reason });
    await f.service.create({ type: "example/echo", name: "Worker" });
    const identity = identities[0];
    if (!identity) throw new Error("Expected native identity");
    identities[0] = {
      ...identity,
      protection: { provider: "example", policy: {} },
      protectionRevision: 1,
    };
    await f.service.refresh();
    f.emit({
      events: [
        event("protected-reason", {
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
      expect(f.activity.reader.work()[0]).toMatchObject({
        state: "error",
        error: expect.stringContaining(shown),
      }),
    );
    expect(f.run).not.toHaveBeenCalled();
  },
);

it("refuses fresh work when native custody rejects a stale protection revision", async () => {
  const f = await setup({ identities: [echo] });
  // Startup's own claim settles before custody starts rejecting, and is not
  // counted as the mention's claim.
  await settle();
  f.native.claim.mockClear();
  f.native.claim.mockRejectedValue(new Error("Agent protection changed"));
  f.emit({
    channelId: channel,
    events: [
      event("stale-policy", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalled());
  await settle();
  expect(f.run).not.toHaveBeenCalled();
  f.native.claim.mockResolvedValue(true);
});

it("waits for native sessions to retire before saving a protection binding and invalidates old handles", async () => {
  let release!: () => void;
  const retired = new Promise<void>((resolve) => {
    release = resolve;
  });
  const retire = vi.fn(() => retired);
  const identities: AgentIdentity[] = [];
  const f = await setup({ identities, retire, protection: true });
  await f.service.create({ type: "example/echo", name: "Worker" });
  const native = f.native as typeof f.native & {
    setProtection: ReturnType<typeof vi.fn>;
  };
  const requiredIdentity = () => {
    const identity = identities[0];
    if (!identity) throw new Error("Missing identity");
    return identity;
  };
  native.setProtection = vi.fn(async (_pubkey, revision, provider, policy) => {
    identities[0] = {
      ...requiredIdentity(),
      protection: { provider, policy },
      protectionRevision: revision + 1,
    };
  });
  await vi.waitFor(() => expect(f.plugin.agents.handle(bot)).toBeDefined());
  const old = f.plugin.agents.handle(bot);
  if (!old) throw new Error("Missing handle");
  const saved = f.plugin.agentProtection.saveAgent(bot, 0, {});
  await vi.waitFor(() => expect(retire).toHaveBeenCalledWith(bot));
  expect(native.setProtection).not.toHaveBeenCalled();
  release();
  await saved;
  expect(native.setProtection).toHaveBeenCalledWith(bot, 0, "example", {});
  await expect(old.query([])).rejects.toThrow();
});

it("does not offer session mutations for a protected unsupported runtime", async () => {
  const controls = {
    state: vi.fn(() => "idle" as const),
    run: vi.fn(async () => {}),
  };
  const f = await setup({
    identities: [
      {
        ...echo,
        protection: { provider: "example", policy: {} },
        protectionRevision: 1,
      },
    ],
    sessionControls: controls,
  });
  expect(f.service.sessionState(bot, { channelId: channel })).toBe(
    "unavailable",
  );
  await expect(
    f.service.session(bot, { channelId: channel }, "compact"),
  ).rejects.toThrow();
  expect(controls.run).not.toHaveBeenCalled();
});

it("does not save protection when native retirement fails, including a retried Save", async () => {
  const retire = vi.fn(async () => {
    throw new Error("Native session did not close");
  });
  const identities: AgentIdentity[] = [];
  const f = await setup({ identities, retire });
  await f.service.create({ type: "example/echo", name: "Worker" });
  const native = f.native as typeof f.native & {
    setProtection: ReturnType<typeof vi.fn>;
  };
  native.setProtection = vi.fn(async () => {});
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(
      f.plugin.agentProtection.saveAgent(bot, 0, {}),
    ).rejects.toThrow("did not close");
  expect(native.setProtection).not.toHaveBeenCalled();
});

it("refuses external Attention commands for a protected agent before process or MCP launch", async () => {
  const f = await setup({
    identities: [
      {
        ...echo,
        protection: { provider: "example", policy: {} },
        protectionRevision: 1,
      },
    ],
    protection: true,
  });
  const spawn = vi.fn();
  const serveMcp = vi.fn();
  f.ctx.provide("host", {
    spawn,
    serveMcp,
  } as unknown as import("../host/service").Host);
  const consumer = f.ctx.extend({
    pluginOwner: { id: "consumer", revision: "one" },
  });
  await expect(
    sourceCommand(f.service, consumer, {
      signal: new AbortController().signal,
      channel,
    }),
  ).rejects.toThrow("Protected agents cannot run external Attention commands");
  expect(spawn).not.toHaveBeenCalled();
  expect(serveMcp).not.toHaveBeenCalled();
});

it("keeps owned protection settings visible while the selected community reconnects", async () => {
  const f = await setup({ protection: true });
  const protectionDefaults = vi.fn(async () => ({
    revision: 0,
    defaults: null,
  }));
  Object.assign(f.native, { protectionDefaults });
  await f.service.create({ type: "example/echo", name: "Worker" });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  f.fail();
  await settle();
  const snapshot = await f.plugin.agentProtection.snapshot();
  expect(snapshot.agents).toEqual([
    expect.objectContaining({
      id: bot,
      name: "Worker",
      coverage: { supported: true },
    }),
  ]);
  expect(protectionDefaults).toHaveBeenLastCalledWith(viewer);
  f.emit({ events: [deploy("offline-protection-settings")] });
  await settle();
  expect(f.run).not.toHaveBeenCalled();
});

it("saves reviewed import config before native identity installation and adopts the old instructions", async () => {
  const { service, native, storage, session } = await setup();
  const port = native.port.getMockImplementation();
  if (!port) throw new Error("Missing native port fixture");
  native.port.mockImplementation(async (...args) => {
    expect(storage.get(`buzz.agent.v1:${sibling}`)).toContain(
      "Reviewed choice",
    );
    const result = await port(...args);
    return { ...result, carry: { instructions: "Adopted instructions" } };
  });
  const { agent } = await service.port({
    source: "installed",
    pubkey: sibling,
    type: "example/echo",
    config: { reply: "Reviewed choice" },
    scope: session.scope,
  });
  expect(agent.config).toEqual({ reply: "Adopted instructions" });
  expect(service.find(sibling)?.config).toEqual({
    reply: "Adopted instructions",
  });
});

it("refuses stale-community connection and does not import when reviewed settings cannot be saved", async () => {
  const { service, native, storage } = await setup();
  const input = {
    source: "installed" as const,
    pubkey: sibling,
    type: "example/echo",
    config: { reply: "Reviewed" },
  };
  await expect(
    service.port({ ...input, scope: "another-community" }),
  ).rejects.toThrow("community changed");
  expect(native.port).not.toHaveBeenCalled();
  vi.spyOn(storage, "add").mockRejectedValue(new Error("Disk full"));
  await expect(service.port(input)).rejects.toThrow("Disk full");
  expect(native.port).not.toHaveBeenCalled();
});

it("does not overwrite settings another app saved before an inline import", async () => {
  const { service, native, storage } = await setup();
  const kept = JSON.stringify({
    pubkey: sibling,
    config: { reply: "Other app" },
    attention: {},
  });
  await storage.set(`buzz.agent.v1:${sibling}`, kept);
  await expect(
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
      config: { reply: "Reviewed" },
    }),
  ).rejects.toThrow("already has saved setup");
  expect(storage.get(`buzz.agent.v1:${sibling}`)).toBe(kept);
  expect(native.port).not.toHaveBeenCalled();
});

it("reports an incomplete import when adopting settings fails after identity installation", async () => {
  const { service, native, storage } = await setup();
  vi.spyOn(storage, "set").mockRejectedValue(new Error("Disk full"));
  await expect(
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
      config: { reply: "Reviewed" },
    }),
  ).rejects.toThrow("identity was imported");
  expect(native.port).toHaveBeenCalledOnce();
  expect(storage.get(`buzz.agent.v1:${sibling}`)).toContain("Reviewed");
  await service.refresh();
  expect(service.find(sibling)?.config).toEqual({ reply: "Reviewed" });
});

it("serializes inline import before the staged write is durable", async () => {
  const { service, native, storage } = await setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const add = storage.add.bind(storage);
  const staged = vi
    .spyOn(storage, "add")
    .mockImplementation(async (key, value) => {
      const result = await add(key, value);
      await held;
      return result;
    });
  const input = {
    source: "installed" as const,
    pubkey: sibling,
    type: "example/echo",
    config: { reply: "Reviewed" },
  };
  const first = service.port(input);
  try {
    await vi.waitFor(() => expect(staged).toHaveBeenCalledOnce());
    await expect(service.port(input)).rejects.toThrow(
      "already being connected",
    );
    expect(native.port).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await first;
  expect(native.port).toHaveBeenCalledOnce();
});

it("preserves staged settings after native installation fails and later refreshes", async () => {
  const { service, native, storage } = await setup();
  native.port.mockRejectedValueOnce(new Error("Installation failed"));
  await expect(
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
      config: { reply: "Reviewed" },
    }),
  ).rejects.toThrow("Installation failed");
  await service.refresh();
  await settle();
  expect(storage.get(`buzz.agent.v1:${sibling}`)).toContain("Reviewed");
  expect(service.find(sibling)).toBeUndefined();
});

it("keeps reviewed settings when native port persists the identity then rejects", async () => {
  const { service, native } = await setup();
  const port = native.port.getMockImplementation();
  if (!port) throw new Error("Missing native port fixture");
  native.port.mockImplementation(async (...args) => {
    await port(...args);
    native.list.mockRejectedValueOnce(new Error("Temporary list failure"));
    throw new Error("Native installation reported failure");
  });
  await expect(
    service.port({
      source: "installed",
      pubkey: sibling,
      type: "example/echo",
      config: { reply: "Reviewed" },
    }),
  ).rejects.toThrow("Native installation reported failure");
  await service.refresh();
  expect(service.find(sibling)?.config).toEqual({ reply: "Reviewed" });
});

it("gives a run this device's plugins as the agent, and refuses a request its removal overtakes", async () => {
  const { service, run, emit, ctx } = await setup();
  let release!: () => void;
  const reading = new Promise<void>((resolve) => {
    release = resolve;
  });
  const checkGit = vi.fn(async () => {
    await reading;
    return {
      token: "",
      source: "owner/plugins",
      commit: "c".repeat(40),
      warnings: [],
      candidates: [
        {
          path: ".",
          revision: "one",
          manifest: {
            id: "example.tasks",
            name: "Tasks",
            apiVersion: 1 as const,
          },
        },
      ],
    };
  });
  const requests = createPluginRequests({
    catalog: () => ({ profile: "test", location: "test", plugins: [] }),
    imports: { checkGit } as never,
    change: vi.fn(async () => true),
    error: () => null,
  });
  ctx.provide("pluginRequests", requests);
  try {
    await service.create({ type: "example/echo", name: "Echo" });
    const { plugins } = await handleOf(run, emit);
    const input = {
      action: "install",
      repository: "owner/plugins",
      reason: "Tracks the board",
    } as const;
    release();
    await plugins?.request(input);
    expect(requests.pending()).toMatchObject([
      { requester: { pubkey: bot, name: "Echo" }, pluginId: "example.tasks" },
    ]);
    requests.settle(requests.pending()[0]?.id ?? "", "declined");
    let resume!: () => void;
    checkGit.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return checkGit.getMockImplementation()?.() as never;
    });
    const overtaken = plugins?.request(input);
    await vi.waitFor(() => expect(checkGit).toHaveBeenCalledTimes(2));
    await service.remove(bot);
    resume();
    await expect(overtaken).rejects.toThrow(
      "The requesting agent is no longer available",
    );
    expect(requests.pending()).toEqual([]);
  } finally {
    await ctx.fiber.dispose();
  }
});

describe("Buzz settings", () => {
  const root = "e".repeat(64);
  function catalog() {
    let value: SettingValue = "calm";
    const write = vi.fn((next: SettingValue) => {
      value = next;
    });
    const deviceSettings = createDeviceSettings([
      {
        key: "example.mood",
        description: "A mood.",
        schema: { type: "string", enum: ["calm", "busy"] },
        read: () => ({ value }),
        write,
        subscribe: () => () => {},
      },
    ]);
    return { deviceSettings, write };
  }
  /** The agent's handle from a run. */
  async function running(f: Awaited<ReturnType<typeof setup>>) {
    await f.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalledWith(bot, 0));
    await settle();
    const handle = runnerGate<AgentHandle>();
    f.run.mockImplementationOnce(async ({ agent }) => {
      handle.resolve(agent);
    });
    f.plugin.agents.wake(bot, { channel, root, text: "hi" });
    return handle.promise;
  }

  it("are on every run's handle, with no switch, and not a plugin's", async () => {
    const { deviceSettings, write } = catalog();
    const f = await setup({ deviceSettings });
    const agent = await running(f);
    expect(agent.settings?.list().map(({ key }) => key)).toEqual([
      "example.mood",
    ]);
    expect(agent.settings?.set("example.mood", "busy")).toMatchObject({
      value: "busy",
      saved: true,
    });
    expect(write).toHaveBeenCalledExactlyOnceWith("busy");
    expect(agent.settings?.get("example.mood").value).toBe("busy");
    expect(f.plugin.agents.handle(bot)).not.toHaveProperty("settings");
    // cordis's proxy reads any property of the service, private ones too,
    // and the runners make handles that hold the registry.
    const fields = f.plugin.agents as unknown as Record<string, unknown>;
    expect(fields.deviceSettings).toBeUndefined();
    expect(fields.runners).toBeUndefined();
  });

  it.each(["the call's turn signal aborts", "the agent is removed"])(
    "change nothing when %s while the call waits for review",
    async (what) => {
      const { deviceSettings, write } = catalog();
      const f = await setup({ deviceSettings });
      const agent = await running(f);
      const turn = new AbortController();
      const review = runnerGate();
      const reviewing = runnerGate();
      const client = {
        ...appClient(agent, {
          read: vi.fn(),
          memories: async () => ({ entries: [], partial: false }),
          signal: turn.signal,
        }),
        protect: vi.fn(async (action: { kind: string }) => {
          if (action.kind !== "tool") return;
          reviewing.resolve();
          await review.promise;
        }),
      };
      const call = callSessionTool(client, {}, "settings_set", {
        key: "example.mood",
        value: "busy",
      });
      await reviewing.promise;
      if (what === "the call's turn signal aborts")
        turn.abort(new Error("Turn ended"));
      else await f.service.remove(bot);
      review.resolve();
      await expect(call).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
    },
  );
});

it("gives a run its owner's Bestie in its community, and a plugin's handle none", async () => {
  const f = await setup();
  const chosen = "a".repeat(64);
  const write = vi.fn(async (_agent: string | null) => {});
  Object.assign(f.session, {
    mainAgent: { read: async () => undefined, write },
  });
  Object.assign(f.session.agentChoices, {
    ensure: vi.fn(),
    snapshot: () => ({ selectable: [{ pubkey: chosen }] }),
  });
  await f.service.create({ type: "example/echo", name: "Echo" });
  await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalledWith(bot, 0));
  await settle();
  const run = runnerGate<AgentHandle>();
  f.run.mockImplementationOnce(async ({ agent }) => {
    run.resolve(agent);
  });
  f.plugin.agents.wake(bot, { channel, root: "e".repeat(64), text: "hi" });
  const agent = await run.promise;
  expect(await agent.bestie?.()?.set(chosen)).toEqual({
    device: chosen,
    account: chosen,
    here: true,
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(chosen);
  expect(f.plugin.agents.handle(bot)).not.toHaveProperty("bestie");
  // A control kept past the run's end changes nothing, even one that was
  // already reading the agents.
  const control = agent.bestie?.();
  const inventory = runnerGate();
  // Only the set's read waits: removal rereads the agents too.
  const { refresh } = f.session.agentChoices;
  Object.assign(f.session.agentChoices, {
    refresh: vi.fn(refresh).mockImplementationOnce(() => inventory.promise),
  });
  const setting = control?.set(chosen);
  try {
    await f.service.remove(bot);
  } finally {
    inventory.resolve();
  }
  await expect(setting).rejects.toThrow();
  await expect(control?.clear()).rejects.toThrow();
  expect(write).toHaveBeenCalledOnce();
});

describe("Retired owner-read tools", () => {
  it("are refused on a bundled harness's run before any owner read, while the agent's own reads work", async () => {
    // The retired build flag no longer enables anything.
    vi.stubEnv("VITE_BUZZ_OWNER_MCP_COMMUNITIES", "https://relay.example.test");
    const f = await setup({ revision: "bundled" });
    try {
      await f.service.create({ type: "example/echo", name: "Echo" });
      await vi.waitFor(() =>
        expect(f.native.claim).toHaveBeenCalledWith(bot, 0),
      );
      await settle();
      const run = runnerGate<AgentHandle>();
      f.run.mockImplementationOnce(async ({ agent }) => {
        run.resolve(agent);
      });
      f.plugin.agents.wake(bot, { channel, root: "e".repeat(64), text: "hi" });
      const agent = await run.promise;
      expect(agent).not.toHaveProperty("ownerAccess");
      const client = appClient(agent, {
        read: vi.fn(),
        memories: async () => ({ entries: [], partial: false }),
      });
      // The owner is signed in here, and is in `private`; the agent is not.
      // The owner's session would return its messages; the relay gives the
      // agent's key none.
      const names = (filters: unknown) =>
        JSON.stringify(filters).includes('"private"');
      const secret = [
        event("s", { content: "OWNER_ONLY", tags: [["h", "private"]] }),
      ];
      const ownerRead = f.session.read.bind(f.session);
      const ownerRemote = f.session.readRemote.bind(f.session);
      const read = vi
        .spyOn(f.session, "read")
        .mockImplementation(async (filters, options) =>
          names(filters) ? secret : ownerRead(filters, options),
        );
      const remote = vi
        .spyOn(f.session, "readRemote")
        .mockImplementation(async (filters, options) =>
          names(filters) ? secret : ownerRemote(filters, options),
        );
      f.native.query.mockClear();
      f.native.query.mockImplementation(async (_agent, filters) =>
        names(filters) ? [] : [event("a", { content: "AGENT_VISIBLE" })],
      );
      for (const name of RETIRED_OWNER_TOOLS)
        await expect(
          callSessionTool(client, {}, name, { channel: "private" }),
        ).rejects.toThrow(`No tool ${name}`);
      expect(f.native.query).not.toHaveBeenCalled();
      // An ordinary read of `private` runs as the agent and gets nothing.
      const denied = await callSessionTool(client, {}, "read", {
        channel: "private",
      });
      expect(denied).toBe("No messages.");
      expect(f.native.query).toHaveBeenCalledWith(expect.anything(), [
        expect.objectContaining({ "#h": ["private"] }),
      ]);
      await expect(
        callSessionTool(client, {}, "read", { channel }),
      ).resolves.toContain("AGENT_VISIBLE");
      // Background sync may read; none of it reads the owner-only channel.
      expect(
        [...read.mock.calls, ...remote.mock.calls].some(([filters]) =>
          names(filters),
        ),
      ).toBe(false);
    } finally {
      await f.ctx.fiber.dispose();
      vi.unstubAllEnvs();
    }
  });
});

it("tells a transcript only of an agent's new or changed steps", async () => {
  const f = await setup();
  const pubkey = "a".repeat(64);
  const listener = vi.fn();
  const stop = f.service.subscribeSteps(`${pubkey}@other.example`, listener);
  const begin = (messageId: string, agent = pubkey) =>
    f.activity.begin({
      scope: "s",
      agent,
      channelId: "c",
      messageId,
      threadRootId: messageId,
    });
  const one = begin("m1");
  const two = begin("m2");
  expect(listener).not.toHaveBeenCalled();
  one.step("Read", "a.txt");
  two.step("Bash", "ls");
  expect(listener).toHaveBeenCalledTimes(2);
  // The same step again, another agent's step, or a turn ending is no new step.
  one.step("Read", "a.txt");
  begin("m3", "b".repeat(64)).step("Read");
  one.finish({ ok: true });
  expect(listener).toHaveBeenCalledTimes(2);
  two.step("Edit", "b.txt");
  expect(listener).toHaveBeenCalledTimes(3);
  stop();
  two.step("Read", "c.txt");
  expect(listener).toHaveBeenCalledTimes(3);
});

it("threads local attachment context through the runner's existing custody owner", async () => {
  const { service, run, emit, native } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  const options = {
    managedAttachments: [
      {
        path: "/saved/file",
        sha256: "a".repeat(64),
        size: 5,
        url: "https://example.test/media",
      },
    ],
  };
  const check = vi.fn();
  const template = { kind: 9, content: "attachment", tags: [["h", channel]] };
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  run.mockImplementationOnce(async ({ agent }) => {
    try {
      await agent.publish(template, check, options);
    } finally {
      finish();
    }
  });
  emit({
    events: [
      event("managed-attachment", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  await completed;
  expect(check).toHaveBeenCalledOnce();
  expect(native.publish).toHaveBeenCalledWith(member(bot), template, options);
});
