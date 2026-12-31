import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  hasUnread,
  mutedConversation,
  mutedNeedsYou,
  type NeedsYou,
  needsYou,
  nothingNeedsYou,
} from "./inbox";
import type { RelaySession } from "./session";

const HEX_EVENT_ID = /^[0-9a-f]{64}$/;
const noSubscribe = () => () => {};
const alwaysUndefined = () => undefined;
const alwaysNothing = () => nothingNeedsYou;
const alwaysFalse = () => false;

const waitingByCount = new Map<number, NeedsYou>();
function waitingNeedsYou(count: number): NeedsYou {
  let entry = waitingByCount.get(count);
  if (!entry) {
    entry = Object.freeze({ waiting: true, count });
    waitingByCount.set(count, entry);
  }
  return entry;
}

/** The relay's confirmed mutes while they decide over sidebar preferences. */
export function useRelayMutes({ relayActivity }: RelaySession) {
  const get = useCallback(() => relayActivity?.muted(), [relayActivity]);
  return useSyncExternalStore(
    relayActivity?.subscribeMuted ?? noSubscribe,
    get,
    get,
  );
}

/** Observe only confirmed mutes; optimistic menu intents do not quiet unread. */
export function useConfirmedMute(session: RelaySession, channelId: string) {
  const { relayActivity } = session;
  const getRelay = useCallback(
    () => relayActivity?.muted()?.includes(channelId),
    [relayActivity, channelId],
  );
  const relay = useSyncExternalStore(
    relayActivity?.subscribeMuted ?? noSubscribe,
    getRelay,
    getRelay,
  );
  const get = useCallback(() => {
    const snapshot = session.sidebarPreferences.snapshot();
    return !snapshot.cached && !!snapshot.data?.muted.includes(channelId);
  }, [session, channelId]);
  const preferred = useSyncExternalStore(
    session.sidebarPreferences.subscribe,
    get,
    get,
  );
  return relay ?? preferred;
}

/**
 * Whether a conversation (or one thread within it) needs you. Under mute,
 * followed threads and direct mentions still surface in non-DM channels;
 * muted DMs and Solo timelines stay quiet. Every sidebar unread cue reads
 * this: counts, dots, ordering and scroll cues. Thread-scoped lookups derive
 * counts directly from thread and root-message evidence so DM threads are
 * never conflated into one channel-level inbox item.
 */
export function useNeedsYou(
  session: RelaySession,
  channelId: string,
  threadRootId?: string,
  dm = false,
): NeedsYou {
  const muted = useConfirmedMute(session, channelId);
  const validThread = !!threadRootId && HEX_EVENT_ID.test(threadRootId);
  const threadTarget = useMemo(
    () =>
      validThread
        ? { kind: "thread" as const, channelId, rootId: threadRootId }
        : undefined,
    [channelId, threadRootId, validThread],
  );
  const rootTarget = useMemo(
    () =>
      validThread
        ? { kind: "message" as const, channelId, messageId: threadRootId }
        : undefined,
    [channelId, threadRootId, validThread],
  );
  const getChannelNeeds = useCallback(() => {
    const inbox = session.unread.rowInbox();
    return muted ? mutedNeedsYou(inbox, channelId) : needsYou(inbox, channelId);
  }, [session, channelId, muted]);
  const channelNeeds = useSyncExternalStore(
    threadRootId ? noSubscribe : session.unread.subscribeRowInbox,
    threadRootId ? alwaysNothing : getChannelNeeds,
    threadRootId ? alwaysNothing : getChannelNeeds,
  );
  const subscribeThread = useCallback(
    (listener: () => void) =>
      threadTarget
        ? session.unread.subscribe(threadTarget, listener)
        : () => {},
    [session, threadTarget],
  );
  const getThread = useCallback(
    () => (threadTarget ? session.unread.snapshot(threadTarget) : undefined),
    [session, threadTarget],
  );
  const subscribeRoot = useCallback(
    (listener: () => void) =>
      rootTarget ? session.unread.subscribe(rootTarget, listener) : () => {},
    [session, rootTarget],
  );
  const getRoot = useCallback(
    () => (rootTarget ? session.unread.snapshot(rootTarget) : undefined),
    [session, rootTarget],
  );
  const threadSnap = useSyncExternalStore(
    threadTarget ? subscribeThread : noSubscribe,
    threadTarget ? getThread : alwaysUndefined,
    alwaysUndefined,
  );
  const rootSnap = useSyncExternalStore(
    rootTarget ? subscribeRoot : noSubscribe,
    rootTarget ? getRoot : alwaysUndefined,
    alwaysUndefined,
  );
  const threadShown = threadSnap?.row ?? threadSnap;
  const rootShown = rootSnap?.row ?? rootSnap;
  const attention =
    (threadShown?.attentionCount ?? 0) + (rootShown?.attentionCount ?? 0);
  const dmObserved =
    dm &&
    ((threadShown?.observedCount ?? 0) > 0 ||
      (rootShown?.observedCount ?? 0) > 0);
  const manual =
    (threadSnap !== undefined && threadSnap.manual !== "none") ||
    (rootSnap !== undefined && rootSnap.manual !== "none");
  const needsManualInboxLookup =
    validThread && !dm && attention === 0 && manual;
  // Non-DM manual marks on an attention thread/root keep their needs-you cue
  // without reading aggregated channel-level DM inbox items or rerendering on
  // unrelated channel updates.
  const getManualInboxItem = useCallback(
    () =>
      session.unread.inbox().items.some((item) => {
        if (item.channelId !== channelId || item.target.kind === "channel")
          return false;
        const visible = muted ? mutedConversation(item) : item;
        return (
          !!visible &&
          hasUnread(visible) &&
          ((item.target.kind === "thread" &&
            item.target.rootId === threadRootId) ||
            (item.target.kind === "message" &&
              item.target.messageId === threadRootId) ||
            item.rootId === threadRootId)
        );
      }),
    [session, channelId, threadRootId, muted],
  );
  const hasManualInboxItem = useSyncExternalStore(
    needsManualInboxLookup ? session.unread.subscribeInbox : noSubscribe,
    needsManualInboxLookup ? getManualInboxItem : alwaysFalse,
    alwaysFalse,
  );
  if (!threadRootId) return channelNeeds;
  if (!validThread || (muted && dm)) return nothingNeedsYou;
  if (attention > 0) return waitingNeedsYou(attention);
  if (dmObserved) return waitingNeedsYou(1);
  if (!manual) return nothingNeedsYou;
  if (dm) return waitingNeedsYou(1);
  return hasManualInboxItem ? waitingNeedsYou(1) : nothingNeedsYou;
}
