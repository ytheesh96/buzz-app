import { messagePreview } from "../membership";
import type { Outbox } from "../outbox";
import { createRelayProfiler, type RelayProfiler } from "../profiling";
import type {
  ChannelReference,
  ChannelList,
  ChannelReadOptions,
  ChannelMessage,
  ChannelQueries,
  ChannelSummary,
  PublicChannelSearch,
  ChannelWindow,
} from "../contracts";
import { DiscoveryState } from "../discovery";
import type { RelayEvent } from "../events";
import type { ReadOptions, Priority } from "../reader";
import type { ProfileDirectory } from "../profile-directory";
import type { WindowCursor } from "../window";
import { ByteLru, byteSize, listByteSize } from "../budget";
import type { HeadPersistence } from "../persistence";
import type {
  CompleteRoster,
  RosterRemoval,
} from "../channel-roster-persistence";
import { createMediaPreparation } from "../media";
import { MessageClock } from "../message-order";
import type { SeekRead } from "../history-seek";
import type { WindowPage } from "../window";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { OutgoingEvent } from "../outbox";
import type {
  Listener,
  WindowState,
  Head,
  ChannelStoreOptions,
  ChannelStoreTransport,
  RosterRefresh,
  CreationRead,
  PublicDirectory,
} from "./types";
import {
  PUBLIC_CHANNEL_PAGE,
  PUBLIC_CHANNEL_DIRECTORY,
  UNAVAILABLE,
} from "./helpers";

// The channel store's state: every field and the constructor, which sets
// them up in the order `createChannelStore` always has. The layers in this
// folder add its methods; see `../store.ts`.

