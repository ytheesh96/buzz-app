// AgentsService methods: config. A layer of the class in service.ts.
import type { Subject } from "./agent-config";
import { isSynced, resolveStart } from "./agent-start";
import {
  type ConfigAgent,
  type ConfigBase,
  type Side,
  SIDE_TYPE,
  SIDES,
} from "./community-config";
import { teamSources } from "./team-config";
import { relayPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import type { AgentIdentity, Carry } from "./native";
import { agentKey, type AgentKey } from "./membership";
import type { AgentRecord } from "./store";
import { gatewayRoutes } from "./gateway/route";
import type { Agent, ConfigBinding, RegisteredAgentType } from "./types";
import {
  type Member,
  EMPTY,
  originOf,
  defaults,
  homeOf,
  storedOrigin,
  blank,
} from "./service-helpers";
import { AgentsServiceTeams } from "./service-teams";

export abstract class AgentsServiceConfig extends AgentsServiceTeams {
  /** The membership of this key, unless it was deleted. */
  protected liveMember(key: AgentKey) {
    return this.identities.find(
      (identity) => identity.key === key && !identity.deleted,
    );
  }
  /** Each row as a membership, with its key. */
  protected withKeys(rows: readonly AgentIdentity[]): readonly Member[] {
    return rows.map((row) =>
      Object.freeze({
        ...row,
        key: agentKey(
          row.pubkey,
          storedOrigin(row.relay) ?? row.relay,
          homeOf(row),
        ),
      }),
    );
  }
  /** The agent's home record, which keeps its config: as saved or, without
   * one, its type's defaults, kept in memory until a save stores them.
   * Without its type there are no defaults yet. */
  protected settingsOf({
    pubkey,
    type,
  }: Pick<AgentIdentity, "pubkey" | "type">) {
    const kind = this.types().find((entry) => entry.key === type);
    if (!this.records[pubkey] && kind)
      try {
        this.records = { ...this.records, [pubkey]: defaults(pubkey, kind) };
      } catch (error) {
        console.warn(`Agent type ${type} has invalid defaults`, error);
      }
    return this.records[pubkey] ?? blank(pubkey);
  }
  /** The membership's settings as its owner and agent see them: its own
   * attention, starting with none, and the agent's config. */
  protected recordOf(member: Member): AgentRecord {
    const settings = this.settingsOf(member);
    if (member.key === member.pubkey) return settings;
    const own = this.records[member.key] ?? blank(member.key);
    return { ...own, config: settings.config };
  }
  protected retypePlan(
    identity: AgentIdentity,
    source: RegisteredAgentType | undefined,
    kind: RegisteredAgentType,
  ) {
    const saved = this.settingsOf(identity);
    // Its synced fields are its config's, not the local copy's.
    const record = {
      ...saved,
      config:
        this.editorConfig(identity, saved.config as object)?.config ??
        saved.config,
    };
    const carry = source?.carry?.(record.config) ?? {};
    const { config } = kind.defaults();
    const adopted = kind.adopt ? kind.adopt(carry, config) : config;
    const kept = kind.carry?.(adopted) ?? {};
    const keys = (Object.keys(carry) as (keyof Carry)[]).filter(
      (key) => carry[key] !== undefined,
    );
    const moved = keys.filter((key) => kept[key] === carry[key]);
    const dropped = keys.filter((key) => kept[key] !== carry[key]);
    const destinationSettings = new Map(
      kind.describeMigration?.(adopted).map((setting) => [setting.id, setting]),
    );
    const settings =
      source
        ?.describeMigration?.(record.config)
        .filter((setting) => setting.isOverride)
        .flatMap((setting) => {
          const next = destinationSettings.get(setting.id);
          if (
            next &&
            setting.unchangedKey !== undefined &&
            setting.unchangedKey === next.unchangedKey
          )
            return [];
          return [
            {
              id: setting.id,
              label: setting.label,
              outcome: next ? ("reset" as const) : ("dropped" as const),
            },
          ];
        }) ?? [];
    return {
      record,
      adopted,
      preview: {
        config: adopted,
        moved,
        dropped,
        settings,
      },
    };
  }
  protected view(identity: Member, record: AgentRecord): Agent {
    const editor = this.editorConfig(identity, record.config as object);
    const executionBinding = this.executions.read(identity.key);
    const attentionProblem = this.attentionProblem(identity.key, record);
    return Object.freeze({
      key: identity.key,
      pubkey: identity.pubkey,
      name: identity.name,
      ...(identity.picture && { picture: identity.picture }),
      type: identity.type,
      owner: identity.owner,
      relay: identity.relay,
      place: "here",
      ...(identity.protection ? { protection: identity.protection } : {}),
      protectionRevision: identity.protectionRevision ?? 0,
      ...(executionBinding ? { executionBinding } : {}),
      attention: record.attention,
      skipped: record.skipped ?? EMPTY,
      timers: record.timers ?? EMPTY,
      ...(record.sourceRuns ? { sourceRuns: record.sourceRuns } : {}),
      attentionHistory: record.attentionHistory,
      attentionEnabled: this.attentionRuns(identity.key, record),
      ...(this.attentionPending(identity.key, record) && {
        attentionPending: true,
      }),
      ...(attentionProblem && { attentionProblem }),
      config: editor?.config ?? record.config,
      ...(editor && { configBase: editor.base }),
      ...(editor?.problem && { configProblem: editor.problem }),
      ...(this.archiveUnchecked(identity.key) && { archiveUnchecked: true }),
      ...(identity.deleting && { deleting: true }),
    });
  }
  /** What the agent starts with: its row, with each synced side's confirmed
   * copy over it. */
  /** The community whose config channel holds the agent's config: its home,
   * as every membership's row saved it, since that config applies in each
   * community it is in. Its other communities never discover, create or bind
   * one, so an Add can't split its config. */
  protected configHome(agent: Pick<Agent, "pubkey" | "relay">) {
    const row = this.identities.find(
      (member) => member.pubkey === agent.pubkey,
    );
    return row ? homeOf(row) : (originOf(agent.relay) ?? "");
  }
  /** Whether the agent is still a member of its home community. */
  private homeRemains(pubkey: string) {
    return this.liveRows(pubkey).some((row) => row.key === pubkey);
  }
  /** Which config sides the agent has synced: its home community's binding. */
  protected configBinding(
    agent: Pick<Agent, "pubkey" | "relay" | "owner">,
  ): ConfigBinding {
    const community = this.configHome(agent);
    const bound =
      this.bindingFor?.(agent as Agent) ??
      this.communityConfigs.get(community)?.binding(agent.pubkey) ??
      {};
    // A side once bound, or with a synced revision here, stays synced while
    // no channel is bound to it — after a restart, an archive, a channel
    // handover or with its home disconnected — so it starts from the copy
    // confirmed in its last channel, or blocks, never from the local row.
    const held = (side: Side) => {
      const unbound: Subject = {
        owner: agent.owner,
        community,
        subject: agent.pubkey,
        channel: "",
        type: SIDE_TYPE[side],
      };
      const channel = this.configStore.boundChannel(unbound);
      return channel !== undefined || this.configStore.hadVersion(unbound)
        ? {
            mode: "synced" as const,
            subject: { ...unbound, channel: channel ?? "" },
          }
        : undefined;
    };
    return Object.fromEntries(
      SIDES.flatMap((side) => {
        const entry = bound[side] ?? held(side);
        return entry ? [[side, entry]] : [];
      }),
    );
  }
  protected resolve(
    agent: Pick<Agent, "pubkey" | "relay" | "type" | "owner">,
    local: unknown,
  ) {
    const binding = this.configBinding(agent);
    const { settings, instructions } = binding;
    // Its config syncs only through its home membership: without one, no
    // channel keeps the confirmed copy current.
    if (Object.keys(binding).length && !this.homeRemains(agent.pubkey))
      return {
        ok: false as const,
        state: "unavailable" as const,
        reason: "This agent left the community that keeps its config",
      };
    const merge = this.types().find(
      (type) => type.key === agent.type,
    )?.syncedSettings;
    if (!merge && isSynced(this.configStore, settings))
      return {
        ok: false as const,
        state: "invalid" as const,
        reason: "This agent type has no synced settings",
      };
    return resolveStart({
      store: this.configStore,
      local: local as object,
      agentType: agent.type,
      owner: agent.owner,
      ...(settings && merge
        ? {
            settings: {
              ...settings,
              schema: merge.schema,
              withSynced: merge.withSynced as (
                config: object,
                synced: Readonly<Record<string, string>>,
              ) => object,
            },
          }
        : {}),
      ...(instructions ? { instructions } : {}),
      teams: teamSources(this.syncedTeams, agent.owner, agent.pubkey),
    });
  }
  /** For an agent whose config syncs: its row with each synced side's
   * confirmed copy, as editors show it and running agents use it, and those
   * heads as the base a Save revises. Undefined while every side is local. */
  protected editorConfig(identity: AgentIdentity, local: object) {
    const binding = this.configBinding(identity);
    const sides = SIDES.filter((side) =>
      isSynced(this.configStore, binding[side]),
    );
    if (!sides.length) return undefined;
    const base: ConfigBase = Object.fromEntries(
      sides.map((side) => {
        const subject = binding[side]?.subject;
        return [
          side,
          (subject && this.configStore.state(subject).head?.id) ?? null,
        ];
      }),
    );
    const resolved = this.resolve(identity, local);
    if (resolved.ok)
      return {
        config: resolved.config,
        base: Object.freeze(base),
        ...(resolved.synced && { synced: resolved.synced }),
      };
    // Without a usable confirmed copy, a synced side's local field is stale:
    // the editor shows the problem instead of it.
    const schema = this.configAgent(identity, local).schema ?? {};
    const stale = new Set(
      sides.flatMap((side) =>
        side === "instructions" ? ["instructions"] : Object.keys(schema),
      ),
    );
    return {
      config: Object.fromEntries(
        // Undefined while its type isn't registered here.
        Object.entries(local ?? {}).filter(([name]) => !stale.has(name)),
      ),
      base: Object.freeze(base),
      problem: resolved.reason,
    };
  }
  protected configAgent(
    agent: Pick<Agent, "pubkey" | "name" | "type">,
    config: object,
  ): ConfigAgent {
    return {
      pubkey: agent.pubkey,
      name: agent.name,
      type: agent.type,
      config,
      schema: this.types().find((type) => type.key === agent.type)
        ?.syncedSettings?.schema,
    };
  }
  protected archiveUnchecked(pubkey: string) {
    return this.unarchiving.has(pubkey) || undefined;
  }
  /** The live binding of the agent's community, if it has one now. */
  protected bindingOf({
    relay,
    owner,
  }: Pick<AgentIdentity, "relay" | "owner">) {
    const origin = originOf(relay);
    const binding = origin ? this.bound.get(origin)?.binding : undefined;
    return binding?.scope === relayPartition(origin ?? "", owner)
      ? binding
      : undefined;
  }
  /** Tells gateway routing each local membership and the community ID its
   * live relay session's transport read. Hosted agents never route there. */
  protected syncGateway(identities: readonly Member[]) {
    if (!gatewayRoutes.configured) return;
    const types = new Map(this.types().map((type) => [type.key, type]));
    const present = new Set<AgentKey>();
    for (const identity of identities) {
      const origin = originOf(identity.relay);
      if (identity.deleting || !origin || types.get(identity.type)?.remote)
        continue;
      const binding = this.bindingOf(identity);
      present.add(identity.key);
      gatewayRoutes.setMembership({
        key: identity.key,
        origin,
        owner: identity.owner,
        pubkey: identity.pubkey,
        community: binding && {
          id: binding.communityId,
          session: binding.session,
        },
      });
    }
    for (const key of this.gatewayKeys)
      if (!present.has(key)) gatewayRoutes.removeMembership(key);
    this.gatewayKeys = present;
  }
  /** Whether the agent stays running: it is the viewer's, and its community is
   * joined and not disconnected. A reconnect does not stop it. */
  protected alive({ relay, owner }: AgentIdentity) {
    const origin = originOf(relay);
    const entry = origin ? this.bound.get(origin) : undefined;
    return (
      owner === this.communities.snapshot().viewer &&
      !!entry &&
      entry.relay.snapshot().status !== "disconnected"
    );
  }
  /** A running agent, in any community. */
  protected agent(key: AgentKey) {
    return this.state.running.find((agent) => agent.key === key);
  }
  /** Drops the reload markers that hold `session`, once it is replaced. */
  protected forgetReload(session: RelaySession | undefined) {
    for (const [key, held] of this.reloaded)
      if (held === session) this.reloaded.delete(key);
  }
  /** Whether the running agent's community is reloading in place: still
   * connecting or retrying, not settled in a refusal or a final error. */
  protected reloading(key: AgentKey) {
    const agent = this.agent(key);
    const origin = agent && originOf(agent.relay);
    const snapshot = origin && this.bound.get(origin)?.relay.snapshot();
    return (
      !!snapshot &&
      agent.owner === this.communities.snapshot().viewer &&
      !!snapshot.reloading &&
      (snapshot.status !== "error" || !!snapshot.retrying)
    );
  }
  /** The agent, while its community's session is live to run it in. */
  protected ready(key: AgentKey) {
    const agent = this.agent(key);
    return agent && this.bindingOf(agent) ? agent : undefined;
  }

  /** Reads the agent list from native. Every change is made there first and
   * then read back here, so the list has one source; Retry reads it again. */
  async refresh() {
    if (!this.native) return;
    const turn = ++this.listed;
    await this.readList(this.native, turn);
    // A newer read replaced this one: wait until one at least as new lands.
    while (this.listSettled < turn)
      await new Promise<void>((resolve) => {
        this.listWaiters.push(resolve);
      });
  }

  protected settleList(turn: number) {
    if (turn > this.listSettled) this.listSettled = turn;
    for (const wake of this.listWaiters.splice(0)) wake();
  }
}
