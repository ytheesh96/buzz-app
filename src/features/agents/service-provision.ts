// AgentsService methods: provision. A layer of the class in service.ts.
import { importedTeamId as syncedTeamId } from "./config-channels";
import { channelTemplates } from "../channel-templates/local";
import { relayOrigin } from "../communities/destination";
import { publicKeyLabels } from "../../shared/identity/public-key";
import type { RelayEvent } from "../relay/events";
import { threadReference } from "../relay/thread-reference";
import { excerpt, mentionFacts, type ClassifierContext } from "./classifier";
import type { AgentIdentity, Carry, AgentsNative, PortSource } from "./native";
import { recordKey, recordText, type AgentRecord } from "./store";
import type {
  Agent,
  Ported,
  PortInput,
  RemoteAgentType,
  TeamPort,
} from "./types";
import {
  type Member,
  type Binding,
  originOf,
  recordPicture,
  wssOf,
  message,
  PARENT_LOOKUP_MS,
  yours,
  defaults,
  unarchive,
  stillArchived,
  importedTeamId,
  ownedBy,
  hostOf,
} from "./service-helpers";
import { AgentsServiceSessions } from "./service-sessions";

export abstract class AgentsServiceProvision extends AgentsServiceSessions {
  /** The event's surroundings for the classifier, from what the app knows. */
  protected async context(
    agent: Agent,
    event: RelayEvent,
  ): Promise<ClassifierContext> {
    const channelId = event.tags.find((tag) => tag[0] === "h")?.[1];
    const channels = this.bindingOf(agent)?.session.channels;
    const summary = channelId
      ? (channels?.list().channels.find((item) => item.id === channelId) ??
        channels?.get?.(channelId))
      : undefined;
    const parent = threadReference(event)?.parentId ?? null;
    let found: RelayEvent | undefined;
    const native = this.native;
    if (parent && native)
      try {
        // Bounded: classified events release in order, so a stuck lookup
        // would hold back every later one.
        let timer: ReturnType<typeof setTimeout> | undefined;
        [found] = await Promise.race([
          native.query(agent, [{ ids: [parent], limit: 1 }]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("The parent lookup timed out")),
              PARENT_LOOKUP_MS,
            );
          }),
        ]).finally(() => clearTimeout(timer));
      } catch {
        // The parent stays unknown; the classifier still runs.
      }
    return {
      channel: { name: summary?.name ?? null },
      thread: {
        is_reply: !!parent,
        parent: found
          ? {
              author: {
                role:
                  found.pubkey === agent.pubkey
                    ? "self"
                    : found.pubkey === agent.owner
                      ? "owner"
                      : "other",
                name: this.displayName(agent, found.pubkey),
              },
              content: excerpt(found.content),
            }
          : null,
      },
      mentions: mentionFacts(event.tags, agent.pubkey, agent.owner),
    };
  }
  protected displayName(agent: Agent, pubkey: string) {
    return (
      this.bindingOf(agent)?.session.profiles?.snapshot().get(pubkey)?.name ??
      null
    );
  }

  /** Has the provider make the agent, then sets it up. From here on it is
   * kept, unfinished until set up, so a failure never makes a second one. */
  protected async provision(
    type: string,
    remote: RemoteAgentType,
    name: string,
    picture: string | undefined,
    config?: unknown,
  ) {
    const binding = this.selectedBinding();
    const community = wssOf(binding.origin);
    const { pubkey, picture: made } = await remote.provision({
      name,
      ...(picture ? { picture } : {}),
      community,
      ...(config !== undefined ? { config } : {}),
      signal: binding.controller.signal,
    });
    if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/.test(pubkey))
      throw new Error("The provider did not return the agent's key");
    if (
      pubkey === binding.viewer ||
      this.identities.some((identity) => identity.pubkey === pubkey) ||
      [...this.bound.keys()].some((origin) => this.rowOf(origin, pubkey))
    )
      throw new Error("The provider returned a key that is already in use");
    if (
      made !== undefined &&
      (typeof made !== "string" || !recordPicture(made))
    )
      throw new Error("The provider returned an invalid picture");
    await this.writeUnfinished([
      ...this.unfinished.filter((setup) => setup.pubkey !== pubkey),
      {
        pubkey,
        type,
        name,
        relay: community,
        owner: binding.viewer,
        ...(made ? { picture: made } : {}),
        ...(config !== undefined ? { config } : {}),
      },
    ]);
    return this.finish(pubkey);
  }

  finish(pubkey: string) {
    return this.exclusive(pubkey, () => this.setUp(pubkey));
  }
  private async setUp(pubkey: string) {
    const setup = this.unfinished.find((entry) => entry.pubkey === pubkey);
    if (!setup) throw new Error("That agent has no setup to finish");
    const remote = this.types().find(
      (entry) => entry.key === setup.type,
    )?.remote;
    if (!remote) throw new Error("That agent type is not available");
    const origin = originOf(setup.relay);
    const binding = this.bindingOf(setup);
    if (!origin || !binding) throw new Error("Connect to its community first");
    const { signal } = binding.controller;
    const auth = await this.authorize(pubkey, signal);
    if (auth[1] !== setup.owner)
      throw new Error("Sign in as the agent's owner to finish its setup");
    await remote.activate({
      pubkey,
      name: setup.name,
      community: setup.relay,
      auth,
      ...(setup.config !== undefined ? { config: setup.config } : {}),
      signal,
    });
    // Live at its provider, it no longer offers what a failed Delete did.
    this.strand(binding.scope, pubkey);
    const { picture } = setup;
    await this.writeListing(origin, binding, {
      pubkey,
      name: setup.name,
      ...(picture ? { picture } : {}),
      runtime: setup.type,
      prior: this.rowOf(origin, pubkey)?.prior,
    });
    await this.writeUnfinished(
      this.unfinished.filter((entry) => entry !== setup),
    );
    // Only its record makes a hosted agent a choice, so Solo chats can tag it.
    await binding.session.agentChoices.refresh(true, { fresh: true });
    const agent = this.find(pubkey);
    if (!agent) throw new Error("The agent was set up in another community");
    return agent;
  }

  async portable() {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const found = await native.portable();
    const own = new Set(
      this.identities
        .filter((identity) => !identity.deleted)
        .map((identity) => identity.pubkey),
    );
    const binding = this.bound.get(this.selectedOrigin() ?? "")?.binding;
    return {
      ...found,
      agents: found.agents.filter((agent) => !own.has(agent.pubkey)),
      here: binding
        ? this.identities
            .filter((identity) => yours(identity, binding))
            .map((identity) => identity.pubkey)
        : [],
    };
  }

  async port(input: PortInput): Promise<Ported> {
    const { type } = input;
    if (input.source !== "shared")
      return this.portIdentity(
        input.source,
        input.pubkey,
        type,
        undefined,
        input.config,
        input.scope,
      );
    const name = input.name.trim();
    if (!name) throw new Error("Name the agent");
    const { picture, instructions } = input;
    // A shared agent has no key to keep; it is a new identity that carries
    // what was shared, as a brought-over one does.
    const agent = await this.add(
      type,
      async (native, destination, owner) => ({
        agent: await native.create(destination, owner, type, name),
        ...(instructions?.trim() ? { carry: { instructions } } : {}),
      }),
      {
        picture,
        ...(input.config !== undefined ? { config: input.config } : {}),
      },
    );
    return { agent, notes: [] };
  }

  /** Takes over an identity an earlier agent system saved. One deleted here
   * whose cleanup already archived it comes back unarchived where the owner
   * can, and otherwise says it is still archived. */
  private async portIdentity(
    source: PortSource,
    pubkey: string,
    type: string,
    given?: Binding,
    config?: unknown,
    scope?: string,
  ): Promise<Ported> {
    const binding = given ?? this.selectedBinding();
    if (scope && binding.scope !== scope)
      throw new Error(
        "The community changed. Reopen this conversation to connect.",
      );
    if (this.reclaiming.has(pubkey))
      throw new Error(
        "This agent is already being connected. Wait for that attempt to finish.",
      );
    let staged: AgentRecord | undefined;
    const notes: string[] = [];
    // Hold the identity before staging: another port must not observe an
    // optimistic store value whose write has not reached disk yet.
    try {
      await this.reclaim(pubkey);
      if (config !== undefined) {
        const kind = this.types().find(
          (entry) => entry.key === type && !entry.remote,
        );
        if (!kind) throw new Error("That agent type is not available");
        if (
          this.identities.some(
            (identity) => identity.pubkey === pubkey && !identity.deleted,
          )
        )
          throw new Error(
            "This agent has already been imported. Open its Settings to configure it.",
          );
        // Save the reviewed choices before installing the identity, so a failed
        // write cannot start an imported agent with unintended model defaults.
        const draft = { ...defaults(pubkey, kind), config };
        const text = recordText(draft);
        const kept = await this.storage.add(recordKey(pubkey), text);
        if (kept !== text)
          throw new Error(
            "This agent already has saved setup. Finish importing it from Agents, then review its Settings.",
          );
        staged = draft;
        this.importDrafts.set(pubkey, { type, record: draft });
      }
      const agent = await this.add(
        type,
        async (native, destination, owner) => {
          const ported = await native.port(
            source,
            pubkey,
            destination,
            owner,
            type,
          );
          if (staged) this.records = { ...this.records, [pubkey]: staged };
          notes.push(...(ported.notes ?? []));
          return ported;
        },
        config === undefined ? {} : { config, strict: true },
        binding,
      );
      this.importDrafts.delete(pubkey);
      await this.unarchiveHere(agent, binding, notes);
      return { agent, notes };
    } catch (error) {
      if (staged) {
        try {
          // Refresh adopts the durable draft if installation persisted before
          // rejecting. Keep it for a later refresh if native listing also fails.
          await this.refresh();
        } catch (recoveryError) {
          console.warn(
            "Imported agent setup recovery did not finish",
            recoveryError,
          );
        }
      }
      throw error;
    } finally {
      this.reclaiming.delete(pubkey);
    }
  }
  /** Unarchives an agent that came into the binding's community, as one
   * deleted or removed there may have been archived, noting what is left. */
  protected async unarchiveHere(
    agent: Agent,
    binding: Binding,
    notes: string[],
  ) {
    try {
      const done = await unarchive(binding.session.archives, agent.pubkey);
      this.setArchiveUnchecked(agent.key, false);
      if (!done) notes.push(stillArchived(agent.name));
    } catch (error) {
      console.warn(`Agent ${agent.name} archive state was not checked`, error);
      this.setArchiveUnchecked(agent.key, true);
      this.update();
      this.notify();
      notes.push(
        `Couldn't check whether ${agent.name} is archived in this community. Retry from its settings.`,
      );
    }
  }

  async portTeam({
    id,
    type,
  }: Readonly<{ id: string; type: string }>): Promise<TeamPort> {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    // Every member and the team land here, whatever is opened meanwhile.
    const binding = this.selectedBinding();
    const origin = this.selectedOrigin();
    const kind = this.types().find((entry) => entry.key === type);
    if (!kind) throw new Error("That agent type is not available");
    if (kind.remote)
      throw new Error("A hosted agent's key stays with its provider");
    const moved = () => this.selectedOrigin() !== origin;
    // As old Buzz has it now, not as the Import tab showed it.
    const found = await native.portable();
    if (moved()) throw new Error("Community changed");
    const old = found.teams.find((team) => team.id === id);
    if (!old) throw new Error("That team is no longer saved there");
    const live = this.liveRows();
    /** Its membership here, else one in another community. */
    const memberOf = (pubkey: string) =>
      live.find(
        (identity) => identity.pubkey === pubkey && yours(identity, binding),
      ) ?? live.find((identity) => identity.pubkey === pubkey);
    const members: string[] = [];
    const imported: Agent[] = [];
    const failed: { name: string; error: string }[] = [];
    const elsewhere: string[] = [];
    const foreign: string[] = [];
    const notes: string[] = [];
    const listed = new Set(found.agents.map((agent) => agent.pubkey));
    // Synced where this community syncs config, so every device imports the
    // same team.
    const home = this.newTeamHome(origin);
    const localId = await importedTeamId(old, binding.scope);
    const teamId = home
      ? await syncedTeamId({
          owner: binding.viewer,
          community: home,
          source: "old-buzz-team",
          sourceId: old.id,
        })
      : localId;
    const labels = publicKeyLabels(old.members.map(({ pubkey }) => pubkey));
    /** Whether an agent already here may be on the team, noting why not. */
    const fits = (here: AgentIdentity, name: string) => {
      if (yours(here, binding)) return true;
      // Its keys are another account's; neither can take it from the other.
      if (!ownedBy(here, binding)) foreign.push(name);
      // A synced team's members are in its home community only.
      else if (home)
        notes.push(`Add ${name} to ${hostOf({ relay: home })} first.`);
      // Kept to its own community's copy of the team, never moved here.
      else elsewhere.push(name);
      return false;
    };
    for (const member of old.members) {
      const name =
        member.name.trim() || (labels.get(member.pubkey) ?? member.pubkey);
      const here = memberOf(member.pubkey);
      if (here) {
        if (fits(here, name)) members.push(member.pubkey);
        continue;
      }
      if (!listed.has(member.pubkey)) {
        failed.push({ name, error: "No longer available in old Buzz" });
        continue;
      }
      // Checked with no wait before the import starts.
      if (moved()) {
        failed.push({ name, error: "Community changed" });
        continue;
      }
      try {
        const ported = await this.portIdentity(
          member.source,
          member.pubkey,
          type,
          binding,
        );
        const { agent } = ported;
        notes.push(...ported.notes);
        imported.push(agent);
        members.push(agent.pubkey);
      } catch (error) {
        failed.push({ name, error: message(error) });
      }
    }
    // Members an earlier import saved are judged as these were; one not
    // here now stays, as nothing shows it belongs to anyone else.
    const judged = new Set(old.members.map(({ pubkey }) => pubkey));
    const saved = this.teamList.find((team) => team.id === localId);
    const kept = (saved?.members ?? []).filter((pubkey) => {
      const here = memberOf(pubkey);
      if (judged.has(pubkey)) return false;
      if (!here) return true;
      return fits(here, here.name || pubkey);
    });
    const result = { imported, failed, elsewhere, foreign, notes };
    // A saved team is rewritten so the members judged out leave it; a new
    // one is made only with members.
    if (!saved && !members.length) return result;
    if (home) {
      try {
        // An existing synced team keeps its name and instructions; a new one
        // takes the local copy's edits over old Buzz's text.
        await this.changeSyncedTeam(
          home,
          {
            id: teamId,
            name: saved?.name ?? old.name,
            instructions: saved?.instructions ?? old.instructions,
            members: [...kept, ...members],
          },
          { adopt: true },
        );
        // Templates follow an earlier import's local copy before it goes.
        if (saved) {
          channelTemplates.replaceTeam(saved.id, teamId);
          await this.writeTeams(this.teamList.filter((team) => team !== saved));
        }
      } catch (error) {
        notes.push(message(error));
        return { ...result, teamError: { name: old.name } };
      }
      const team = this.synced().find((entry) => entry.team.id === teamId);
      return { ...result, ...(team && { team: team.team }) };
    }
    try {
      const team = await this.writeImportedTeam(old, teamId, saved, [
        ...kept,
        ...members,
      ]);
      return { ...result, team };
    } catch (error) {
      console.warn(`Team ${old.name} was not saved`, error);
      return { ...result, teamError: { name: old.name } };
    }
  }

  /** Saves a new identity of `type` in the selected community, or `binding`'s,
   * with the type's default settings, or the `config` it was made with,
   * adopting what a brought-over one carried. */
  protected async add(
    type: string,
    save: (
      native: AgentsNative,
      destination: string,
      owner: string,
    ) => Promise<Readonly<{ agent: AgentIdentity; carry?: Carry }>>,
    made: Readonly<{
      config?: unknown;
      picture?: string | undefined;
      strict?: true;
    }> = {},
    given?: Binding,
  ) {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const binding = given ?? this.selectedBinding();
    const kind = this.types().find((entry) => entry.key === type);
    if (!kind) throw new Error("That agent type is not available");
    if (kind.remote)
      throw new Error("A hosted agent's key stays with its provider");
    const settings = defaults("", kind);
    const { agent: identity, carry } = await save(
      native,
      relayOrigin(binding.origin),
      binding.viewer,
    );
    let record: AgentRecord = { ...settings, pubkey: identity.pubkey };
    try {
      if (made.config !== undefined)
        record = { ...record, config: made.config };
      if (carry && kind.adopt)
        record = { ...record, config: kind.adopt(carry, record.config) };
      await this.change(identity.pubkey, () => record);
    } catch (error) {
      // The agent exists either way; unsaved settings start from the defaults.
      if (made.strict)
        throw new Error(
          "The identity was imported, but its settings could not be saved. Open Agents → Settings to finish setup.",
          { cause: error },
        );
      console.warn(`Agent ${identity.name} settings were not saved`, error);
    }
    // Before the refresh, which publishes its profile with the picture. The
    // agent exists either way; its picture can be set again later.
    let shown: Member = { ...identity, key: identity.pubkey };
    const { picture } = made;
    if (picture)
      await native.setPicture(identity, picture).then(
        () => {
          shown = { ...shown, picture };
        },
        (error: unknown) =>
          console.warn(`Agent ${identity.name} picture was not saved`, error),
      );
    await this.refresh();
    const listed = this.identities.find(
      (member) =>
        !member.deleted &&
        member.pubkey === identity.pubkey &&
        member.relay === identity.relay,
    );
    return this.view(listed ?? shown, record);
  }

  protected selectedOrigin() {
    return originOf(this.communities.snapshot().selected ?? "");
  }

  /** The selected community's live binding, where agents are made. */
  protected selectedBinding() {
    const selected = this.communities.snapshot().selected;
    const binding = selected
      ? this.bound.get(originOf(selected) ?? "")?.binding
      : undefined;
    if (!binding) throw new Error("Connect to a community first");
    return binding;
  }
}
