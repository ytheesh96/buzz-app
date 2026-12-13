// AgentsService methods: sessions. A layer of the class in service.ts.
import { ownerReads } from "./reads";
import { type CancelTurnStatus, ControlUnanswered } from "./agent-control";
import {
  assignConversationFolder as assignFolder,
  ALREADY_STARTED,
  conversationFolder as storedFolder,
  conversationKey,
} from "./conversation-folders";
import {
  conversationInstructions as storedInstructions,
  setConversationInstructions as storeInstructions,
} from "./conversation-instructions";
import {
  checkedSections,
  conversationSections as storedSections,
  setConversationSections as storeSections,
  sectionsClaims,
  usableSections,
} from "./conversation-sections";
import { pluginSection } from "../agent-harness/sections";
import type { SectionChoices } from "../agent-harness/sections/choices";
import { replacedBy } from "../agent-harness/sections/compose";
import { ownerChoices } from "./prompt-sections";
import type { RelaySession } from "../relay/session";
import { pubkeyOf, type AgentKey } from "./membership";
import { isHuddleRoom } from "../huddle/lifecycle";
import type {
  Agent,
  ConversationPick,
  HostedAttention,
  ConversationSection,
  HostedInstructions,
  RegisteredAgentType,
  SessionControlAction,
  SessionPlace,
  SessionState,
} from "./types";
import {
  runnersOf,
  type Binding,
  originOf,
  CONVERSATION_INSTRUCTIONS_LIMIT,
  HOSTED_INSTRUCTIONS_CHANGED,
} from "./service-helpers";
import { AgentsServiceSync } from "./service-sync";

export abstract class AgentsServiceSessions extends AgentsServiceSync {
  /** Whether the agent's threads in the channel have sessions of their own,
   * apart from its channel-level conversation: only where its type says it
   * runs one session per thread, outside a DM, Solo chat or huddle room (whose
   * text turns harnesses run in the room's one session). Any type that
   * offers session controls gets this; one that does not keeps the channel
   * one conversation. A channel not known here yet is undefined, which the
   * tools also treat as one conversation. */
  protected threadsApart(agent: Agent, channelId: string) {
    const type = this.types().find((kind) => kind.key === agent.type);
    if (type?.sessionControls?.scope(agent) !== "thread") return false;
    const summary = this.channelOf(agent, { tags: [["h", channelId]] });
    if (!summary) return undefined;
    return (
      summary.channelType !== "dm" &&
      summary.channelType !== "solo" &&
      !isHuddleRoom(summary.description)
    );
  }
  protected sessionPlace(
    agent: Agent,
    type: RegisteredAgentType,
    source: SessionPlace,
  ): SessionPlace {
    const summary = this.channelOf(agent, { tags: [["h", source.channelId]] });
    const scope = type.sessionControls?.scope(agent);
    const isolated = this.sessionAdmissions.routed(
      agent.key,
      agent.type,
      source,
    );
    const whole =
      summary?.channelType === "solo" ||
      summary?.channelType === "dm" ||
      (!isolated && (scope === "channel" || scope === "community"));
    return {
      channelId: source.channelId,
      ...(!isolated && scope === "community" ? { community: true } : {}),
      ...(!whole && source.root
        ? {
            root: source.root,
            ...(isolated ? { isolated: true as const } : {}),
          }
        : {}),
    };
  }
  sessionState(key: AgentKey, place: SessionPlace): SessionState {
    // A hosted agent's provider runs its sessions: no runner here holds them.
    const shown = this.state.agents.find((item) => item.key === key);
    const kind = shown && this.types().find((item) => item.key === shown.type);
    if (shown && kind?.remote)
      return (
        kind.sessionControls?.state(
          shown,
          this.sessionPlace(shown, kind, place),
        ) ?? "unavailable"
      );
    const agent = this.agent(key);
    const type = agent && this.types().find((kind) => kind.key === agent.type);
    if (
      !agent ||
      (agent.protection && type?.protection !== true) ||
      !runnersOf(this).runs(key) ||
      runnersOf(this).transitioning(key)
    )
      return "unavailable";
    return (
      type?.sessionControls?.state(
        agent,
        this.sessionPlace(agent, type, place),
      ) ?? "unavailable"
    );
  }
  async savePick(
    key: AgentKey,
    place: SessionPlace,
    pick: ConversationPick | null,
  ) {
    // Only the selected community's agent, as its composer shows it.
    const agent = this.state.agents.find((item) => item.key === key);
    const type = agent && this.types().find((kind) => kind.key === agent.type);
    if (!agent || !type?.savePick) return false;
    await type.savePick(agent, this.sessionPlace(agent, type, place), pick);
    return true;
  }
  async session(
    key: AgentKey,
    place: SessionPlace,
    action: SessionControlAction,
  ) {
    // Only the selected community's agent, as its composer shows it.
    const shown = () => this.state.agents.find((agent) => agent.key === key);
    const agent = shown();
    const type = agent && this.types().find((kind) => kind.key === agent.type);
    if (
      !agent ||
      !type?.sessionControls ||
      this.sessionState(key, place) === "unavailable"
    )
      throw new Error(
        "Use session controls in the Buzz app that runs this agent.",
      );
    if (type.remote) {
      await type.sessionControls.run(
        agent,
        this.sessionPlace(agent, type, place),
        action,
      );
      return;
    }
    await runnersOf(this).control(key, async () => {
      const current = shown();
      if (current?.type !== agent.type || !this.types().includes(type))
        throw new Error("The agent's harness changed. Try again.");
      const actual = this.sessionPlace(current, type, place);
      await type.sessionControls?.run(
        current,
        actual,
        action,
        type.sessionAdmission
          ? (change) =>
              this.sessionAdmissions.reset(key, current.type, actual, change)
          : undefined,
      );
    });
  }

