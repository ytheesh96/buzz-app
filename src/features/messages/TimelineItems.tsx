// Plugin timeline items: local system lines among a conversation's messages.
// Each item renders inside the row it follows, so the row list, unread state,
// scroll anchoring and virtual measurement keep seeing only messages.
import { Fragment, memo, useMemo, useRef, useSyncExternalStore } from "react";
import type {
  ContributionReader,
  TimelineItem,
  TimelineItemSource,
  TimelineNoticeProps,
} from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { TimelineRow } from "./membership-rows";
import type { RelaySession } from "../relay/session";
import { selectProfiles } from "../relay/profile-selection";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import referenceStyles from "../../shared/InlineReference.module.css";
import styles from "./Messages.module.css";

type Source = Contribution<TimelineItemSource>;
export type TimelineEntry = Readonly<{ source: Source; item: TimelineItem }>;
export type TimelinePlacement = Readonly<{
  /** Items before the first loaded row; only when the history is complete. */
  before: readonly TimelineEntry[];
  /** Items after each row, by row id. */
  after: ReadonlyMap<string, readonly TimelineEntry[]>;
}>;

const rowMs = (row: ChannelMessage) => row.createdAtMs ?? row.createdAt * 1000;
const order = (a: TimelineEntry, b: TimelineEntry) =>
  a.item.at - b.item.at ||
  (a.source.key < b.source.key ? -1 : a.source.key > b.source.key ? 1 : 0) ||
  (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);

/** Where each item goes among chronological `rows`: after its loaded `after`
 * message (or the grouped row holding it), else after the last row at or
 * before `at`. An item older than the first row shows before it only when
 * `complete` says no older history is left to load, and one newer than the
 * last row only when `atHead` says no newer history is; otherwise it waits
 * for that history to load. */
export function placeTimelineItems(
  rows: readonly TimelineRow[],
  entries: readonly TimelineEntry[],
  { complete, atHead }: Readonly<{ complete: boolean; atHead: boolean }>,
): TimelinePlacement {
  const before: TimelineEntry[] = [];
  const after = new Map<string, TimelineEntry[]>();
  if (!entries.length || !rows.length) return { before, after };
  const rowOf = new Map<string, string>();
  for (const row of rows) {
    rowOf.set(row.id, row.id);
    for (const member of row.membershipRows ?? []) rowOf.set(member.id, row.id);
  }
  for (const entry of entries) {
    const { item } = entry;
    let rowId = item.after ? rowOf.get(item.after) : undefined;
    if (!rowId) {
      let lo = 0;
      let hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rowMs(rows[mid] as ChannelMessage) <= item.at) lo = mid + 1;
        else hi = mid;
      }
      rowId = lo === rows.length && !atHead ? undefined : rows[lo - 1]?.id;
      if (!rowId && lo > 0) continue;
    }
    if (rowId) {
      const list = after.get(rowId);
      if (list) list.push(entry);
      else after.set(rowId, [entry]);
    } else if (complete) before.push(entry);
  }
  before.sort(order);
  for (const list of after.values()) list.sort(order);
  return { before, after };
}

const validItem = (item: unknown): item is TimelineItem =>
  !!item &&
  typeof (item as TimelineItem).id === "string" &&
  Number.isFinite((item as TimelineItem).at) &&
  ((item as TimelineItem).after === undefined ||
    typeof (item as TimelineItem).after === "string");

// A source that builds a new array per call must not re-render the timeline.
const sameItems = (
  a: readonly TimelineItem[] | undefined,
  b: readonly TimelineItem[] | undefined,
) =>
  a === b ||
  (!!a &&
    !!b &&
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i] as TimelineItem;
      return (
        x === y ||
        (x.id === y.id &&
          x.at === y.at &&
          x.after === y.after &&
          x.data === y.data)
      );
    }));

const noSources: readonly Source[] = [];
const noEntries: readonly TimelineEntry[] = [];
const noSubscribe = () => () => {};

/** Every source's items for one conversation, as one external store. Its
 * snapshot keeps its identity until a source returns different items. */
