import { USER_STATUS_KIND } from "../user-status-policy";
import type { ReadFilter } from "../events";
import type { OutgoingEvent } from "../outbox";

// Constants and pure helpers of the relay session.

export const EMPTY_LOCAL_WRITES: readonly OutgoingEvent[] = Object.freeze([]);
/** The live recovery tick re-reads the full channel list at most this often.
 * Membership notices carry joins and removals live; this read only backs up
 * changes the relay sends no notice for, such as a channel delete, a moderation
 * kick or DM, or a dropped fan-out. Any completed full read restarts it. */
export const ROSTER_BACKSTOP_INTERVAL = 15 * 60_000;
/** The live recovery tick repairs unread at most this often. The live stream
 * carries every unread change; this read only backs up what it can lose with
 * no signal: a channel the relay pruned from a batch, or a dropped fan-out. */
export const UNREAD_BACKSTOP_INTERVAL = 15 * 60_000;
/** A read of named authors' profiles, or the general statuses read with them.
 * The relay stores both per user, not per channel, so no channel access change,
 * including a denied channel list, can stale it. */
export function isProfileFilter(filter: ReadFilter) {
  const status =
    filter.kinds?.[0] === USER_STATUS_KIND &&
    filter["#d"]?.length === 1 &&
    filter["#d"][0] === "general";
  return (
    filter.kinds?.length === 1 &&
    (filter.kinds[0] === 0 || status) &&
    !!filter.authors?.length &&
    Object.keys(filter).every((key) =>
      ["kinds", "authors", "limit", ...(status ? ["#d"] : [])].includes(key),
    )
  );
}
/** Every filter reads profiles only: see isProfileFilter. */
export function isProfileRead(filters: readonly ReadFilter[]) {
  return filters.length > 0 && filters.every(isProfileFilter);
}
/** Own encrypted read-state is independent of channel membership. */
export function isOwnReadStateFilter(
  filter: ReadFilter,
  viewer: string | undefined,
) {
  return (
    !!viewer &&
    filter.kinds?.length === 1 &&
    filter.kinds[0] === 30078 &&
    filter.authors?.length === 1 &&
    filter.authors[0] === viewer &&
    (filter["#t"] === undefined ||
      (filter["#t"].length === 1 &&
        ["read-state", "read-state-unread-v2", "thread-follows"].includes(
          filter["#t"][0] ?? "",
        )) ||
      // Both read-state shapes in one read.
      (filter["#t"].length === 2 &&
        filter["#t"][0] === "read-state" &&
        filter["#t"][1] === "read-state-unread-v2")) &&
    (filter["#d"] === undefined ||
      (filter["#d"].length > 0 &&
        filter["#d"].every((coordinate) =>
          /^(read-state|read-state-unread-v2|thread-follows):[0-9a-f]{32}$/.test(
            coordinate,
          ),
        ))) &&
    Object.keys(filter).every((key) =>
      ["kinds", "authors", "limit", "#t", "#d"].includes(key),
    )
  );
}
