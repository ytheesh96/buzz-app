import { rowsProfileKey } from "./membership";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type {
  ChannelList,
  ChannelMessage,
  ChannelQueries,
  ChannelSummary,
  Profile,
} from "./contracts";
import type { ProfileQueries } from "./profile-directory";
import { channelAt } from "./list-index";
import { selectProfiles } from "./profile-selection";

export function useChannelList(queries: ChannelQueries) {
  useEffect(() => queries.ensureList(), [queries]);
  return useSyncExternalStore(
    queries.subscribeList,
    queries.list,
    queries.list,
  );
}
/**
 * The roster without its live activity: previews and activity replace the list
 * on every message, so a ready list that changed only those fields keeps the
 * previous snapshot. `activity` keeps `lastActivityAt` and `activityKnown`
 * changes for all rows or for rows that match a predicate. With `rank`, those
 * changes are kept only when they change how the rows `activity` selects rank:
 * their order by rank, or which of them tie, since callers break ties by keys
 * this hook cannot see. `preview` keeps `preview` changes. Rows
 * can read their own preview with useLiveChannelSummary.
 *
 * Each discovery commit stamps `asOf` and a complete roster read `rosterAsOf`,
 * even when no channel changed. A roster reader keeps the previous snapshot
 * then, so its `asOf` and `rosterAsOf` can be stale. `asOf` keeps those stamps
 * current for a reader that retries work on every discovery revision; one that
 * only needs a revision can subscribe to the list itself.
 */
