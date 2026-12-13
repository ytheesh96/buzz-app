// AgentsService methods: teams. A layer of the class in service.ts.
import { importedTeamId as syncedTeamId } from "./config-channels";
import { teamArtifact, teamBody } from "./team-config";
import type { TeamSent } from "./team-ops";
import { channelTemplates } from "../channel-templates/local";
import { moveHome } from "./team-migration";
import { NoTeamChannel, teamResultOf } from "./team-ops";
import { publicKeyLabels } from "../../shared/identity/public-key";
import type { OldTeam } from "./native";
import {
  readTeams,
  readUnfinished,
  writeArchiveUnchecked,
  writeTeams,
  writeUnfinished,
  type Team,
  type Unfinished,
} from "./store";
import type { TeamChange } from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  type Listing,
  type Binding,
  originOf,
  ownedBy,
  hostOf,
  relayBlocked,
  MOVING,
  storedOrigin,
  TeamConflict,
  sameTeam,
  teamOutcome,
  listingsOf,
} from "./service-helpers";
import { AgentsServiceListing } from "./service-listing";

export abstract class AgentsServiceTeams extends AgentsServiceListing {
  async saveTeam({
    id,
    name,
    instructions,
    members,
    opened,
    draft,
  }: TeamChange) {
    if (!this.native) throw new Error("Agents run only in the desktop app");
    if (!name.trim()) throw new Error("Name the team");
    const home = this.teamHome(id, draft);
    const teamId = id ?? draft;
    if (home && teamId) {
      if (draft) this.teamDrafts.set(draft, home);
      if (id && !opened?.revision)
        throw new Error("Close and reopen this team to change it");
      const team: Team = Object.freeze({
        id: teamId,
        name: name.trim(),
        instructions,
        members: freezeArray([...new Set(members)]),
      });
      await this.changeSyncedTeam(home, team, {
        ...(opened?.revision
          ? { base: { head: opened.revision, members: opened.members } }
          : {}),
      });
      if (draft) this.teamDrafts.delete(draft);
      return team;
    }
    if (id && this.moving.has(id)) throw new Error(MOVING);
    const unknown = members.find((pubkey) => !this.liveRows(pubkey).length);
    if (unknown) throw new Error("A member is not an agent on this device");
    if (id && !this.teamList.some((team) => team.id === id))
      throw new Error("No such team");
    const team: Team = Object.freeze({
      id: id ?? crypto.randomUUID(),
      name: name.trim(),
      instructions,
      members: freezeArray([...new Set(members)]),
    });
    await this.writeTeams(
      id
        ? this.teamList.map((saved) => (saved.id === id ? team : saved))
        : [...this.teamList, team],
    );
    return team;
  }

  teamHere(
    { id, draft }: Pick<TeamChange, "id" | "draft">,
    community?: string,
  ) {
    const origin =
      community === undefined ? this.selectedOrigin() : originOf(community);
    try {
      return !!origin && this.teamHome(id, draft) === origin;
    } catch {
      // Save refuses a new team while it can't tell where that syncs.
      return false;
    }
  }

  /** Where Save puts the team with `id`, or the new team `draft`: a synced
   * team's home, or where a new one syncs, staying in the community its
   * first Save chose. Undefined keeps the team on this device. */
  protected teamHome(id: string | undefined, draft: string | undefined) {
    if (id)
      return this.synced().find((entry) => entry.team.id === id)?.community;
    return draft
      ? (this.teamDrafts.get(draft) ?? this.newTeamHome(this.selectedOrigin()))
      : undefined;
  }

  /** Where a new team made with `selected` selected syncs: nowhere only
   * when its relay is known to have no config channels. */
  protected newTeamHome(selected: string | undefined) {
    if (!selected || this.communityConfigs.has(selected)) return selected;
    if (this.bound.get(selected)?.binding?.support === "unsupported") return;
    throw new Error(
      `Can't tell yet whether ${hostOf({ relay: selected })} syncs teams; try again shortly`,
    );
  }

  /** Puts `members` on an old Buzz team's copy `id`, made from `saved` or,
   * the first time, `team`. Its name and instructions here are never
   * replaced. */
  protected async writeImportedTeam(
    team: OldTeam,
    id: string,
    saved: Team | undefined,
    members: readonly string[],
  ) {
    const joined: Team = Object.freeze({
      id,
      name: saved?.name ?? team.name,
      instructions: saved?.instructions ?? team.instructions,
      members: freezeArray([...new Set(members)]),
    });
    await this.writeTeams(
      saved
        ? this.teamList.map((entry) => (entry === saved ? joined : entry))
        : [...this.teamList, joined],
    );
    return joined;
  }

