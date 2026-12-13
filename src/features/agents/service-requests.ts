// AgentsService methods: requests. A layer of the class in service.ts.
import { connectExternalAgent } from "./external-bridge";
import type {
  AgentModelSettingsContext,
  AgentModelSettingsReadout,
} from "./model-settings";
import type { ExternalScope } from "./external-connection";
import { externalMcpEnabled } from "./external-connection";
import { isSynced } from "./agent-start";
import { type Side, SIDES } from "./community-config";
import {
  compactionProposalProblem,
  settingsProposalProblem,
} from "./settings-proposal";
import { ownerReads } from "./reads";
import { AgentInbox } from "./inbox";
import { publicKeyLabels } from "../../shared/identity/public-key";
import type { ClassifierAvailability } from "./attention-objects";
import { pubkeyOf, type AgentKey } from "./membership";
import type { Team } from "./store";
import { visibleTeams } from "./visible-teams";
import type {
  Agent,
  AgentReadout,
  AgentUpdate,
  AgentUpdateRequest,
  NewAgent,
  TeamReadout,
} from "./types";
import {
  runnersOf,
  type Member,
  originOf,
  CommunityChanged,
  recordPicture,
  wssOf,
  message,
} from "./service-helpers";
import { AgentsServiceAttention } from "./service-attention";

export abstract class AgentsServiceRequests extends AgentsServiceAttention {
  /** The agents the notice names, and only they, are resumed or forgotten. */
  protected interruptedKeys() {
    return this.state.interrupted.map((agent) => agent.key);
  }
  handle(key: AgentKey) {
    const owner = this.ctx.pluginOwner;
    return owner && runnersOf(this).handle(key, owner.id);
  }
  canConnectExternal(key: AgentKey) {
    const handle = runnersOf(this).handle(key);
    return (
      externalMcpEnabled(this.communities.snapshot().selected) &&
      !!handle &&
      !handle.protection
    );
  }
  async connectExternal(
    key: AgentKey,
    signal: AbortSignal,
    connected: () => void,
    scopes: readonly ExternalScope[],
  ) {
    return connectExternalAgent(
      {
        ctx: this.ctx,
        communities: this.communities,
        runnerHandle: (target) =>
          runnersOf(this).handle(target, undefined, true),
        relay: (target) => this.relay(target),
        agent: (target) => this.agent(target),
        subscribe: (listener) => this.subscribe(listener),
        types: () => this.types(),
        tools: () => this.addedTools.snapshot(),
      },
      key,
      signal,
      connected,
      scopes,
    );
  }
  note(key: AgentKey, channelId: string, text: string, root?: string) {
    return runnersOf(this).note(key, channelId, text, root);
  }
  protected inbox(key: AgentKey) {
    const agent = this.agent(key);
    const binding = agent && this.bindingOf(agent);
    const owner = ownerReads(this.relay(key), pubkeyOf(key));
    const native = this.native;
    if (!agent || !binding?.session.relayAuthor || !owner || !native)
      return undefined;
    let inboxes = this.inboxes.get(binding);
    if (!inboxes) {
      inboxes = new Map();
      this.inboxes.set(binding, inboxes);
    }
    let inbox = inboxes.get(key);
    if (!inbox) {
      inbox = new AgentInbox(
        owner,
        agent.pubkey,
        binding.session.relayAuthor,
        async (filters) => {
          const current = () => {
            if (
              !runnersOf(this).runs(key) ||
              this.bindingOf(agent) !== binding ||
              !this.liveMember(key)
            )
              throw new Error("The agent is no longer running here");
          };
          current();
          const events = await native.query(agent, filters);
          current();
          return events;
        },
        binding.controller.signal,
      );
      inboxes.set(key, inbox);
    }
    return inbox;
  }