export function useChannelRoster(
  queries: ChannelQueries,
  {
    activity = false,
    preview = false,
    asOf = false,
    rank,
    ensure = true,
  }: {
    activity?: boolean | ((channel: ChannelSummary) => boolean);
    preview?: boolean;
    asOf?: boolean;
    rank?: Rank;
    ensure?: boolean;
  } = {},
) {
  useEffect(() => {
    if (ensure) return queries.ensureList();
  }, [queries, ensure]);
  const ignoredWithActivity = preview ? noFields : previewField;
  const ignoredWithoutActivity = preview ? activityTimes : activityFields;
  const ignored =
    activity === true ? ignoredWithActivity : ignoredWithoutActivity;
  const activityFilter = typeof activity === "function" ? activity : undefined;
  const last = useRef<{
    queries: ChannelQueries;
    ignored: ReadonlySet<string>;
    activityFilter: typeof activityFilter;
    asOf: boolean;
    rank: typeof rank;
    list: ChannelList;
  }>(undefined);
  const snapshot = useCallback(() => {
    const next = queries.list();
    const previous = last.current;
    if (
      previous?.queries === queries &&
      previous.ignored === ignored &&
      previous.activityFilter === activityFilter &&
      previous.asOf === asOf &&
      previous.rank === rank &&
      previous.list.activityStatus === next.activityStatus &&
      previous.list.activityTransient === next.activityTransient &&
      previous.list.error === next.error &&
      (sameRoster(
        previous.list,
        next,
        (channel) =>
          activityFilter?.(channel) ? ignoredWithActivity : ignored,
        asOf,
      ) ||
        (rank !== undefined &&
          activity !== false &&
          sameRoster(previous.list, next, () => ignoredWithoutActivity, asOf) &&
          rankingOf(previous.list, activityFilter, rank) ===
            rankingOf(next, activityFilter, rank)))
    )
      return previous.list;
    last.current = {
      queries,
      ignored,
      activityFilter,
      asOf,
      rank,
      list: next,
    };
    return next;
  }, [
    queries,
    ignored,
    activityFilter,
    asOf,
    rank,
    activity,
    ignoredWithActivity,
    ignoredWithoutActivity,
  ]);
  const quiet = !preview && activity === false;
  const subscribe = useCallback(
    (listener: () => void) =>
      quiet
        ? queries.subscribeList(listener, { traffic: false })
        : queries.subscribeList(listener),
    [queries, quiet],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
type Rank = (channel: ChannelSummary) => number | undefined;
type Select = ((channel: ChannelSummary) => boolean) | undefined;
const rankings = new WeakMap<ChannelList, Map<Rank, Map<Select, string>>>();
/** Selected ids highest rank first, grouped by tie; unranked last. */
function rankingOf(list: ChannelList, select: Select, rank: Rank) {
  let byRank = rankings.get(list);
  if (!byRank) {
    byRank = new Map();
    rankings.set(list, byRank);
  }
  let bySelect = byRank.get(rank);
  if (!bySelect) {
    bySelect = new Map();
    byRank.set(rank, bySelect);
  }
  let key = bySelect.get(select);
  if (key === undefined) {
    const groups = new Map<number, string[]>();
    for (const channel of list.channels) {
      if (select && !select(channel)) continue;
      const value = rank(channel) ?? Number.NEGATIVE_INFINITY;
      const group = groups.get(value);
      if (group) group.push(channel.id);
      else groups.set(value, [channel.id]);
    }
    key = [...groups]
      .sort(([a], [b]) => b - a)
      .map(([, ids]) => ids.sort().join(","))
      .join("\n");
    bySelect.set(select, key);
  }
  return key;
}
/**
 * One row's live preview and activity, so a message re-renders that row only.
 * Everything else, including the host's resolved DM name, stays `channel`'s.
 */
export function useLiveChannelSummary(
  queries: ChannelQueries,
  channel: ChannelSummary,
) {
  const snapshot = useCallback(
    () => channelAt(queries.list().channels, channel.id),
    [queries, channel.id],
  );
  const live = useSyncExternalStore(queries.subscribeList, snapshot, snapshot);
  return useMemo(
    () =>
      !live ||
      [...activityFields].every(
        (key) =>
          live[key as keyof ChannelSummary] ===
          channel[key as keyof ChannelSummary],
      )
        ? channel
        : withActivity(channel, live),
    [channel, live],
  );
}
function withActivity(channel: ChannelSummary, live: ChannelSummary) {
  const merged: Record<string, unknown> = { ...channel };
  for (const key of activityFields) {
    const value = live[key as keyof ChannelSummary];
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged as ChannelSummary;
}
const activityFields = new Set(["preview", "lastActivityAt", "activityKnown"]);
const previewField = new Set(["preview"]);
const activityTimes = new Set(["lastActivityAt", "activityKnown"]);
const noFields = new Set<string>();
function sameRoster(
  a: ChannelList,
  b: ChannelList,
  ignoredFields: (channel: ChannelSummary) => ReadonlySet<string>,
  asOf: boolean,
) {
  return (
    a.status === "ready" &&
    b.status === "ready" &&
    a.coverage === b.coverage &&
    (!asOf || (a.asOf === b.asOf && a.rosterAsOf === b.rosterAsOf)) &&
    a.channels.length === b.channels.length &&
    a.channels.every(
      (channel, index) =>
        channel === b.channels[index] ||
        sameRosterEntry(channel, b.channels[index], ignoredFields(channel)),
    )
  );
}
/** Whether two summaries have identical non-activity roster fields. */
export function sameRosterChannel(
  a: ChannelSummary,
  b: ChannelSummary | undefined,
) {
  return sameRosterEntry(a, b, activityFields);
}
function sameRosterEntry(
  a: ChannelSummary,
  b: ChannelSummary | undefined,
  ignored: ReadonlySet<string>,
) {
  if (!b) return false;
  for (const key in a)
    if (
      !ignored.has(key) &&
      a[key as keyof ChannelSummary] !== b[key as keyof ChannelSummary]
    )
      return false;
  for (const key in b)
    if (
      !ignored.has(key) &&
      a[key as keyof ChannelSummary] !== b[key as keyof ChannelSummary]
    )
      return false;
  return true;
}
export function useChannelWindow(queries: ChannelQueries, channelId: string) {
  useEffect(() => queries.ensure(channelId), [queries, channelId]);
  const subscribe = useCallback(
    (listener: () => void) => queries.subscribeWindow(channelId, listener),
    [queries, channelId],
  );
  const snapshot = useCallback(
    () => queries.window(channelId),
    [queries, channelId],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
const noSubscribe = () => () => {};
const emptyIds: readonly string[] = [];
const emptyProfiles: ReadonlyMap<string, Profile> = new Map();
const readEmptyProfiles = () => emptyProfiles;

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

function useProfileIds(ids: readonly string[] | undefined): readonly string[] {
  const unique = useMemo(
    () => (ids?.length ? [...new Set(ids)].filter(Boolean).sort() : emptyIds),
    [ids],
  );
  const stable = useRef<readonly string[]>(emptyIds);
  if (stable.current !== unique && !sameIds(stable.current, unique))
    stable.current = unique;
  return stable.current;
}

function useSelectedProfiles(
  queries: ProfileQueries | null | undefined,
  selectedIds: readonly string[],
  retain: boolean,
): ReadonlyMap<string, Profile> {
  // Keep the previous map identity while the selected values are unchanged,
  // e.g. when added ids or rows have not loaded yet.
  const last = useRef<ReadonlyMap<string, Profile>>(emptyProfiles);
  const selection = useMemo(
    () =>
      queries && selectedIds.length
        ? selectProfiles(queries, selectedIds, {
            previous: last.current,
            retain,
          })
        : undefined,
    [queries, selectedIds, retain],
  );
  const profiles = useSyncExternalStore(
    selection?.subscribe ?? noSubscribe,
    selection?.snapshot ?? readEmptyProfiles,
    selection?.snapshot ?? readEmptyProfiles,
  );
  last.current = profiles;
  return profiles;
}

/** The directory's purge generation. Read it in an effect that ensures the
 * profiles a view shows, so the view ensures them again after an access purge. */
export function useProfileGeneration(queries: ProfileQueries | undefined) {
  const read = () => queries?.generation?.() ?? 0;
  return useSyncExternalStore(queries?.subscribe ?? noSubscribe, read, read);
}

/**
 * Subscribe to the profiles of `ids` and background-load any missing ones,
 * re-requesting them after an access purge. Pass `ensure: false` to observe
 * already-loaded profiles without triggering reads, an array of ids to
 * restrict background loading to a subset, `reloadOnPurge: false` to load
 * initial/changed ids without re-reading them after a cache purge, or
 * `retain: false` only for large offscreen lists where letting the cache evict
 * names that are on screen is acceptable.
 */
export function useProfiles(
  queries: ProfileQueries | null | undefined,
  ids: readonly string[],
  {
    ensure = true,
    reloadOnPurge = true,
    retain = true,
  }: {
    ensure?: boolean | readonly string[] | undefined;
    reloadOnPurge?: boolean | undefined;
    retain?: boolean | undefined;
  } = {},
): ReadonlyMap<string, Profile> {
  const selectedIds = useProfileIds(ids);
  const profiles = useSelectedProfiles(queries, selectedIds, retain);
  const ensureIds = useProfileIds(
    ensure === true ? selectedIds : ensure || undefined,
  );
  const purges = useProfileGeneration(
    queries && ensureIds.length && reloadOnPurge ? queries : undefined,
  );
  const ensureGeneration = useRef(purges);
  if (reloadOnPurge) ensureGeneration.current = purges;
  const profileGeneration = ensureGeneration.current;
  useEffect(() => {
    void profileGeneration;
    if (queries && ensureIds.length)
      void queries.ensure(ensureIds, "background").catch(() => {});
  }, [queries, ensureIds, profileGeneration]);
  return profiles;
}

export function useRowProfiles(
  queries: ProfileQueries,
  rows: readonly ChannelMessage[],
) {
  const key = rowsProfileKey(rows);
  const selectedIds = useMemo(() => (key ? key.split(":") : emptyIds), [key]);
  // New rows usually add authors whose profiles are still loading. Keep the map
  // identity then, so memoized rows do not all re-render for each page.
  return useSelectedProfiles(queries, selectedIds, true);
}

/** Subscribe to replacement as well as connection readiness; never capture a startup session once. */
export function useRelayConnection(relay: import("./service").RelayData) {
  return useSyncExternalStore(relay.subscribe, relay.snapshot, relay.snapshot);
}
