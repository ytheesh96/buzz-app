import type { Outbox } from "../outbox";
import type { MessageProjection } from "../message-projection";
import type { RelayProfiler } from "../profiling";
import type {
  ChannelMessage,
  ChannelQueries,
  ChannelWindow,
} from "../contracts";
import type { RelayEvent } from "../events";
import type { RelayReader } from "../reader";
import type { ReadTransport } from "../transport";
import type { WindowCursor } from "../window";
import type { HeadPersistence } from "../persistence";
import type { MessageClock } from "../message-order";

// Types the channel store's modules share.

export type Listener = () => void;
export type WindowState = {
  projection: MessageProjection;
  traffic: Map<string, RelayEvent>;
  channelId: string;
  snapshot: ChannelWindow;
  cursor: WindowCursor | null;
  events: readonly RelayEvent[];
  atHead: boolean;
  /** Detached: rows created at or after this (unix seconds) are not loaded;
   * the window holds a seek segment below it. Undefined at the head. */
  ceiling?: number | undefined;
  /** Live rows above the ceiling that arrived while a newer page loads: the
   * page that reaches the head may predate them. */
  above?: Map<string, RelayEvent> | undefined;
  /** The channel's latest message as of the last attached snapshot: a
   * detached segment is old history, not the channel's latest. */
  preview?: string | undefined;
  /** Oldest point any page read reached, in created_at seconds; 0 once a read
   * reached the start. Only falls while the window lives: a catch-up head can
   * move `cursor` past rows the reader already has, and those must stay. */
  floor?: number | undefined;
  /** The viewer's sends this window saw unconfirmed. They show whatever
   * their date, as they did while sending; confirmed sends from before the
   * window wait for their page. */
  sent: Set<string>;
  generation: number;
  controller?: AbortController | undefined;
  /** Rows came from IndexedDB and no relay read has replaced them. Freshness
   * cannot say this: a dropped socket also marks relay rows `cached`. */
  restored?: boolean;
  /** Channel rows held when the stream dropped, or read while it was down,
   * until a catch-up verifies or settles the window. The re-established stream
   * replays its last minutes before catch-up; those rows are newer than any
   * gap, not overlap with it. */
  kept?: Set<string> | undefined;
  /** The window was verified when the stream dropped and `kept` was taken,
   * and its `readAt` was at most `RESUME_READ_AGE` before: its rows reached
   * the live stream then. A continuous replay of the channel closes the gap
   * from them, so `resume` needs no read. */
  keptLive?: boolean | undefined;
  /** The rows held when a grant for the channel reached the session. The
   * relay may have left the channel out of the stream until that grant, with
   * no notice, and a read meanwhile is denied, so these all precede any gap:
   * the next catch-up must reach them. Rows the re-sent batch delivers before
   * its report are newer than the gap. */
  grantKept?: Set<string> | undefined;
  /** When the head read whose rows the window holds started. A head read the
   * window never took (a prefetch, a cancelled catch-up) does not count. */
  readAt?: number | undefined;
  /** Relay membership notices, read apart from the pages (see `fillNotices`). */
  notices: Map<string, RelayEvent>;
  /** Where the next older notice read starts: null once a read reached the
   * channel's start, undefined before the first read. */
  noticeCursor?: WindowCursor | null | undefined;
  /** A head read asked for the newest notices again. */
  noticeHead?: boolean | undefined;
  noticeRead?: { controller: AbortController; generation: number } | undefined;
  /** Older pages shown without their aux closure: the rows each still needs
   * it for, read down from `cursor` to no older than `floor` (unix seconds). */
  auxPages: {
    cursor: WindowCursor;
    floor: number;
    rows: ReadonlySet<string>;
    /** Rows a read takes, below `AUX_PAGE` once a response ran too large. */
    limit?: number;
    /** Read ahead of the reader: its closure trims, never slides. */
    ahead?: boolean;
  }[];
  /** A read-ahead page met the budget: no more until the reader pages. */
  aheadFull?: boolean | undefined;
  auxRead?:
    | { controller: AbortController; generation: number; dropped?: boolean }
    | undefined;
  /** Aux work waits while a head read may replace its rows (`reattach`). */
  auxPaused?: boolean | undefined;
  /** A refused aux read's retry hint: no aux read before it, one at it. */
  auxRetryAt?: number;
  auxRetry?: ReturnType<typeof setTimeout>;
};
export type Head = {
  rows: readonly ChannelMessage[];
  cursor: WindowCursor | null;
  hasMore: boolean;
  events: readonly RelayEvent[];
  /** The newest membership notices among its rows, shown with them. */
  notices?: readonly RelayEvent[];
  /** Its own read also read the newest notices, so `notices` are current.
   * Never saved. */
  noticesRead?: true;
  savedAt: number;
  /** When the relay read that produced it started; none for a saved head. */
  readAt?: number;
  cached: boolean;
  restored?: true;
};
export type ChannelMedia = {
  forget(channelIds: readonly string[]): Promise<void>;
  retain(channelIds: readonly string[]): Promise<void>;
};
export type ChannelStoreOptions = {
  profiling?: RelayProfiler;
  maxWindows?: number;
  unavailableReason?: string;
  prepared?: boolean;
  /** Local resume session has no network authority or writer. */
  cachedOnly?: boolean;
  /** Prioritize the previous conversation; other saved heads restore in background. */
  initialChannelId?: string | undefined;
  /** Warm every roster channel's head in the background before it is opened. */
  warm?: boolean;
  /** A reload: skips the saved startup roster, so nothing saved authorizes
   * a channel before the relay does. */
  revalidate?: boolean;
  persistence?: HeadPersistence;
  /** Images saved from channels, forgotten with the channels' saved heads. */
  channelMedia?: ChannelMedia | undefined;
  maxDiscoveryBytes?: number;
  maxHeadBytes?: number;
  maxHeads?: number;
  maxHistoryRows?: number;
  maxHistoryBytes?: number;
  /** Public directory budget in whole pages; at most the default 20,000. */
  maxPublicDirectory?: number;
  /** Public directory page size, at most the default 500. */
  publicDirectoryPage?: number;
  now?: () => number;
  local?: Pick<Outbox, "snapshot" | "subscribe">;
  /** The session's send clock; rendered windows raise its channel watermarks. */
  clock?: MessageClock;
  notifyListener?: (listener: () => void) => void;
};
/** The relay reader the store reads through, with the session's hooks. */
export type ChannelStoreTransport = RelayReader & {
  viewer: string;
  relayAuthor: string;
  /** Explicit NIP-11 self; only it may attribute messages to others. */
  archiveAuthority?: string | undefined;
  media(url: string, size?: "small"): string | undefined;
  /** Statuses kept with the profiles: shown beside the same bylines and
   * saved with the profile copy. */
  statuses?: {
    /** The display URL of an author's status image, if it has one. */
    image(author: string): string | undefined;
    saved(): readonly RelayEvent[];
    restore(events: readonly RelayEvent[]): void;
    subscribe(listener: () => void): () => void;
  };
  /** `ids` names the channels that lost access when known; omitted means any. */
  revokeAccess(commit: () => void, ids?: readonly string[]): void;
  /** Discard evidence of an abandoned pending chat before publishing the list. */
  abandonAccess?(commit: () => void): void;
  previewAccessRestored?(): void;
  /** A complete roster read applied. A replica can lag, so a channel it
   * left out may still list the viewer; `unlisted` asks the writer. */
  rosterComplete?(): void;
  visible(events: readonly RelayEvent[]): readonly RelayEvent[];
  /** Reverified, authorized disk evidence, before any restored rows become observable. */
  restored?(events: readonly RelayEvent[]): void;
  verifyStored?: ReadTransport["verifyStored"];
  /** Returns true when session post-subscribe catch-up owns this demand. */
  demand?(channelId: string): boolean;
  /** Where the relay advertises a scheduled-send release window, how
   * much later than its created_at it may store an event (the live
   * replay overlap); a catch-up reads that far below its kept rows. */
  liveLag?: number;
  rosterChanged?(strong?: boolean): void;
  /** The relay advertises NIP-CL; label lookups are refused without it. */
  channelIdentity?: true | undefined;
  /** A `viewerLookup` read these channels' metadata, or a mounted
   * link named a channel already known. */
  resolved?(ids: readonly string[]): void;
};
export type RosterRefresh = Readonly<{
  state: "idle" | "pending" | "verified" | "deferred" | "error";
  error?: string;
  /** Set with an error that a later retry can fix; see isTransientFailure. */
  transient?: true;
}>;
/** Denies the previews a multi-batch pass found omitted, once it ends, so
 * their revocation does not cancel it. A membership grant or newer
 * metadata that arrived in a later batch keeps the channel. */
