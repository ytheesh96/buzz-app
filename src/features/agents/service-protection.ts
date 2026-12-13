// AgentsService methods: protection. A layer of the class in service.ts.
import { agentSubject } from "./config-channels";
import type { AgentIdentity } from "./native";
import type { AgentKey } from "./membership";
import type { AgentRecord } from "./store";
import {
  agentSender,
  mirrored,
  ownerSender,
  pendingSet,
  relayAttention,
  type AttentionSet,
} from "./attention-relay";
import {
  runnersOf,
  type Member,
  type Binding,
  attentionChannels,
  WRITTEN_MS,
} from "./service-helpers";
import { AgentsServiceConfig } from "./service-config";

export abstract class AgentsServiceProtection extends AgentsServiceConfig {
  /** Keeps one relay attention for each live agent whose attention is on the
   * relay, through its community's binding. */
  protected reconcileAttention(identities: readonly Member[]) {
    const wanted = new Map<AgentKey, { identity: Member; binding: Binding }>();
    for (const identity of identities) {
      const binding = this.bindingOf(identity);
      if (
        !identity.deleting &&
        binding &&
        this.alive(identity) &&
        this.recordOf(identity).attentionStorage === "relay"
      )
        wanted.set(identity.key, { identity, binding });
    }
    for (const [key, entry] of this.relayAttention)
      if (wanted.get(key)?.binding !== entry.binding) {
        entry.relay.dispose();
        this.relayAttention.delete(key);
        this.attentionLive.delete(key);
        this.attentionWritten.delete(key);
      }
    const native = this.native;
    for (const [key, { identity, binding }] of wanted) {
      const { session } = binding;
      const channels = attentionChannels(binding);
      if (this.relayAttention.has(key) || !native || !channels) continue;
      const relay = relayAttention({
        agent: identity.pubkey,
        find: (signal) =>
          channels.find(
            "agent-attention",
            agentSubject(identity.pubkey),
            signal,
          ),
        artifactSync: session.artifactSync,
        sync: (filter) => session.artifacts.sync(filter),
        follow: (channel, changed, revoked) =>
          session.artifacts.follow([channel], changed, () => revoked()),
        changed: (set) =>
          void this.applyRelaySet(key, set).then(
            () => {
              if (this.relayAttention.get(key)?.relay !== relay) return;
              // A set dropped while it was applied runs nothing: a resync or
              // lost access since then cleared it (Reading attention, step 5).
              if (relay.current() !== set) return;
              if (this.attentionLive.has(key)) return;
              this.attentionLive.add(key);
              this.update();
            },
            (error) =>
              console.warn(`Agent ${key} attention not applied`, error),
          ),
        reported: () => {
          // A dropped set runs nothing until a new one is applied.
          if (this.relayAttention.get(key)?.relay === relay && !relay.current())
            this.attentionLive.delete(key);
          this.update();
        },
        signal: binding.controller.signal,
      });
      this.relayAttention.set(key, { relay, binding });
    }
  }
  /** Mirrors `set` into the agent's record, still showing this device's
   * writes it does not show yet, until a minute after they were written. */
  protected applyRelaySet(key: AgentKey, set: AttentionSet) {
    return this.change(key, (saved) => {
      // A record that moved off the relay, or is gone, stays as it is.
      if (saved?.attentionStorage !== "relay") return saved as AgentRecord;
      // Nor does a set dropped or replaced while this change waited its turn.
      if (this.relayAttention.get(key)?.relay.current() !== set) return saved;
      const now = Date.now();
      const written = new Map(
        [...(this.attentionWritten.get(key) ?? [])].filter(
          ([, { at }]) => now - at < WRITTEN_MS,
        ),
      );
      const shown = pendingSet(set, saved, written);
      for (const slug of shown.settled) written.delete(slug);
      if (written.size) this.attentionWritten.set(key, written);
      else this.attentionWritten.delete(key);
      return mirrored(saved, shown.set);
    });
  }
  /** The relay head of `slug` in the agent's attention, when it is on the
   * relay: this device's own write until the live set shows it. */
  protected attentionRevision(key: AgentKey, slug: string) {
    if (this.records[key]?.attentionStorage !== "relay") return undefined;
    const head = this.relayAttention.get(key)?.relay.current()?.heads[slug]?.id;
    const own = this.attentionWritten.get(key)?.get(slug);
    return own?.heads.includes(head) ? own.head : head;
  }
  /** The relay attention an attention change of `key` saves to, and how
   * `writer` signs it there; throws when it can't be saved now. */
  protected relayWriter(key: AgentKey, writer: "agent" | "owner") {
    const entry = this.relayAttention.get(key);
    const identity = this.liveMember(key);
    const native = this.native;
    if (!entry || !identity || !native)
      throw new Error(
        "This agent's attention is on its community; connect to change it",
      );
    const { session, controller } = entry.binding;
    const read = session.snapshotRead;
    const artifacts = session.configArtifactWriter;
    if (!read || (writer === "owner" && !artifacts))
      throw new Error("This community can't save attention");
    return {
      attention: entry.relay,
      io: {
        read,
        send:
          writer === "owner" && artifacts
            ? ownerSender(artifacts, controller.signal)
            : agentSender((event) => native.publish(identity, event)),
      },
    };
  }
  /** Stops its sessions, then saves a protection change for every membership. */
  protected async changeProtection(
    pubkey: string,
    protecting: boolean,
    save: () => Promise<unknown>,
  ) {
    const members = this.identities.filter(
      (agent) => agent.pubkey === pubkey && !agent.deleted,
    );
    const agent = members[0];
    if (!agent) throw new Error("No such agent on this device");
    const type = this.types().find((type) => type.key === agent.type);
    if (!type?.retire)
      throw new Error(
        "This runtime cannot safely change protection while Buzz is open",
      );
    await runnersOf(this).retype(agent.key, agent.name, async () => {
      if (protecting)
        for (const member of members)
          if (await this.executions.inspect(member.key))
            throw new Error(
              "Plugin execution does not support protected agents",
            );
      for (const member of members) await type.retire?.(member.key);
      await save();
      await this.refresh();
    });
  }
  /** The owner's agents and defaults that plugin `provider` protects. Plugins
   * can change only their owner's, so a release covers no more. */
  private async protectedState(provider: string) {
    const owner = this.communities.snapshot().viewer;
    if (!owner) return { agents: [], defaults: undefined };
    const agents = new Map<string, AgentIdentity>();
    for (const agent of this.identities)
      if (
        !agent.deleted &&
        agent.owner === owner &&
        agent.protection?.provider === provider &&
        !agents.has(agent.pubkey)
      )
        agents.set(agent.pubkey, agent);
    const saved = await this.native?.protectionDefaults?.(owner);
    const defaults =
      saved?.defaults?.provider === provider
        ? { owner, revision: saved.revision }
        : undefined;
    return { agents: [...agents.values()], defaults };
  }
  async protectedBy(provider: string) {
    const { agents, defaults } = await this.protectedState(provider);
    const names = agents.map((agent) => agent.name);
    return defaults ? [...names, "new agents"] : names;
  }
  async releaseProtection(provider: string) {
    const { agents, defaults } = await this.protectedState(provider);
    if (!agents.length && !defaults) return;
    const native = this.native;
    const setProtection = native?.setProtection?.bind(native);
    const setDefaults = native?.setProtectionDefaults?.bind(native);
    if (!setProtection || !setDefaults)
      throw new Error("Native agent protection is unavailable");
    // Each agent's sessions stop before its binding clears, as any protection
    // change does; the first failure stops the release and the delete.
    for (const agent of agents)
      await this.changeProtection(agent.pubkey, false, () =>
        setProtection(
          agent.pubkey,
          agent.protectionRevision ?? 0,
          provider,
          null,
        ),
      );
    if (defaults)
      await setDefaults(defaults.owner, defaults.revision, provider, null);
  }
}
