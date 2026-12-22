import { useState } from "react";
import type { InboxItem, InboxSnapshot } from "../../features/relay/inbox";
import type { RelaySession } from "../../features/relay/session";
import { EnvelopeOpenIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { hasUnread } from "./InboxRow";
import { activityConversation } from "./useActivityMutes";

/** The conversations the Activity badge counts as unread. */
export function activityUnread(
  inbox: InboxSnapshot,
  muted: ReadonlySet<string>,
): InboxItem[] {
  return inbox.items
    .map((item) => activityConversation(item, muted))
    .filter((item): item is InboxItem => !!item && hasUnread(item));
}

/** One row's explicit read, as Activity's Mark as read saves it. Each save
 * captures its cut when called, so start every row's read in the same turn. */
export async function readActivityRow(
  session: RelaySession,
  item: InboxItem,
): Promise<void> {
  if (item.target.kind === "channel")
    await session.unread.prepareChannelRead(item.channelId)();
  else if (item.timeline)
    await session.unread.markTimelineRead(item.channelId, item.messageIds);
  // One intent across its steps: a newer Mark as unread stops the rest.
  else await session.unread.markReadThrough(item.readThrough);
}

/**
 * Reads exactly these Activity rows, and nothing else in their channels' read
 * state beyond what each row's own Mark as read reads. Every row's cut is
 * taken at the click; saves to one channel queue behind each other, and the
 * read-state record they change is published once, debounced. One failing row
 * does not stop the rest; the first failure is rethrown after all settle.
 */
export async function markActivityRead(
  session: RelaySession,
  items: readonly InboxItem[],
): Promise<void> {
  const results = await Promise.allSettled(
    items.map((item) => readActivityRow(session, item)),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Activity's "Mark all as read": shown while something is unread and read
 * sync is available. It uses each row's Mark as read icon: in the card it is
 * that same icon button, beside Unread only; on the page's toolbar it is a
 * small labelled button that stays, disabled, once everything is read. */
export function MarkAllReadButton({
  session,
  items,
  layout,
}: {
  session: RelaySession;
  layout: "icon" | "inline";
  /** The unread rows to read, as `activityUnread` returns them. */
  items: readonly InboxItem[];
}) {
  const notify = useToastNotification();
  const [pending, setPending] = useState(false);
  // On the page it stays in its place once shown, so the toolbar doesn't shift.
  const [shownFor, setShownFor] = useState<RelaySession>();
  if (items.length && shownFor !== session) setShownFor(session);
  const kept = layout === "inline" && shownFor === session;
  if (
    (!items.length && !kept) ||
    session.unread.sync().capability !== "frontier-sync"
  )
    return null;
  const run = () => {
    if (pending) return;
    setPending(true);
    void markActivityRead(session, items)
      .catch(() => notify("Couldn't mark everything as read", "error"))
      .finally(() => setPending(false));
  };
  if (layout === "icon")
    return (
      <IconButton
        size="sm"
        variant="ghost"
        loading={pending}
        aria-label="Mark all as read"
        title="Mark all as read"
        onClick={run}
        icon={<EnvelopeOpenIcon size={16} aria-hidden="true" />}
      />
    );
  return (
    <Button
      size="sm"
      loading={pending}
      disabled={!items.length}
      focusableWhenDisabled
      onClick={run}
    >
      <EnvelopeOpenIcon size={16} aria-hidden="true" />
      Mark all as read
    </Button>
  );
}