  async removeTeam(id: string) {
    const synced = this.synced().find((entry) => entry.team.id === id);
    if (synced) {
      const config = this.communityConfigs.get(synced.community);
      if (!config)
        throw new Error(
          `Connect to ${hostOf({ relay: synced.community })} to delete this team`,
        );
      return config.removeTeam(id);
    }
    if (this.moving.has(id)) throw new Error(MOVING);
    // Held as moving until Delete settles, so no retry starts meanwhile.
    this.moving.add(id);
    try {
      // A copy this device's move created goes too. Without that proof the
      // relay team may be another app's, so it stays.
      const move = this.teamMoves.get(id);
      if (move?.created) {
        const config = this.communityConfigs.get(move.community);
        const owner = this.bound.get(move.community)?.binding?.viewer;
        if (!config || !owner)
          throw new Error(
            `Connect to ${hostOf({ relay: move.community })} to delete this team`,
          );
        // Found on the relay by its fixed id, and its archive confirmed;
        // none there means the move made no copy.
        await config
          .removeTeam(await this.movedTeamId(id, move.community, owner))
          .catch((error: unknown) => {
            if (!(error instanceof NoTeamChannel)) throw error;
          });
      }
      await this.writeTeams(this.teamList.filter((team) => team.id !== id));
      this.conflicts.delete(id);
      if (move) await this.teamMoves.set(id, undefined);
    } finally {
      this.moving.delete(id);
      this.unheld.delete(id);
    }
  }

  /** The communities where `pubkey` is one of the owner's agents a team
   * there can have. */
  protected homesOf(pubkey: string) {
    const homes = [...this.bound].flatMap(([origin, { binding }]) =>
      this.teamAgents(origin).some(
        (agent) =>
          agent.pubkey === pubkey &&
          (!("owner" in agent) || !binding || ownedBy(agent, binding)),
      )
        ? [origin]
        : [],
    );
    // A membership the relay policy blocks is never bound, but still keeps a
    // team spanning it local.
    const { viewer } = this.communities.snapshot();
    for (const identity of this.liveRows(pubkey)) {
      const origin =
        identity.owner === viewer &&
        relayBlocked(identity.relay) &&
        storedOrigin(identity.relay);
      if (origin && !homes.includes(origin)) homes.push(origin);
    }
    return homes;
  }

  /** Moves each local team whose members are all the owner's agents in
   * `origin` there, once its config channels are up and its agent records
   * read. A team that can't move yet stays local and is tried again on the
   * next connection. The move never writes over a relay team this device
   * didn't create: one that differs keeps the team local, as a conflict.
   * A `retry`, as on reconnecting, that finds the team's move still running
   * tries again once it ends. */
  protected async moveTeams(origin: string, retry = false) {
    const config = this.communityConfigs.get(origin);
    const binding = this.bound.get(origin)?.binding;
    if (!config || !binding || !this.listings.has(origin)) return;
    for (const { id: localId } of this.teamList) {
      // Read again each time: an earlier move may have taken a while.
      const local = this.teamList.find((team) => team.id === localId);
      if (!local || this.held.has(localId)) continue;
      const move = this.teamMoves.get(localId);
      const where = moveHome(local.members, (p) => this.homesOf(p), move);
      if (!("home" in where) || where.home !== origin || "stay" in where)
        continue;
      if (this.moving.has(localId)) {
        if (retry) this.unheld.add(localId);
        continue;
      }
      this.moving.add(localId);
      let failed = false;
      // Whether the relay team is this device's own create, and whether a
      // try reached the save that may have made it.
      let own = !!move?.created;
      let attempted = move?.attempted;
      const journal = (failed?: true) =>
        this.teamMoves.set(localId, {
          community: origin,
          ...(failed && { failed }),
          ...(attempted && { attempted }),
          ...(own && { created: true }),
        });
      try {
        // Saved first, so a rerun moves it to the same team.
        if (!move) await this.teamMoves.set(localId, { community: origin });
        const id = await this.movedTeamId(localId, origin, binding.viewer);
        try {
          const done = await this.changeSyncedTeam(
            origin,
            { ...local, id },
            {
              adopt: true,
              ...(!own && {
                fresh: true,
                ...(attempted && { resume: attempted }),
                saving: async (sent) => {
                  if (attempted) return;
                  attempted = sent;
                  try {
                    await journal(move?.failed);
                  } catch (error) {
                    attempted = undefined;
                    throw error;
                  }
                },
                owned: async () => {
                  own = true;
                  await journal(move?.failed);
                },
              }),
            },
          );
          own ||= !!done.created;
        } catch (error) {
          const result = teamResultOf(error);
          own ||= !!result?.created;
          // A definitely refused first save made nothing to recover.
          if (result?.refused && !move?.attempted) attempted = undefined;
          if (result?.conflict && !own) throw new TeamConflict();
          throw error;
        }
        const copy = this.synced().find((entry) => entry.team.id === id)?.team;
        if (!copy?.revision) throw new Error("The moved team isn't confirmed");
        if (!sameTeam(copy, local)) {
          if (!own) throw new TeamConflict();
          // This device's earlier copy is adopted; its edits since win.
          await this.changeSyncedTeam(
            origin,
            { ...local, id },
            { base: { head: copy.revision, members: copy.members } },
          );
        }
        // A draft begun meanwhile keeps the team here; its release moves it.
        if (this.held.has(localId)) {
          await journal();
          continue;
        }
        channelTemplates.replaceTeam(localId, id);
        await this.writeTeams(this.teamList.filter((t) => t.id !== localId));
        await this.teamMoves.set(localId, undefined);
        this.conflicts.delete(localId);
      } catch (error) {
        if (error instanceof TeamConflict) {
          // Nothing was written; the next try decides the same way.
          this.conflicts.set(localId, origin);
          await this.teamMoves.set(localId, undefined).catch(() => {});
        } else {
          console.warn(`Team ${local.name} was not moved`, error);
          await journal(true).catch(() => {});
        }
        failed = true;
      } finally {
        this.moving.delete(localId);
        // Told once the move has ended, so a reaction to it isn't skipped.
        if (failed) this.notify();
        if (this.unheld.delete(localId)) void this.moveTeams(origin);
      }
    }
  }
  private movedTeamId(localId: string, community: string, owner: string) {
    return syncedTeamId({
      owner,
      community,
      source: "local-team",
      sourceId: localId,
    });
  }

