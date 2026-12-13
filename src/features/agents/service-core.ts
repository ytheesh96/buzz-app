// The agents service's state: every field, the constructor and the methods
// the layers share. service.ts lists the layers; each adds a group of methods.
import { createAgentWorkspaces } from "./agent-workspaces";
import { followUpQueue } from "../messages/follow-up-queue";
import { createSessionAdmissions } from "./session-admission";
import { createMentionPlacements } from "./mention-placement";
import type { MentionContextSource } from "./mention-context";
import { createAgentExecutions } from "./execution";
import { attentionSpend, attentionWakes } from "./attention-spend";
import { harnessKit } from "../agent-harness/kit";
import { repositoriesContext } from "../communities/repositories";
import { AgentProtectionService } from "../agent-protection/service";
import { createLocalAgentActivity } from "./local-activity";
import { bindKeepAwake } from "./keep-awake";
import { AgentConfigStore } from "./agent-config";
import type { CommunityConfig, ConfigBase } from "./community-config";
import { SyncedTeams } from "./team-config";
import { PanelSubview } from "../panels/PanelSubview";
import { AgentSaveButton } from "./AgentSaveButton";
import { useOpenTranscript } from "./OpenedConversation";
import { TranscriptPanel } from "./TranscriptPanel";
import {
  awaitRecommendation,
  candidatesFor,
  recommendationFinal,
  recommendationReady,
  type RecommendedPick,
} from "./recommended";
import { settingsProposalMatches } from "./settings-proposal";
import { AgentRunners } from "./runner";
import { CoreMemoryCache } from "./core-memory-cache";
import { createAgentHooks } from "./hooks";
import { ownerReads, readyOwnerReads, type AgentReads } from "./reads";
import type { AgentInbox } from "./inbox";
import { migrateAgentStorage } from "./migrate-storage";
import { migrateWatchFilters } from "./migrate-filter";
import { migrateWatchKeywords } from "./migrate-keywords";
import { agentStorage, executionStorage, type AgentStore } from "./state";
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";
import { channelTemplates, templateAgents } from "../channel-templates/local";
import { moveHome, TeamMoves, type SyncState } from "./team-migration";
import type { LocalAgentsSnapshot } from "./local";
import { communityDestination } from "../communities/destination";
import {
  prepareRemoteAgentAuthorization,
  type NipOaAuthorization,
} from "../host/service";
import { hasEventProof, type RelayEvent } from "../relay/events";
import { type ModelRouter, setModelRouters } from "./model-routes";
import { channelTabs } from "../../bundled/channels/useChannelTabState";
import type { RelaySession } from "../relay/session";
import { INVOCATION_INTENT_VERSION } from "../relay/contracts";
import type { Decisions } from "../decisions/service";
import { nativeAgents, type AgentIdentity, type AgentsNative } from "./native";
import { pubkeyOf, type AgentKey } from "./membership";
import {
  readArchiveUnchecked,
  readRecords,
  readTeams,
  readUnfinished,
  splitLegacyRecords,
  type AgentRecord,
  type TimerProgress,
  type Team,
  type Unfinished,
} from "./store";
import { soloChat } from "./solo-chat";
import type { RelayAttention, Written } from "./attention-relay";
import {
  readCheckpoints,
  splitLegacyCheckpoints,
  writeCheckpoints,
  type Checkpoints,
} from "./catch-up";
import { readInterrupted, writeInterrupted } from "./interrupted";
import type { AttentionProducer } from "./attention-sources";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import { nameSoloChat } from "./solo-chat-name";
import { defaultAgentControl } from "../solo/default-agent";
import type { DeviceSettings } from "../../shared/device-settings";
import { gatewayRoutes, TURN_READINESS_WAIT_MS } from "./gateway/route";
import type {
  Agent,
  AgentAddedTab,
  AgentCardAction,
  AgentCardStatus,
  AgentAvatarSource,
  AgentCommunities,
  AgentCreationRequest,
  AgentInstructions,
  Agents,
  AgentsSnapshot,
  AgentUpdate,
  AgentUpdateRequest,
  ConfigBinding,
  ConfigHistory,
  GatewayHarnessSource,
  HostedAgentType,
  Models,
  RecommendedSource,
  RegisteredAgentAvatarSource,
  TeamUpdateRequest,
} from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  runnersOf,
  type Member,
  type Bound,
  type Listing,
  type Binding,
  RELOAD_WAIT_MS,
  EMPTY,
  originOf,
  teamPrompt,
  proposedPicture,
  pick,
  agentRunners,
  TIMER_TICK_MS,
  listed,
  message,
  revertOutcome,
} from "./service-helpers";
import type { AgentsServiceListing } from "./service-listing";
import type { AgentsServiceTeams } from "./service-teams";
import type { AgentsServiceConfig } from "./service-config";
import type { AgentsServiceProtection } from "./service-protection";
import type { AgentsServiceSync } from "./service-sync";
import type { AgentsServiceSessions } from "./service-sessions";
import type { AgentsServiceProvision } from "./service-provision";
import type { AgentsServiceSave } from "./service-save";
import type { AgentsServiceRetype } from "./service-retype";
import type { AgentsServiceRegistry } from "./service-registry";
import type { AgentsServiceAttention } from "./service-attention";
import type { AgentsServiceRequests } from "./service-requests";

