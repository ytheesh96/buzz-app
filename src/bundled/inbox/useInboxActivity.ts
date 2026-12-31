import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChannelList } from "../../features/relay/contracts";
import {
  useChannelRoster,
  useProfileGeneration,
  useProfiles,
} from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { activityFailure, useRosterSource } from "./ActivityLoadStatus";
import { useActivityMutes } from "./useActivityMutes";

const refreshSources = (session: RelaySession) =>
  Promise.all([
    session.unread.refresh(),
    session.inboxFeed.refresh(),
    session.inboxFeed.reactions.refresh(),
  ]);

/** Activity's sources and their combined load state, for the page and the
 * preview card. `error` is the caller's own failed action, shown among them. */
export function useInboxActivity(session: RelaySession, error?: string) {
  const list = useChannelRoster(session.channels, { asOf: true });
  // Activity shows every conversation: hear it at once.
  useEffect(() => session.foreground?.(), [session]);
  // Rows and filters look channels up by id on every render.
  const channelById = useMemo(
    () => new Map(list.channels.map((channel) => [channel.id, channel])),
    [list.channels],
  );
  const muted = useActivityMutes(session);
  const inbox = useSyncExternalStore(
    session.unread.subscribeInbox,
    session.unread.inbox,
    session.unread.inbox,
  );
  const feed = useSyncExternalStore(
    session.inboxFeed.subscribe,
    session.inboxFeed.snapshot,
    session.inboxFeed.snapshot,
  );
  const reactions = useSyncExternalStore(
    session.inboxFeed.reactions.subscribe,
    session.inboxFeed.reactions.snapshot,
    session.inboxFeed.reactions.snapshot,
  );
  const sync = useSyncExternalStore(
    session.unread.subscribeSync,
    session.unread.sync,
    session.unread.sync,
  );
  const [refreshAfterRoster, setRefreshAfterRoster] = useState(false);
  useEffect(() => {
    // A completed discovery revision can retire an earlier feed attempt.
    void list.asOf;
    if (list.status !== "ready") return;
    // Retry after a roster failure also refreshes activity that failed meanwhile.
    if (refreshAfterRoster) {
      setRefreshAfterRoster(false);
      void refreshSources(session);
    } else {
      void session.unread.ensure();
      void session.inboxFeed.ensure();
      void session.inboxFeed.reactions.ensure();
    }
  }, [session, list.status, list.asOf, refreshAfterRoster]);
  const refresh = async () => {
    if (list.status === "ready") await refreshSources(session);
    else {
      setRefreshAfterRoster(true);
      session.channels.ensureList();
    }
  };

  const roster = useRosterSource(session, list.error);
  const { failure, retrying } = activityFailure([
    reactions,
    { error },
    roster,
    inbox,
    feed,
    sync,
  ]);
  return {
    list,
    channelById,
    muted,
    inbox,
    feed,
    reactions,
    /** Reactions outside muted conversations; a DM's always show. */
    unmutedReactions: reactions.items.filter(
      (item) =>
        !muted.has(item.channelId) ||
        channelById.get(item.channelId)?.channelType === "dm",
    ),
    sync,
    // A roster read recovery owns is retrying, not loading: Refresh stays.
    loading:
      list.status === "idle" ||
      (list.status === "loading" && !roster.transient) ||
      inbox.status === "loading" ||
      (feed.status === "loading" && !feed.transient) ||
      (reactions.status === "loading" && !reactions.transient),
    failure,
    retrying,
    stale: inbox.freshness === "stale" || retrying,
    idle: inbox.status === "idle" || feed.status === "idle",
    refresh,
  };
}

/** The profiles Activity's rows show, loaded in the background. */
export function useActivityProfiles(
  session: RelaySession,
  list: ChannelList,
  ids: readonly string[],
) {
  const key = [...ids].sort().join(":");
  const profiles = useProfiles(session.profiles, ids, { ensure: false });
  const generation = useProfileGeneration(session.profiles);
  useEffect(() => {
    // Each discovery revision asks again for names whose optional read failed.
    void list.asOf;
    void generation;
    if (key && list.status === "ready")
      void session.profiles
        .ensure(key.split(":"), "background")
        .catch(() => {});
  }, [session, key, list.status, list.asOf, generation]);
  return profiles;
}
