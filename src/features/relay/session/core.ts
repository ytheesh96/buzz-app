import type { createMemberAdditions } from "../../channel-members/operations";
import type { repoDestinations } from "../../repos/destinations";
import type { createAgentChoices } from "../../agents/choices";
import { legacyWorkspaceRecipeCoordinate } from "../../channel-templates/model";
import type { createChannelKit } from "../../channel-templates/capability";
import type { channelTemplates } from "../../channel-templates/local";
import type {
  createChannelSetup,
  ChannelCreationInput,
} from "../../channel-templates/setup";
import type { createPresence } from "../../presence/presence";
import type { withHostedAgents } from "../../presence/hosted";
import type { createAgentMemories } from "../../agents/memory";
import { bindNames } from "../../identity-names/service";
import type { createMemberAdministration } from "../../channel-members/administration";
import type { createChannelLifecycle } from "../channel-lifecycle";
import { createChannelDetails } from "../channel-details";
import type { createWorkflows } from "../../workflows/capability";
import type { createRelayReader, ReadOptions, RelayReader } from "../reader";
import type { createAgentActivity } from "../../agents/activity";
import type { createProfileSearch } from "../profile-search";
import type { createChannelWrites } from "../channel-writes";
import type { createAgentLibrary } from "../../agents/library";
import type { createIdentityArchives } from "../identity-archives";
import {
  type createReadState,
  browserReadPublisherLock,
  type ReadPublisherLock,
} from "../read-state";
import {
  browserReadStateStorage,
  type ReadStateStorage,
} from "../read-state-storage";
import type { createTyping } from "../typing";
import type { createUnread } from "../unread";
import type { createInboxFeed } from "../inbox-feed";
import type { IncomingListener, LiveListener } from "../incoming";
import type { ChannelList, ChannelSummary } from "../contracts";
import type { createChannelActivity } from "../channel-activity";
import type { SidebarGroups } from "../sidebar-preferences";
import type { createSidebarPreferencesStore } from "../sidebar-preferences-store";
import type { createUserStatuses } from "../user-status";
import type { createEmojiDirectory } from "../emoji-directory";
import type { createProfileDirectory } from "../profile-directory";
import type { createChannelStore } from "../store";
import { MessageClock } from "../message-order";
import type { ReadTransport } from "../transport";
import type { LiveSnapshot, LiveSubscription } from "../live";
import type { ReadFilter, RelayEvent, EventData } from "../events";
import type { createOutbox, OutgoingEvent } from "../outbox";
import { relayPartition, transportPartition } from "../partition";
import type { createThreadFollowSync } from "../follow-manager";
import type { createThreadView, ThreadResume } from "../threads";
import { ByteLru } from "../budget";
import { liveRecoveryStatus } from "../live-recovery";
import type { createRecovery, RecoveryStatus } from "../recovery";
import type { createReminders } from "../reminders";
import type { createScheduledSends } from "../scheduled-sends";
import type { ArtifactSyncOwner } from "../artifact-sync";
import { freezeArray } from "../../../shared/freeze-array.ts";
import {
  type Background,
  backgroundClock,
  type quietListeners,
} from "../background-lane";
import type { RelayWriter } from "../transport";
import type { AttachmentUpload } from "../attachments";
import type { ArtifactSummaryReader } from "../artifact-summaries";
import type { IdentityNameView } from "../../identity-names/service";
import type { ChannelDetailsCapability } from "../channel-details";
import type {
  RelaySessionOptions,
  Catchup,
  LiveView,
  SetupNotice,
} from "./types";
import { EMPTY_LOCAL_WRITES } from "./helpers";
import type { RelaySessionBasics } from "./basics";
import type { RelaySessionLocal } from "./local";
import type { RelaySessionAccept } from "./accept";
import type { RelaySessionServices } from "./services";
import type { RelaySessionFeeds } from "./feeds";
import type { RelaySessionAttend } from "./attend";
import type { RelaySessionMentions } from "./mentions";
import type { RelaySessionWrites } from "./writes";
import type { RelaySessionWorkspaces } from "./workspaces";
import type { RelaySessionSetup } from "./setup";
import type { RelaySessionCreation } from "./creation";
import type { RelaySessionObject } from "./object";
import type { RelaySessionRoster } from "./roster";
import type { RelaySessionInterests } from "./interests";
import type { RelaySessionCatchup } from "./catchup";
import type { RelaySessionTraffic } from "./traffic";

// The relay session's state: every field and the constructor, which sets
// them up in the order `createRelaySession` always has. The layers in this
// folder add its methods; see `../session.ts`.

