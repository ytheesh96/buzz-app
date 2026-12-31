import type { PreviewMentions } from "../messages/PreviewText";
import type { ChannelMessage } from "./contracts";
import type { ReadTarget } from "./read-state-model";

/** Only what a preview binds, so other changes to the message keep the
 * snapshot equal. */
export const rowPreviewMentions = (row: ChannelMessage): PreviewMentions => ({
  // A patch shows as raw text, so it binds no one.
  content: row.diff ? "" : row.content,
  mentions: row.diff ? [] : row.mentions,
  ...(row.mentionReferences && !row.diff
    ? { mentionReferences: row.mentionReferences }
    : {}),
  ...(row.teamMentions && !row.diff ? { teamMentions: row.teamMentions } : {}),
  ...(row.edited ? { edited: true as const } : {}),
  ...(row.attachmentSeams ? { attachmentSeams: row.attachmentSeams } : {}),
  ...(row.quoteStart !== undefined ? { quoteStart: row.quoteStart } : {}),
  ...(row.sentFromThread ? { sentFromThread: row.sentFromThread } : {}),
  ...(row.emoji?.length && !row.diff ? { emoji: row.emoji } : {}),
});

/** Who sent a message, as its conversation byline names them: a verified
 * workflow by its owner, otherwise the message's author, never a relay key
 * that signed for them. */
export type InboxSender = Readonly<{
  authorId: string;
  workflowOwnerId?: string | undefined;
}>;

/** One key per sender, keeping a workflow apart from its owner. */
export const senderKey = ({ authorId, workflowOwnerId }: InboxSender) =>
  workflowOwnerId ? `workflow:${workflowOwnerId}` : `person:${authorId}`;

/** A conversation projected from the unread owner's bounded verified evidence. */
export type InboxItem = Readonly<{
  id: string;
  channelId: string;
  target: ReadTarget;
  /** Oldest observed unread message, otherwise newest relevant message. */
  messageId: string;
  latestMessageId: string;
  /** Exact verified group members, for pending preview evidence across regrouping. */
  messageIds: readonly string[];
  rootId?: string;
  /** The row's message is a reply whose thread root isn't known here: it is
   * deleted, or not fetched yet. */
  rootUnknown?: true;
  /** A DM row whose every unread message, or with none the representative,
   * is a reply in `rootId`'s thread, so that thread alone shows them. */
  threadOnly?: true;
  authorId: string;
  workflowOwnerId?: string | undefined;
  preview: string;
  /** The message the preview shows, which may be outside `messageIds`. */
  previewMessageId?: string;
  /** The preview message's body and signed mentions, which its chips bind. */
  previewMentions: PreviewMentions;
  createdAt: number;
  /** Unread messages besides the preview's, with their senders: most messages
   * first, then the newest. */
  moreUnread?: Readonly<{ count: number; senders: readonly InboxSender[] }>;
  mentioned: boolean;
  /** Verified group members with time and viewer-mention classification. */
  messages: readonly Readonly<{
    id: string;
    createdAt: number;
    mentioned: boolean;
  }>[];
  /** The same conversation projected from attention-earning entries only
   * (omitting an ordinary Solo thread root when muted). */
  muted?: InboxItem | undefined;
  /** The same conversation projected from explicit mention evidence only. */
  mention?: InboxItem | undefined;
  thread: boolean;
  /** The row's thread is explicitly unfollowed: Activity leaves it out of
   * Threads, while `thread` still opens it as one. */
  unfollowed?: true;
  unreadCount: number;
  manual: boolean;
  /** A session's top-level timeline row: its explicit read is one
   * `markTimelineRead` over `messageIds`, and `readThrough` is empty. */
  timeline?: true;
  /** Explicit prefixes; a thread prefix never acknowledges its top-level root. */
  readThrough: readonly Readonly<{
    target: ReadTarget;
    messageId: string;
    /** The whole Activity item also reads its quiet reminder. Mentions does not. */
    wholeItem?: true;
  }>[];
}>;
/** Whether a conversation counts as unread in Activity. */
export const hasUnread = (item: InboxItem) =>
  item.unreadCount > 0 || item.manual;

/** Whether a non-DM conversation breaks through a muted channel: a followed or
 * participated thread (not explicitly unfollowed) or a direct mention. When a
 * followed thread is read while its root still holds an unread mention, fall
 * back to `item.mention` so the unread mention is not hidden. Muted DMs
 * (`target.kind === "channel"`) and Solo timelines (`thread: false`) stay quiet
 * here; Activity still lists muted DMs via `activityConversation`. */