  async assignConversationFolder(
    key: AgentKey,
    place: SessionPlace,
    path: string,
  ) {
    const host = this.ctx.host;
    if (!this.ctx.pluginOwner || !host?.resolveDirectory)
      throw new Error("Only a desktop plugin assigns a conversation folder");
    const { scope, agent, conversation } = this.folderPlace(key, place);
    const type = this.types().find((kind) => kind.key === agent.type);
    if (!type?.conversationFolders)
      throw new Error(
        `${type?.title ?? "This"} agents do not support conversation folders`,
      );
    if (await this.executions.inspect(key))
      throw new Error(
        "Conversation folders are unavailable for agents on an execution target",
      );
    // Harnesses run a DM or Solo chat as one conversation, so a root would
    // name a conversation that never runs. They key a huddle room's
    // conversations differently, so none gets a folder.
    const reads = ownerReads(this.relay(key), pubkeyOf(key));
    const channel = await reads?.channel(place.channelId);
    if (isHuddleRoom(channel?.about))
      throw new Error("Conversation folders are unavailable in a huddle");
    if (await this.rootInWhole(key, agent.owner, place))
      throw new Error(
        "A DM or Solo chat is one conversation: give its folder without a root",
      );
    // With the calling plugin's own file access, which the host checks.
    const folder = await host.resolveDirectory(path, { create: false });
    // Its session's history stays where it began, so a folder given later
    // would start it over.
    if (!storedFolder(this.storage, scope, key, conversation)) {
      await type.sessions?.ready?.(key, conversation);
      if (
        type.sessions
          ?.list(key)
          .some(
            (session) =>
              !session.community &&
              conversationKey(session.channelId, session.root) === conversation,
          ) ||
        (await type.sessions?.history?.(agent, conversation))
      )
        throw new Error(ALREADY_STARTED);
    }
    return assignFolder(this.storage, scope, key, conversation, folder);
  }
  conversationFolder(key: AgentKey, place: SessionPlace) {
    try {
      const { scope, conversation } = this.folderPlace(key, place);
      return storedFolder(this.storage, scope, key, conversation);
    } catch {
      return undefined;
    }
  }
  async setConversationInstructions(
    key: AgentKey,
    place: SessionPlace,
    text: string,
  ) {
    const plugin = this.ctx.pluginOwner?.id;
    if (!plugin)
      throw new Error("Only a plugin sets conversation instructions");
    if (typeof text !== "string")
      throw new Error("Conversation instructions need text");
    const trimmed = text.trim();
    if (
      new TextEncoder().encode(trimmed).length > CONVERSATION_INSTRUCTIONS_LIMIT
    )
      throw new Error(
        `Conversation instructions are over ${CONVERSATION_INSTRUCTIONS_LIMIT} bytes`,
      );
    const { scope, conversation } = await this.instructionsPlace(key, place);
    await storeInstructions(
      this.storage,
      scope,
      key,
      conversation,
      plugin,
      trimmed,
    );
  }
  async conversationInstructions(key: AgentKey, place: SessionPlace) {
    try {
      const { scope, conversation } = await this.instructionsPlace(key, place);
      return (
        storedInstructions(this.storage, scope, key, conversation)?.text ||
        undefined
      );
    } catch {
      return undefined;
    }
  }
  async setConversationSections(
    key: AgentKey,
    place: SessionPlace,
    sections: Readonly<Record<string, string>>,
  ) {
    const owner = this.ctx.pluginOwner;
    if (!owner) throw new Error("Only a plugin sets conversation sections");
    const checked = checkedSections(sections, owner.agentPromptSections ?? []);
    const { scope, agent, conversation } = await this.instructionsPlace(
      key,
      place,
      "sections",
    );
    const type = this.types().find((kind) => kind.key === agent.type);
    if (!type?.conversationSections)
      throw new Error(
        `${type?.title ?? "This"} agents do not support conversation sections`,
      );
    if (this.communityWide(agent))
      throw new Error(
        "A community session has one prompt for every conversation, so it takes no conversation sections",
      );
    // A save that is still being written claims the conversation too, and a
    // removal frees it only once it is saved.
    const claims = sectionsClaims(this.storage, scope, key, conversation);
    if (
      [...claims].some(
        (plugin) =>
          plugin !== owner.id &&
          // Also while it starts, updates or failed to start: it is still on.
          this.ctx.pluginStatus.on?.(plugin),
      )
    )
      throw new Error("Another plugin manages this conversation");
    await storeSections(
      this.storage,
      scope,
      key,
      conversation,
      owner.id,
      checked,
    );
  }
  async conversationSections(key: AgentKey, place: SessionPlace) {
    const owner = this.ctx.pluginOwner;
    if (!owner) return undefined;
    try {
      const { scope, agent, conversation } = await this.instructionsPlace(
        key,
        place,
        "sections",
      );
      const saved = storedSections(this.storage, scope, key, conversation);
      if (saved?.plugin !== owner.id) return undefined;
      const usable = this.pluginSections(agent, saved);
      const choices = { owner: ownerChoices(this.storage) };
      return Object.fromEntries(
        Object.entries(saved.sections).map(
          ([id, text]): [string, ConversationSection] => {
            // A record can name a section by an ID it had before a rename.
            const current = pluginSection(id)?.id ?? id;
            const reason = agent.protection
              ? "protected"
              : this.communityWide(agent)
                ? "community"
                : replacedBy(current, choices)
                  ? "owner"
                  : current === "working-location" && this.executions.read(key)
                    ? "target"
                    : undefined;
            return [
              id,
              reason
                ? { text, applied: false, reason }
                : { text, applied: current in usable },
            ];
          },
        ),
      );
    } catch {
      return undefined;
    }
  }
  /** Whether the agent's type, as it is now, builds a conversation's
   * sections into its prompt: not while one community session serves every
   * conversation, as a record keyed by one of them would reach the others. */
  private sectionsType(agent: Agent) {
    return (
      !!this.types().find((kind) => kind.key === agent.type)
        ?.conversationSections && !this.communityWide(agent)
    );
  }
  /** Whether the agent runs one session for its whole community. */
  private communityWide(agent: Agent) {
    return (
      this.types()
        .find((kind) => kind.key === agent.type)
        ?.sessionControls?.scope(agent) === "community"
    );
  }
  /** The texts of `saved` that the agent's prompt uses now: only while its
   * plugin is active, for the sections its manifest declares now and for an
   * agent type that supports them. An agent on an execution target gets no
   * Working location text, as no plugin can give its conversations their
   * own folders. */
  private pluginSections(
    agent: Agent,
    saved: NonNullable<ReturnType<typeof storedSections>>,
  ) {
    const declared =
      this.sectionsType(agent) &&
      this.ctx.pluginStatus.promptSections?.(saved.plugin);
    if (!declared) return {};
    const usable = usableSections(saved, declared);
    if (!this.executions.read(agent.key)) return usable;
    const { "working-location": _, ...elsewhere } = usable;
    return elsewhere;
  }
  /** The choices a prompt for the agent is built with now: the owner's and,
   * in the conversation its harness keys as `channelId` and `root`, the
   * texts of the plugin that manages it, as `pluginSections` keeps them. A
   * protected agent gets none of them: its owner is the principal of its
   * policy, and a plugin is not. Nor does a turn outside any conversation. */
  protected turnSections(
    agent: Agent,
    channelId?: string,
    root?: string,
  ): SectionChoices {
    const owner = ownerChoices(this.storage);
    const current = this.agent(agent.key) ?? agent;
    // A reconnecting relay keeps its scope, as a turn that starts then keeps
    // its conversation's folder.
    const scope = this.relay(agent.key)?.snapshot().scope;
    const saved =
      channelId && scope && !current.protection && this.sectionsType(current)
        ? storedSections(
            this.storage,
            scope,
            agent.key,
            conversationKey(channelId, root),
          )
        : undefined;
    const sections = saved && this.pluginSections(current, saved);
    return sections && Object.keys(sections).length
      ? { owner, plugin: { id: saved.plugin, sections } }
      : { owner };
  }
  /** Where the owner's local agent keeps a conversation's instructions, or
   * the `what` a plugin gave it, as its folder. A root for a conversation its
   * harness runs whole rejects: no turn would show them. So does a huddle
   * room, whose conversations harnesses key differently. */
  private async instructionsPlace(
    key: AgentKey,
    place: SessionPlace,
    what = "instructions",
  ) {
    const found = this.folderPlace(key, place, "instructions");
    const reads = ownerReads(this.relay(key), pubkeyOf(key));
    if (isHuddleRoom((await reads?.channel(place.channelId))?.about))
      throw new Error(`Conversation ${what} are unavailable in a huddle`);
    if (
      place.root &&
      (found.conversation === place.channelId ||
        (await this.rootInWhole(key, found.agent.owner, place)))
    )
      throw new Error(
        `This agent runs the channel as one conversation: give its ${what} without a root`,
      );
    return found;
  }
  /** The instructions a plugin gave the agent in the conversation its
   * harness keys as `channelId` and `root`. One removed from that channel
   * keeps none there: its turns say any it was shown no longer apply. */
  protected turnConversationInstructions(
    agent: Agent,
    channelId: string,
    root?: string,
  ) {
    const scope = ownerReads(this.relay(agent.key), pubkeyOf(agent.key))?.scope;
    const saved =
      scope &&
      storedInstructions(
        this.storage,
        scope,
        agent.key,
        conversationKey(channelId, root),
      );
    if (!saved) return undefined;
    return this.member(agent, { tags: [["h", channelId]] }) === false
      ? { ...saved, text: "" }
      : saved;
  }
  /** Whether `place` has a root in a DM or Solo chat. Harnesses run each as
   * one conversation, so the root would name one that never runs. */
  private async rootInWhole(key: AgentKey, owner: string, place: SessionPlace) {
    if (!place.root) return false;
    const reads = ownerReads(this.relay(key), pubkeyOf(key));
    return !!(
      (await reads?.channel(place.channelId))?.dm ||
      (await reads?.soloChat(
        owner,
        place.channelId,
        new AbortController().signal,
      ))
    );
  }
  /** Where the owner's local agent keeps a conversation's folder: keyed as
   * its harness keys the conversation's session. */
  private folderPlace(
    key: AgentKey,
    place: SessionPlace,
    purpose: "folder" | "instructions" = "folder",
  ) {
    const agent = this.agent(key);
    const type = agent && this.types().find((kind) => kind.key === agent.type);
    if (!agent || !this.liveMember(key) || type?.remote)
      throw new Error("No such local agent on this device");
    const scope = ownerReads(this.relay(key), pubkeyOf(key))?.scope;
    if (!scope) throw new Error("The agent's community is not connected");
    const session = type?.sessionControls?.scope(agent);
    if (purpose === "folder" && session === "community")
      throw new Error(
        "A community session uses the agent workspace, not a conversation folder",
      );
    const channel = session === "channel";
    return {
      scope,
      agent,
      conversation: conversationKey(
        place.channelId,
        channel ? undefined : place.root,
      ),
    };
  }