export abstract class RelaySessionCore {
  protected readonly transport: ReadTransport | null;
  protected readonly options: RelaySessionOptions;
  protected closed: boolean;
  // Thread views share the store's clock; thread() shadows `options`.
  protected readonly storeNow: (() => number) | undefined;
  protected readonly storeCachedOnly: boolean;
  protected readonly lifetime: AbortController;
  protected uploadLifetime: AbortController;
  protected readonly profiling: ReturnType<
    RelaySessionBasics["createProfiling"]
  >;
  protected readonly requests: ReturnType<typeof createRelayReader>;
  // Finite public consumers have no recovery source. Internal roster, history,
  // catch-up and preference reads keep their existing coordinator and cooldowns.
  // The request scheduler retires in-flight reads on access and cache changes;
  // `retireBackoffs` applies the same rule to reads waiting out a backoff.
  protected readonly backoffs: Map<
    AbortController,
    readonly ReadFilter[] | undefined
  >;
  protected revision: number;
  protected accessEpoch: number;
  protected cancelPendingRosterReads: (() => void) | undefined;
  protected cacheClearEpoch: number;
  protected cacheClearing: number;
  // Access changes update every owned snapshot before invoking subscribers.
  // A subscriber of one projection may synchronously read any other projection.
  protected revoking: number;
  protected readonly notifications: Set<() => void>;
  protected batchLocal: readonly OutgoingEvent[] | undefined;
  /** Open thread views per conversation. */
  protected readonly threadChannels: Map<string, number>;
  /** Conversations held in the foreground without a mounted view, and holds
   * on every conversation (the key `*`). */
  protected readonly foregroundHolds: Map<string, number>;
  /** Live evidence for any other conversation is announced at a fixed rate. */
  protected readonly shown: (id: string) => boolean;
  protected readonly lanes: Background;
  protected readonly quiet: ReturnType<typeof quietListeners>;
  protected canAccess: (id: string) => boolean;
  protected readonly typing: ReturnType<typeof createTyping>;
  protected readonly recent: ByteLru<{
    event: RelayEvent;
    revision: number;
    incoming?: "replay" | "live";
  }>;
  protected readonly observations: Set<(events: readonly RelayEvent[]) => void>;
  protected readonly incomingListeners: Set<IncomingListener>;
  protected readonly liveEventListeners: Set<LiveListener>;
  protected readonly replayListeners: Set<LiveListener>;
  protected readonly timers: Set<ReturnType<typeof setTimeout>>;
  protected readonly pendingConfirmation: Set<string>;
  protected readonly refreshers: Set<() => Promise<void>>;
  protected readonly views: Map<() => void, (clear?: boolean) => void>;
  protected readonly observedRechecks: Set<() => void>;
  protected readonly threads: Set<ReturnType<typeof createThreadView>>;
  /** Recently closed threads, so reopening one shows it at once. Memory only;
   * dropped with any access change. */
  protected readonly resumes: ByteLru<ThreadResume>;
  protected readonly writer: RelayWriter | undefined;
  protected readonly ownerMentionStore: ReturnType<
    RelaySessionBasics["createOwnerMentionStore"]
  >;
  protected readonly clock: MessageClock;
  protected readonly uploadAttachment: AttachmentUpload | undefined;
  protected readonly writes: ReturnType<typeof createOutbox> | undefined;
  protected retainedChannelEvents: () => readonly RelayEvent[];
  protected retainedChannelEvent: (id: string) => RelayEvent | undefined;
  // Every visibility pass looks local writes up by ID. The index changes only
  // with the outbox's snapshot, so it is built once per snapshot.
  protected localIndex:
    | { raw: readonly OutgoingEvent[]; byId: Map<string, EventData> }
    | undefined;
  /** The local writes views may show. An unchanged result keeps its identity,
   * so a view can tell that nothing it projects from them changed. */
  protected shownLocal: readonly OutgoingEvent[];
  protected readonly localViews: ReturnType<
    RelaySessionLocal["createLocalViews"]
  >;
  protected sweeping: boolean;
  protected sweepAgain: boolean;
  /** Solo chats this device is starting; set once channel writes exist. */
  protected startingChannel: (id: string) => Promise<void> | undefined;
  // Name-only profile search, when the relay has it. Like directory reads,
  // results stay out of the shared profile views: admitting a search page
  // could evict conversation profiles.
  protected readonly nameSearch:
    | ((
        query: string,
        limit: number,
        page: number,
        options?: ReadOptions,
      ) => Promise<readonly RelayEvent[]>)
    | undefined;
  protected readonly verified: RelayReader;
  protected readonly searchProfiles: ReturnType<typeof createProfileSearch>;
  protected readonly observedPresence: ReturnType<typeof createPresence>;
  protected readonly archives: ReturnType<typeof createIdentityArchives>;
  protected readonly profiles: ReturnType<typeof createProfileDirectory>;
  protected readonly presence: ReturnType<typeof withHostedAgents>;
  protected readonly emoji: ReturnType<typeof createEmojiDirectory>;
  protected readonly statuses: ReturnType<typeof createUserStatuses>;
  protected memoryConnected: boolean;
  protected readonly memories: ReturnType<typeof createAgentMemories>;
  protected readonly agentLibrary: ReturnType<typeof createAgentLibrary>;
  // Other members' agents shared with the viewer, offered in New chat.
  protected readonly sharedAgents: ReturnType<typeof createAgentLibrary>;
  protected readonly agentChoices: ReturnType<typeof createAgentChoices>;
  protected readonly nameSource: ReturnType<
    RelaySessionServices["createNameSource"]
  >;
  protected readonly identityNames: IdentityNameView & { dispose(): void };
  protected readonly activity: ReturnType<typeof createAgentActivity>;
  protected readonly channelActivity: ReturnType<typeof createChannelActivity>;
  /** When the last full channel-list read completed, whatever started it. */
  protected rosterReadAt: number;
  protected readonly channels: ReturnType<typeof createChannelStore>;
  protected readonly repositories: ReturnType<typeof repoDestinations>;
  protected readonly details: {
    capability: ChannelDetailsCapability;
    cancel: () => void;
    clear: () => void;
    dispose(): void;
  };
  protected readonly lifecycle: ReturnType<typeof createChannelLifecycle>;
  protected readonly memberAdministration: ReturnType<
    typeof createMemberAdministration
  >;
  protected readonly workflows: ReturnType<typeof createWorkflows>;
  /** Callers holding `demandActivity`, beyond the sidebar's own needs. */
  protected activityDemand: number;
  protected sourceChannelList: ChannelList;
  protected activityChannelList: ChannelList;
  protected channelActivityRevision: number;
  protected readonly projectedChannels: WeakMap<ChannelSummary, ChannelSummary>;
  protected readonly channelQueries: ReturnType<
    RelaySessionFeeds["createChannelQueries"]
  >;
  protected readonly readScope: string;
  protected readonly readStorage: ReadStateStorage;
  protected readonly readLock: ReadPublisherLock | undefined;
  protected readonly reads: ReturnType<typeof createReadState>;
  // Synced follow choices share the read-state journal and publisher lock;
  // the device-local store is only the one-time legacy import.
  protected readonly threadFollows: ReturnType<typeof createThreadFollowSync>;
  protected readonly unread: ReturnType<typeof createUnread>;
  protected readonly inboxFeed: ReturnType<typeof createInboxFeed>;
  protected traffic: LiveSubscription | undefined;
  /** Who listens for control frames to which agents (see `controlAgents`). */
  protected readonly controlListeners: Set<
    Readonly<{
      agents: ReadonlySet<string>;
      listener: (event: RelayEvent) => void;
    }>
  >;
  protected readonly artifactSyncs: Set<ArtifactSyncOwner>;
  /** Channels `artifacts.follow` keeps live, each follow's own list. */
  protected readonly followed: Set<readonly string[]>;
  /** Each follow's check, after an access change, for channels it lost. */
  protected readonly followRevocations: Set<() => void>;
  /** Channels each `attend` keeps live for agents' watches, its own list. */
  protected readonly attended: Set<readonly string[]>;
  /** The channels the live routes carry for the viewer: joined and opened,
   * as without any `attend`. */
  protected viewerLive: ReadonlySet<string>;
  /** Channels the session knows only because agents' watches looked them
   * up: an attended channel's metadata read, or a read of every channel that
   * resolved channels the viewer's own reads would not. One leaves once the
   * viewer's traffic knows it too: joined, opened or looked up. */
  protected readonly learnedForAgents: Set<string>;
  /** Channels the viewer's traffic has known this session. Agents' reads
   * never mark one agents-only, even while it is unreadable or unknown: the
   * viewer found it first. */
  protected readonly viewerKnown: Set<string>;
  /** Attended channels read since the last wait ended, in flight or done.
   * One known again leaves it, so it is read at once if it is unknown again. */
  protected readonly attendChecked: Set<string>;
  /** Attended channels whose metadata read is in flight. */
  protected readonly attendReading: Set<string>;
  /** The first wait before an attended channel still unknown is read again,
   * and the most it grows to while channels stay unknown. */
  protected readonly ATTEND_RETRY_MS: number;
  protected readonly ATTEND_RETRY_MAX_MS: number;
  protected attendDelay: number;
  /** One wait for every channel still unknown, so reads do not multiply. */
  protected attendRetry: ReturnType<typeof setTimeout> | undefined;
  /** Attendance lookups in order, one at a time: the reader times a read
   * from when it is queued, so a batch queued behind another background
   * read would spend its deadline waiting. */
  protected attendLookups: Promise<void>;
  protected readonly liveListeners: Set<() => void>;
  protected liveSnapshot: LiveSnapshot;
  protected readonly catchups: Map<string, Catchup>;
  protected liveGeneration: number;
  /** Suspended-preview metadata rechecks in flight. */
  protected previewChecks: number;
  protected liveView: LiveView;
  protected readonly live: Readonly<{
    snapshot: () => LiveView;
    subscribe(listener: () => void): () => void;
    retry(background?: boolean): void;
  }>;
  protected readonly channelWrites: ReturnType<typeof createChannelWrites>;
  // Roster authority invalidates in-flight reads, including account-owned
  // preferences. Retry those once at the current epoch, never channel content
  // or a read cancelled by its caller/session/cache clear.
  protected readonly preferenceReader: {
    read(
      filters: readonly ReadFilter[],
      settings?: ReadOptions,
    ): Promise<readonly RelayEvent[]>;
  };
  protected readonly channelKit: ReturnType<typeof createChannelKit>;
  protected readonly reminders: ReturnType<typeof createReminders> | undefined;
  // Read on demand (the Scheduled view, a schedule's own write); the live
  // own-schedule REQ stays open while any send remains pending.
  protected readonly scheduledSends:
    | ReturnType<typeof createScheduledSends>
    | undefined;
  protected readonly mainAgent: ReturnType<
    RelaySessionWrites["createMainAgent"]
  >;
  protected legacyWorkspaceEpoch: AbortController;
  protected legacyWorkspaceCache: SidebarGroups | undefined;
  // Workspaces the old Solo sidebar listed; they keep its Show more cap.
  protected legacySoloCache: readonly string[] | undefined;
  protected readonly legacyWorkspaceCoordinates: string[];
  protected readonly removeWorkspace: ReturnType<
    RelaySessionWorkspaces["createRemoveWorkspace"]
  >;
  protected readonly assignWorkspace: ReturnType<
    RelaySessionWorkspaces["createAssignWorkspace"]
  >;
  // A missing roster row can also mean access was lost. Keep only confirmed
  // deletes for reclamation when their immediate cleanup cannot save.
  protected readonly deletedWorkspaceFilings: Set<string>;
  protected readonly sidebarPreferences: ReturnType<
    typeof createSidebarPreferencesStore
  >;
  protected setupNotices: readonly SetupNotice[];
  protected readonly setupListeners: Set<() => void>;
  protected readonly channelSetup:
    | ReturnType<typeof createChannelSetup>
    | undefined;
  // This session's last unconfirmed ordinary Create. Only an identical request
  // reuses it, so a retry cannot make a second channel; nothing restores it.
  protected unconfirmed:
    | Readonly<{
        signature: string;
        id: string;
        operation: string;
        input: ChannelCreationInput;
      }>
    | undefined;
  // Identical concurrent requests by name share one resolution and create.
  protected readonly naming: Map<string, Promise<string>>;
  protected templateNames: {
    from?: ReturnType<typeof channelTemplates.snapshot>;
    value: readonly Readonly<{ id: string; name: string }>[];
  };
  protected readonly channelCreation: ReturnType<
    RelaySessionCreation["createChannelCreation"]
  >;
  protected readonly memberAdditions: ReturnType<typeof createMemberAdditions>;
  // Background reads only. A failed read always retries; see recovery.ts.
  // The live source also owns the channel roster and suspended public
  // previews (live.retry retries both).
  protected readonly liveRecovery: Readonly<{
    status(): RecoveryStatus;
    subscribe(listener: () => void): () => void;
    retry(background?: boolean): void;
    reauthorize?(): void;
  }>;
  protected threadRecovery: () => void;
  protected readonly recovery: ReturnType<typeof createRecovery> | undefined;
  // A live stream that connects again proves the relay answers: retry the
  // other failed reads now instead of waiting out their delay.
  protected liveWasConnected: boolean;
  protected readonly stopLiveRecovery: () => void;
  protected readonly readArtifactSummaries: ArtifactSummaryReader | undefined;
  protected readonly session: ReturnType<RelaySessionObject["createSession"]>;
  /** Named member-added hints awaiting one exact read, the confirmation in
   * flight for each channel, and whether the running full pass inherited grants
   * from confirmations it superseded. Transports deliver one event per call, so
   * hints coalesce across deliveries until the next timer turn; a channel whose
   * confirmation is still pending is not read again, because resolve never
   * merges its fresh reads. */
  protected readonly hintQueue: Set<string>;
  protected readonly hintReads: Map<string, AbortController>;
  protected rosterOwesGrants: boolean;
  protected hintTimer: ReturnType<typeof setTimeout> | undefined;
  protected rosterTimer: ReturnType<typeof setTimeout> | undefined;
  protected strongRosterRefresh: boolean;
  protected readonly stopHintGuard: () => void;
  // Live heads invalidate reads. Their payloads never supply migration data.
  protected readonly sidebarHeads: Map<
    string,
    Pick<RelayEvent, "id" | "created_at">
  >;
  protected readonly stopWarmPreferences: () => void;
  protected refreshedGeneration: number;
  /** When unread was last asked for a full repair: a connection's first
   * establishment, then the recovery tick's backstop. */
  protected unreadRepairedAt: number;
  /** Held profiles still need a full read: none has completed since the
   * session started or since the last one was asked for. */
  protected profilesOwed: boolean;
  protected profilesRead: number;
  /** The full read each global route's establishment may skip. A continuous
   * replay sent every stored change since the last connection heard the
   * relay, so its read is skipped unless an earlier one is still owed. A cut
   * replay reads again; so does a route that fails or goes unreported, once
   * per connection. */
  protected readonly globalReads: ReturnType<
    RelaySessionInterests["createGlobalReads"]
  >;
  /** Per global route, the connection whose covered reads are settled. */
  protected readonly coveredGeneration: {
    profiles: number;
    membership: number;
  };
  /** No route has been established since the stream dropped, or ever: a
   * thread view opened now reads while it is down. */
  protected streamDropped: boolean;
  protected readonly catchupRunning: Map<string, Catchup>;
  protected readonly catchupQueue: Set<string>;
  protected activityRosterKey: string | undefined;
  protected readonly stopActivityRoster: () => void;
  protected readonly stopActivityPreferences: () => void;
  protected readonly stopInterests: () => void;