export function useTimelineItems(
  reader: ContributionReader<TimelineItemSource> | undefined,
  session: RelaySession,
  channelId: string,
): readonly TimelineEntry[] {
  const sources = useSyncExternalStore(
    reader?.subscribe ?? noSubscribe,
    reader?.snapshot ?? (() => noSources),
    reader?.snapshot ?? (() => noSources),
  );
  const store = useMemo(() => {
    const scope = { session, channelId };
    let lists: (readonly TimelineItem[] | undefined)[] = [];
    let snapshot = noEntries;
    const read = () => {
      const next = sources.map((source) => {
        try {
          const items = source.items(scope);
          return Array.isArray(items) ? items : undefined;
        } catch {
          return undefined;
        }
      });
      if (
        next.length !== lists.length ||
        next.some((l, i) => !sameItems(l, lists[i]))
      ) {
        lists = next;
        snapshot = sources.flatMap((source, i) =>
          (next[i] ?? []).filter(validItem).map((item) => ({ source, item })),
        );
        if (!snapshot.length) snapshot = noEntries;
      }
      return snapshot;
    };
    return {
      snapshot: read,
      subscribe(listener: () => void) {
        const offs = sources.map((source) => {
          try {
            const off = source.subscribe(scope, listener);
            return typeof off === "function" ? off : () => {};
          } catch {
            return () => {};
          }
        });
        return () => {
          for (const off of offs) {
            try {
              off();
            } catch {
              // A source's cleanup can't break the timeline.
            }
          }
        };
      },
    };
  }, [sources, session, channelId]);
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

export type TimelineItemsHost = Readonly<{
  session: RelaySession;
  channelId: string;
  reader: ContributionReader<TimelineItemSource> | undefined;
  open(target: string): boolean;
  canOpen(target: string): boolean;
}>;

/** The items placed at one spot in the timeline. */
export const TimelineItems = memo(function TimelineItems({
  entries,
  host,
}: {
  entries: readonly TimelineEntry[] | undefined;
  host: TimelineItemsHost;
}) {
  if (!entries?.length) return null;
  const registry = { snapshot: () => host.reader?.snapshot() ?? noSources };
  return (
    <div data-timeline-items="">
      {entries.map(({ source, item }) => (
        <div
          key={`${source.key}:${item.id}`}
          data-timeline-item={item.id}
          data-plugin-id={source.pluginId}
        >
          <OwnedContribution entry={source} registry={registry} fallback={null}>
            {(entry, active) => (
              <entry.component
                item={item}
                session={host.session}
                channelId={host.channelId}
                canOpen={(target) => active() && host.canOpen(target)}
                open={(target) => active() && host.open(target)}
              />
            )}
          </OwnedContribution>
        </div>
      ))}
    </div>
  );
});

const noticeAvatar = (
  src: ReturnType<typeof avatarMedia>,
  fallback: string,
  shape: "squircle" | "circle",
) => <Avatar src={src} alt="" fallback={fallback} size="fill" shape={shape} />;

/** The host's quiet system line, as membership changes read: small avatars,
 * caption text, and names that are buttons in the caption color. */
export function TimelineNotice({
  session,
  avatars = [],
  parts,
  title,
}: TimelineNoticeProps) {
  const shown = avatars.slice(0, 3);
  const ids = shown.map((a) => a.pubkey.toLowerCase());
  const key = ids.join(":");
  const last = useRef<ReadonlyMap<string, Profile>>(new Map());
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `ids`.
  const selection = useMemo(
    () => selectProfiles(session.profiles, ids, { previous: last.current }),
    [session.profiles, key],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  last.current = profiles;
  // A line with a part that may shorten keeps to one line.
  const oneLine = parts.some(
    (part) => typeof part !== "string" && part.truncate,
  );
  return (
    <div
      className={styles.membership}
      data-timeline-notice=""
      data-one-line={oneLine ? "" : undefined}
    >
      {shown.length > 0 && (
        <span
          className={styles.membershipAvatars}
          aria-hidden={
            shown.some((avatar) => avatar.onClick) ? undefined : true
          }
        >
          {shown.map((avatar, i) => {
            const profile = profiles.get(ids[i] as string);
            const shape = avatar.agent ? "squircle" : "circle";
            const picture = noticeAvatar(
              avatarMedia(profile?.picture, session.media),
              avatar.name || profile?.name || avatar.pubkey,
              shape,
            );
            const onClick = avatar.onClick;
            // A clickable avatar repeats its name part's action for the
            // pointer; the name stays the one tab stop.
            return onClick ? (
              <button
                type="button"
                className={`${styles.membershipAvatar} ${styles.timelineNoticeAvatarButton}`}
                data-avatar-shape={shape}
                tabIndex={-1}
                aria-label={avatar.label}
                title={avatar.label}
                onClick={onClick}
                // biome-ignore lint/suspicious/noArrayIndexKey: The same person may appear twice.
                key={`${i}:${avatar.pubkey}`}
              >
                {picture}
              </button>
            ) : (
              <span
                className={styles.membershipAvatar}
                data-avatar-shape={shape}
                aria-hidden="true"
                // biome-ignore lint/suspicious/noArrayIndexKey: The same person may appear twice.
                key={`${i}:${avatar.pubkey}`}
              >
                {picture}
              </span>
            );
          })}
        </span>
      )}
      <p
        title={title}
        className={oneLine ? styles.timelineNoticeOneLine : undefined}
      >
        {parts.map((part, index) => {
          if (typeof part === "string")
            return oneLine ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: Parts are positional prose.
              <span key={index}>{part}</span>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: Parts are positional prose.
              <Fragment key={index}>{part}</Fragment>
            );
          const className =
            [
              part.tone === "danger"
                ? styles.timelineNoticeDanger
                : part.tone === "strong" || part.onClick
                  ? styles.membershipName
                  : undefined,
              part.truncate && styles.timelineNoticeTruncate,
            ]
              .filter(Boolean)
              .join(" ") || undefined;
          const full = part.truncate ? part.text : undefined;
          if (!part.onClick)
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: Parts are positional prose.
              <span key={index} className={className} title={full}>
                {part.text}
              </span>
            );
          const onClick = part.onClick;
          return (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: Parts are positional prose.
              key={index}
              type="button"
              className={`${referenceStyles.link} ${styles.membershipName}${
                part.truncate ? ` ${styles.timelineNoticeTruncate}` : ""
              }`}
              aria-label={part.label}
              title={full}
              onClick={(event) => {
                // WebKit skips focusing buttons on pointer click.
                event.currentTarget.focus();
                onClick();
              }}
            >
              {part.text}
            </button>
          );
        })}
      </p>
    </div>
  );
}
