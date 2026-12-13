// AgentsService methods: save. A layer of the class in service.ts.
import { isSynced } from "./agent-start";
import { type ConfigBase, type Side, changes, SIDES } from "./community-config";
import type { Saved } from "./config-writes";
import { notesOf } from "./plugin-notes";
import type { AgentIdentity } from "./native";
import type { AgentKey } from "./membership";
import type { AgentChange } from "./types";
import { type McpList, mcpStatus } from "./mcp-servers";
import {
  runnersOf,
  type Member,
  recordPicture,
  changed,
  settingsType,
  saveProblem,
} from "./service-helpers";
import { AgentsServiceRemoval } from "./service-removal";

export abstract class AgentsServiceSave extends AgentsServiceRemoval {
  /** A plugin's notes change only through `setNote` and its kin: any other
   * save keeps the agent's current ones. */
  save(
    key: AgentKey,
    change: AgentChange,
    onRevision?: (side: Side, revision: string) => void,
  ) {
    if (!change.config || typeof change.config !== "object")
      return this.saveAs(key, change, onRevision);
    // Its MCP servers change only through `setMcp` too: a save keeps the
    // list the owner published, and drops one they didn't, never signing it.
    const {
      pluginNotes: _,
      mcpServers: __,
      mcpPaused: ___,
      ...config
    } = change.config as {
      pluginNotes?: unknown;
      mcpServers?: unknown;
      mcpPaused?: unknown;
    };
    const live = this.liveAgent(key)?.config as
      | { mcpServers?: unknown; mcpPaused?: unknown }
      | undefined;
    const notes = notesOf(live);
    return this.saveAs(
      key,
      {
        ...change,
        config: {
          ...config,
          ...(notes && { pluginNotes: notes }),
          mcpServers: live?.mcpPaused ? undefined : live?.mcpServers,
        },
      },
      onRevision,
    );
  }
  async setMcp(key: AgentKey, list: McpList) {
    const agent = this.liveAgent(key);
    if (!agent) throw new Error("This agent isn't here");
    this.refuseUnfinishedRemoval(key);
    // A type without synced settings, like Pi, keeps its list on this device.
    const synced = this.types().find(
      (type) => type.key === agent.type,
    )?.syncedSettings;
    // Bound to its config channel too, or the save stays on this device.
    if (
      synced &&
      (!this.communityConfigs.get(this.configHome(agent)) ||
        !isSynced(this.configStore, this.configBinding(agent).settings))
    )
      throw new Error("MCP servers can be set once this agent's config syncs");
    const { mcpPaused: _, ...config } = agent.config as { mcpPaused?: unknown };
    await this.saveAs(key, { config: { ...config, mcpServers: list } });
  }
  currentMcp(key: AgentKey) {
    const agent = this.liveAgent(key);
    return agent ? mcpStatus(agent.config) : undefined;
  }
  /** Why a membership being removed, or one a Delete or Remove left half
   * done, can't be used: it stays stopped, with its config unbound, until the
   * removal finishes or is retried. */
  protected unfinishedRemoval(member: Member) {
    if (!member.deleting) return undefined;
    if (this.deleting.has(member.pubkey))
      return `${member.name} is being deleted.`;
    if (this.leaving.has(member.key))
      return `${member.name} is being removed from this community.`;
    return this.liveRows(member.pubkey).some((row) => !row.deleting)
      ? `${member.name}'s Remove from this community didn't finish. Remove it again to finish.`
      : `${member.name}'s Delete didn't finish. Delete it again to finish.`;
  }
  protected refuseUnfinishedRemoval(key: AgentKey) {
    const member = this.liveMember(key);
    const unfinished = member && this.unfinishedRemoval(member);
    if (unfinished) throw new Error(unfinished);
  }
  protected liveAgent(key: AgentKey) {
    const { agents, running } = this.snapshot();
    return [...agents, ...running].find((item) => item.key === key);
  }
  protected async saveAs(
    key: AgentKey,
    change: AgentChange,
    onRevision?: (side: Side, revision: string) => void,
  ) {
    const identity = this.liveMember(key);
    // A hosted agent's key is its pubkey.
    if (!identity)
      return this.exclusive(key, () => this.saveHosted(key, change));
    if (!this.native) throw new Error("No such agent on this device");
    this.refuseUnfinishedRemoval(key);
    const { pubkey } = identity;
    if (change.config !== undefined && runnersOf(this).transitioning(key))
      throw new Error(`${identity.name}'s provider is already changing`);
    const name = change.name?.trim();
    if (name === "") throw new Error("Name the agent");
    // Its config is its home record's, in every community; the rest is this
    // membership's own. Synced sides save to the relay first: an edit that
    // isn't saved there changes nothing here and stays in the editor.
    const home = key === pubkey;
    if (change.config !== undefined)
      await this.saveSynced(
        identity,
        change.config as object,
        change.base,
        onRevision,
      );
    if (!home && change.config !== undefined)
      await this.change(pubkey, (saved) =>
        changed(saved ?? this.settingsOf(identity), { config: change.config }),
      );
    const own = home ? change : { ...change, config: undefined };
    if (
      own.config !== undefined ||
      own.attention ||
      own.watchEnabled ||
      own.attentionEnabled !== undefined
    )
      await this.change(
        key,
        (saved) => changed(saved ?? this.recordOf(identity), own),
        undefined,
        own.attention || own.watchEnabled ? "owner" : undefined,
        true,
      );
    const picture =
      change.picture === undefined ? undefined : change.picture || null;
    const renamed = name !== undefined && name !== identity.name;
    const repictured =
      picture !== undefined && picture !== (identity.picture ?? null);
    if (renamed) await this.native.rename(pubkey, name);
    if (repictured) await this.native.setPicture(identity, picture);
    // Shows the new name or picture and publishes it as the agent's profile.
    if (renamed || repictured) await this.refresh();
  }