  /** Whether the owner can stop a hosted agent's turn: its provider can. A
   * hosted agent's key is its pubkey. */
  interruptible(
    pubkey: AgentKey,
    conversation?: RelaySession["agentActivity"],
    channelLevel?: string,
  ) {
    if (channelLevel !== undefined) {
      const binding = this.remoteStop(pubkey, conversation);
      const channels = binding?.session.channels;
      const summary =
        channels?.list().channels.find((item) => item.id === channelLevel) ??
        channels?.get?.(channelLevel);
      return summary?.channelType === "dm";
    }
    const agent = this.state.agents.find(
      (entry) =>
        entry.pubkey === pubkey &&
        entry.place === "hosted" &&
        !entry.unfinished,
    );
    return (
      !!this.types().find((entry) => entry.key === agent?.type)?.remote
        ?.interrupt || !!this.remoteStop(pubkey, conversation)
    );
  }
  /** The live session through which the owner can ask the device running
   * `pubkey` to stop it: the conversation's own, when it sends control
   * frames and the agent is the owner's there, listed elsewhere in its
   * community or proven by its telemetry. Never for an agent here or hosted,
   * which stop their own way. */
  private remoteStop(
    pubkey: string,
    conversation: RelaySession["agentActivity"] | undefined,
  ) {
    if (!conversation) return undefined;
    const listed = this.state.agents.filter((entry) => entry.pubkey === pubkey);
    if (listed.some((entry) => entry.place !== "elsewhere")) return undefined;
    const viewer = this.communities.snapshot().viewer;
    const binding = [...this.bound.values()].find(
      (entry) => entry.binding?.session.agentActivity === conversation,
    )?.binding;
    if (!binding?.session.agentControl || binding.viewer !== viewer)
      return undefined;
    const owned = listed.some(
      (entry) =>
        entry.owner === viewer &&
        !entry.unfinished &&
        this.bindingOf(entry) === binding,
    );
    return owned || conversation.reports(pubkey) ? binding : undefined;
  }
  hostedInstructions(pubkey: AgentKey): HostedInstructions | undefined {
    const agent = this.state.agents.find(
      (entry) => entry.pubkey === pubkey && entry.place === "hosted",
    );
    const provider = this.types().find((entry) => entry.key === agent?.type)
      ?.remote?.instructions;
    if (!provider) return undefined;
    const call = (signal?: AbortSignal) => {
      const { agent, binding } = this.hosted(pubkey);
      return {
        pubkey,
        community: agent.relay,
        signal: signal
          ? AbortSignal.any([signal, binding.controller.signal])
          : binding.controller.signal,
      };
    };
    return {
      get: (signal) => provider.get(call(signal)),
      async set(instructions, base, signal) {
        // No provider offers compare-and-swap, so read again just before
        // replacing. An edit saved between this read and the write can still
        // be lost; one saved before the owner acted cannot.
        if ((await provider.get(call(signal))) !== base)
          throw new Error(HOSTED_INSTRUCTIONS_CHANGED);
        await provider.set({ ...call(signal), instructions });
      },
    };
  }
  hostedAttention(pubkey: AgentKey): HostedAttention | undefined {
    const agent = this.state.agents.find(
      (entry) => entry.pubkey === pubkey && entry.place === "hosted",
    );
    const provider = this.types().find((entry) => entry.key === agent?.type)
      ?.remote?.attention;
    if (!provider) return undefined;
    const call = (signal?: AbortSignal) => {
      const { agent, binding } = this.hosted(pubkey);
      return {
        pubkey,
        community: agent.relay,
        signal: signal
          ? AbortSignal.any([signal, binding.controller.signal])
          : binding.controller.signal,
      };
    };
    return {
      get: (signal) => provider.get(call(signal)),
      set: (attention, expected, signal) =>
        provider.set({ ...call(signal), attention, expected }),
    };
  }
  /** Stops the hosted agent's turn in `place`; false when none was running. */
  async interrupt(
    pubkey: AgentKey,
    place: Readonly<{ channelId: string; threadRootId: string | null }>,
    conversation?: RelaySession["agentActivity"],
  ) {
    const elsewhere = this.remoteStop(pubkey, conversation);
    if (elsewhere) return this.interruptElsewhere(pubkey, elsewhere, place);
    const { agent, remote, binding } = this.hosted(pubkey);
    const { channelId, threadRootId } = place;
    if (!remote.interrupt || threadRootId === null)
      throw new Error("This agent can't be stopped here");
    return remote.interrupt({
      pubkey,
      community: agent.relay,
      channelId,
      threadRootId,
      signal: binding.controller.signal,
    });
  }