export abstract class ChannelStoreCore {
  protected readonly transport: ChannelStoreTransport | null;
  protected readonly directory: ProfileDirectory;
  protected readonly options: ChannelStoreOptions;
  // A fold reads the profile directory only through attested agent owners.
  // Keep the answers each fold received: a profile change that leaves them
  // all alone cannot change its rows.
  protected readonly foldOwners: WeakMap<
    readonly ChannelMessage[],
    ReadonlyMap<string, string | undefined>
  >;
  // What each fold read, so a fold of the same events returns its rows again.
  protected readonly foldInputs: WeakMap<
    readonly ChannelMessage[],
    Readonly<{
      channelId: string;
      author: string;
      events: readonly import("../events").EventData[];
    }>
  >;
  // What each tail preview fold depended on: its owner answers and which head
  // events it included. Marks, not the events, so a tail does not keep an
  // evicted head alive.
  protected readonly previewFolds: WeakMap<
    object,
    {
      owners: ReadonlyMap<string, string | undefined> | undefined;
      head: number | undefined;
    }
  >;
  protected readonly headMarks: WeakMap<readonly RelayEvent[], number>;
  protected headMark: number;
  protected readonly maxWindows: number;
  protected readonly unavailableReason: string | undefined;
  protected readonly prepared: boolean;
  protected readonly persistence: HeadPersistence | undefined;
  protected readonly maxHeadBytes: number;
  protected readonly maxHeads: number;
  protected readonly maxHistoryRows: number;
  protected readonly maxHistoryBytes: number;
  protected readonly maxPublicDirectory: number;
  protected readonly publicDirectoryPage: number;
  protected readonly now: () => number;
  protected readonly local: Pick<Outbox, "snapshot" | "subscribe"> | undefined;
  protected readonly clock: MessageClock;
  protected readonly notifyListener: (listener: () => void) => void;
  protected readonly profiling: RelayProfiler;
  protected disposed: boolean;
  protected epoch: number;
  protected listBusy: boolean;
  // Full cache clears. Profiles outlive access purges (which move `epoch`),
  // so only a clear or disposal fences a profile restore.
  protected cleared: number;
  protected listAgain: boolean;
  // Epoch of the latest access revocation. When that revocation is what made a
  // full read stale, it interrupted rather than failed it: a pass is still owed.
  protected revokedEpoch: number;
  protected strongListAgain: boolean;
  protected listRetryAt: number;
  protected rosterRefresh: RosterRefresh;
  protected list: ChannelList;
  protected allowed: Set<string> | undefined;
  protected coverage: "partial" | undefined;
  protected readonly discovery: DiscoveryState | null;
  protected publishedDiscoveryRevision: number;
  // Restored metadata needs confirmation independently of roster progress/retries.
  protected readonly pendingMetadata: Set<string>;
  /** A `confirmMetadata` read is in flight; one that failed left its
   * confirmation owed to the next discovery, as a failed roster read would. */
  protected confirmingMetadata: boolean;
  protected metadataOwed: boolean;
  protected readonly checkedMetadata: Set<string>;
  // `byteSize` of a head, without serializing its retained events and rows
  // again: each list is sized once per member.
  protected readonly heads: ByteLru<Head>;
  protected readonly windows: Map<string, WindowState>;
  protected readonly tails: ByteLru<{
    events: readonly RelayEvent[];
    preview?: string | undefined;
  }>;
  protected media: ReturnType<typeof createMediaPreparation>;
  protected readonly controllers: Set<AbortController>;
  /** Stream drops seen; a catch-up compares it to learn one happened mid-fill. */
  protected streamDrops: number;
  /** The stream is down, or not yet up: a window reading its head now keeps
   * those rows for the catch-up to reach, as staleHeads() kept the windows
   * that existed at the drop. Establishing any channel clears it. */
  protected dropped: boolean;
  protected readonly accessVersions: Map<string, number>;
  protected readonly listListeners: Set<Listener>;
  /** Directory pages and finished reads, for browsing. */
  protected readonly directoryListeners: Set<Listener>;
  protected readonly windowListeners: Map<string, Set<Listener>>;
  protected intent: string | undefined;
  protected current: string | undefined;
  protected readonly mediaIntents: string[];
  protected hydration: Promise<void> | undefined;
  protected revealHydration: (() => void) | undefined;
  protected initialHydration: Promise<void>;
  protected startup: Promise<void> | undefined;
  protected discoveryObserved: boolean;
  // Coalesce ordinary roster changes. A loss of access flushes immediately.
  protected discoverySave: ReturnType<typeof setTimeout> | undefined;
  protected pendingCompleteRoster: CompleteRoster | undefined;
  protected completeRosterRevision: number;
  protected pendingRosterRemovals: Map<string, RosterRemoval>;
  // Directory bursts rewrite the whole profile mirror; save at most once per second.
  protected profileSave: ReturnType<typeof setTimeout> | undefined;
  // Never mirror before restore has read the saved profiles.
  protected profilesRestored: boolean;
  // Event ids last written to the mirror; undefined when the disk copy is unknown.
  protected mirrored: string | undefined;
  // Verified heads last mirrored, kept while this session has no
  // verified-profile authority to hold newer ones.
  protected savedVerified: readonly RelayEvent[];
  // The authority last saved for cached sessions; undefined when unknown.
  protected savedAuthority: string | undefined;
  protected preparing: boolean;
  protected warming: boolean;
  protected readonly idleWindows: Map<string, ChannelWindow>;
  protected readonly creationReads: Map<string, CreationRead>;
  /** Find active public channels the viewer has not joined, by name.
   * The relay has no metadata text search, so this keeps a bounded directory
   * of relay-signed 39000 metadata: periodic full reads and overlapping deltas
   * (shared while typing, see PUBLIC_CHANNEL_PAGE_TTL). It ranks locally and admits only
   * the best matches through `resolve`. Matches become readable
   * previews through `get`; they never enter `list()`. */
  protected publicDirectory: PublicDirectory | undefined;
  /** Recent member counts, by channel, for this epoch. */
  protected memberCounts:
    | { generation: number; counts: Map<string, { count: number; at: number }> }
    | undefined;
  /** Metadata slots the final answers of the public searches in flight may
   * still need, `limit` each; pages ranked while they run admit only beyond
   * it and one more `limit`, for a search that joins the read later. */
  protected publicSearchReserve: number;
  /** The last search's channels (its answer, or the matches of the pages it
   * has read so far) that still match `query`, in search order. Callers
   * remount per keystroke, so the store, not a component, keeps the previous
   * answer while the next `searchPublic` runs. */
  protected recentPublic:
    | { generation: number; ids: readonly string[] }
    | undefined;
  protected readonly cachedResolutions: Set<string>;
  /** One background head read at a time; warm never competes with demand reads
   * for foreground slots and is dropped wholesale when the session resets. */
  protected warmPreferred: readonly string[];
  protected readonly warmCandidates: Set<string>;
  // Eligibility outlives head-cache retention. Consuming a candidate (including
  // failure or yielding to demand) must not requeue it on the next preview update.
  protected warmEligible: Set<string>;
  /** Channel-link lookups. `withheld` keeps a lookup that admitted nothing (a
   * withheld answer, or a left channel still unreadable) for a while, and its
   * answer is shown while rechecked; failures back off. Both reset with the
   * epoch.
   * `demand` counts mounted links per channel; a timer rechecks them when
   * their answer expires or their backoff ends. */
  protected readonly references: {
    generation: number;
    withheld: Map<string, number>;
    retryAt: Map<string, number>;
    queue: Set<string>;
    pending: Set<string>;
    scheduled: boolean;
  };
  protected readonly demand: Map<string, number>;
  protected referenceWake:
    | { at: number; timer: ReturnType<typeof setTimeout> }
    | undefined;
  protected readonly queries: ChannelQueries;
  protected previousLocal: Map<string, OutgoingEvent>;
  protected readonly unsubscribeStatuses: (() => void) | undefined;
  protected readonly unsubscribeProfiles: () => void;
  protected readonly unsubscribeLocal: (() => void) | undefined;