export type OmittedPreview = {
  version: RelayEvent | undefined;
  observedAt: number;
};
// A channel's creator and creation receipt never change, so background reads
// are per channel, not per metadata version: every membership change
// republishes 39000 to each online member. A receipt is final. A miss may be
// replica lag, so a later version retries once its backoff (`retryAt`,
// monotonic ms) passes. Strong resolution revisits proof.
export type CreationRead = {
  complete: boolean;
  misses: number;
  retryAt?: number;
};
/** The public directory read: its pages, open channels and refresh. */
export type PublicDirectory = {
  generation: number;
  /** When the read finished; a pending read is always reused. */
  at?: number;
  started: number;
  fullAt: number;
  partial?: boolean;
  incremental: boolean;
  /** Exact resolution contradicted a candidate; replace this index. */
  reconcile?: boolean;
  /** The pages read so far, newest first. */
  events: RelayEvent[];
  /** Indexed once; prior candidates remain searchable during refresh. */
  previous?: Map<string, RelayEvent>;
  /** Settles when the next page lands or the read ends. */
  page: Promise<void>;
  read: Promise<{ partial: boolean }>;
  /** A refresh of a finished read, whose names it keeps meanwhile. */
  refresh: boolean;
  /** The finished read's open channels (the prior read's during a
   * refresh), newest metadata per channel. */
  open?: ReturnType<NonNullable<ChannelQueries["openDirectory"]>>;
  /** A first read's open channels so far, for browsing only. */
  pages?: ReturnType<NonNullable<ChannelQueries["openDirectory"]>>;
};
export type DirectoryChannel = ReturnType<
  NonNullable<ChannelQueries["openDirectory"]>
>[number];