  /** Why `identity`'s synced settings can't be revised here: their head
   * names another type. */
  protected otherType(identity: AgentIdentity) {
    const settings = this.configBinding(identity).settings;
    const head = settings && this.configStore.state(settings.subject).head;
    const named = head && settingsType(head);
    return named && named !== identity.type
      ? `This agent's settings are for its ${named} type now; change its type here to edit them`
      : undefined;
  }

  /** Saves each synced side an edit changed as the next revision of the head
   * its editor opened; throws unless every one saved. */
  protected async saveSynced(
    identity: AgentIdentity,
    config: object,
    base: ConfigBase = this.editorConfig(identity, config)?.base ?? {},
    onRevision?: (side: Side, revision: string) => void,
    only?: Side,
  ) {
    const live = this.communityConfigs.get(this.configHome(identity));
    const binding = this.configBinding(identity);
    const agent = this.configAgent(identity, config);
    const applies = (side: Side) =>
      (!only || side === only) && (side === "instructions" || !!agent.schema);
    this.refuseWhileMoving(identity, applies);
    const edited = SIDES.filter((side) => {
      const subject = binding[side]?.subject;
      return (
        subject &&
        isSynced(this.configStore, binding[side]) &&
        applies(side) &&
        changes(
          side,
          agent,
          config,
          this.configStore.state(subject).head,
          identity.owner,
        )
      );
    });
    if (!edited.length) return;
    const typed = edited.includes("settings") && this.otherType(identity);
    if (typed) throw new Error(typed);
    if (!live) throw new Error("Connect to the community to save");
    // Its editor showed no copy to revise, so the edit can't be based on it.
    const problem = this.editorConfig(identity, config)?.problem;
    if (
      problem &&
      edited.some((side) => {
        const subject = binding[side]?.subject;
        return !!subject && this.configStore.state(subject).state !== "present";
      })
    )
      throw new Error(problem);
    const saved = await live.save(
      agent,
      config,
      only ? { [only]: base[only] } : base,
    );
    for (const side of SIDES) {
      const result = saved[side];
      if (result?.status === "saved") onRevision?.(side, result.head.id);
    }
    const failures = (Object.values(saved) as Saved[]).flatMap((result) =>
      result.status === "saved" ? [] : [saveProblem(result)],
    );
    // Not bound here yet, or not opened by the editor: nothing was sent.
    if (edited.some((side) => !saved[side]))
      failures.push("This agent's config isn't synced here yet; try again");
    if (failures.length) throw new Error(failures.join(" "));
  }
  /** Saved now, an edit would land in the local copy being moved and never
   * be sent, so it stays in its editor until the move is confirmed. */
  protected refuseWhileMoving(
    identity: AgentIdentity,
    applies: (side: Side) => boolean = () => true,
  ) {
    const binding = this.configBinding(identity);
    if (
      SIDES.some((side) => applies(side) && binding[side]?.mode === "migrating")
    )
      throw new Error(
        "This agent's config is moving to the community; try again shortly",
      );
  }
  /** A hosted agent's name and picture are its provider's to publish; the app
   * then lists it under them. Its settings are the provider's, not saved here. */
  private async saveHosted(pubkey: string, change: AgentChange) {
    const { agent, remote, origin, binding } = this.hosted(pubkey);
    if (
      change.config !== undefined ||
      change.attention ||
      change.watchEnabled ||
      change.attentionEnabled !== undefined
    )
      throw new Error("A hosted agent's settings save through its provider");
    const name = change.name === undefined ? agent.name : change.name.trim();
    if (!name) throw new Error("Name the agent");
    const picture =
      change.picture === undefined
        ? agent.picture
        : recordPicture(change.picture ?? undefined);
    if (change.picture && !picture)
      throw new Error("A hosted agent's picture is an HTTPS image URL");
    // The provider can replace a picture but not clear one yet; listing the
    // agent without it would hide a picture its profile still shows.
    if (agent.picture && change.picture !== undefined && !change.picture)
      throw new Error(
        "A hosted agent's picture can't be removed yet; choose another picture",
      );
    if (name === agent.name && picture === agent.picture) return;
    await remote.profile({
      pubkey,
      community: agent.relay,
      name,
      ...(picture ? { picture } : {}),
      signal: binding.controller.signal,
    });
    await this.writeListing(origin, binding, {
      pubkey,
      name,
      ...(picture ? { picture } : {}),
      runtime: agent.type,
      prior: this.rowOf(origin, pubkey)?.prior,
    });
  }
}