  constructor(
    transport: ChannelStoreTransport | null,
    directory: ProfileDirectory,
    options: ChannelStoreOptions,
  ) {
    this.transport = transport;
    this.directory = directory;
    this.options = options;
    this.foldOwners = new WeakMap<
      readonly ChannelMessage[],
      ReadonlyMap<string, string | undefined>
    >();
    this.foldInputs = new WeakMap<
      readonly ChannelMessage[],
      Readonly<{
        channelId: string;
        author: string;
        events: readonly import("../events").EventData[];
      }>
    >();
    this.previewFolds = new WeakMap<
      object,
      {
        owners: ReadonlyMap<string, string | undefined> | undefined;
        head: number | undefined;
      }
    >();
    this.headMarks = new WeakMap<readonly RelayEvent[], number>();
    this.headMark = 0;
    ({
      maxWindows: this.maxWindows = 3,
      unavailableReason: this.unavailableReason,
      prepared: this.prepared = false,
      persistence: this.persistence,
      maxHeadBytes: this.maxHeadBytes = 4 * 1024 * 1024,
      maxHeads: this.maxHeads = 64,
      maxHistoryRows: this.maxHistoryRows = 2400,
      maxHistoryBytes: this.maxHistoryBytes = 8 * 1024 * 1024,
      maxPublicDirectory: this.maxPublicDirectory = PUBLIC_CHANNEL_DIRECTORY,
      publicDirectoryPage: this.publicDirectoryPage = PUBLIC_CHANNEL_PAGE,
      now: this.now = Date.now,
      local: this.local,
      clock: this.clock = new MessageClock(),
      notifyListener: this.notifyListener = (listener: () => void) =>
        listener(),
      profiling: this.profiling = createRelayProfiler(),
    } = options);
    if (!Number.isInteger(this.maxWindows) || this.maxWindows < 1)
      throw new Error("Invalid window capacity");
    if (
      !Number.isInteger(this.publicDirectoryPage) ||
      this.publicDirectoryPage < 1 ||
      this.publicDirectoryPage > PUBLIC_CHANNEL_PAGE ||
      !Number.isInteger(this.maxPublicDirectory) ||
      this.maxPublicDirectory % this.publicDirectoryPage !== 0 ||
      this.maxPublicDirectory < this.publicDirectoryPage ||
      this.maxPublicDirectory > PUBLIC_CHANNEL_DIRECTORY
    )
      throw new Error("Invalid public directory capacity");
    this.disposed = false;
    this.epoch = 0;
    this.listBusy = false;
    this.cleared = 0;
    this.listAgain = false;
    this.revokedEpoch = 0;
    this.strongListAgain = false;
    this.listRetryAt = 0;
    this.rosterRefresh = Object.freeze({ state: "idle" });
    this.list = transport
      ? Object.freeze({ status: "idle", channels: freezeArray([]) })
      : this.unavailableReason
        ? Object.freeze({ ...UNAVAILABLE, error: this.unavailableReason })
        : UNAVAILABLE;
    this.discovery = transport
      ? new DiscoveryState(
          transport.viewer,
          transport.relayAuthor,
          options.maxDiscoveryBytes,
        )
      : null;
    this.publishedDiscoveryRevision = this.discovery?.revision ?? 0;
    this.pendingMetadata = new Set<string>();
    this.confirmingMetadata = false;
    this.metadataOwed = false;
    this.checkedMetadata = new Set<string>();
    this.heads = new ByteLru<Head>(
      this.maxHeads,
      this.maxHeadBytes,
      undefined,
      (head) =>
        byteSize({
          ...head,
          rows: [],
          events: [],
          ...(head.notices ? { notices: [] } : {}),
        }) -
        (head.notices ? 6 : 4) +
        listByteSize(head.rows) +
        listByteSize(head.events) +
        (head.notices ? listByteSize(head.notices) : 0),
    );
    this.windows = new Map<string, WindowState>();
    this.tails = new ByteLru<{
      events: readonly RelayEvent[];
      preview?: string | undefined;
    }>(64, 4 * 1024 * 1024);
    this.media = createMediaPreparation();
    this.controllers = new Set<AbortController>();
    this.streamDrops = 0;
    this.dropped = true;
    this.accessVersions = new Map<string, number>();
    this.listListeners = new Set<Listener>();
    this.directoryListeners = new Set<Listener>();
    this.windowListeners = new Map<string, Set<Listener>>();
    this.intent = options.initialChannelId;
    this.mediaIntents = [];
    this.initialHydration = new Promise<void>((resolve) => {
      this.revealHydration = resolve;
    });
    this.discoveryObserved = false;
    this.completeRosterRevision = 0;
    this.pendingRosterRemovals = new Map<string, RosterRemoval>();
    this.profilesRestored = false;
    this.savedVerified = [];
    this.preparing = false;
    this.warming = false;
    this.idleWindows = new Map<string, ChannelWindow>();
    this.creationReads = new Map<string, CreationRead>();
    this.publicSearchReserve = 0;
    this.cachedResolutions = new Set<string>();
    this.warmPreferred = [];
    this.warmCandidates = new Set<string>();
    this.warmEligible = new Set<string>();
    this.references = {
      generation: -1,
      withheld: new Map<string, number>(),
      retryAt: new Map<string, number>(),
      queue: new Set<string>(),
      pending: new Set<string>(),
      scheduled: false,
    };
    this.demand = new Map<string, number>();
    this.queries = this.createQueries();
    this.previousLocal = new Map(
      (this.local?.snapshot() ?? []).map((item) => [item.event.id, item]),
    );
    this.unsubscribeStatuses = transport?.statuses?.subscribe(() => {
      this.profileSave ??= setTimeout(this.saveProfiles.bind(this), 1000);
    });
    this.unsubscribeProfiles = directory.queries.subscribe(() => {
      if (this.disposed || !transport) return;
      for (const [id, head] of this.heads.entries())
        if (this.ownersChanged(this.foldOwners.get(head.rows)))
          this.heads.replace(id, {
            ...head,
            rows: freezeArray(
              this.foldChannelMessages(id, transport.relayAuthor, head.events),
            ),
          });
      for (const [id, tail] of this.tails.entries()) {
        const head = this.heads.peek(id)?.events;
        const folded = this.previewFolds.get(tail);
        if (
          folded?.head === this.markHead(head) &&
          !this.ownersChanged(folded?.owners)
        )
          continue;
        const rows = this.foldChannelMessages(id, transport.relayAuthor, [
          ...(head ?? []),
          ...tail.events,
        ]);
        const next = { ...tail, preview: messagePreview(rows) };
        this.previewFolds.set(next, {
          owners: this.foldOwners.get(rows),
          head: this.markHead(head),
        });
        this.tails.replace(id, next, this.tailBytes(next));
      }
      for (const state of this.windows.values()) this.setWindow(state, {});
      this.setList(this.list);
      this.profileSave ??= setTimeout(this.saveProfiles.bind(this), 1000);
    });
    this.unsubscribeLocal = this.local?.subscribe(() => {
      if (this.disposed) return;
      const next = new Map(
        (this.local?.snapshot() ?? []).map((item) => [item.event.id, item]),
      );
      const changed = [...next.values()].filter((item) => {
        const old = this.previousLocal.get(item.event.id);
        return (
          !old || old.delivery !== item.delivery || old.error !== item.error
        );
      });
      for (const [id, item] of this.previousLocal)
        if (!next.has(id)) changed.push(item);
      this.previousLocal = next;
      if (!changed.length) return;
      const channelIds = new Set(
        changed.flatMap((item) =>
          item.event.tags.flatMap(([name, value]) =>
            name === "h" && value !== undefined ? [value] : [],
          ),
        ),
      );
      for (const channelId of channelIds)
        if (
          this.authorized(channelId) &&
          !this.windows.has(channelId) &&
          changed.some(
            (item) =>
              next.has(item.event.id) &&
              item.delivery !== "seen" &&
              [9, 40002, 40008].includes(item.event.kind),
          )
        )
          this.touch(channelId);
      for (const state of this.windows.values()) {
        if (
          !channelIds.has(state.channelId) &&
          !changed.some((item) =>
            item.event.tags.some(
              (tag) =>
                tag[0] === "e" &&
                state.snapshot.rows.some((row) => row.id === tag[1]),
            ),
          )
        )
          continue;
        this.setWindow(state, {});
        const newMessages = changed.filter(
          (item) =>
            [9, 40002, 40008].includes(item.event.kind) &&
            item.delivery === "sending",
        );
        if (newMessages.length)
          void this.fetchProfiles(state.snapshot.rows.slice(-12));
      }
    });
  }