  constructor(transport: ReadTransport | null, options: RelaySessionOptions) {
    this.transport = transport;
    this.options = options;
    this.closed = false;
    this.storeNow = options.now;
    this.storeCachedOnly = !!options.cachedOnly;
    this.lifetime = new AbortController();
    this.uploadLifetime = new AbortController();
    this.profiling = this.createProfiling();
    this.requests = this.createRequests();
    this.backoffs = new Map<
      AbortController,
      readonly ReadFilter[] | undefined
    >();
    this.revision = 0;
    this.accessEpoch = 0;
    this.cacheClearEpoch = 0;
    this.cacheClearing = 0;
    this.revoking = 0;
    this.notifications = new Set<() => void>();
    this.threadChannels = new Map<string, number>();
    this.foregroundHolds = new Map<string, number>();
    this.shown = options.backgroundLane
      ? (id: string) =>
          this.foregroundHolds.has("*") ||
          this.channels.watched(id) ||
          this.threadChannels.has(id) ||
          this.foregroundHolds.has(id)
      : () => true;
    this.lanes = { shown: this.shown, clock: backgroundClock() };
    this.quiet = this.createQuiet();
    this.canAccess = () => true;
    this.typing = this.createTyping();
    this.recent = new ByteLru<{
      event: RelayEvent;
      revision: number;
      incoming?: "replay" | "live";
    }>(4096, 8 * 1024 * 1024);
    this.observations = new Set<(events: readonly RelayEvent[]) => void>();
    this.incomingListeners = new Set<IncomingListener>();
    this.liveEventListeners = new Set<LiveListener>();
    this.replayListeners = new Set<LiveListener>();
    this.timers = new Set<ReturnType<typeof setTimeout>>();
    this.pendingConfirmation = new Set<string>();
    this.refreshers = new Set<() => Promise<void>>();
    this.views = new Map<() => void, (clear?: boolean) => void>();
    this.observedRechecks = new Set<() => void>();
    this.threads = new Set<ReturnType<typeof createThreadView>>();
    this.resumes = new ByteLru<ThreadResume>(32, 8 * 1024 * 1024);
    this.writer = transport?.writer;
    this.ownerMentionStore = this.createOwnerMentionStore();
    this.clock = new MessageClock();
    this.uploadAttachment = transport?.uploadAttachment;
    this.writes = this.createWrites();
    this.retainedChannelEvents = () => [];
    this.retainedChannelEvent = () => undefined;
    this.shownLocal = EMPTY_LOCAL_WRITES;
    this.localViews = this.createLocalViews();
    this.sweeping = false;
    this.sweepAgain = false;
    this.startingChannel = () => undefined;
    this.nameSearch = options.cachedOnly
      ? undefined
      : this.requests.reader.searchProfiles;
    this.verified = this.createVerified();
    this.searchProfiles = this.createSearchProfiles();
    this.observedPresence = this.createObservedPresence();
    this.archives = this.createArchives();
    this.profiles = this.createProfiles();
    this.presence = this.createPresence();
    this.emoji = this.createEmoji();
    this.statuses = this.createStatuses();
    this.memoryConnected = !transport?.subscribe;
    this.memories = this.createMemories();
    this.agentLibrary = this.createAgentLibrary();
    this.sharedAgents = this.createSharedAgents();
    this.agentChoices = this.createAgentChoices();
    this.nameSource = this.createNameSource();
    this.identityNames =
      options.identityNames?.bind(this.nameSource) ??
      bindNames(this.nameSource);
    this.activity = this.createActivity();
    this.channelActivity = this.createChannelActivity();
    this.rosterReadAt = 0;
    this.channels = this.createChannels();
    this.canAccess = this.channels.canAccess;
    this.retainedChannelEvent = this.channels.retainedEvent;
    this.retainedChannelEvents = this.channels.retainedEvents;
    this.repositories = this.createRepositories();
    this.details = createChannelDetails({
      reader:
        transport && !options.cachedOnly ? this.requests.reader : undefined,
      writer: transport?.channelDetails,
      labels: transport?.channelIdentity === true,
      viewer: transport?.viewer ?? "",
      relayAuthor: transport?.relayAuthor ?? "",
      canAccess: (id) => !this.closed && this.channels.canParticipate(id),
      acceptDiscovery: (events) => this.channels.acceptDiscovery(events),
    });
    this.lifecycle = this.createLifecycle();
    this.memberAdministration = this.createMemberAdministration();
    this.workflows = this.createWorkflows();
    this.activityDemand = 0;
    this.sourceChannelList = this.channels.queries.list();
    this.activityChannelList = Object.freeze({
      ...this.sourceChannelList,
      activityStatus: this.channelActivity.status(),
      ...(this.channelActivity.transient() && {
        activityTransient: true as const,
      }),
    });
    this.channelActivityRevision = this.channelActivity.revision();
    this.projectedChannels = new WeakMap<ChannelSummary, ChannelSummary>();
    this.channelQueries = this.createChannelQueries();
    this.readScope = transport
      ? transportPartition(transport)
      : relayPartition("offline", "");
    this.readStorage =
      options.readStateStorage ??
      browserReadStateStorage(this.readScope, transport?.viewer ?? "");
    this.readLock =
      options.readPublisherLock ?? browserReadPublisherLock(this.readScope);
    this.reads = this.createReads();
    this.threadFollows = this.createThreadFollows();
    void this.reads.ready.then(() => this.threadFollows.refresh());
    this.unread = this.createUnread();
    this.inboxFeed = this.createInboxFeed();
    this.controlListeners = new Set<
      Readonly<{
        agents: ReadonlySet<string>;
        listener: (event: RelayEvent) => void;
      }>
    >();
    this.artifactSyncs = new Set<ArtifactSyncOwner>();
    this.followed = new Set<readonly string[]>();
    this.followRevocations = new Set<() => void>();
    this.attended = new Set<readonly string[]>();
    this.viewerLive = new Set();
    this.learnedForAgents = new Set<string>();
    this.viewerKnown = new Set<string>();
    this.attendChecked = new Set<string>();
    this.attendReading = new Set<string>();
    this.ATTEND_RETRY_MS = 30_000;
    this.ATTEND_RETRY_MAX_MS = 300_000;
    this.attendDelay = this.ATTEND_RETRY_MS;
    this.attendLookups = Promise.resolve();
    this.liveListeners = new Set<() => void>();
    this.liveSnapshot = Object.freeze({
      status: transport?.subscribe ? "connecting" : "unavailable",
      routes: freezeArray([]),
    });
    this.catchups = new Map<string, Catchup>();
    this.liveGeneration = 0;
    this.previewChecks = 0;
    this.liveView = Object.freeze({
      ...this.liveSnapshot,
      roster: this.channels.roster(),
      heads: freezeArray([]),
    });
    this.live = this.createLive();
    this.channelWrites = this.createChannelWrites();
    this.startingChannel = (id) => this.channelWrites.starting(id);
    this.cancelPendingRosterReads = this.channelWrites.cancelPendingRosterReads;
    this.preferenceReader = this.createPreferenceReader();
    this.channelKit = this.createChannelKit();
    this.reminders = this.createReminders();
    this.scheduledSends = this.createScheduledSends();
    this.mainAgent = this.createMainAgent();
    this.legacyWorkspaceEpoch = new AbortController();
    this.legacyWorkspaceCoordinates = [
      "channel-sections",
      legacyWorkspaceRecipeCoordinate(transport?.scope ?? ""),
    ];
    this.removeWorkspace = this.createRemoveWorkspace();
    this.assignWorkspace = this.createAssignWorkspace();
    this.deletedWorkspaceFilings = new Set<string>();
    this.sidebarPreferences = this.createSidebarPreferences();
    this.setupNotices = [];
    this.setupListeners = new Set<() => void>();
    this.channelSetup = this.createChannelSetup();
    this.naming = new Map<string, Promise<string>>();
    this.templateNames = {
      // biome-ignore lint/plugin: callers share this list, so it stays frozen in production
      value: Object.freeze([]),
    };
    this.channelCreation = this.createChannelCreation();
    this.memberAdditions = this.createMemberAdditions();
    this.liveRecovery = this.recoverable(
      this.live.subscribe,
      () => liveRecoveryStatus(this.live.snapshot()),
      this.live.retry,
    );
    this.threadRecovery = () => {};
    this.recovery = this.createRecovery();
    this.liveWasConnected = this.liveView.status === "connected";
    this.stopLiveRecovery = this.live.subscribe(() => {
      const connected = this.live.snapshot().status === "connected";
      // The live layer owns its own reconnect recovery; retry the rest.
      if (connected && !this.liveWasConnected)
        this.recovery?.retryNow(this.liveRecovery);
      this.liveWasConnected = connected;
    });
    this.readArtifactSummaries = transport?.artifactSummaries;
    this.session = this.createSession();
    this.hintQueue = new Set<string>();
    this.hintReads = new Map<string, AbortController>();
    this.rosterOwesGrants = false;
    this.strongRosterRefresh = false;
    this.stopHintGuard = this.channels.queries.subscribeList(() => {
      if (this.channels.queries.list().status !== "ready")
        this.dropHintConfirmations();
    });
    this.sidebarHeads = new Map<
      string,
      Pick<RelayEvent, "id" | "created_at">
    >();
    this.stopWarmPreferences = this.sidebarPreferences.queries.subscribe(
      this.warmRoster.bind(this),
    );
    // Starred-first warming needs the account preferences without waiting for
    // the sidebar page to mount and observe them.
    if (options.warm) void this.sidebarPreferences.queries.ensure();
    this.refreshedGeneration = -1;
    this.unreadRepairedAt = 0;
    this.profilesOwed = true;
    this.profilesRead = 0;
    this.globalReads = this.createGlobalReads();
    this.coveredGeneration = { profiles: -1, membership: -1 };
    this.streamDropped = true;
    this.catchupRunning = new Map<string, Catchup>();
    this.catchupQueue = new Set<string>();
    this.traffic = this.createTraffic();
    this.listenForControl();
    this.stopActivityRoster = this.channels.queries.subscribeList(
      this.refreshChannelActivity.bind(this),
    );
    this.stopActivityPreferences = this.sidebarPreferences.queries.subscribe(
      this.refreshChannelActivity.bind(this),
    );
    this.stopInterests = this.channels.queries.subscribeList(
      this.updateInterests.bind(this),
    );
    this.updateInterests();
    this.refreshChannelActivity();
  }