  /** Synced teams with a confirmed copy, as members use them. */
  protected synced() {
    const { viewer } = this.communities.snapshot();
    return this.syncedTeams.all().flatMap(({ owner, community, team }) => {
      if (owner !== viewer) return [];
      const subject = teamArtifact(owner, community, team);
      const head = !team.archived && this.configStore.state(subject).head;
      const body = head && teamBody(head.content);
      return body
        ? [
            {
              community,
              team: Object.freeze({
                id: team.id,
                ...body,
                members: team.members,
                revision: head.id,
              }) as Team,
            },
          ]
        : [];
    });
  }
  protected allTeams(): readonly Team[] {
    return [...this.teamList, ...this.synced().map((entry) => entry.team)];
  }
  protected teamsChanged() {
    this.teamsFor = this.communities.snapshot().viewer;
    const prior = this.state.teams;
    // Reuse each unchanged team, so config churn notifies nobody.
    const teams = this.allTeams().map(
      (team) =>
        prior.find(
          (old) =>
            old.id === team.id &&
            old.revision === team.revision &&
            old.name === team.name &&
            old.instructions === team.instructions &&
            old.members.length === team.members.length &&
            old.members.every(
              (member, index) => member === team.members[index],
            ),
        ) ?? team,
    );
    if (
      teams.length === prior.length &&
      teams.every((team, index) => team === prior[index])
    )
      return false;
    this.state = Object.freeze({ ...this.state, teams });
    this.notify();
    return true;
  }

  /** Makes `team` so in its home community, online: only its owner's agents
   * there may be members, and none is added to that community here. Rejects
   * with what was and wasn't done unless all of it was confirmed. */
  protected async changeSyncedTeam(
    home: string,
    team: Team,
    extra: Readonly<{
      base?: Readonly<{ head: string; members: readonly string[] }>;
      adopt?: boolean;
      fresh?: boolean;
      resume?: TeamSent;
      saving?: (sent: TeamSent) => Promise<void>;
      owned?: () => Promise<void>;
    }>,
  ) {
    const host = hostOf({ relay: home });
    const opened = extra.base?.members ?? [];
    const labels = publicKeyLabels(new Set([...team.members, ...opened]));
    const name = (pubkey: string) =>
      this.liveRows(pubkey)[0]?.name || (labels.get(pubkey) ?? pubkey);
    // New members must be here or hosted in the home community. Ones the team
    // already has may run on another device; the roster proves them.
    const members = new Set(this.teamAgents(home).map((agent) => agent.pubkey));
    const outside = team.members.find(
      (pubkey) => !opened.includes(pubkey) && !members.has(pubkey),
    );
    // Until its agent records are read, a hosted one there isn't known.
    if (outside)
      throw new Error(
        this.listings.has(home)
          ? `Add ${name(outside)} to ${host} first`
          : `Can't tell yet whether ${name(outside)} is in ${host}; try again shortly`,
      );
    const config = this.communityConfigs.get(home);
    if (!config) throw new Error(`Connect to ${host} to change this team`);
    const result = await config.saveTeam({ ...team, ...extra });
    if (!result.ok)
      throw new Error(teamOutcome(result, name), { cause: result });
    return result;
  }

