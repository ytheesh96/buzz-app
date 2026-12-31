import { reactionRows } from "./reaction-rows";
import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Navigation } from "../../features/navigation/controller";
import type { NavigationScope } from "../../features/navigation/targets";
import type { PagePreviewProps } from "../../features/pages/service";
import { useIdentityNames } from "../../features/identity-names/react";
import { useRelayConnection } from "../../features/relay/react";
import { communityRefusalTitle } from "../../features/federated-identity/CommunitySignIn";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import {
  ArrowRightIcon,
  ChecksIcon,
  EnvelopeOpenIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { Switch } from "../../shared/design-system/ui/Switch";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { shortRelativeTimestamp } from "../../shared/relative-timestamp";
import { readView, writeView } from "../../shared/view-state";
import {
  hasUnread,
  InboxRowButton,
  ReactionRowButton,
  rowIdentity,
  rowProfileIds,
} from "./InboxRow";
import { withMentionedIds } from "../../features/messages/PreviewText";
import { activityConversation } from "./useActivityMutes";
import { useActivityProfiles, useInboxActivity } from "./useInboxActivity";
import { ActivityLoadStatus, useRetryFocus } from "./ActivityLoadStatus";
import { inboxTarget } from "./route";
import { MarkAllReadButton, readActivityRow } from "./MarkAllRead";
import { rowPreviewMentions, type InboxItem } from "../../features/relay/inbox";
import listRowStyles from "../../features/messages/MessageListRow.module.css";
import styles from "./InboxPreview.module.css";

/** Rows the card renders and enriches; the Activity page holds the rest. */
const maxRows = 50;
/** The card's own Unread only choice, separate from the Activity page filters. */
const unreadOnlyKey = "inbox:preview-unread-only";

/** Recent activity, shown while the pointer rests on the sidebar's Activity row. */
export function InboxPreview({
  relay,
  navigator,
  close,
}: PagePreviewProps & { relay: RelayData; navigator: Navigation }) {
  const connection = useRelayConnection(relay);
  const { viewer, scope } = connection;
  if (connection.status === "ready" && viewer && scope?.endsWith(`:${viewer}`))
    return (
      <InboxPreviewCard
        key={`${scope}:${connection.generation}`}
        session={connection.session}
        scope={{
          viewer,
          communityOrigin: scope.slice(0, -(viewer.length + 1)),
        }}
        navigator={navigator}
        close={close}
      />
    );
  return (
    <Card navigator={navigator} close={close}>
      <p className={`text-body text-subtle ${styles.notice}`} role="status">
        {connection.status === "connecting"
          ? "Connecting to your activity…"
          : connection.denied
            ? // Its notice, on every page, offers what fixes it.
              communityRefusalTitle(connection.refusal)
            : (connection.error ?? "Choose a community to see your activity.")}
      </p>
      {connection.status === "error" && !connection.denied && (
        <div className={styles.notice}>
          <Button size="sm" onClick={relay.tryAgain}>
            Retry connection
          </Button>
        </div>
      )}
    </Card>
  );
}

function InboxPreviewCard({
  session,
  scope,
  navigator,
  close,
}: PagePreviewProps & {
  session: RelaySession;
  scope: NavigationScope;
  navigator: Navigation;
}) {
  const {
    channelById,
    list,
    muted,
    inbox,
    feed,
    reactions,
    unmutedReactions,
    sync,
    loading,
    failure,
    retrying,
    stale,
    idle,
    refresh,
  } = useInboxActivity(session);
  const viewScope = session.scope;
  const [unreadOnly, setUnreadOnlyState] = useState(
    () => readView<unknown>(viewScope, unreadOnlyKey, false) === true,
  );
  const setUnreadOnly = (value: boolean) => {
    setUnreadOnlyState(value);
    writeView(viewScope, unreadOnlyKey, value);
  };
  const recent = inbox.items
    .map((item) => activityConversation(item, muted))
    .filter((item) => item !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const unread = recent.filter(hasUnread);
  const rows = [
    ...(unreadOnly ? unread : recent).map((item) => ({
      kind: "conversation" as const,
      item,
    })),
    ...(!unreadOnly ? reactionRows(unmutedReactions) : []).map((item) => ({
      kind: "reaction" as const,
      item,
    })),
  ]
    .sort(
      (a, b) =>
        b.item.createdAt - a.item.createdAt ||
        a.item.id.localeCompare(b.item.id),
    )
    .slice(0, maxRows);
  const profiles = useActivityProfiles(
    session,
    list,
    withMentionedIds(
      rows.flatMap((row) => [
        ...(row.kind === "reaction"
          ? row.item.events.map((event) => event.pubkey)
          : [row.item.authorId]),
        ...rowProfileIds(
          row.kind === "reaction" ? {} : row.item,
          channelById.get(row.item.channelId),
        ),
      ]),
      rows.map((row) =>
        row.kind === "reaction"
          ? rowPreviewMentions(row.item.message)
          : row.item.previewMentions,
      ),
    ),
  );
  const name = useIdentityNames(session.names);
  // As on the page, an empty result is only shown once activity was checked.
  const checked =
    inbox.status === "ready" ||
    feed.status === "ready" ||
    reactions.status === "ready";
  const [pending, setPending] = useState(false);
  const retry = async (retrySync: boolean) => {
    setPending(true);
    try {
      await refresh();
      if (retrySync) await session.unread.retrySync();
    } finally {
      setPending(false);
    }
  };
  const unreadOnlyControl = useRef<HTMLElement>(null);
  const notify = useToastNotification();
  const listRef = useRef<HTMLUListElement>(null);
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set());
  const canRead = sync.capability === "frontier-sync";
  /** Mark as read keeps focus in the card when its action leaves: on its
   * row, which stays read, or when Unread only drops the row, on a neighbor. */
  const previewRows = () => [
    ...(listRef.current?.querySelectorAll<HTMLElement>("[data-preview-row]") ??
      []),
  ];
  const markRead = async (item: InboxItem) => {
    if (reading.has(item.id)) return;
    const before = previewRows();
    const held = before.some(
      (row) =>
        row.dataset.previewRow === item.id &&
        row.contains(document.activeElement),
    );
    const order = before.map((row) => row.dataset.previewRow);
    const index = order.indexOf(item.id);
    setReading((current) => new Set(current).add(item.id));
    try {
      await readActivityRow(session, item);
    } catch {
      notify("Couldn't mark as read", "error");
    } finally {
      setReading((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
    if (!held) return;
    requestAnimationFrame(() => {
      // Only focus the action took with it when it left: a failed read keeps
      // its action, and focus elsewhere stays where the user put it. When
      // Unread only empties the list, Unread only takes focus.
      const focused = document.activeElement;
      if (focused && focused !== document.body) return;
      const rows = previewRows();
      const row = [item.id, order[index + 1], order[index - 1]]
        .map((id) =>
          rows
            .find((entry) => entry.dataset.previewRow === id)
            ?.querySelector<HTMLElement>("button"),
        )
        .find(Boolean);
      (row ?? unreadOnlyControl.current)?.focus({ preventScroll: true });
    });
  };
  // A recovered Retry or Refresh hands its focus to the card, as on the page.
  const retryButton = useRetryFocus(failure, () =>
    unreadOnlyControl.current?.focus({ preventScroll: true }),
  );
  // Each conversation counts once, under its most specific kind, as the
  // page's filters with Unread only would list it. A Solo chat's own row has
  // no kind, so the total leads.
  let dms = 0;
  let mentions = 0;
  let threads = 0;
  for (const item of unread) {
    if (channelById.get(item.channelId)?.channelType === "dm") dms++;
    else if (item.mentioned && hasUnread(item.mention ?? item)) mentions++;
    else if (item.thread && !item.unfollowed) threads++;
  }
  const kinds = [
    mentions && `${mentions} ${mentions === 1 ? "mention" : "mentions"}`,
    threads && `${threads} ${threads === 1 ? "thread" : "threads"}`,
    dms && `${dms} ${dms === 1 ? "DM" : "DMs"}`,
  ].filter(Boolean);
  const summary = loading
    ? "Checking recent activity…"
    : unread.length
      ? [`${unread.length} unread`, ...kinds].join(" · ")
      : checked && !failure && !retrying
        ? "Nothing unread"
        : undefined;
  const open = (row: (typeof rows)[number]) => {
    const item =
      row.kind === "reaction"
        ? {
            channelId: row.item.channelId,
            messageId: row.item.message.id,
            rootId: row.item.message.threadRootId,
          }
        : row.item;
    close();
    void navigator.open({
      version: 1,
      kind: "conversation",
      scope,
      channelId: item.channelId,
      messageId: item.messageId,
      // A page may claim the thread, as it may a link to it.
      ...(item.rootId && {
        threadRootId: item.rootId,
        messageLink: "thread" as const,
      }),
    });
  };
  return (
    <Card
      navigator={navigator}
      close={close}
      summary={summary}
      unreadOnly={unreadOnly}
      onUnreadOnlyChange={setUnreadOnly}
      unreadOnlyRef={unreadOnlyControl}
      action={
        canRead && (
          <MarkAllReadButton session={session} layout="icon" items={unread} />
        )
      }
      status={
        <ActivityLoadStatus
          failure={failure}
          loading={loading}
          stale={stale}
          idle={idle}
          pending={pending}
          buttonRef={retryButton}
          onRetry={() => void retry(true)}
          onRefresh={() => void retry(false)}
        />
      }
    >
      {rows.length ? (
        <ul ref={listRef} className={styles.list} aria-label="Recent activity">
          {rows.map((row) => {
            const item = row.item;
            const identity =
              row.kind === "conversation"
                ? rowIdentity(
                    row.item,
                    channelById.get(item.channelId),
                    profiles,
                    name,
                  )
                : undefined;
            return (
              <li
                key={item.id}
                className={listRowStyles.unreadActionHost}
                data-preview-row={item.id}
              >
                {row.kind === "reaction" ? (
                  <ReactionRowButton
                    item={row.item}
                    session={session}
                    profiles={profiles}
                    name={name}
                    channel={channelById.get(item.channelId)}
                    time={shortRelativeTimestamp(item.createdAt)}
                    onClick={() => open(row)}
                  />
                ) : (
                  identity && (
                    <>
                      <InboxRowButton
                        item={row.item}
                        identity={identity}
                        session={session}
                        feed={feed}
                        time={shortRelativeTimestamp(item.createdAt)}
                        onClick={() => open(row)}
                      />
                      {canRead && hasUnread(row.item) && (
                        <span className={listRowStyles.unreadAction}>
                          <IconButton
                            size="sm"
                            variant="ghost"
                            loading={reading.has(item.id)}
                            aria-label={`Mark as read ${identity.sender} in ${identity.context}`}
                            title="Mark as read"
                            onClick={() => void markRead(row.item)}
                            icon={
                              <EnvelopeOpenIcon size={16} aria-hidden="true" />
                            }
                          />
                        </span>
                      )}
                    </>
                  )
                )}
              </li>
            );
          })}
        </ul>
      ) : loading ? (
        [0, 1, 2].map((row) => (
          <div className={styles.placeholderRow} key={row} aria-hidden="true">
            <span className={styles.placeholderAvatar} />
            <span className={styles.placeholderLines}>
              <span className={styles.placeholderLine} />
              <span className={styles.placeholderLine} />
              <span className={styles.placeholderLine} />
            </span>
          </div>
        ))
      ) : failure || retrying || !checked ? null : (
        <div className={styles.empty} role="status">
          {unreadOnly ? (
            <EmptyState
              frame="none"
              level={4}
              icon={<ChecksIcon />}
              title="You're all caught up"
              description="No unread mentions, direct messages, or thread replies."
              action={
                recent.length || reactions.items.length ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setUnreadOnly(false)}
                  >
                    Show recent activity
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <EmptyState
              frame="none"
              level={4}
              icon={<ChecksIcon />}
              title="No recent activity"
              description="Mentions, direct messages, thread replies, and reactions to your messages appear here."
            />
          )}
        </div>
      )}
    </Card>
  );
}

/** The card's frame: title, Mark all as read and Unread only above, Open Activity below. */
function Card({
  navigator,
  close,
  summary,
  unreadOnly,
  onUnreadOnlyChange,
  unreadOnlyRef,
  action,
  status,
  children,
}: PagePreviewProps & {
  navigator: Navigation;
  summary?: string | undefined;
  unreadOnly?: boolean;
  onUnreadOnlyChange?: (value: boolean) => void;
  unreadOnlyRef?: RefObject<HTMLElement | null>;
  /** Mark all as read, beside Unread only. */
  action?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  const switchId = useId();
  return (
    <div className={styles.card}>
      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <h2 className={`text-label ${styles.title}`}>Activity</h2>
          <p
            className={`text-caption text-subtle ${styles.summary}`}
            role="status"
          >
            {summary ?? " "}
          </p>
        </div>
        {action}
        {status}
        <div className={styles.toggle}>
          <Switch
            ref={unreadOnlyRef}
            id={switchId}
            aria-label="Unread only"
            checked={!!unreadOnly}
            onCheckedChange={onUnreadOnlyChange}
            disabled={!onUnreadOnlyChange}
          />
          <label
            htmlFor={switchId}
            className={`text-caption ${onUnreadOnlyChange ? "text-subtle" : "text-disabled"}`}
          >
            Unread only
          </label>
        </div>
      </header>
      <div className={styles.body}>{children}</div>
      <footer className={styles.footer}>
        <NavigationItem
          label="Open Activity"
          trailing={<ArrowRightIcon size="1rem" aria-hidden="true" />}
          onClick={() => {
            close();
            void navigator.open(inboxTarget);
          }}
        />
      </footer>
    </div>
  );
}