  protected abstract accept(
    ...args: Parameters<RelaySessionAccept["accept"]>
  ): ReturnType<RelaySessionAccept["accept"]>;
  protected abstract acceptOwnActivity(
    ...args: Parameters<RelaySessionAccept["acceptOwnActivity"]>
  ): ReturnType<RelaySessionAccept["acceptOwnActivity"]>;
  protected abstract canConfirmOwnerMentions(
    ...args: Parameters<RelaySessionLocal["canConfirmOwnerMentions"]>
  ): ReturnType<RelaySessionLocal["canConfirmOwnerMentions"]>;
  protected abstract confirm(
    ...args: Parameters<RelaySessionAccept["confirm"]>
  ): ReturnType<RelaySessionAccept["confirm"]>;
  protected abstract createActivity(
    ...args: Parameters<RelaySessionServices["createActivity"]>
  ): ReturnType<RelaySessionServices["createActivity"]>;
  protected abstract createAgentChoices(
    ...args: Parameters<RelaySessionServices["createAgentChoices"]>
  ): ReturnType<RelaySessionServices["createAgentChoices"]>;
  protected abstract createAgentLibrary(
    ...args: Parameters<RelaySessionServices["createAgentLibrary"]>
  ): ReturnType<RelaySessionServices["createAgentLibrary"]>;
  protected abstract createArchives(
    ...args: Parameters<RelaySessionServices["createArchives"]>
  ): ReturnType<RelaySessionServices["createArchives"]>;
  protected abstract createAssignWorkspace(
    ...args: Parameters<RelaySessionWorkspaces["createAssignWorkspace"]>
  ): ReturnType<RelaySessionWorkspaces["createAssignWorkspace"]>;
  protected abstract createChannelActivity(
    ...args: Parameters<RelaySessionServices["createChannelActivity"]>
  ): ReturnType<RelaySessionServices["createChannelActivity"]>;
  protected abstract createChannelCreation(
    ...args: Parameters<RelaySessionCreation["createChannelCreation"]>
  ): ReturnType<RelaySessionCreation["createChannelCreation"]>;
  protected abstract createChannelKit(
    ...args: Parameters<RelaySessionWrites["createChannelKit"]>
  ): ReturnType<RelaySessionWrites["createChannelKit"]>;
  protected abstract createChannelQueries(
    ...args: Parameters<RelaySessionFeeds["createChannelQueries"]>
  ): ReturnType<RelaySessionFeeds["createChannelQueries"]>;
  protected abstract createChannelSetup(
    ...args: Parameters<RelaySessionSetup["createChannelSetup"]>
  ): ReturnType<RelaySessionSetup["createChannelSetup"]>;
  protected abstract createChannelWrites(
    ...args: Parameters<RelaySessionWrites["createChannelWrites"]>
  ): ReturnType<RelaySessionWrites["createChannelWrites"]>;
  protected abstract createChannels(
    ...args: Parameters<RelaySessionServices["createChannels"]>
  ): ReturnType<RelaySessionServices["createChannels"]>;
  protected abstract createEmoji(
    ...args: Parameters<RelaySessionServices["createEmoji"]>
  ): ReturnType<RelaySessionServices["createEmoji"]>;
  protected abstract createGlobalReads(
    ...args: Parameters<RelaySessionInterests["createGlobalReads"]>
  ): ReturnType<RelaySessionInterests["createGlobalReads"]>;
  protected abstract createInboxFeed(
    ...args: Parameters<RelaySessionFeeds["createInboxFeed"]>
  ): ReturnType<RelaySessionFeeds["createInboxFeed"]>;
  protected abstract createLifecycle(
    ...args: Parameters<RelaySessionServices["createLifecycle"]>
  ): ReturnType<RelaySessionServices["createLifecycle"]>;
  protected abstract createLive(
    ...args: Parameters<RelaySessionAttend["createLive"]>
  ): ReturnType<RelaySessionAttend["createLive"]>;
  protected abstract createLocalViews(
    ...args: Parameters<RelaySessionLocal["createLocalViews"]>
  ): ReturnType<RelaySessionLocal["createLocalViews"]>;
  protected abstract createMainAgent(
    ...args: Parameters<RelaySessionWrites["createMainAgent"]>
  ): ReturnType<RelaySessionWrites["createMainAgent"]>;
  protected abstract createMemberAdditions(
    ...args: Parameters<RelaySessionCreation["createMemberAdditions"]>
  ): ReturnType<RelaySessionCreation["createMemberAdditions"]>;
  protected abstract createMemberAdministration(
    ...args: Parameters<RelaySessionServices["createMemberAdministration"]>
  ): ReturnType<RelaySessionServices["createMemberAdministration"]>;
  protected abstract createMemories(
    ...args: Parameters<RelaySessionServices["createMemories"]>
  ): ReturnType<RelaySessionServices["createMemories"]>;
  protected abstract createNameSource(
    ...args: Parameters<RelaySessionServices["createNameSource"]>
  ): ReturnType<RelaySessionServices["createNameSource"]>;
  protected abstract createObservedPresence(
    ...args: Parameters<RelaySessionServices["createObservedPresence"]>
  ): ReturnType<RelaySessionServices["createObservedPresence"]>;
  protected abstract createOwnerMentionStore(
    ...args: Parameters<RelaySessionBasics["createOwnerMentionStore"]>
  ): ReturnType<RelaySessionBasics["createOwnerMentionStore"]>;
  protected abstract createPreferenceReader(
    ...args: Parameters<RelaySessionWrites["createPreferenceReader"]>
  ): ReturnType<RelaySessionWrites["createPreferenceReader"]>;
  protected abstract createPresence(
    ...args: Parameters<RelaySessionServices["createPresence"]>
  ): ReturnType<RelaySessionServices["createPresence"]>;
  protected abstract createProfiles(
    ...args: Parameters<RelaySessionServices["createProfiles"]>
  ): ReturnType<RelaySessionServices["createProfiles"]>;
  protected abstract createProfiling(
    ...args: Parameters<RelaySessionBasics["createProfiling"]>
  ): ReturnType<RelaySessionBasics["createProfiling"]>;
  protected abstract createQuiet(
    ...args: Parameters<RelaySessionBasics["createQuiet"]>
  ): ReturnType<RelaySessionBasics["createQuiet"]>;
  protected abstract createReads(
    ...args: Parameters<RelaySessionFeeds["createReads"]>
  ): ReturnType<RelaySessionFeeds["createReads"]>;
  protected abstract createRecovery(
    ...args: Parameters<RelaySessionCreation["createRecovery"]>
  ): ReturnType<RelaySessionCreation["createRecovery"]>;
  protected abstract createReminders(
    ...args: Parameters<RelaySessionWrites["createReminders"]>
  ): ReturnType<RelaySessionWrites["createReminders"]>;
  protected abstract createRemoveWorkspace(
    ...args: Parameters<RelaySessionWorkspaces["createRemoveWorkspace"]>
  ): ReturnType<RelaySessionWorkspaces["createRemoveWorkspace"]>;
  protected abstract createRepositories(
    ...args: Parameters<RelaySessionServices["createRepositories"]>
  ): ReturnType<RelaySessionServices["createRepositories"]>;
  protected abstract createRequests(
    ...args: Parameters<RelaySessionBasics["createRequests"]>
  ): ReturnType<RelaySessionBasics["createRequests"]>;
  protected abstract createScheduledSends(
    ...args: Parameters<RelaySessionWrites["createScheduledSends"]>
  ): ReturnType<RelaySessionWrites["createScheduledSends"]>;
  protected abstract createSearchProfiles(
    ...args: Parameters<RelaySessionAccept["createSearchProfiles"]>
  ): ReturnType<RelaySessionAccept["createSearchProfiles"]>;
  protected abstract createSession(
    ...args: Parameters<RelaySessionObject["createSession"]>
  ): ReturnType<RelaySessionObject["createSession"]>;
  protected abstract createSharedAgents(
    ...args: Parameters<RelaySessionServices["createSharedAgents"]>
  ): ReturnType<RelaySessionServices["createSharedAgents"]>;
  protected abstract createSidebarPreferences(
    ...args: Parameters<RelaySessionWorkspaces["createSidebarPreferences"]>
  ): ReturnType<RelaySessionWorkspaces["createSidebarPreferences"]>;
  protected abstract createStatuses(
    ...args: Parameters<RelaySessionServices["createStatuses"]>
  ): ReturnType<RelaySessionServices["createStatuses"]>;
  protected abstract createThreadFollows(
    ...args: Parameters<RelaySessionFeeds["createThreadFollows"]>
  ): ReturnType<RelaySessionFeeds["createThreadFollows"]>;
  protected abstract createTraffic(
    ...args: Parameters<RelaySessionTraffic["createTraffic"]>
  ): ReturnType<RelaySessionTraffic["createTraffic"]>;
  protected abstract createTyping(
    ...args: Parameters<RelaySessionBasics["createTyping"]>
  ): ReturnType<RelaySessionBasics["createTyping"]>;
  protected abstract createUnread(
    ...args: Parameters<RelaySessionFeeds["createUnread"]>
  ): ReturnType<RelaySessionFeeds["createUnread"]>;
  protected abstract createVerified(
    ...args: Parameters<RelaySessionAccept["createVerified"]>
  ): ReturnType<RelaySessionAccept["createVerified"]>;
  protected abstract createWorkflows(
    ...args: Parameters<RelaySessionServices["createWorkflows"]>
  ): ReturnType<RelaySessionServices["createWorkflows"]>;
  protected abstract createWrites(
    ...args: Parameters<RelaySessionBasics["createWrites"]>
  ): ReturnType<RelaySessionBasics["createWrites"]>;
  protected abstract demandChannel(
    ...args: Parameters<RelaySessionCatchup["demandChannel"]>
  ): ReturnType<RelaySessionCatchup["demandChannel"]>;
  protected abstract dropHintConfirmations(
    ...args: Parameters<RelaySessionRoster["dropHintConfirmations"]>
  ): ReturnType<RelaySessionRoster["dropHintConfirmations"]>;
  protected abstract forgetDeletedFiling(
    ...args: Parameters<RelaySessionWorkspaces["forgetDeletedFiling"]>
  ): ReturnType<RelaySessionWorkspaces["forgetDeletedFiling"]>;
  protected abstract hearStarting(
    ...args: Parameters<RelaySessionMentions["hearStarting"]>
  ): ReturnType<RelaySessionMentions["hearStarting"]>;
  protected abstract knownToViewer(
    ...args: Parameters<RelaySessionAttend["knownToViewer"]>
  ): ReturnType<RelaySessionAttend["knownToViewer"]>;
  protected abstract learnedByAgents(
    ...args: Parameters<RelaySessionAttend["learnedByAgents"]>
  ): ReturnType<RelaySessionAttend["learnedByAgents"]>;
  protected abstract listenForControl(
    ...args: Parameters<RelaySessionAttend["listenForControl"]>
  ): ReturnType<RelaySessionAttend["listenForControl"]>;
  protected abstract prepareMentionPublication(
    ...args: Parameters<RelaySessionMentions["prepareMentionPublication"]>
  ): ReturnType<RelaySessionMentions["prepareMentionPublication"]>;
  protected abstract publishLive(
    ...args: Parameters<RelaySessionAttend["publishLive"]>
  ): ReturnType<RelaySessionAttend["publishLive"]>;
  protected abstract recoverable(
    ...args: Parameters<RelaySessionCreation["recoverable"]>
  ): ReturnType<RelaySessionCreation["recoverable"]>;
  protected abstract refreshChannelActivity(
    ...args: Parameters<RelaySessionTraffic["refreshChannelActivity"]>
  ): ReturnType<RelaySessionTraffic["refreshChannelActivity"]>;
  protected abstract revalidatePreviews(
    ...args: Parameters<RelaySessionRoster["revalidatePreviews"]>
  ): ReturnType<RelaySessionRoster["revalidatePreviews"]>;
  protected abstract settleHintConfirmations(
    ...args: Parameters<RelaySessionRoster["settleHintConfirmations"]>
  ): ReturnType<RelaySessionRoster["settleHintConfirmations"]>;
  protected abstract updateInterests(
    ...args: Parameters<RelaySessionInterests["updateInterests"]>
  ): ReturnType<RelaySessionInterests["updateInterests"]>;
  protected abstract validateCanvasWrite(
    ...args: Parameters<RelaySessionMentions["validateCanvasWrite"]>
  ): ReturnType<RelaySessionMentions["validateCanvasWrite"]>;
  protected abstract validateChannelWrite(
    ...args: Parameters<RelaySessionMentions["validateChannelWrite"]>
  ): ReturnType<RelaySessionMentions["validateChannelWrite"]>;
  protected abstract validateMentionEvent(
    ...args: Parameters<RelaySessionMentions["validateMentionEvent"]>
  ): ReturnType<RelaySessionMentions["validateMentionEvent"]>;
  protected abstract validateNewRecipients(
    ...args: Parameters<RelaySessionMentions["validateNewRecipients"]>
  ): ReturnType<RelaySessionMentions["validateNewRecipients"]>;
  protected abstract warmRoster(
    ...args: Parameters<RelaySessionInterests["warmRoster"]>
  ): ReturnType<RelaySessionInterests["warmRoster"]>;
}