export abstract class AgentsServiceCore extends Service {
  protected readonly sessionAdmissions;
  readonly invocationSubthreads = true as const;
  readonly invocationTurnContext = true as const;
  readonly invocationIntentVersion = INVOCATION_INTENT_VERSION;
  protected readonly mentionPlacements;
  protected readonly mentionContexts;
  protected readonly executions;
  protected readonly hookContributions;
  protected readonly contributions;
  protected readonly tabContributions;
  protected readonly actionContributions;
  protected readonly cardStatusContributions;
  protected readonly modelRouters;
  /** Each registered type's own `models`, before routes are added, by key. */
  protected readonly ownModels = new Map<
    string,
    (agent: Agent) => Promise<Models>
  >();
  protected readonly avatarSourceContributions;
  private sortedAvatarSources: readonly RegisteredAgentAvatarSource[] = [];
  protected readonly attentionControls;
  protected readonly addedTools;
  protected readonly operationNames = new Set<string>();
  protected readonly addedInstructions;
  /** Every added tool's name, its plugin active or still starting. */
  protected readonly toolNames = new Set<string>();
  protected readonly attentionSources;
  protected readonly sourceTails = new Map<string, Promise<void>>();
  protected readonly listeners = new Set<() => void>();
  protected requests: readonly AgentCreationRequest[] = [];
  protected updates: readonly AgentUpdateRequest[] = [];
  protected teamUpdates: readonly TeamUpdateRequest[] = [];
  protected readonly approving = new Set<string>();
  protected readonly updateProgress = new Map<
    string,
    {
      base: ConfigBase;
      localConfig: unknown;
      type: string;
      name: string;
      picture: Agent["picture"];
      saved: Set<string>;
    }
  >();
  /** Every saved membership, deleted ones included: native's list is the
   * agent list, and `records` only adds settings to it. */
  protected identities: readonly Member[] = [];
  /** Each membership's settings as saved, by key, and as the owner and the
   * agent see them. Its home record also keeps the agent's config. */
  protected records: Record<AgentKey, AgentRecord>;
  /** Each membership's last change in its queue, until it settles. */
  protected readonly changes = new Map<AgentKey, Promise<void>>();
  /** How many changes other than timer progress each membership has queued. */
  protected readonly changing = new Map<AgentKey, number>();
  /** Each membership's timer progress that is not saved yet. */
  protected readonly progressing = new Map<
    AgentKey,
    readonly TimerProgress[]
  >();
  protected teamList: readonly Team[];
  /** Synced teams as discovery last found them, by home community. */
  protected readonly syncedTeams: SyncedTeams;
  protected readonly teamMoves: TeamMoves;
  /** Local teams with a move running. */
  protected readonly moving = new Set<string>();
  /** Local teams kept from moving, as while their editor has a draft: how
   * many holds each has. */
  protected readonly held = new Map<string, number>();
  /** Teams whose last hold went, or whose community reconnected, while a
   * move of them ran: tried again once it ends. */
  protected readonly unheld = new Set<string>();
  /** Local teams whose community already has a different copy, by id: the
   * community. */
  protected readonly conflicts = new Map<string, string>();
  /** The account whose synced teams `state.teams` shows. */
  protected teamsFor: string | undefined;
  /** Each new synced team's home, fixed at its first Save, by draft id. */
  protected readonly teamDrafts = new Map<string, string>();
  protected state: AgentsSnapshot;
  /** By origin, so each agent listens in its own community, selected or not. */
  protected bound = new Map<string, Bound>();
  /** Agents whose community a reload made ready, with that session, until
   * their first wait sees its gateway access check answer or time out. */
  protected reloaded = new Map<AgentKey, RelaySession>();
  /** The local memberships gateway routing was last told about. */
  protected gatewayKeys = new Set<AgentKey>();
  protected readonly coreMemory: CoreMemoryCache;
  /** Counts list requests, so only the latest one is applied. */
  protected listed = 0;
  /** The newest list request that has landed, and who waits for one. */
  protected listSettled = 0;
  protected listWaiters: (() => void)[] = [];
  /** Each running cleanup of a deleted membership, by key, how to stop it,
   * and whether it finished. */
  protected cleaning = new Map<
    AgentKey,
    { stop: AbortController; done: Promise<void> }
  >();
  /** Memberships a re-import or add is taking back; no cleanup starts for
   * them. */
  protected reclaiming = new Set<AgentKey>();
  /** Durable reviewed settings awaiting an observed native installation. */
  protected importDrafts = new Map<
    string,
    { type: string; record: AgentRecord }
  >();
  /** Memberships, imported or added, whose archive state could not be
   * checked yet, saved so Retry survives a restart until a check confirms
   * the state. */
  protected unarchiving: Set<AgentKey>;
  /** Each Delete running, by pubkey, so pressing it again joins it. */
  protected deleting = new Map<string, Promise<void>>();
  /** Why each hosted agent's provider couldn't remove it after its Delete
   * archived it, by session scope, then pubkey. */
  protected stranded = new Map<string, Map<string, string>>();
  /** The synced settings head each agent last tried to take its type from. */
  protected followedType = new Map<string, string>();
  /** Agents whose type is changing here. No community attaches them
   * meanwhile, even one whose config comes up mid-change, so none moves
   * their settings in under the old type. */
  protected retyping = new Set<string>();
  /** Agents on Automatic already checked this launch for the recommended
   * harness, so each moves at most once per launch. */
  protected harnessChecked = new Set<string>();
  /** The first recommended candidate ready on this computer, as a new
   * agent's pick finds it, while it is being found: agents checked meanwhile
   * share it, and one checked later, as one just created, finds it afresh. */
  protected harnessPick:
    | Promise<RecommendedPick | "unsure" | undefined>
    | undefined;
  /** Whether this launch has said that a check didn't answer. */
  protected harnessUnsureLogged = false;
  /** Each Remove from a community running, by key, as `deleting`. */
  protected leaving = new Map<AgentKey, Promise<void>>();
  protected unfinished: readonly Unfinished[];
  /** The viewer's agent records in each community, by origin, as last read
   * from its live session and written since. */
  protected listings = new Map<string, readonly Listing[]>();
  /** Memberships whose record is being written, so a sync writes each once. */
  protected listing = new Set<AgentKey>();
  /** By origin until its records are first read: the listings written or
   * removed meanwhile, which the read must not undo. */
  protected edits = new Map<string, Map<string, Listing | null>>();
  /** By origin, the binding whose read of its records is under way. */
  protected reading = new Map<string, Binding>();
  /** Hosted agents whose setup, save or delete is running, so one waits for
   * the others. */
  protected busy = new Set<string>();
  /** Hosted and elsewhere agents as last shown, kept while unchanged. */
  protected shown = new Map<string, Agent>();
  /** By origin: the agents last said to be online there, and when. */
  protected presence = new Map<
    string,
    {
      session: RelaySession;
      online: ReadonlySet<string>;
      at: number;
      /** The session cannot send presence, so it is not tried again. */
      unable?: boolean;
    }
  >();
  /** Confirmed synced config copies, the only synced launch source. */
  protected readonly configStore: AgentConfigStore;
  /** Each bound community's config channels, while config sync is on. */
  protected readonly communityConfigs = new Map<string, CommunityConfig>();
  /** The relay attention of each agent whose attention is stored there, for
   * the binding it reads through. */
  protected readonly relayAttention = new Map<
    AgentKey,
    { relay: RelayAttention; binding: Binding }
  >();
  /** Agents whose relay attention has shown a complete set in this session. */
  protected readonly attentionLive = new Set<AgentKey>();
  /** What this device's relay writes of each agent's attention replaced,
   * by slug, until a set shows each or a minute after it was written: a
   * removed record's removal looks the same in a set as a set made before it
   * was created. */
  protected readonly attentionWritten = new Map<AgentKey, Written>();
  /** Origins whose presence is being sent. */
  protected announcing = new Set<string>();