  /** Asks the device running the owner's agent to stop its turn in `place`.
   * A DM is one conversation on every host, so it names no thread. Anywhere
   * else a stop with no thread would reach the agent's turns in every
   * thread, so a top-level turn there isn't stopped. A Solo
   * chat keeps its thread: a host may run its threads as separate sessions,
   * and maps the thread to its one conversation when it doesn't. */
  private async interruptElsewhere(
    pubkey: string,
    binding: Binding,
    place: Readonly<{ channelId: string; threadRootId: string | null }>,
  ) {
    const control = binding.session.agentControl;
    if (!control) throw new Error("This agent can't be stopped here");
    const { signal } = binding.controller;
    const relay = this.bound.get(binding.origin)?.relay;
    const { channelId, threadRootId: root } = place;
    const dm = !!(await ownerReads(relay, pubkey)?.channel(channelId))?.dm;
    if (root === null && !dm)
      throw new Error("This agent can't be stopped here");
    const name =
      this.state.agents.find((entry) => entry.pubkey === pubkey)?.name ??
      binding.session.profiles.snapshot().get(pubkey)?.name ??
      "The agent";
    let status: CancelTurnStatus;
    try {
      status = await control.cancelTurn(
        pubkey,
        root === null || dm ? { channelId } : { channelId, threadRootId: root },
        signal,
      );
    } catch (error) {
      if (error instanceof ControlUnanswered)
        throw new Error(
          `${name} didn't respond. Its device may be offline or need an update.`,
        );
      throw error;
    }
    if (status === "ambiguous_target")
      throw new Error(
        "Its device runs a version too old to stop one thread. Update it there.",
      );
    return status === "sent";
  }