  /** Saves the teams; memory changes once storage has taken them, and the
   * promise settles once they are saved. When the save fails, memory goes
   * back to the teams storage still has. */
  protected writeTeams(teams: readonly Team[]) {
    const saving = writeTeams(this.storage, teams);
    const shown = this.showTeams(teams);
    return saving.catch((error: unknown) => {
      if (this.teamList === shown) this.showTeams(readTeams(this.storage));
      throw error;
    });
  }
  private showTeams(teams: readonly Team[]) {
    this.teamList = freezeArray(teams);
    this.teamsChanged();
    return this.teamList;
  }

  /** Saves which imports need an archive check, then keeps it in memory. */
  protected setArchiveUnchecked(pubkey: string, unchecked: boolean) {
    if (this.unarchiving.has(pubkey) === unchecked) return;
    const next = new Set(this.unarchiving);
    if (unchecked) next.add(pubkey);
    else next.delete(pubkey);
    // Unsaved, the next start offers no Retry until a check fails again.
    void writeArchiveUnchecked(this.storage, next).catch((error) =>
      console.warn("Agent archive checks were not saved", error),
    );
    this.unarchiving = next;
  }

  /** Saves the unfinished setups; memory changes once storage has taken them,
   * and the promise settles once they are saved. When the save fails, memory
   * goes back to the setups storage still has. */
  protected writeUnfinished(unfinished: readonly Unfinished[]) {
    const saving = writeUnfinished(this.storage, unfinished);
    const shown = this.showUnfinished(unfinished);
    return saving.catch((error: unknown) => {
      if (this.unfinished === shown)
        this.showUnfinished(readUnfinished(this.storage));
      throw error;
    });
  }
  private showUnfinished(unfinished: readonly Unfinished[]) {
    this.unfinished = freezeArray(unfinished);
    this.update();
    return this.unfinished;
  }

  /** Reads the viewer's agent records in the community, then lists each of
   * its agents here that they lack. A sync asks again until one succeeds.
   * Without the desktop app there are no agents to show. Agents shows its
   * hosted agents from these records alone, so the read uses foreground
   * capacity: a slow background read must not run out its deadline. */
  protected async readListings(origin: string, binding: Binding) {
    if (!this.native || this.reading.get(origin) === binding) return;
    this.reading.set(origin, binding);
    const { session, viewer, controller } = binding;
    try {
      const events = await session.read(
        [{ kinds: [30177], authors: [viewer], limit: 500 }],
        { signal: controller.signal, priority: "foreground", fresh: true },
      );
      if (this.bound.get(origin)?.binding !== binding) return;
      const edits = this.edits.get(origin);
      const read = listingsOf(events, viewer).filter(
        (row) => !edits?.has(row.pubkey),
      );
      const written = [...(edits?.values() ?? [])].filter((row) => !!row);
      this.listings.set(origin, freezeArray([...read, ...written]));
      this.edits.delete(origin);
      // Listings read, config up and reconnect each start a run; `moving`
      // makes their overlap safe, on purpose.
      void this.moveTeams(origin);
    } catch (error) {
      // Its edits stay for the next read, which a sync asks for.
      if (!controller.signal.aborted)
        console.warn("The agent list could not be read", error);
      return;
    } finally {
      if (this.reading.get(origin) === binding) this.reading.delete(origin);
    }
    this.update();
    this.list(origin, binding);
  }
  /** The community's listings: as read, or until the first read finishes,
   * those written since. */
  protected rowsOf(origin: string): readonly Listing[] {
    return (
      this.listings.get(origin) ??
      [...(this.edits.get(origin)?.values() ?? [])].filter((row) => !!row)
    );
  }
  protected rowOf(origin: string, pubkey: string) {
    return this.rowsOf(origin).find((row) => row.pubkey === pubkey);
  }
}