  protected readonly protection: AgentProtectionService;
  constructor(
    ctx: Context,
    protected readonly communities: AgentCommunities,
    protected readonly native: AgentsNative | undefined = nativeAgents(),
    readonly storage: AgentStore = agentStorage(),
    protected readonly authorize: (
      pubkey: string,
      signal: AbortSignal,
    ) => Promise<NipOaAuthorization> = prepareRemoteAgentAuthorization,
    protected readonly localActivity = createLocalAgentActivity(),
    /** Runs watch classifiers on this device's decision backend. */
    protected readonly decisions: Decisions | undefined = undefined,
    /** Which artifact types an agent has synced, from its config channel
     * binding. Unset, every agent starts `local`. */
    protected readonly bindingFor?: (agent: Agent) => ConfigBinding,
    /** The Buzz settings on this device that agents' runs can change. Only
     * the run handle below reaches it: cordis hands plugins a proxy that
     * reads any property, so it is no field. */
    deviceSettings?: DeviceSettings,
  ) {
    super(ctx, "agents");
    this.sessionAdmissions = createSessionAdmissions(
      ctx,
      executionStorage(storage),
    );
    this.executions = createAgentExecutions(ctx, executionStorage(storage));
    this.mentionPlacements = createMentionPlacements(ctx);
    this.mentionContexts = createContributions<MentionContextSource>(ctx);
    this.contributions = createContributions<HostedAgentType>(ctx);
    this.hookContributions = createAgentHooks(ctx);
    this.tabContributions = createContributions<AgentAddedTab>(ctx);
    this.actionContributions = createContributions<AgentCardAction>(ctx);
    this.cardStatusContributions = createContributions<AgentCardStatus>(ctx);
    this.avatarSourceContributions =
      createContributions<AgentAvatarSource>(ctx);
    this.attentionControls = createContributions<{ id: string }>(ctx);
    this.addedTools = createContributions<AddedTool & { id: string }>(ctx);
    this.addedInstructions = createContributions<AgentInstructions>(ctx);
    this.attentionSources = createContributions<AttentionProducer>(ctx);
    this.modelRouters = createContributions<ModelRouter>(ctx);
    ctx.effect(() => {
      const publish = () => setModelRouters(this.modelRouters.snapshot());
      const stop = this.modelRouters.subscribe(publish);
      publish();
      return () => {
        stop();
        setModelRouters([]);
      };
    });
    // Agents on Automatic follow this launch's setup once it is final.
    void awaitRecommendation((signal) => this.recommendedAnswer(signal)).then(
      () => {
        for (const identity of this.identities)
          if (!identity.deleted) this.followRecommendedHarness(identity);
      },
    );
    // Routes wait for a plugin's harness list, or for start-up to end
    // without one.
    gatewayRoutes.selectHarnesses(this.selectedHarnesses());
    // So `ready` readers hear when start-up ends and the setup is final.
    const status = ctx.pluginStatus as Context["pluginStatus"] | undefined;
    if (status) {
      let started = this.pluginsStarted();
      ctx.effect(() =>
        status.subscribe(() => {
          if (this.pluginsStarted() === started) return;
          started = !started;
          this.notify();
        }),
      );
    }
    void recommendationReady().then(() => this.notify());
    // Each changes the copy at once and logs a failed save itself.
    void migrateAgentStorage(storage);
    void migrateWatchFilters(storage);
    void migrateWatchKeywords(storage);
    this.records = readRecords(storage);
    void splitLegacyRecords(storage, this.records);
    void splitLegacyCheckpoints(storage);
    this.unfinished = freezeArray(readUnfinished(storage));
    this.unarchiving = readArchiveUnchecked(storage);
    this.teamList = freezeArray(readTeams(storage));
    this.syncedTeams = new SyncedTeams(storage);
    this.teamMoves = new TeamMoves(storage);
    this.state = Object.freeze({
      status: native ? "loading" : "unavailable",
      classifier: this.availability(),
      agents: [],
      running: [],
      interrupted: [],
      watchReadFailures: freezeArray([]),
      teams: this.teamList,
    });
    this.protection = new AgentProtectionService(
      ctx,
      () => ({
        owner: this.communities.snapshot().viewer,
        agents: this.state.running,
        types: this.types(),
      }),
      {
        read: async (owner) => {
          if (!this.native?.protectionDefaults)
            throw new Error("Native agent protection is unavailable");
          return this.native.protectionDefaults(owner);
        },
        save: async (owner, revision, provider, policy) => {
          if (!this.native?.setProtectionDefaults)
            throw new Error("Native agent protection is unavailable");
          await this.native.setProtectionDefaults(
            owner,
            revision,
            provider,
            policy,
          );
        },
        update: async (pubkey, revision, provider, policy) => {
          const setProtection = this.native?.setProtection?.bind(this.native);
          if (!setProtection)
            throw new Error("Native agent protection is unavailable");
          await this.changeProtection(pubkey, policy !== null, () =>
            setProtection(pubkey, revision, provider, policy),
          );
        },
      },
    );
    this.configStore = new AgentConfigStore(storage);
    this.teamsChanged();
    // A synced copy that changes reaches running agents as a local save does.
    this.configStore.subscribe(() => {
      this.teamsChanged();
      this.update();
    });
    this.coreMemory = new CoreMemoryCache((key) =>
      ownerReads(this.relay(key), pubkeyOf(key)),
    );
    /** The catch-up progress this program last read or saved. */
    let savedProgress: Checkpoints = {};
    const runners = new AgentRunners({
      placeMention: (agent, channel, event, signal) =>
        this.mentionPlacements.place(agent.key, channel, event, signal),
      mentionContext: (agent, channel, event) =>
        this.contextForMention(agent, channel, event),
      routeConversation: (
        agent,
        type,
        trigger,
        placement,
        signal,
        nativePlacement,
        pinNativePlacement,
      ) =>
        this.sessionAdmissions.route(
          {
            agent: agent.key,
            owner: agent.owner,
            harness: type.key,
            communityOrigin: communityDestination(agent.relay).url,
            ...placement,
            invocationId:
              trigger.type === "mention" ? trigger.event.id : trigger.id,
            ...(trigger.type === "mention" ? { event: trigger.event } : {}),
            resumed: trigger.type === "mention" && !!trigger.resumed,
            signal,
          },
          nativePlacement,
          pinNativePlacement,
        ),
      route: (agent, type, trigger, place, pick, signal) =>
        this.modelRoute(agent, type, trigger, place, pick, signal),
      prepareSession: async (agent, type, trigger, placement, signal) => {
        if (
          !type.sessionAdmission ||
          (trigger.type !== "mention" &&
            trigger.type !== "plugin" &&
            trigger.type !== "attention")
        )
          return;
        return this.sessionAdmissions.prepare({
          agent: agent.key,
          owner: agent.owner,
          harness: agent.type,
          communityOrigin: communityDestination(agent.relay).url,
          ...placement,
          invocationId:
            trigger.type === "mention" ? trigger.event.id : trigger.id,
          ...(trigger.type === "mention" ? { event: trigger.event } : {}),
          resumed: trigger.type === "mention" && !!trigger.resumed,
          signal,
        });
      },
      // Only the copy that runs an agent keeps its watched channels live.
      ownershipChanged: () => {
        this.attend(this.state.running);
        this.control(this.state.running);
        this.notify();
        // An agent this copy has just claimed may follow its recommendation.
        for (const identity of this.identities)
          if (!identity.deleted) this.followRecommendedHarness(identity);
      },
      watchReadFailuresChanged: () => queueMicrotask(() => this.notify()),
      transitionChanged: () => this.notify(),
      ready: (key) => this.ready(key),
      reloading: (key) => this.reloading(key),
      settle: async (agent, signal, gateway) => {
        const reloading = this.reloading(agent.key);
        if (reloading)
          await readyOwnerReads(
            this.relay(agent.key),
            agent,
            AbortSignal.any([signal, AbortSignal.timeout(RELOAD_WAIT_MS)]),
          ).catch(() => {});
        signal.throwIfAborted();
        // Then the gateway access check the reloaded session started.
        const session = gateway && this.reloaded.get(agent.key);
        if (!session || this.bindingOf(agent)?.session !== session)
          return reloading;
        await gatewayRoutes.routeForTurn(
          agent.key,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(TURN_READINESS_WAIT_MS),
          ]),
        );
        signal.throwIfAborted();
        if (this.reloaded.get(agent.key) === session)
          this.reloaded.delete(agent.key);
        return true;
      },
      agent: (key) => this.agent(key),
      spend: (key, signal) => {
        const agent = this.agent(key);
        return attentionSpend(
          this.storage,
          key,
          agent,
          agent && this.types().find((type) => type.key === agent.type),
          signal,
        );
      },
      savedAttention: (key) => this.records[key]?.attention ?? EMPTY,
      member: (agent, event) => this.member(agent, event),
      reads: (agent, event) => this.reads(agent, event),
      privateMentionsDue: (agent) => this.inbox(agent.key)?.due(),
      readPrivateMentions: (agent, filter, signal) => {
        const inbox = this.inbox(agent.key);
        if (!inbox) throw new Error("The agent has no reads of its own here");
        return inbox.mentions(filter, signal);
      },
      profile: (agent, pubkey) =>
        ownerReads(this.relay(agent.key), agent.pubkey)?.profile(pubkey),
      ownerHidden: (agent, event) => {
        const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
        const channels = this.bindingOf(agent)?.session.channels;
        return (
          !!channel &&
          !!this.inbox(agent.key)?.channel(channel) &&
          !(
            channels?.list().channels.some((item) => item.id === channel) ||
            channels?.get?.(channel)
          )
        );
      },
      readAsAgent: (agent, filter, signal) =>
        this.inbox(agent.key)?.readAsAgent(filter, signal),
      resolveChannels: async (agent, ids, signal) => {
        const channels = this.bindingOf(agent)?.session.channels;
        const unknown = ids.filter(
          (id) => !this.channelOf(agent, { tags: [["h", id]] }),
        );
        if (unknown.length)
          await channels?.resolve?.(unknown, { signal, viewerLookup: false });
      },
      dm: (agent, event) => this.dm(agent, event),
      unattended: (agent, event, live) => {
        const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
        const session = this.bindingOf(agent)?.session;
        const inbox = this.inbox(agent.key);
        if (!live && inbox && channel && !this.channelOf(agent, event))
          return false;
        return (
          !channel ||
          !session ||
          !!inbox?.channel(channel) ||
          session.unattended(channel, live)
        );
      },
      flat: (agent, channelId) => {
        const { channelType } =
          this.channelOf(agent, { tags: [["h", channelId]] }) ?? {};
        return channelType === "dm" || channelType === "solo";
      },
      starting: (agent, channelId) =>
        this.bindingOf(agent)?.session.channelWrites.starting(channelId),
      community: (agent) => this.bindingOf(agent),
      resumeFollowUps: (agent, turns) => {
        const session = this.bindingOf(agent)?.session;
        if (session)
          followUpQueue(session).resumeAfter(agent.pubkey, turns, (entry) => {
            if (
              this.state.running.some(
                (recipient) =>
                  entry.recipients.includes(recipient.pubkey) &&
                  this.bindingOf(recipient)?.session === session &&
                  this.sessionState(recipient.key, {
                    channelId: entry.channelId,
                  }) === "compacting",
              )
            )
              throw new Error(
                "Wait for compaction to finish, or interrupt it.",
              );
          });
      },
      abandonFollowUps: (agent, turns) => {
        const session = this.bindingOf(agent)?.session;
        if (session) followUpQueue(session).pauseAfter(agent.pubkey, turns);
      },
      records: () => Object.values(this.records),
      checkpoints: {
        read: () => (savedProgress = readCheckpoints(this.storage)),
        write: (checkpoints) => {
          void writeCheckpoints(this.storage, checkpoints, savedProgress).catch(
            (error) => {
              console.warn("Agent catch-up progress was not saved", error);
              // The copy went back to what is saved: the next save compares
              // with that.
              savedProgress = readCheckpoints(this.storage);
            },
          );
          savedProgress = checkpoints;
        },
      },
      interrupted: {
        read: () => readInterrupted(this.storage),
        write: (key, turns) => writeInterrupted(this.storage, key, turns),
        changed: () => this.update(),
      },
      scope: (agent) => this.bindingOf(agent)?.scope,
      attentionShown: () => this.attentionShown(),
      pluginsSettled: () => this.ctx.pluginStatus.settled?.() ?? true,
      record: (key) => {
        const member = this.liveMember(key);
        if (!member) throw new Error("No such agent on this device");
        return this.recordOf(member);
      },
      change: async (key, apply, checked, revision) => {
        const record = await this.change(
          key,
          () => {
            const member = this.liveMember(key);
            if (!member) throw new Error("No such agent on this device");
            // In turn, so this is the newest saved record.
            return apply(this.recordOf(member));
          },
          undefined,
          "agent",
          checked,
          revision,
        );
        if (!record) throw new Error("No such agent on this device");
        return record;
      },
      changing: (key) => this.changing.has(key),
      revision: (key, slug) => this.attentionRevision(key, slug),
      timers: (key) => this.timersOf(key),
      progress: (key, ran) => this.progress(key, ran),
      start: async (agent) => {
        await this.checkExecution(agent.key, agent.type);
        return this.resolve(
          agent,
          (this.records[agent.pubkey] ?? agent).config,
        );
      },
      team: (key) => {
        const member = this.liveMember(key);
        const origin = member && originOf(member.relay);
        // Only teammates in the same community, where it can reach them.
        return member && origin
          ? teamPrompt(this.allTeams(), this.teammates(origin), member.pubkey)
          : "";
      },
      protection: (agent) => this.protection.bind(agent),
      agentTypes: () =>
        this.types()
          .filter((type) => !type.remote)
          .map(({ key, title }) => ({ key, title })),
      createAgent: async (agent, { picture: upload, ...input }) => {
        const request = (picture?: string): AgentCreationRequest => {
          const binding = this.bindingOf(agent);
          if (!binding || !this.liveMember(agent.key))
            throw new Error("The requesting agent is no longer available");
          if (!input.name.trim()) throw new Error("Name the agent");
          const kind = this.types().find((entry) => entry.key === input.type);
          if (!kind) throw new Error("That agent type is not available");
          if (kind.remote)
            throw new Error("A hosted agent's key stays with its provider");
          if (input.instructions && !kind.adopt)
            throw new Error(`${kind.title} agents have no instructions to set`);
          if (this.pendingRequests() >= 16)
            throw new Error("Review the pending agent requests first");
          return {
            id: crypto.randomUUID(),
            requester: agent.pubkey,
            requesterName: agent.name,
            owner: agent.owner,
            community: binding.origin,
            type: input.type,
            name: input.name.trim(),
            ...(input.instructions && { instructions: input.instructions }),
            ...(picture && { picture }),
          };
        };
        // Its picture uploads only for a valid request, which is then
        // checked again.
        request();
        const next = request(proposedPicture(await upload?.()));
        this.requests = [...this.requests, next];
        this.notify();
        return { requestId: next.id, saved: false };
      },
      updateAgent: async (
        agent,
        { agent: target, picture: upload, ...proposed },
      ) => {
        /** `wanted`: the target; `pending`: a picture still to upload, a
         * change until its URL is known. */
        const request = (
          wanted: (identity: AgentIdentity) => boolean,
          picture?: string,
          pending = false,
        ): AgentUpdateRequest => {
          const binding = this.bindingOf(agent);
          if (!binding || !this.liveMember(agent.key))
            throw new Error("The requesting agent is no longer available");
          const matches = this.identities.filter(
            (identity) =>
              !identity.deleted &&
              !identity.deleting &&
              identity.owner === agent.owner &&
              originOf(identity.relay) === binding.origin &&
              wanted(identity),
          );
          const [identity] = matches;
          if (!identity)
            throw new Error("Your owner has no agent here by that name or key");
          if (matches.length > 1)
            throw new Error("Several agents have that name; use its pubkey");
          const name = proposed.name?.trim();
          const change: AgentUpdate = {
            ...(name !== undefined && name !== identity.name && { name }),
            ...(proposed.type !== undefined &&
              proposed.type !== identity.type && { type: proposed.type }),
            ...(proposed.instructions !== undefined && {
              instructions: proposed.instructions,
            }),
            ...(picture !== undefined &&
              picture !== identity.picture && { picture }),
            ...(proposed.settings && { settings: proposed.settings }),
          };
          if (Object.keys(change).length === 0 && !pending)
            throw new Error("Propose at least one change");
          this.updateKind(identity, change);
          let draft = change;
          if (change.settings && !change.type) {
            const current = this.view(identity, this.recordOf(identity));
            if (
              !current.configProblem &&
              settingsProposalMatches(current.config, change.settings)
            ) {
              const { settings: _, ...otherChanges } = change;
              if (!pending && Object.keys(otherChanges).length === 0)
                throw new Error(
                  "The proposed settings match the saved settings.",
                );
              draft = otherChanges;
            }
          }
          if (this.pendingRequests() >= 16)
            throw new Error("Review the pending agent requests first");
          return {
            id: crypto.randomUUID(),
            requester: agent.pubkey,
            requesterName: agent.name,
            owner: agent.owner,
            community: binding.origin,
            agent: identity.pubkey,
            agentName: identity.name,
            agentType: identity.type,
            ...draft,
          };
        };
        // Its picture uploads only for a valid request, which is then
        // checked again for the same agent, even if renamed meanwhile.
        const { agent: key } = request(
          (identity) => identity.pubkey === target || identity.name === target,
          undefined,
          upload !== undefined,
        );
        const next = request(
          (identity) => identity.pubkey === key,
          proposedPicture(await upload?.()),
        );
        this.updates = [...this.updates, next];
        this.notify();
        return { requestId: next.id, saved: false };
      },
      readAgents: async (agent, target) => {
        const origin = this.callerOrigin(agent);
        const held = this.identities.filter(
          (identity) =>
            !identity.deleted &&
            !identity.deleting &&
            identity.owner === agent.owner &&
            originOf(identity.relay) === origin,
        );
        // Hosted ones and ones on the owner's other devices, as listed here,
        // with their synced instructions where the owner can read them.
        // Still here, but a Delete or Remove left it half done.
        const stuck = this.identities.flatMap((entry) => {
          const unfinished =
            !entry.deleted &&
            entry.owner === agent.owner &&
            originOf(entry.relay) === origin &&
            this.unfinishedRemoval(entry);
          if (!unfinished) return [];
          const readout = {
            pubkey: entry.pubkey,
            name: entry.name,
            type: entry.type,
            unavailable: unfinished,
            modelSettings: { unavailable: unfinished },
          };
          return [{ entry, read: async () => readout }];
        });
        const config = origin ? this.communityConfigs.get(origin) : undefined;
        const listed = this.listedAgents(
          origin,
          new Set(
            [...held, ...stuck.map(({ entry }) => entry)].map(
              (identity) => identity.pubkey,
            ),
          ),
        ).filter((item) => item.owner === agent.owner && !item.unfinished);
        const remote = async (item: (typeof listed)[number]) => {
          const read = await config
            ?.readInstructions(item.pubkey)
            .catch(() => undefined);
          const base = {
            pubkey: item.pubkey,
            name: item.name,
            type: item.type,
            modelSettings: {
              unavailable:
                item.place === "hosted"
                  ? "Its provider keeps its model settings"
                  : "Its model settings are on another device",
            },
          };
          return read
            ? { ...base, ...read, synced: true }
            : {
                ...base,
                unavailable:
                  item.place === "hosted"
                    ? "Its provider keeps its config"
                    : "Its config is on another device",
              };
        };
        if (target === undefined)
          return [
            ...(await Promise.all(
              held.map((identity) => this.agentReadout(identity)),
            )),
            ...(await Promise.all(stuck.map(({ read }) => read()))),
            ...(await Promise.all(listed.map(remote))),
          ];
        // Only the one asked for is read from the relay.
        const readers = [
          ...held.map((entry) => ({
            entry,
            read: () => this.agentReadout(entry),
          })),
          ...stuck,
          ...listed.map((entry) => ({ entry, read: () => remote(entry) })),
        ];
        return pick(
          readers,
          target,
          ({ entry }) => [entry.pubkey, entry.name],
          "agent",
        ).read();
      },
      readTeams: async (agent, target) => {
        const found = this.callerTeams(agent).map((team) =>
          this.teamReadout(team),
        );
        return target === undefined
          ? found
          : pick(found, target, (item) => [item.id, item.name], "team");
      },
      updateTeam: async (agent, { team: target, ...proposed }) => {
        const team = pick(
          this.callerTeams(agent),
          target,
          (item) => [item.id, item.name],
          "team",
        );
        const name = proposed.name?.trim();
        if (name === "") throw new Error("Name the team");
        const change = {
          ...(name !== undefined && name !== team.name && { name }),
          ...(proposed.instructions !== undefined &&
            proposed.instructions !== team.instructions && {
              instructions: proposed.instructions,
            }),
        };
        if (Object.keys(change).length === 0)
          throw new Error("Propose at least one change");
        if (this.pendingRequests() >= 16)
          throw new Error("Review the pending agent requests first");
        const next: TeamUpdateRequest = {
          id: crypto.randomUUID(),
          requester: agent.pubkey,
          requesterName: agent.name,
          owner: agent.owner,
          community: this.callerOrigin(agent),
          team: team.id,
          base: {
            name: team.name,
            instructions: team.instructions,
            ...(team.revision && { revision: team.revision }),
          },
          ...change,
        };
        this.teamUpdates = [...this.teamUpdates, next];
        this.notify();
        return { requestId: next.id, saved: false };
      },
      plugins: (agent) =>
        this.ctx.pluginRequests?.forAgent({
          pubkey: agent.pubkey,
          name: agent.name,
          live: () => !!this.liveMember(agent.key),
        }),
      handoff: (agent, { from, ...wake }) =>
        this.wakeIn(agent.key, wake, { from }),
      threadsApart: (agent, channelId) => this.threadsApart(agent, channelId),
      verifiedProfileAuthority: (agent) => {
        const snapshot = this.relay(agent.key)?.snapshot();
        // Not knowing the authority is not having none: a session still
        // connecting must not let a send skip the verified-name check.
        if (snapshot?.status !== "ready")
          throw new Error("The community session is not ready");
        return snapshot.session.profiles.verifiedAuthority?.();
      },
      isTaskThread: (agent, channelId, root) =>
        this.sessionAdmissions.routed(agent.key, agent.type, {
          channelId,
          root,
        }),
      instructions: (agent) => this.turnInstructions(agent),
      conversationInstructions: (agent, channelId, root) =>
        this.turnConversationInstructions(agent, channelId, root),
      promptSections: (agent, channelId, root) =>
        this.turnSections(agent, channelId, root),
      templates: (agent) => {
        // The agents Agents shows for this community, as the create dialog
        // offers a template's.
        const origin = originOf(agent.relay);
        const here = new Set(
          [
            ...this.state.running.filter(
              (a) => originOf(a.relay) === origin && this.bindingOf(a),
            ),
            ...this.listedAgents(origin),
          ].map((a) => a.pubkey),
        );
        return channelTemplates.snapshot().map((template) => ({
          name: template.name,
          canvas: template.canvas,
          agents: templateAgents(template, this.allTeams(), here),
        }));
      },
      workspaces: (agent) =>
        createAgentWorkspaces(agent, {
          native,
          bindingOf: (target) => this.bindingOf(target),
          liveMember: (key) => this.liveMember(key),
        }),
      tabs: (agent) => {
        const session = this.bindingOf(agent)?.session;
        return session && channelTabs(session, ctx.navigation);
      },
      settings: () => deviceSettings,
      bestie: (agent) => {
        const binding = this.bindingOf(agent);
        return binding && defaultAgentControl(binding.session, binding.scope);
      },
      classifier: () => this.classifier(),
      decisions: () => this.decisions,
      context: (agent, event) => this.context(agent, event),
      displayName: (agent, pubkey) => this.displayName(agent, pubkey),
      custody: native && {
        ...native,
        claim: async (pubkey) => {
          try {
            return await native.claim(
              pubkey,
              this.identities.find(
                (agent) => agent.pubkey === pubkey && !agent.deleted,
              )?.protectionRevision ?? 0,
            );
          } catch (error) {
            void this.refresh().catch(() => undefined);
            throw error;
          }
        },
      },
      activity: this.localActivity,
      channel: (agent, event) => this.channelOf(agent, event),
      soloChat: (agent, channel, signal) =>
        soloChat(() => this.relay(agent.key), agent.owner, channel, signal),
      flatChannel: (agent, channel) => {
        // Only a community that knows the channel's kind now: one
        // reconnecting, or still listing its channels, leaves the turn's
        // place to the harness, which waits for it.
        const snapshot = this.relay(agent.key)?.snapshot();
        if (
          snapshot?.status !== "ready" ||
          snapshot.cached ||
          snapshot.viewer !== agent.owner
        )
          return undefined;
        const { channels } = snapshot.session;
        const kind = (
          channels.get?.(channel) ??
          channels.list().channels.find(({ id }) => id === channel)
        )?.channelType;
        return kind ? kind === "solo" : undefined;
      },
      remembered: (key, slug, body) => this.coreMemory.wrote(key, slug, body),
      woke: (key, object, events) => {
        const at = Math.floor(Date.now() / 1000);
        void attentionWakes(this.storage, key).add(object.slug);
        this.history(
          key,
          object,
          // A timer has no event, so its wake is what it was asked to do.
          events?.map((event) => ({
            id: event.id,
            at: event.created_at,
            author: event.pubkey,
            channel: event.tags.find(([name]) => name === "h")?.[1],
            text: event.content,
            mentions: event.tags.flatMap(([name, value]) =>
              name === "p" && value ? [value] : [],
            ),
            mentionReferences: event.tags.flatMap((tag) =>
              tag.length === 2 && tag[0] === "mention" && tag[1]
                ? [tag[1]]
                : [],
            ),
          })) ??
            (object.value.type === "timer"
              ? [{ at, text: object.value.prompt }]
              : undefined),
          at,
        );
      },
      finished: (key) => {
        void this.coreMemory.refresh(key);
        this.retakeType(key);
      },
      named: (agent, event, title) =>
        void nameSoloChat(
          this.relay(agent.key),
          agent.owner,
          agent.pubkey,
          event,
          title,
        ).catch((error) => console.warn("Couldn't name the Solo chat", error)),
    });
    agentRunners.set(this, runners);
    if (native)
      ctx.effect(() =>
        bindKeepAwake(runnersOf(this), (hold) => native.keepAwake(hold)),
      );
    ctx.effect(() => {
      const running = new Map<Contribution<AttentionProducer>, () => void>();
      const reconcile = () => {
        const active = this.attentionSources.snapshot();
        for (const [source, stop] of running) {
          if (active.includes(source)) continue;
          stop();
          running.delete(source);
        }
        for (const source of active) {
          if (!running.has(source))
            running.set(source, this.startAttentionSource(source));
        }
      };
      const unsubscribe = this.attentionSources.subscribe(reconcile);
      reconcile();
      return () => {
        unsubscribe();
        for (const stop of running.values()) stop();
      };
    });
    ctx.effect(() => {
      const stops = [
        this.contributions.subscribe(() => {
          this.hookContributions.validate(this.contributions.snapshot());
          this.update();
          this.notify();
        }),
        // Every agent's Attention turns on or off with its controls.
        this.attentionControls.subscribe(() => {
          this.update();
          this.notify();
        }),
        // Startup's end lets agents on Automatic follow their harness.
        this.ctx.pluginStatus.subscribe(() => {
          for (const identity of this.identities)
            if (!identity.deleted) this.followRecommendedHarness(identity);
        }),
        // A new state object, so views reading `addedTabs()` render again.
        this.tabContributions.subscribe(() => this.renderAgain()),
        this.actionContributions.subscribe(() => this.renderAgain()),
        this.cardStatusContributions.subscribe(() => this.renderAgain()),
        // Key order, so activation or re-enable order never moves a tab.
        this.avatarSourceContributions.subscribe(() => {
          this.sortedAvatarSources = freezeArray(
            [...this.avatarSourceContributions.snapshot()].sort((a, b) =>
              a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
            ),
          );
          this.notify();
        }),
        communities.subscribe(() => {
          const { viewer } = communities.snapshot();
          const kept = this.requests.filter(
            (request) => request.owner === viewer,
          );
          const updates = this.updates.filter(
            (request) => request.owner === viewer,
          );
          const teamUpdates = this.teamUpdates.filter(
            (request) => request.owner === viewer,
          );
          if (
            kept.length !== this.requests.length ||
            updates.length !== this.updates.length ||
            teamUpdates.length !== this.teamUpdates.length
          ) {
            this.requests = kept;
            this.updates = updates;
            this.teamUpdates = teamUpdates;
            this.notify();
          }
          this.watch();
          // Synced teams are the signed-in account's.
          if (viewer !== this.teamsFor) this.teamsChanged();
          this.update();
        }),
        // Another provider, or its setup, can make classifiers available.
        this.decisions?.subscribe(() => this.updateClassifier()) ?? (() => {}),
      ];
      this.watch();
      void this.refresh();
      this.updateClassifier();
      // Wakes each runner, which starts any timer that is due.
      const tick = setInterval(() => {
        runnersOf(this).tick();
        this.reconnect();
        this.announce();
        runnersOf(this).catchUp(true);
      }, TIMER_TICK_MS);
      return () => {
        clearInterval(tick);
        // A list still being read is stale: it must not reopen communities.
        this.settleList(++this.listed);
        for (const stop of stops) stop();
        for (const origin of [...this.bound.keys()]) this.unbind(origin);
        runnersOf(this).clear();
        this.presence.clear();
        // Clear what is shown without reconciling, which would make new runners.
        this.state = Object.freeze({
          ...this.state,
          agents: freezeArray([]),
          running: freezeArray([]),
          interrupted: freezeArray([]),
          syncsTeams: false,
        });
        this.notify();
      };
    });
  }
  types = () => this.contributions.snapshot();
  addedTabs = () => this.tabContributions.snapshot();
  addedActions = () => this.actionContributions.snapshot();
  cardStatuses = () => this.cardStatusContributions.snapshot();
  avatarSources = () => this.sortedAvatarSources;
  /** The plugin `recommend` asks this launch, once it has called. */
  protected recommendSource?: Readonly<{
    plugin: string;
    source: RecommendedSource;
  }>;
  /** Whether this launch's setup is final, so `recommend` is too late. */
  protected recommendClosed = false;
  /** Tells the wait in `recommendedAnswer` a plugin called `recommend`. */
  protected recommendCalled = () => {};
  /** The plugin `gatewayHarnesses` asks this launch, once it has called. */
  protected harnessSource?: Readonly<{
    plugin: string;
    source: GatewayHarnessSource;
  }>;
  /** Whether this launch's harness list is decided, so a call is too late. */
  protected harnessClosed = false;
  /** Tells the wait in `selectedHarnesses` a plugin called. */
  protected harnessCalled = () => {};
  private pluginsStarted = () =>
    (
      this.ctx.pluginStatus as Context["pluginStatus"] | undefined
    )?.settled?.() ?? true;
  protected readyNow = () =>
    this.pluginsStarted() &&
    this.snapshot().status === "ready" &&
    recommendationFinal();
  protected canSwitch = (agent: Agent) => {
    // Hosted, or run on another execution target, it runs on that one's
    // own settings, not Automatic.
    if (agent.place === "hosted" || agent.executionBinding) return false;
    const type = this.types().find((item) => item.key === agent.type);
    return (
      !!type &&
      !type.remote &&
      typeof type.recommends === "function" &&
      candidatesFor(type.id).length > 0
    );
  };
  /** Whether a plugin that shows Attention is on, so Attention may run. */
  protected attentionShown = () => this.attentionControls.snapshot().length > 0;
  attentionProviders = () =>
    this.attentionSources.snapshot().map((source) => {
      const { description, configExample } = source;
      return {
        provider: this.attentionProvider(source),
        ...(this.attentionProvider(source) !== source.key
          ? { builtIn: true }
          : {}),
        ...(description === undefined ? {} : { description }),
        ...(configExample === undefined
          ? {}
          : { configExample: JSON.parse(JSON.stringify(configExample)) }),
      };
    });
  presentWatch = (watch: import("./attention").SourceWatch, title: string) => {
    const source = this.attentionSources
      .snapshot()
      .find((source) => this.attentionProvider(source) === watch.provider);
    try {
      return source?.present?.(watch, title);
    } catch (error) {
      // One plugin's mistake leaves its watches plain, not the page broken.
      console.warn(
        `Attention source ${watch.provider} failed to present`,
        error,
      );
      return undefined;
    }
  };
  tools = () => this.addedTools.snapshot();
  readonly harness = harnessKit({
    relay: (key) => this.relay(key),
    reads: (key) => this.conversationReads(key),
    core: (key) => this.core(key),
    added: () => this.tools(),
    repositories: repositoriesContext,
  });
  readonly ui: NonNullable<Agents["ui"]> = Object.freeze({
    Transcript: TranscriptPanel,
    SaveButton: AgentSaveButton,
    Subview: PanelSubview,
    useOpenTranscript,
  });
  readonly supportsGuardedWake = true as const;
  snapshot = () => this.state;
  subscribeSteps = (agent: AgentKey, listener: () => void) => {
    const pubkey = pubkeyOf(agent);
    const { reader } = this.localActivity;
    /** Each of the agent's work rows' latest step, by its message. */
    const steps = () =>
      new Map(
        reader
          .work()
          .flatMap((work) =>
            work.agent === pubkey && work.step
              ? [
                  [
                    `${work.scope} ${work.messageId}`,
                    `${work.step.tool} ${work.step.target ?? ""}`,
                  ] as const,
                ]
              : [],
          ),
      );
    let last = steps();
    return reader.subscribeWork(() => {
      const next = steps();
      const stepped = [...next].some(([work, step]) => last.get(work) !== step);
      last = next;
      if (stepped) listener();
    });
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  resumeInterrupted = () => {
    runnersOf(this).resumeInterrupted(this.interruptedKeys());
    this.update();
  };
  dismissInterrupted = () => {
    runnersOf(this).dismissInterrupted(this.interruptedKeys());
    this.update();
  };
  // Shown to the owner, so only what the owner's own session knows.
  interruptedTurns = (agent: Agent) =>
    Object.entries(runnersOf(this).interruptedTurns(agent.key)).map(
      ([id, channelId]) => {
        const channels = this.bindingOf(agent)?.session.channels;
        return {
          id,
          channelId,
          channel:
            channels?.list().channels.find((item) => item.id === channelId) ??
            channels?.get?.(channelId),
        };
      },
    );
  readInterrupted = async (agent: Agent, given: AbortSignal) => {
    const binding = this.bindingOf(agent);
    if (!binding) throw new Error(`${agent.name}'s community isn't connected`);
    const { session } = binding;
    // A replaced session never settles its list, so stop with it.
    const signal = AbortSignal.any([given, binding.controller.signal]);
    const turns = runnersOf(this).interruptedTurns(agent.key);
    const ids = Object.keys(turns);
    // The session drops events of a channel known only from this device's
    // saved roster, as at startup, so confirm the turns' channels first: only
    // into a discovered list, which a lookup may extend but never stand in for.
    // Not a viewer lookup: a preview must not change what reaches agents.
    await listed(session.channels, signal);
    const channels = [...new Set(Object.values(turns))].filter(Boolean);
    let unconfirmed: unknown;
    if (channels.length)
      await session.channels
        .resolve?.(channels, { signal, viewerLookup: false })
        .catch((error: unknown) => {
          // A channel it could not confirm only hides its own rows.
          if (signal.aborted) throw error;
          unconfirmed = error;
        });
    const events = (
      await session.readRemote([{ ids, limit: ids.length }], {
        signal,
        fresh: true,
      })
    ).filter(hasEventProof) as RelayEvent[];
    // Nothing found while a channel is still unconfirmed may be a passing
    // failure, so fail and let the next open read again.
    if (
      unconfirmed !== undefined &&
      !events.length &&
      channels.some(
        (id) =>
          (
            session.channels.list().channels.find((item) => item.id === id) ??
            session.channels.get?.(id)
          )?.cached,
      )
    )
      throw unconfirmed;
    return events;
  };
  find = (pubkey: string) =>
    this.state.agents.find((agent) => agent.pubkey === pubkey);
  relay = (key: AgentKey) => {
    const origin = originOf(this.agent(key)?.relay ?? "");
    return origin ? this.bound.get(origin)?.relay : undefined;
  };
  protected readonly inboxes = new WeakMap<
    Binding,
    Map<AgentKey, AgentInbox>
  >();
  conversationReads = (key: AgentKey): AgentReads | undefined =>
    this.inbox(key)?.reads ?? ownerReads(this.relay(key), pubkeyOf(key));
  core = (key: AgentKey, signal?: AbortSignal) =>
    this.coreMemory.core(key, signal);
  private localCache:
    | {
        identities: readonly AgentIdentity[];
        state: Pick<AgentsSnapshot, "status" | "error" | "teams">;
        bindings: number;
        remote: ReadonlySet<AgentKey>;
        hosted: readonly Agent[];
        value: LocalAgentsSnapshot;
      }
    | undefined;
  private hostedCache:
    | { agents: readonly Agent[]; hosted: readonly Agent[] }
    | undefined;
  /** Local identities in every community, plus completed hosted choices in the
   * selected community. Hosted choices grant no local custody. */
  local = (): LocalAgentsSnapshot => {
    const { identities, state } = this;
    // Every name lookup asks for this snapshot: filter the agents again only
    // when the list changes.
    if (this.hostedCache?.agents !== state.agents)
      this.hostedCache = {
        agents: state.agents,
        hosted: state.agents.filter(
          (agent) => agent.place === "hosted" && !agent.unfinished,
        ),
      };
    const { hosted } = this.hostedCache;
    const cached = this.localCache;
    const unchanged =
      cached?.identities === identities &&
      cached.hosted.length === hosted.length &&
      hosted.every((agent, index) => agent === cached.hosted[index]) &&
      cached.state.status === state.status &&
      cached.state.error === state.error &&
      cached.state.teams === state.teams;
    // Reread each agent's binding only after one may have changed.
    const bindings = this.executions.bindingChanges();
    if (unchanged && cached.bindings === bindings) return cached.value;
    const remote = new Set(
      identities
        .filter(
          (identity) => !identity.deleted && this.executions.read(identity.key),
        )
        .map((identity) => identity.key),
    );
    if (
      unchanged &&
      cached.remote.size === remote.size &&
      [...remote].every((key) => cached.remote.has(key))
    ) {
      this.localCache = { ...cached, bindings };
      return cached.value;
    }
    const value: LocalAgentsSnapshot = Object.freeze({
      status: state.status,
      agents: freezeArray(
        identities
          .filter((identity) => !identity.deleted)
          .map(({ key, pubkey, name, relay, owner, picture, type, deleting }) =>
            Object.freeze({
              pubkey,
              name,
              relayUrl: relay,
              owner,
              type,
              ...(deleting ? { deleting: true as const } : {}),
              ...(remote.has(key) ? { execution: "remote" as const } : {}),
              ...(picture ? { picture } : {}),
            }),
          ),
      ),
      ...(hosted.length
        ? {
            hosted: freezeArray(
              hosted.map(({ pubkey, name, relay, owner, picture, type }) =>
                Object.freeze({
                  pubkey,
                  name,
                  relayUrl: relay,
                  owner,
                  runtime: type,
                  ...(picture ? { picture } : {}),
                }),
              ),
            ),
          }
        : {}),
      teams: freezeArray(
        state.teams.map(({ id, members }) => Object.freeze({ id, members })),
      ),
      ...(state.error ? { error: state.error } : {}),
    });
    this.localCache = { identities, state, bindings, remote, hosted, value };
    return value;
  };
  creationRequests = () => this.requests;
  dismissCreation = (id: string) => {
    if (this.approving.has(id)) return;
    this.requests = this.requests.filter((request) => request.id !== id);
    this.notify();
  };
  updateRequests = () => this.updates;
  dismissUpdate = (id: string) => {
    if (this.approving.has(id)) return;
    this.updates = this.updates.filter((request) => request.id !== id);
    this.updateProgress.delete(id);
    this.notify();
  };
  teamUpdateRequests = () => this.teamUpdates;
  dismissTeamUpdate = (id: string) => {
    if (this.approving.has(id)) return;
    this.teamUpdates = this.teamUpdates.filter((request) => request.id !== id);
    this.notify();
  };

  configHistory = (key: AgentKey): ConfigHistory | undefined => {
    const agent = this.liveMember(key);
    const pubkey = pubkeyOf(key);
    const config = agent && this.communityConfigs.get(this.configHome(agent));
    const sides = config?.history(pubkey);
    if (!agent || !config || !sides?.length) return undefined;
    const schema = this.types().find((type) => type.key === agent.type)
      ?.syncedSettings?.schema;
    return {
      read: config.read,
      sides,
      ...(schema && {
        settings: { agentType: agent.type, schema, owner: agent.owner },
      }),
      settingsProblem: this.otherType(agent)
        ? "These settings belong to another harness. Use a client with that harness to change or restore them."
        : undefined,
      revise: async (side, template) => {
        // As a save: a revert can't put this type back over another's.
        const problem = side === "settings" && this.otherType(agent);
        if (problem) return { status: "refused", message: problem };
        return revertOutcome(await config.revise(pubkey, side, template));
      },
    };
  };
  teamHistory = (id: string): ConfigHistory | undefined => {
    const community = this.teamHome(id, undefined);
    const config = community ? this.communityConfigs.get(community) : undefined;
    const side = config?.teamHistory(id);
    if (!config || !side) return undefined;
    return {
      read: config.read,
      sides: [side],
      revise: async (_side, template) => {
        try {
          return revertOutcome(await config.reviseTeam(id, template));
        } catch (error) {
          return { status: "refused", message: message(error) };
        }
      },
    };
  };

  holdTeam = (id: string) => {
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(id) ?? 1) - 1;
      if (left > 0) return void this.held.set(id, left);
      this.held.delete(id);
      if (this.moving.has(id)) this.unheld.add(id);
      for (const origin of this.communityConfigs.keys())
        void this.moveTeams(origin);
    };
  };

  teamSync = (id: string): SyncState => {
    const synced = this.synced().find((entry) => entry.team.id === id);
    if (synced) return { synced: synced.community };
    const conflict = this.conflicts.get(id);
    if (conflict) return { conflict };
    const local = this.teamList.find((team) => team.id === id);
    const move = this.teamMoves.get(id);
    const where =
      local && moveHome(local.members, (p) => this.homesOf(p), move);
    if (where && "stay" in where && where.stay === "communities")
      return { local: "communities" };
    const home = where && "home" in where ? where.home : move?.community;
    if (home && this.bound.get(home)?.binding?.support === "unsupported")
      return { local: "unsupported" };
    return { local: move?.failed ? "failed" : undefined };
  };

  agentSync = (key: AgentKey): SyncState | undefined => {
    const agent = this.liveMember(key);
    if (!agent) return undefined;
    const home = this.configHome(agent);
    if (this.bound.get(home)?.binding?.support === "unsupported")
      return { local: "unsupported" };
    const sides = Object.values(
      this.communityConfigs.get(home)?.binding(pubkeyOf(key)) ?? {},
    );
    if (sides.some((side) => side?.mode === "local"))
      return { local: "failed" };
    return sides.length && sides.every((side) => side?.mode === "synced")
      ? { synced: home }
      : undefined;
  };

  // Defined in later layers.
  protected abstract checkExecution(
    ...args: Parameters<AgentsServiceRegistry["checkExecution"]>
  ): ReturnType<AgentsServiceRegistry["checkExecution"]>;
  protected abstract checkExecutionType(
    ...args: Parameters<AgentsServiceRegistry["checkExecutionType"]>
  ): ReturnType<AgentsServiceRegistry["checkExecutionType"]>;
  protected abstract renderAgain(
    ...args: Parameters<AgentsServiceRegistry["renderAgain"]>
  ): ReturnType<AgentsServiceRegistry["renderAgain"]>;
  protected abstract selectedHarnesses(
    ...args: Parameters<AgentsServiceRegistry["selectedHarnesses"]>
  ): ReturnType<AgentsServiceRegistry["selectedHarnesses"]>;
  protected abstract modelRoute(
    ...args: Parameters<AgentsServiceRegistry["modelRoute"]>
  ): ReturnType<AgentsServiceRegistry["modelRoute"]>;
  protected abstract recommendedAnswer(
    ...args: Parameters<AgentsServiceRegistry["recommendedAnswer"]>
  ): ReturnType<AgentsServiceRegistry["recommendedAnswer"]>;
  protected abstract turnInstructions(
    ...args: Parameters<AgentsServiceAttention["turnInstructions"]>
  ): ReturnType<AgentsServiceAttention["turnInstructions"]>;
  protected abstract attentionProvider(
    ...args: Parameters<AgentsServiceAttention["attentionProvider"]>
  ): ReturnType<AgentsServiceAttention["attentionProvider"]>;
  protected abstract history(
    ...args: Parameters<AgentsServiceAttention["history"]>
  ): ReturnType<AgentsServiceAttention["history"]>;
  protected abstract startAttentionSource(
    ...args: Parameters<AgentsServiceAttention["startAttentionSource"]>
  ): ReturnType<AgentsServiceAttention["startAttentionSource"]>;
  protected abstract wakeIn(
    ...args: Parameters<AgentsServiceAttention["wakeIn"]>
  ): ReturnType<AgentsServiceAttention["wakeIn"]>;
  protected abstract interruptedKeys(
    ...args: Parameters<AgentsServiceRequests["interruptedKeys"]>
  ): ReturnType<AgentsServiceRequests["interruptedKeys"]>;
  protected abstract inbox(
    ...args: Parameters<AgentsServiceRequests["inbox"]>
  ): ReturnType<AgentsServiceRequests["inbox"]>;
  protected abstract pendingRequests(
    ...args: Parameters<AgentsServiceRequests["pendingRequests"]>
  ): ReturnType<AgentsServiceRequests["pendingRequests"]>;
  protected abstract callerOrigin(
    ...args: Parameters<AgentsServiceRequests["callerOrigin"]>
  ): ReturnType<AgentsServiceRequests["callerOrigin"]>;
  protected abstract callerTeams(
    ...args: Parameters<AgentsServiceRequests["callerTeams"]>
  ): ReturnType<AgentsServiceRequests["callerTeams"]>;
  protected abstract agentReadout(
    ...args: Parameters<AgentsServiceRequests["agentReadout"]>
  ): ReturnType<AgentsServiceRequests["agentReadout"]>;
  protected abstract teamReadout(
    ...args: Parameters<AgentsServiceRequests["teamReadout"]>
  ): ReturnType<AgentsServiceRequests["teamReadout"]>;
  protected abstract updateKind(
    ...args: Parameters<AgentsServiceRequests["updateKind"]>
  ): ReturnType<AgentsServiceRequests["updateKind"]>;
  abstract classifier(
    ...args: Parameters<AgentsServiceRequests["classifier"]>
  ): ReturnType<AgentsServiceRequests["classifier"]>;
  protected abstract availability(
    ...args: Parameters<AgentsServiceRequests["availability"]>
  ): ReturnType<AgentsServiceRequests["availability"]>;
  protected abstract updateClassifier(
    ...args: Parameters<AgentsServiceRequests["updateClassifier"]>
  ): ReturnType<AgentsServiceRequests["updateClassifier"]>;
  protected abstract context(
    ...args: Parameters<AgentsServiceProvision["context"]>
  ): ReturnType<AgentsServiceProvision["context"]>;
  protected abstract displayName(
    ...args: Parameters<AgentsServiceProvision["displayName"]>
  ): ReturnType<AgentsServiceProvision["displayName"]>;
  protected abstract selectedOrigin(
    ...args: Parameters<AgentsServiceProvision["selectedOrigin"]>
  ): ReturnType<AgentsServiceProvision["selectedOrigin"]>;
  protected abstract unfinishedRemoval(
    ...args: Parameters<AgentsServiceSave["unfinishedRemoval"]>
  ): ReturnType<AgentsServiceSave["unfinishedRemoval"]>;
  protected abstract otherType(
    ...args: Parameters<AgentsServiceSave["otherType"]>
  ): ReturnType<AgentsServiceSave["otherType"]>;
  protected abstract threadsApart(
    ...args: Parameters<AgentsServiceSessions["threadsApart"]>
  ): ReturnType<AgentsServiceSessions["threadsApart"]>;
  abstract sessionState(
    ...args: Parameters<AgentsServiceSessions["sessionState"]>
  ): ReturnType<AgentsServiceSessions["sessionState"]>;
  protected abstract turnSections(
    ...args: Parameters<AgentsServiceSessions["turnSections"]>
  ): ReturnType<AgentsServiceSessions["turnSections"]>;
  protected abstract turnConversationInstructions(
    ...args: Parameters<AgentsServiceSessions["turnConversationInstructions"]>
  ): ReturnType<AgentsServiceSessions["turnConversationInstructions"]>;
  protected abstract followType(
    ...args: Parameters<AgentsServiceRetype["followType"]>
  ): ReturnType<AgentsServiceRetype["followType"]>;
  protected abstract retakeType(
    ...args: Parameters<AgentsServiceRetype["retakeType"]>
  ): ReturnType<AgentsServiceRetype["retakeType"]>;
  protected abstract followRecommendedHarness(
    ...args: Parameters<AgentsServiceRetype["followRecommendedHarness"]>
  ): ReturnType<AgentsServiceRetype["followRecommendedHarness"]>;
  protected abstract exclusive<T>(
    pubkey: string,
    step: () => Promise<T>,
  ): Promise<T>;
  protected abstract teamHome(
    ...args: Parameters<AgentsServiceTeams["teamHome"]>
  ): ReturnType<AgentsServiceTeams["teamHome"]>;
  protected abstract homesOf(
    ...args: Parameters<AgentsServiceTeams["homesOf"]>
  ): ReturnType<AgentsServiceTeams["homesOf"]>;
  protected abstract moveTeams(
    ...args: Parameters<AgentsServiceTeams["moveTeams"]>
  ): ReturnType<AgentsServiceTeams["moveTeams"]>;
  protected abstract synced(
    ...args: Parameters<AgentsServiceTeams["synced"]>
  ): ReturnType<AgentsServiceTeams["synced"]>;
  protected abstract allTeams(
    ...args: Parameters<AgentsServiceTeams["allTeams"]>
  ): ReturnType<AgentsServiceTeams["allTeams"]>;
  protected abstract teamsChanged(
    ...args: Parameters<AgentsServiceTeams["teamsChanged"]>
  ): ReturnType<AgentsServiceTeams["teamsChanged"]>;
  protected abstract rowsOf(
    ...args: Parameters<AgentsServiceTeams["rowsOf"]>
  ): ReturnType<AgentsServiceTeams["rowsOf"]>;
  protected abstract rowOf(
    ...args: Parameters<AgentsServiceTeams["rowOf"]>
  ): ReturnType<AgentsServiceTeams["rowOf"]>;
  protected abstract listedAgents(
    ...args: Parameters<AgentsServiceListing["listedAgents"]>
  ): ReturnType<AgentsServiceListing["listedAgents"]>;
  protected abstract change(
    ...args: Parameters<AgentsServiceListing["change"]>
  ): ReturnType<AgentsServiceListing["change"]>;
  protected abstract progress(
    ...args: Parameters<AgentsServiceListing["progress"]>
  ): ReturnType<AgentsServiceListing["progress"]>;
  protected abstract timersOf(
    ...args: Parameters<AgentsServiceListing["timersOf"]>
  ): ReturnType<AgentsServiceListing["timersOf"]>;
  protected abstract teammates(
    ...args: Parameters<AgentsServiceListing["teammates"]>
  ): ReturnType<AgentsServiceListing["teammates"]>;
  protected abstract applyRelaySet(
    ...args: Parameters<AgentsServiceProtection["applyRelaySet"]>
  ): ReturnType<AgentsServiceProtection["applyRelaySet"]>;
  protected abstract attentionRevision(
    ...args: Parameters<AgentsServiceProtection["attentionRevision"]>
  ): ReturnType<AgentsServiceProtection["attentionRevision"]>;
  protected abstract relayWriter(
    ...args: Parameters<AgentsServiceProtection["relayWriter"]>
  ): ReturnType<AgentsServiceProtection["relayWriter"]>;
  protected abstract changeProtection(
    ...args: Parameters<AgentsServiceProtection["changeProtection"]>
  ): ReturnType<AgentsServiceProtection["changeProtection"]>;
  protected abstract liveMember(
    ...args: Parameters<AgentsServiceConfig["liveMember"]>
  ): ReturnType<AgentsServiceConfig["liveMember"]>;
  protected abstract recordOf(
    ...args: Parameters<AgentsServiceConfig["recordOf"]>
  ): ReturnType<AgentsServiceConfig["recordOf"]>;
  protected abstract view(
    ...args: Parameters<AgentsServiceConfig["view"]>
  ): ReturnType<AgentsServiceConfig["view"]>;
  protected abstract configHome(
    ...args: Parameters<AgentsServiceConfig["configHome"]>
  ): ReturnType<AgentsServiceConfig["configHome"]>;
  protected abstract resolve(
    ...args: Parameters<AgentsServiceConfig["resolve"]>
  ): ReturnType<AgentsServiceConfig["resolve"]>;
  protected abstract bindingOf(
    ...args: Parameters<AgentsServiceConfig["bindingOf"]>
  ): ReturnType<AgentsServiceConfig["bindingOf"]>;
  protected abstract agent(
    ...args: Parameters<AgentsServiceConfig["agent"]>
  ): ReturnType<AgentsServiceConfig["agent"]>;
  protected abstract reloading(
    ...args: Parameters<AgentsServiceConfig["reloading"]>
  ): ReturnType<AgentsServiceConfig["reloading"]>;
  protected abstract ready(
    ...args: Parameters<AgentsServiceConfig["ready"]>
  ): ReturnType<AgentsServiceConfig["ready"]>;
  abstract refresh(
    ...args: Parameters<AgentsServiceConfig["refresh"]>
  ): ReturnType<AgentsServiceConfig["refresh"]>;
  protected abstract settleList(
    ...args: Parameters<AgentsServiceConfig["settleList"]>
  ): ReturnType<AgentsServiceConfig["settleList"]>;
  protected abstract readList(
    ...args: Parameters<AgentsServiceSync["readList"]>
  ): ReturnType<AgentsServiceSync["readList"]>;
  protected abstract watch(
    ...args: Parameters<AgentsServiceSync["watch"]>
  ): ReturnType<AgentsServiceSync["watch"]>;
  protected abstract reconnect(
    ...args: Parameters<AgentsServiceSync["reconnect"]>
  ): ReturnType<AgentsServiceSync["reconnect"]>;
  protected abstract unbind(
    ...args: Parameters<AgentsServiceSync["unbind"]>
  ): ReturnType<AgentsServiceSync["unbind"]>;
  protected abstract update(
    ...args: Parameters<AgentsServiceSync["update"]>
  ): ReturnType<AgentsServiceSync["update"]>;
  protected abstract attend(
    ...args: Parameters<AgentsServiceSync["attend"]>
  ): ReturnType<AgentsServiceSync["attend"]>;
  protected abstract control(
    ...args: Parameters<AgentsServiceSync["control"]>
  ): ReturnType<AgentsServiceSync["control"]>;
  protected abstract announce(
    ...args: Parameters<AgentsServiceSync["announce"]>
  ): ReturnType<AgentsServiceSync["announce"]>;
  protected abstract notify(
    ...args: Parameters<AgentsServiceSync["notify"]>
  ): ReturnType<AgentsServiceSync["notify"]>;
  protected abstract channelOf(
    ...args: Parameters<AgentsServiceSync["channelOf"]>
  ): ReturnType<AgentsServiceSync["channelOf"]>;
  protected abstract contextForMention(
    ...args: Parameters<AgentsServiceSync["contextForMention"]>
  ): ReturnType<AgentsServiceSync["contextForMention"]>;
  protected abstract member(
    ...args: Parameters<AgentsServiceSync["member"]>
  ): ReturnType<AgentsServiceSync["member"]>;
  protected abstract reads(
    ...args: Parameters<AgentsServiceSync["reads"]>
  ): ReturnType<AgentsServiceSync["reads"]>;
  protected abstract dm(
    ...args: Parameters<AgentsServiceSync["dm"]>
  ): ReturnType<AgentsServiceSync["dm"]>;
}