  async create({ type, name, picture, config, community }: NewAgent) {
    if (!name.trim()) throw new Error("Name the agent");
    // Checked against the store, not a rendered prop; every write below
    // reads the same selection in this same turn.
    if (
      community !== undefined &&
      originOf(community) !== this.selectedBinding().origin
    )
      throw new CommunityChanged();
    const remote = this.types().find((entry) => entry.key === type)?.remote;
    if (remote) {
      const listed = recordPicture(picture);
      if (picture && !listed)
        console.warn(`Agent ${name.trim()} picture is not an HTTPS image URL`);
      const binding = this.selectedBinding();
      const pending = this.unfinished.find(
        (setup) =>
          setup.type === type &&
          setup.name === name.trim() &&
          setup.relay === wssOf(binding.origin) &&
          setup.owner === binding.viewer,
      );
      if (pending) {
        if (config !== undefined || listed)
          await this.writeUnfinished(
            this.unfinished.map((setup) =>
              setup === pending
                ? {
                    ...setup,
                    ...(config !== undefined ? { config } : {}),
                    ...(listed ? { picture: listed } : {}),
                  }
                : setup,
            ),
          );
        return this.finish(pending.pubkey);
      }
      return this.provision(type, remote, name.trim(), listed, config);
    }
    return this.add(
      type,
      async (native, destination, owner) => ({
        agent: await native.create(destination, owner, type, name.trim()),
      }),
      { config, picture },
    );
  }
  async approveCreation(id: string, input: NewAgent) {
    const request = this.requests.find((item) => item.id === id);
    if (!request || this.approving.has(id))
      throw new Error("No such pending agent request");
    const binding = this.bindingOf({
      relay: request.community,
      owner: request.owner,
    });
    if (!binding || binding.controller.signal.aborted)
      throw new Error("Connect to the requesting community first");
    if (!input.name.trim()) throw new Error("Name the agent");
    // Local patch: a hosted type is made at its provider, as `create` does,
    // which uses the selected community.
    const hosted = this.types().find(
      (entry) => entry.key === input.type,
    )?.remote;
    if (hosted && this.selectedBinding().origin !== binding.origin)
      throw new Error("Switch to the requesting community first");
    this.approving.add(id);
    try {
      if (hosted) {
        const agent = await this.create(input);
        this.requests = this.requests.filter((item) => item.id !== id);
        this.notify();
        return agent;
      }
      const agent = await this.add(
        input.type,
        async (native, destination, owner) => ({
          agent: await native.create(
            destination,
            owner,
            input.type,
            input.name.trim(),
          ),
        }),
        input,
        binding,
      );
      this.requests = this.requests.filter((item) => item.id !== id);
      this.notify();
      return agent;
    } finally {
      this.approving.delete(id);
    }
  }
  async approveUpdate(id: string, input: NewAgent, opened?: Agent) {
    const request = this.updates.find((item) => item.id === id);
    if (!request || this.approving.has(id))
      throw new Error("No such pending agent request");
    // The agent as it is in the community that asked.
    const identity = this.identities.find(
      (member) =>
        member.pubkey === request.agent &&
        member.owner === request.owner &&
        originOf(member.relay) === request.community &&
        !member.deleted,
    );
    // Local patch: a hosted agent's change saves through its provider.
    if (!identity) return this.approveHostedUpdate(request, input);
    if (identity.deleting)
      throw new Error(`${request.agentName} no longer exists`);
    const binding = this.bindingOf(identity);
    if (!binding || binding.controller.signal.aborted)
      throw new Error("Connect to the agent's community first");
    const current = this.view(identity, this.recordOf(identity));
    let progress = this.updateProgress.get(id);
    if (request.settings) {
      if (
        !opened ||
        current.key !== opened.key ||
        current.type !== (progress?.type ?? opened.type) ||
        current.name !== (progress?.name ?? opened.name) ||
        current.picture !== (progress ? progress.picture : opened.picture) ||
        current.protectionRevision !== opened.protectionRevision ||
        JSON.stringify(current.executionBinding) !==
          JSON.stringify(opened.executionBinding) ||
        (progress
          ? JSON.stringify(this.settingsOf(identity).config) !==
            JSON.stringify(progress.localConfig)
          : JSON.stringify(current.config) !== JSON.stringify(opened.config)) ||
        SIDES.some(
          (side) =>
            current.configBase?.[side] !==
            (progress?.base ?? opened.configBase)?.[side],
        )
      )
        throw new Error(
          "The agent changed while this review was open. Close it and ask for a new proposal.",
        );
      if (!progress?.saved.has("Harness")) {
        const proposedType = request.type ?? request.agentType;
        const support = this.types().find(
          (kind) => kind.key === proposedType,
        )?.settingsProposal;
        const problem = settingsProposalProblem(
          request.settings,
          current,
          current.executionBinding,
          support,
          request.agentType,
        );
        if (problem) throw new Error(problem);
      }
      progress ??= {
        base: { ...opened.configBase },
        localConfig: this.settingsOf(identity).config,
        type: current.type,
        name: current.name,
        picture: current.picture,
        saved: new Set(),
      };
      this.updateProgress.set(id, progress);
    }
    const { type, name, picture, config } = input;
    this.updateKind(identity, {
      name,
      type,
      ...(type === (request.type ?? request.agentType) &&
        request.settings && { settings: request.settings }),
    });
    const { key } = identity;
    const retyped = type !== identity.type;
    this.approving.add(id);
    try {
      const recordRevision = (side: Side, revision: string) => {
        if (!progress) return;
        progress.base[side] = revision;
        progress.saved.add(side === "settings" ? "Settings" : "Instructions");
      };
      if (retyped) {
        await this.retype(
          key,
          type,
          config === undefined ? undefined : { config },
          progress?.base,
          recordRevision,
        );
        if (progress) {
          progress.type = type;
          progress.localConfig = this.settingsOf(identity).config;
          progress.saved.add("Harness");
        }
      }
      if (progress) {
        if (!retyped && config !== undefined) {
          await this.save(key, { config, base: progress.base }, recordRevision);
          progress.localConfig = this.settingsOf(identity).config;
          progress.saved.add("Settings");
        }
        await this.save(key, { name });
        if (name !== current.name) progress.saved.add("Name");
        progress.name = name.trim();
        if (picture) {
          await this.save(key, { picture });
          if (picture !== current.picture) progress.saved.add("Picture");
          progress.picture = picture;
        }
      } else {
        await this.save(key, {
          name,
          ...(picture && { picture }),
          ...(!retyped && config !== undefined && { config }),
        });
      }
      this.updateProgress.delete(id);
      this.updates = this.updates.filter((item) => item.id !== id);
      this.notify();
    } catch (error) {
      if (!progress?.saved.size) throw error;
      throw new Error(
        `Saved so far: ${[...progress.saved].join(", ")}. ${message(error)}. You can retry Save.`,
      );
    } finally {
      this.approving.delete(id);
    }
  }
  /** Local patch: saves an owner-reviewed change to a hosted agent, as its
   * own tabs would: a new name through its provider's profile, and new
   * instructions through its provider, only when the request proposed them.
   * Its type and other settings don't change this way. */
  private async approveHostedUpdate(
    request: AgentUpdateRequest,
    { type, name, config }: NewAgent,
  ) {
    const agent = this.state.agents.find(
      (entry) =>
        entry.pubkey === request.agent &&
        entry.place === "hosted" &&
        originOf(entry.relay) === request.community,
    );
    if (!agent || agent.deleting)
      throw new Error(`${request.agentName} no longer exists`);
    if (type !== agent.type)
      throw new Error("A hosted agent's type can't change here");
    const kind = this.types().find((entry) => entry.key === agent.type);
    const instructions =
      request.instructions === undefined
        ? undefined
        : config !== undefined && kind?.carry
          ? (kind.carry(config).instructions ?? "")
          : request.instructions;
    const hosted =
      instructions === undefined
        ? undefined
        : this.hostedInstructions(agent.pubkey);
    if (instructions !== undefined && !hosted)
      throw new Error(`${agent.name}'s instructions can't be changed here`);
    this.approving.add(request.id);
    try {
      if (hosted && instructions !== undefined) {
        const current = await hosted.get();
        if (current !== instructions) await hosted.set(instructions, current);
      }
      if (name.trim() && name.trim() !== agent.name)
        await this.save(agent.pubkey, { name });
      this.updates = this.updates.filter((item) => item.id !== request.id);
      this.notify();
    } finally {
      this.approving.delete(request.id);
    }
  }
  async approveTeamUpdate(
    id: string,
    { name, instructions }: Pick<Team, "name" | "instructions">,
  ) {
    const request = this.teamUpdates.find((item) => item.id === id);
    if (!request || this.approving.has(id))
      throw new Error("No such pending team request");
    const team = this.allTeams().find((item) => item.id === request.team);
    if (!team) throw new Error("That team no longer exists");
    const { base } = request;
    if (
      team.revision !== base.revision ||
      team.name !== base.name ||
      team.instructions !== base.instructions
    )
      throw new Error(
        "The team changed since this was proposed; close this and ask again",
      );
    this.approving.add(id);
    try {
      await this.saveTeam({
        id: team.id,
        opened: team,
        name,
        instructions,
        members: team.members,
      });
      this.teamUpdates = this.teamUpdates.filter((item) => item.id !== id);
      this.notify();
    } finally {
      this.approving.delete(id);
    }
  }
  protected pendingRequests() {
    return this.requests.length + this.updates.length + this.teamUpdates.length;
  }
  /** The community `agent` asks from. */
  protected callerOrigin(agent: Agent) {
    const binding = this.bindingOf(agent);
    if (!binding || !this.liveMember(agent.key))
      throw new Error("The requesting agent is no longer available");
    return binding.origin;
  }
  /** The teams the Agents page shows in `agent`'s community. */
  protected callerTeams(agent: Agent) {
    return visibleTeams(this, this.callerOrigin(agent));
  }
  async readModelSettings(key: AgentKey): Promise<AgentModelSettingsReadout> {
    const identity = this.liveMember(key);
    if (!identity) return { unavailable: "No such agent on this device" };
    const unfinished = this.unfinishedRemoval(identity);
    if (unfinished) return { unavailable: unfinished };
    return (await this.agentReadout(identity)).modelSettings;
  }
  protected async agentReadout(identity: Member): Promise<AgentReadout> {
    const kind = this.types().find((type) => type.key === identity.type);
    const saved = this.settingsOf(identity);
    const editor = this.editorConfig(identity, saved.config as object);
    const config = editor?.config ?? saved.config;
    const confirmed = editor && "synced" in editor ? editor.synced : undefined;
    const side = this.configBinding(identity).instructions;
    const synced = !!side && isSynced(this.configStore, side);
    const head = synced ? this.configStore.state(side.subject).head : undefined;
    let execution: AgentModelSettingsContext["execution"] = "local";
    if (kind?.execution) {
      try {
        execution = (await this.executions.inspect(identity.key))
          ? "remote"
          : "local";
      } catch {
        execution = "unavailable";
      }
    }
    const base = {
      pubkey: identity.pubkey,
      name: identity.name,
      type: identity.type,
      modelSettings: editor?.problem
        ? { unavailable: "Its synced config could not be read" }
        : kind?.readModelSettings
          ? kind.readModelSettings(config, {
              execution,
              ...(confirmed && { synced: confirmed }),
            })
          : { unavailable: "Its type does not expose model settings here" },
    };
    // Synced instructions that are deleted, invalid or unreadable are not
    // empty ones.
    if (synced && editor?.problem)
      return { ...base, unavailable: editor.problem };
    return {
      ...base,
      instructions: kind?.adopt
        ? (kind.carry?.(config).instructions ?? "")
        : null,
      synced,
      ...(head && { revision: head.id }),
    };
  }
  protected teamReadout(team: Team): TeamReadout {
    const labels = publicKeyLabels(new Set(team.members));
    return {
      id: team.id,
      name: team.name,
      instructions: team.instructions,
      members: team.members.map((pubkey) => ({
        pubkey,
        name: this.liveRows(pubkey)[0]?.name || (labels.get(pubkey) ?? pubkey),
      })),
      synced: !!team.revision,
      ...(team.revision && { revision: team.revision }),
    };
  }
  /** The type `change` leaves the agent with, refusing what it cannot apply. */
  protected updateKind(identity: Member, change: AgentUpdate) {
    if (change.name !== undefined && !change.name.trim())
      throw new Error("Name the agent");
    const kind = this.types().find(
      (entry) => entry.key === (change.type ?? identity.type),
    );
    if (!kind) throw new Error("That agent type is not available");
    if (kind.remote)
      throw new Error("A hosted provider cannot take over a local agent key");
    if (change.instructions !== undefined && !kind.adopt)
      throw new Error(`${kind.title} agents have no instructions to change`);
    if (change.settings) {
      const { voice, apps } = change.settings;
      const support = kind.settingsProposal;
      if (!support)
        throw new Error(`${kind.title} does not accept settings proposals`);
      if (voice !== undefined && !support.voice)
        throw new Error(`${kind.title} does not offer a Huddle voice setting`);
      if (apps !== undefined && !support.apps)
        throw new Error(`${kind.title} does not offer a Codex apps setting`);
      const compactionProblem = compactionProposalProblem(
        change.settings,
        kind,
        Boolean(identity.protection),
      );
      if (compactionProblem) throw new Error(compactionProblem);
      const problem = settingsProposalProblem(
        change.settings,
        identity,
        this.executions.read(identity.key),
        support,
      );
      if (problem) throw new Error(problem);
    }
    return kind;
  }
  /** Whether watch classifiers can run on this device: the selected
   * decision provider is ready. */
  classifier(): ClassifierAvailability {
    return this.state.classifier;
  }
  protected availability(): ClassifierAvailability {
    return this.decisions?.status() === "ready" ? "available" : "unavailable";
  }
  protected updateClassifier() {
    const classifier = this.availability();
    if (this.state.classifier === classifier) return;
    this.state = Object.freeze({ ...this.state, classifier });
    this.notify();
  }
}