export function mutedConversation(item: InboxItem): InboxItem | undefined {
  if (item.target.kind !== "channel" && item.thread && !item.unfollowed) {
    const thread = item.muted ?? item;
    return hasUnread(thread) || !item.mention || !hasUnread(item.mention)
      ? thread
      : item.mention;
  }
  return item.mention;
}

/** DM rows target their channel and stay visible in Activity. A muted non-DM
 * row keeps followed threads and direct mentions while quieting ordinary
 * top-level rows (such as Solo timelines). */
export function activityConversation(
  item: InboxItem,
  muted: ReadonlySet<string>,
): InboxItem | undefined {
  return item.target.kind === "channel" || !muted.has(item.channelId)
    ? item
    : mutedConversation(item);
}

/** How many conversations Activity counts as unread, with `muted` applied. */
export function activityCount(
  inbox: InboxSnapshot,
  muted: ReadonlySet<string>,
  allows: (channelId: string) => boolean = () => true,
) {
  return inbox.items.filter((item) => {
    const visible = activityConversation(item, muted);
    return !!visible && hasUnread(visible) && allows(item.channelId);
  }).length;
}

/**
 * Whether a conversation needs you, and how much: the one rule every unread
 * cue in the sidebar reads. Only Activity's unread counts: a DM, a mention of
 * you, or a reply in a thread you follow. Ordinary channel backlog never
 * does; it only makes a row bold. Pass `rowInbox()`: opening a channel quiets
 * its row, not Activity's items.
 */
export type NeedsYou = Readonly<{ waiting: boolean; count: number }>;

export const nothingNeedsYou: NeedsYou = Object.freeze({
  waiting: false,
  count: 0,
});

const waitingByCount = new Map<number, NeedsYou>();
function waitingNeedsYou(count: number): NeedsYou {
  let entry = waitingByCount.get(count);
  if (!entry) {
    entry = Object.freeze({ waiting: true, count });
    waitingByCount.set(count, entry);
  }
  return entry;
}

const needsYouCache = new WeakMap<
  InboxSnapshot,
  ReadonlyMap<string, NeedsYou>
>();
const mutedNeedsYouCache = new WeakMap<
  InboxSnapshot,
  ReadonlyMap<string, NeedsYou>
>();

/** Each conversation that needs you, keyed by channel, projected via `select`. */
function projectNeedsYou(
  inbox: InboxSnapshot,
  cache: WeakMap<InboxSnapshot, ReadonlyMap<string, NeedsYou>>,
  select: (item: InboxItem) => InboxItem | undefined,
) {
  let channels = cache.get(inbox);
  if (!channels) {
    const counts = new Map<string, number>();
    for (const item of inbox.items) {
      const visible = select(item);
      if (visible && hasUnread(visible))
        counts.set(
          item.channelId,
          // Marked unread with nothing counted still counts the one marked.
          (counts.get(item.channelId) ?? 0) + Math.max(visible.unreadCount, 1),
        );
    }
    channels = new Map(
      [...counts].map(([channelId, count]) => [
        channelId,
        waitingNeedsYou(count),
      ]),
    );
    cache.set(inbox, channels);
  }
  return channels;
}

const allItems = (item: InboxItem) => item;

/** Whether one conversation needs you, and its count. Don't recount. */
export function needsYou(inbox: InboxSnapshot, channelId: string): NeedsYou {
  return (
    projectNeedsYou(inbox, needsYouCache, allItems).get(channelId) ??
    nothingNeedsYou
  );
}

/** Whether a muted conversation still needs you: followed threads and direct
 * mentions break through channel mute; muted DMs and Solo timelines stay quiet. */
export function mutedNeedsYou(
  inbox: InboxSnapshot,
  channelId: string,
): NeedsYou {
  return (
    projectNeedsYou(inbox, mutedNeedsYouCache, mutedConversation).get(
      channelId,
    ) ?? nothingNeedsYou
  );
}

const needsYouChannelCache = new WeakMap<InboxSnapshot, ReadonlySet<string>>();
/** The conversations that need you, for ordering. */
export function needsYouChannels(inbox: InboxSnapshot) {
  let channels = needsYouChannelCache.get(inbox);
  if (!channels) {
    channels = new Set(projectNeedsYou(inbox, needsYouCache, allItems).keys());
    needsYouChannelCache.set(inbox, channels);
  }
  return channels;
}

export type InboxSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  items: readonly InboxItem[];
  freshness: "unknown" | "observed" | "stale";
  error?: string | undefined;
}>;
