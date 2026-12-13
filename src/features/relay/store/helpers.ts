import { channelRowKind } from "../membership";
import { readErrorKind } from "../errors";
import type { ChannelList, ChannelMessage, ChannelQueries } from "../contracts";
import type { RelayEvent } from "../events";
import { NOTICE_PAGE_SIZE, WINDOW_KINDS, type WindowCursor } from "../window";
import { compareIds } from "../message-order";
import { MatchRank, matchRank } from "../../search/match";
import type { WindowState } from "./types";

// Constants and pure helpers of the channel store.

export const EMPTY_ROWS: readonly ChannelMessage[] = Object.freeze([]);
export const noOpenDirectory: ReturnType<
  NonNullable<ChannelQueries["openDirectory"]>
> = Object.freeze([]);
export const sameKeys = (a?: readonly string[], b?: readonly string[]) =>
  a === b ||
  (a?.length === b?.length &&
    (a ?? []).every((key, index) => key === b?.[index]));
/** Relay page size, separate from discovery's retained-entry budget. */
export const DISCOVERY_LIMIT = 500;
/** Channels one creator-proof filter names. Each has one creation, so a limit
 * of twice this, the relay's maximum, leaves room for strays; a filter that
 * reaches it proves only the channels whose creation arrived. */
export const CREATION_READ_CHANNELS = 250;
/** Backoff before a background creator-proof read retries after finding no
 * receipt or failing: doubling from a minute to an hour, jittered up to half
 * again so clients that missed together retry apart. */
export const CREATION_RETRY_MS = 60_000;
export const CREATION_RETRY_MAX_MS = 3_600_000;
// Public channel metadata for name search, read a page at a time up to a
// bound; matches resolve exactly.
export const PUBLIC_CHANNEL_PAGE = 500;
/** Channel metadata events `anyChannel` reads: room for a new owner's Solo
 * chats ahead of a first channel. */
export const ANY_CHANNEL_BATCH = 20;
/** Rosters per member-count read: one can run to hundreds of KB. */
export const MEMBER_COUNT_CHUNK = 10;
// One exact resolution can consume the reader's full response byte budget.
export const PUBLIC_CHANNEL_RESERVE_BYTES = 8 * 1024 * 1024;
export const PUBLIC_CHANNEL_DIRECTORY = 20_000;
/** One creator's channels with one label: a small answer, within one `resolve`. */
export const LABELED_CHANNEL_PAGE = 100;
/** How long name search reuses the public channel metadata once read. Typing
 * reads it once; a channel created meanwhile shows up after this. */
export const PUBLIC_CHANNEL_PAGE_TTL = 30_000;
/** Delta reads overlap clock/replica lag; full replacement repairs omissions. */
export const PUBLIC_CHANNEL_OVERLAP = 120_000;
export const PUBLIC_CHANNEL_RECONCILE = 5 * 60_000;
/** How long a channel link keeps a `withheld` answer before rechecking it. */
export const REFERENCE_TTL = 5 * 60_000;
/** The least wait before a failed channel-link lookup is tried again. */
export const REFERENCE_RETRY = 30_000;
/** Exact omission confirmations use the relay's explicit channel-ID cap. */
export const DISCOVERY_CONFIRM_LIMIT = 128;
export const UNAVAILABLE: ChannelList = Object.freeze({
  status: "unavailable",
  channels: Object.freeze([]),
});
export const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** Rows per aux read: the relay's aux closure costs about a tenth of a second
 * a row, so a larger read risks its read timeout. */
export const AUX_PAGE = 50;
export const isAbort = (error: unknown) => readErrorKind(error) === "cancelled";
/** An open channel name's match rank: the joined-channel rule (`matchRank`),
 * so "buzz community" finds "buzz-community"; an exact lookup names one. */
export const publicRank = (name: string, needle: string, exact?: boolean) =>
  exact
    ? name.toLowerCase() === needle
      ? MatchRank.exact
      : undefined
    : matchRank(name, needle);
/** How long a completed read answers a repeated trigger without asking again. */
export const FRESH_FOR = 60_000;
/** Pages a reconnect catch-up reads back from the head before it gives up on
 * reaching the rows the reader kept across the disconnect. */
export const CATCH_UP_PAGES = 5;
/** Membership notices a window reads below its head. Past it, older pages show
 * without their notices. */
export const MAX_NOTICES = 2000;
/** `events` with an id in `ids`, and the non-row events about them: edits and
 * reactions of kept rows, and the deletions of those. */
export function retainAbout(
  events: readonly RelayEvent[],
  ids: ReadonlySet<string>,
) {
  const about = new Map<string, RelayEvent[]>();
  for (const event of events)
    if (!channelRowKind(event.kind))
      for (const [name, id] of event.tags)
        if (name === "e" && id) {
          const list = about.get(id);
          if (list) list.push(event);
          else about.set(id, [event]);
        }
  const kept = new Set(ids);
  for (const id of kept)
    for (const event of about.get(id) ?? []) kept.add(event.id);
  return events.filter((event) => kept.has(event.id));
}
/** Whether more than `limit` of `events` are row kinds. */
export function rowEventsOver(events: readonly RelayEvent[], limit: number) {
  let count = 0;
  for (const event of events)
    if (channelRowKind(event.kind) && ++count > limit) return true;
  return false;
}
/** Relay query order: time descending, then ID ascending at ties. */
export const newestFirst = (a: RelayEvent, b: RelayEvent) =>
  b.created_at - a.created_at || compareIds(a.id, b.id);
/** Whether `event` sorts below `cursor` in relay order: unread by its page. */
export const belowCursor = (event: RelayEvent, cursor: WindowCursor) =>
  event.created_at < cursor.createdAt ||
  (event.created_at === cursor.createdAt && event.id > cursor.eventId);
/** Where the read after a page of notices starts: null when it was the last. */
export const noticeCursor = (
  events: readonly RelayEvent[],
): WindowCursor | null => {
  const last = [...events].sort(newestFirst).at(-1);
  return last && events.length >= NOTICE_PAGE_SIZE
    ? { createdAt: last.created_at, eventId: last.id }
    : null;
};
/** Rows a page read can reach again, which notices are not. Rows the window
 * holds back (read before its first page, or below its floor) were never
 * shown, so a catch-up has no need to reach them. */
export const rowIds = (state: WindowState) => {
  const floor = state.floor ?? (state.snapshot.hasMore ? Infinity : -Infinity);
  return new Set(
    state.events
      .filter(
        (event) =>
          WINDOW_KINDS.includes(event.kind) && event.created_at >= floor,
      )
      .map((event) => event.id),
  );
};