  /** A hosted agent shown now, its provider, and its community's live session. */
  protected hosted(pubkey: string) {
    const { agent, remote, origin, binding } = this.hostedListing(pubkey);
    if (agent.unfinished) throw new Error("Finish the agent's setup first");
    if (!remote) throw new Error("No such agent on this device");
    return { agent, remote, origin, binding };
  }
  /** A hosted agent shown now, finished or not, and its provider when its
   * type is installed: an unfinished setup's may not be. */
  protected hostedListing(pubkey: string) {
    const agent = this.state.agents.find(
      (entry) => entry.pubkey === pubkey && entry.place === "hosted",
    );
    const origin = agent && originOf(agent.relay);
    const binding = agent && this.bindingOf(agent);
    if (!agent || !origin || !binding)
      throw new Error("No such agent on this device");
    const remote = this.types().find(
      (entry) => entry.key === agent.type,
    )?.remote;
    return { agent, remote, origin, binding };
  }
  protected strand(scope: string, pubkey: string, error?: string) {
    const stranded = this.stranded.get(scope) ?? new Map<string, string>();
    if (error) stranded.set(pubkey, error);
    else if (!stranded.delete(pubkey)) return;
    if (stranded.size) this.stranded.set(scope, stranded);
    else this.stranded.delete(scope);
    this.update();
  }
}
