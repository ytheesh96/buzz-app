import { expect, it } from "vitest";
import {
  activityConversation,
  activityCount,
  type InboxItem,
  mutedConversation,
  mutedNeedsYou,
  needsYouChannels,
  nothingNeedsYou,
} from "./inbox";

const item = (fields: Partial<InboxItem>): InboxItem => ({
  id: "room:root",
  channelId: "room",
  target: { kind: "thread", channelId: "room", rootId: "root" },
  messageId: "root",
  latestMessageId: "root",
  messageIds: ["root"],
  authorId: "alice",
  preview: "",
  previewMentions: { content: "", mentions: [] },
  createdAt: 10,
  mentioned: false,
  messages: [],
  thread: true,
  unreadCount: 0,
  manual: false,
  readThrough: [],
  ...fields,
});
it("counts a channel as waiting only while one of its conversations is unread", () => {
  const unread = (items: InboxItem[]) =>
    needsYouChannels({ status: "ready", items, freshness: "observed" });
  // A read conversation lingers in Activity but leaves its channel's backlog alone.
  expect(unread([item({ unreadCount: 0, manual: false })])).toEqual(new Set());
  expect(unread([item({ unreadCount: 2 })])).toEqual(new Set(["room"]));
  expect(unread([item({ manual: true })])).toEqual(new Set(["room"]));
});

it("keeps followed threads and direct mentions through channel mute while quieting unfollowed threads, Solo timelines, and muted DMs in sidebar cues", () => {
  const mention = item({
    id: "room:mention",
    target: { kind: "message", channelId: "room", messageId: "m1" },
    thread: false,
    mentioned: true,
    unreadCount: 1,
  });
  const followedThread = item({
    id: "room:followed",
    channelId: "room",
    thread: true,
    unreadCount: 2,
  });
  const rootUnknownThread = item({
    id: "room:unknown-root",
    channelId: "unknown",
    target: { kind: "message", channelId: "unknown", messageId: "r1" },
    thread: true,
    rootUnknown: true,
    unreadCount: 1,
  });
  const unfollowedWithMention = item({
    id: "unfollowed:t1",
    channelId: "unfollowed",
    thread: true,
    unfollowed: true,
    unreadCount: 3,
    mention: { ...mention, channelId: "unfollowed", unreadCount: 1 },
  });
  const unfollowedPlain = item({
    id: "unfollowed-plain:t2",
    channelId: "unfollowed-plain",
    thread: true,
    unfollowed: true,
    unreadCount: 2,
  });
  const soloTimeline = item({
    id: "solo:solo",
    channelId: "solo",
    target: { kind: "message", channelId: "solo", messageId: "s1" },
    thread: false,
    timeline: true,
    unreadCount: 1,
  });
  const soloThreadRepliesOnly = item({
    id: "solo-thread:root",
    channelId: "solo-thread",
    messageId: "reply1",
    unreadCount: 1,
  });
  const soloThreadWithOrdinaryRoot = item({
    id: "solo-thread:root",
    channelId: "solo-thread",
    messageId: "root",
    unreadCount: 2,
    muted: soloThreadRepliesOnly,
  });
  const readThreadUnreadRootMention = item({
    id: "read-thread:root",
    channelId: "read-thread",
    thread: true,
    unreadCount: 0,
    manual: false,
    mention: {
      ...mention,
      channelId: "read-thread",
      unreadCount: 1,
    },
  });
  const dm = item({
    id: "dm:dm",
    channelId: "dm",
    target: { kind: "channel", channelId: "dm" },
    thread: true,
    unreadCount: 1,
  });
  const muted = new Set([
    "room",
    "unknown",
    "unfollowed",
    "unfollowed-plain",
    "solo",
    "solo-thread",
    "read-thread",
    "dm",
  ]);
  expect(mutedConversation(followedThread)).toBe(followedThread);
  expect(mutedConversation(rootUnknownThread)).toBe(rootUnknownThread);
  expect(mutedConversation(unfollowedWithMention)).toBe(
    unfollowedWithMention.mention,
  );
  expect(mutedConversation(unfollowedPlain)).toBeUndefined();
  expect(mutedConversation(soloTimeline)).toBeUndefined();
  expect(mutedConversation(soloThreadWithOrdinaryRoot)).toBe(
    soloThreadRepliesOnly,
  );
  expect(mutedConversation(readThreadUnreadRootMention)).toBe(
    readThreadUnreadRootMention.mention,
  );
  expect(mutedConversation(dm)).toBeUndefined();

  // Activity still lists muted DMs alongside muted channels' followed threads and mentions.
  expect(activityConversation(dm, muted)).toBe(dm);
  expect(activityConversation(followedThread, muted)).toBe(followedThread);
  expect(activityConversation(soloThreadWithOrdinaryRoot, muted)).toBe(
    soloThreadRepliesOnly,
  );
  expect(activityConversation(readThreadUnreadRootMention, muted)).toBe(
    readThreadUnreadRootMention.mention,
  );
  expect(activityConversation(unfollowedWithMention, muted)).toBe(
    unfollowedWithMention.mention,
  );
  expect(activityConversation(soloTimeline, muted)).toBeUndefined();

  const snapshot = {
    status: "ready" as const,
    freshness: "observed" as const,
    items: [
      followedThread,
      rootUnknownThread,
      unfollowedWithMention,
      unfollowedPlain,
      soloTimeline,
      soloThreadWithOrdinaryRoot,
      readThreadUnreadRootMention,
      dm,
    ],
  };
  expect(activityCount(snapshot, muted)).toBe(6);
  expect(mutedNeedsYou(snapshot, "room")).toEqual({ waiting: true, count: 2 });
  expect(mutedNeedsYou(snapshot, "unknown")).toEqual({
    waiting: true,
    count: 1,
  });
  expect(mutedNeedsYou(snapshot, "unfollowed")).toEqual({
    waiting: true,
    count: 1,
  });
  expect(mutedNeedsYou(snapshot, "solo-thread")).toEqual({
    waiting: true,
    count: 1,
  });
  expect(mutedNeedsYou(snapshot, "read-thread")).toEqual({
    waiting: true,
    count: 1,
  });
  expect(mutedNeedsYou(snapshot, "unfollowed-plain")).toBe(nothingNeedsYou);
  expect(mutedNeedsYou(snapshot, "dm")).toBe(nothingNeedsYou);
  expect(mutedNeedsYou(snapshot, "solo")).toBe(nothingNeedsYou);
});