  protected abstract accept(
    events: readonly RelayEvent[],
    liveDelivered?: boolean,
  ): void;
  protected abstract adoptHead(
    state: WindowState,
    head: Head,
    noticeHead?: boolean,
  ): void;
  protected abstract anyChannel(settings?: {
    signal?: AbortSignal | undefined;
  }): Promise<boolean>;
  protected abstract applyDiscovery(
    events: readonly RelayEvent[],
    arg1?: {
      complete?: ReadonlySet<string> | undefined;
      started?: ReadonlyMap<string, RelayEvent>;
      cached?: boolean;
      readProof?: boolean;
      deferPreviewAccessRestored?: boolean;
      observedAt?: number;
      scanObservations?: Set<string>;
    },
  ): boolean | undefined;
  protected abstract authorized(id: string): boolean;
  protected abstract canReadRemote(id: string): boolean;
  protected abstract createQueries(): ChannelQueries;
  protected abstract describeReference(id: string): ChannelReference;
  protected abstract discover(force?: boolean, strong?: boolean): Promise<void>;
  protected abstract drainWarm(): Promise<void>;
  protected abstract dropAux(state: WindowState): void;
  protected abstract dropStrayTraffic(state: WindowState): void;
  protected abstract evict(state: WindowState): void;
  protected abstract fetchProfiles(
    rows: readonly ChannelMessage[],
    warmChannelId?: string,
    liveDelivered?: boolean,
  ): Promise<void>;
  protected abstract fillAux(state: WindowState): Promise<void>;
  protected abstract fillNotices(
    state: WindowState,
    head: boolean,
  ): Promise<void>;
  protected abstract findLabeled(
    query: Readonly<{ creator: string; label: string }>,
    settings?: ChannelReadOptions,
  ): Promise<readonly ChannelSummary[]>;
  protected abstract foldChannelMessages(
    channelId: string,
    author: string,
    events: readonly import("../events").EventData[],
    previous?: readonly ChannelMessage[],
  ): readonly ChannelMessage[];
  protected abstract idleWindow(channelId: string): ChannelWindow;
  protected abstract install(
    state: WindowState,
    page: WindowPage,
    ceiling: number | null,
  ): void;
  protected abstract keepNotices(state: WindowState): void;
  protected abstract landing(
    state: WindowState,
    from: number,
  ): string | undefined;
  protected abstract live(state: WindowState, generation: number): boolean;
  protected abstract loadPage(
    state: WindowState,
    cursor: WindowCursor | null,
    limit?: number,
    ahead?: boolean,
  ): Promise<void>;
  protected abstract markHead(
    events: readonly RelayEvent[] | undefined,
  ): number | undefined;
  protected abstract matchPublic(
    query: string,
    settings?: { exact?: boolean },
  ): readonly ChannelSummary[];
  protected abstract metadataPending(id: string): true | undefined;
  protected abstract nameNotices(
    state: WindowState,
    rows?: readonly ChannelMessage[],
  ): void;
  protected abstract nowSeconds(): number;
  protected abstract ownersChanged(
    owners: ReadonlyMap<string, string | undefined> | undefined,
  ): boolean;
  protected abstract prepareMedia(channelId: string): void;
  protected abstract profileSignature(channelId: string, head: Head): string;
  protected abstract readDirectory(
    settings?: { signal?: AbortSignal | undefined },
    recover?: boolean,
  ): Promise<{ partial: boolean }>;
  protected abstract readMemberCounts(
    channelIds: readonly string[],
    settings?: { signal?: AbortSignal | undefined },
  ): Promise<{
    counts: ReadonlyMap<string, number>;
    failed: readonly string[];
  }>;
  protected abstract reattach(state: WindowState): Promise<void>;
  protected abstract referChannel(id: string): () => void;
  protected abstract refreshRoster(
    channelId: string,
    settings?: ChannelReadOptions,
  ): Promise<boolean>;
  protected abstract requestHead(
    channelId: string,
    priority: Priority,
  ): Promise<Head>;
  protected abstract resetReferences(): void;
  protected abstract resolve(
    channelIds: readonly string[],
    settings?: ChannelReadOptions,
    unnamed?: boolean,
  ): Promise<void>;
  protected abstract restore(): Promise<void>;
  protected abstract revalidateCached(channelId: string): void;
  protected abstract save(
    channelId: string,
    head: Head,
    previousProfiles?: string,
  ): string | undefined;
  protected abstract saveDiscovery(
    removed?: ReadonlyMap<string, RosterRemoval>,
  ): void;
  protected abstract saveProfiles(): void;
  protected abstract savedMetadata(id: string): true | undefined;
  protected abstract searchPublic(
    query: string,
    settings?: ReadOptions & {
      limit?: number;
      exact?: boolean;
      progress?: ((found: PublicChannelSearch) => void) | undefined;
    },
    recover?: boolean,
  ): Promise<PublicChannelSearch>;
  protected abstract seekRead(channelId: string, signal: AbortSignal): SeekRead;
  protected abstract setList(
    next: ChannelList,
    discoveryChanged?: boolean,
  ): void;
  protected abstract setWindow(
    state: WindowState,
    patch: Partial<ChannelWindow>,
  ): void;
  protected abstract slideOlder(
    state: WindowState,
    page: readonly RelayEvent[],
    fits: (events: readonly RelayEvent[]) => boolean,
  ): { events: RelayEvent[]; ceiling: number } | undefined;
  protected abstract subscribe(
    listeners: Set<Listener>,
    listener: Listener,
  ): () => void;
  protected abstract tailBytes(
    tail: NonNullable<ReturnType<typeof this.tails.peek>>,
  ): number;
  protected abstract takeNotices(
    state: WindowState,
    events: readonly RelayEvent[],
    cursor: WindowCursor | null,
  ): void;
  protected abstract touch(channelId: string): WindowState;
  protected abstract trim(protectedWindow?: WindowState): void;
  protected abstract trimOldest(
    state: WindowState,
    events: readonly RelayEvent[],
    own?: ReadonlySet<string>,
  ): readonly RelayEvent[];
}
