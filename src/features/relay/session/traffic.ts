import { workflowOwner } from "../workflow-attribution";
import type { IncomingMessage } from "../incoming";
import { objectBody } from "../body";
import { agentAudience, detailsBrief, messageAudience } from "../audience";
import { sidebarSortNeedsActivity } from "../sidebar-sort";
import type { LiveSnapshot } from "../live";
import { freezeArray } from "../../../shared/freeze-array.ts";
import { backgroundBatch } from "../background-lane";
import { ROSTER_BACKSTOP_INTERVAL, UNREAD_BACKSTOP_INTERVAL } from "./helpers";
import { RelaySessionCatchup } from "./catchup";

/** The live traffic subscription and channel activity refresh. */
export abstract class RelaySessionTraffic extends RelaySessionCatchup {
  /** Builds `traffic`; the constructor calls it in its original place. */
  protected createTraffic() {
    const {
      transport,
      activity,
      controlListeners,
      reminders,
      recent,
      channels,
      shown,
      quiet,
      typing,
      channelActivity,
      inboxFeed,
      replayListeners,
      liveEventListeners,
      incomingListeners,
      presence,
      profiles,
      memories,
      archives,
      catchups,
      catchupQueue,
      channelWrites,
      requests,
      repositories,
      agentLibrary,
      sharedAgents,
      workflows,
      threads,
      unread,
      statuses,
      timers,
      refreshers,
    } = this;
    const store = this;
    return transport?.subscribe?.({
      observer: (frame, generation, stale) =>
        activity.receive(frame, generation, stale),
      control(event) {
        if (store.closed) return;
        const to = event.tags.filter(([name]) => name === "p");
        const agent = to.length === 1 ? to[0]?.[1] : undefined;
        for (const { agents, listener } of [...controlListeners])
          if (agent && agents.has(agent)) listener(event);
      },
      receive(events, provenance) {
        if (store.closed) return;
        store.receiveSidebar(events);
        reminders?.receive(events);
        const candidates = new Set(
          provenance?.phase === "live" && provenance.channelId
            ? events
                .filter((event) => {
                  const destinations = event.tags.filter(
                    ([name]) => name === "h",
                  );
                  return (
                    (event.kind === 9 ||
                      event.kind === 40002 ||
                      event.kind === 40008) &&
                    event.pubkey !== transport.viewer &&
                    destinations.length === 1 &&
                    destinations[0]?.[1] === provenance.channelId &&
                    recent.peek(event.id)?.incoming !== "live" &&
                    !store.rawLocal().some((item) => item.event.id === event.id)
                  );
                })
                .map((event) => event.id)
            : [],
        );
        // Signed membership notifications are hints, not roster authority. Schedule
        // before visibility filtering, because a newly granted channel may be denied locally.
        const hints = events.filter(
          (event) =>
            [44100, 44101].includes(event.kind) &&
            event.pubkey === transport.relayAuthor &&
            event.tags.some(
              ([name, value]) => name === "p" && value === transport.viewer,
            ),
        );
        store.confirmMembershipHints(hints);
        // Before anything the batch it re-sends delivers (see `granted`).
        for (const hint of hints)
          if (hint.kind === 44100)
            for (const [name, id] of hint.tags)
              if (name === "h" && id) channels.granted(id);
        const epoch = store.accessEpoch;
        const generation = store.liveGeneration;
        // Subscribers hear of conversations that are not shown at a fixed rate.
        // Notifications and plugin listeners below still get every event.
        const quietBatch = backgroundBatch(events, transport.viewer, shown);
        const visible = quiet.during(quietBatch, () => {
          const visible = store.accept(
            events,
            true,
            undefined,
            undefined,
            provenance,
          );
          // Completion subscribers can synchronously clear, revoke or retire this
          // live delivery. Do not admit its remaining pulses into the new lifetime.
          if (
            !store.closed &&
            epoch === store.accessEpoch &&
            generation === store.liveGeneration &&
            store.liveSnapshot.status === "connected"
          )
            typing.accept(
              events.filter((event) => event.kind === 20002),
              true,
            );
          if (
            !store.closed &&
            epoch === store.accessEpoch &&
            generation === store.liveGeneration &&
            store.liveSnapshot.status === "connected"
          )
            activity.channelEvents(
              events.filter((event) => event.pubkey !== transport.viewer),
            );
          if (
            !store.closed &&
            epoch === store.accessEpoch &&
            generation === store.liveGeneration &&
            store.liveSnapshot.status === "connected"
          )
            channelActivity.accept(visible);
          if (
            !store.closed &&
            epoch === store.accessEpoch &&
            generation === store.liveGeneration
          )
            inboxFeed.reactions.receive(events, provenance?.phase);
          return visible;
        });
        const replay = provenance?.phase === "replay";
        if (
          (provenance?.phase === "live" || replay) &&
          (replayListeners.size || (!replay && liveEventListeners.size)) &&
          visible.length &&
          !store.closed &&
          epoch === store.accessEpoch &&
          generation === store.liveGeneration
        ) {
          const batch = Object.freeze({
            events: freezeArray([...visible]),
            ...(provenance?.channelId
              ? { channelId: provenance.channelId }
              : {}),
            ...(replay ? { replay: true as const } : {}),
          });
          for (const listener of replay
            ? [...replayListeners]
            : [...liveEventListeners, ...replayListeners]) {
            if (store.closed || epoch !== store.accessEpoch) break;
            try {
              listener(batch);
            } catch (error) {
              console.error("Live listener failed", error);
            }
          }
        }
        if (
          store.closed ||
          epoch !== store.accessEpoch ||
          !candidates.size ||
          !provenance?.channelId
        )
          return;
        const delivered = new Set<string>();
        const incoming: readonly IncomingMessage[] = freezeArray(
          visible.flatMap((event) => {
            if (!candidates.has(event.id) || delivered.has(event.id)) return [];
            delivered.add(event.id);
            const body =
              event.kind === 40002 ? objectBody(event.content) : undefined;
            const content =
              typeof body?.content === "string" ? body.content : event.content;
            return [
              Object.freeze({
                channelId: provenance.channelId as string,
                messageId: event.id,
                createdAt: event.created_at,
                authorId: event.pubkey,
                workflowOwnerId: workflowOwner(
                  event,
                  transport.archiveAuthority,
                ),
                // A notification shows no more of details than the chat does.
                previewContent: (messageAudience(event) === "details"
                  ? detailsBrief(content)
                  : content
                ).slice(0, 4096),
                ...(agentAudience(event)
                  ? { audience: "agents" as const }
                  : {}),
              }),
            ];
          }),
        );
        if (!incoming.length) return;
        for (const listener of incomingListeners) {
          if (store.closed || epoch !== store.accessEpoch) return;
          listener(incoming);
        }
      },
      state(snapshot) {
        if (store.closed) return;
        store.memoryConnected = snapshot.status === "connected";
        activity.state(snapshot);
        presence.connected(snapshot.status === "connected");
        profiles.connected(snapshot.status === "connected");
        if (snapshot.status !== "connected") {
          typing.clear();
          memories.clear();
        }
        // Resume once per reconnect. A first connection can reuse a startup
        // read already in flight or ready; only its failure needs restarting.
        if (
          snapshot.status === "connected" &&
          store.liveSnapshot.status !== "connected" &&
          (store.liveGeneration > 0 ||
            archives.queries.snapshot().status === "error")
        )
          archives.stale();
        if (
          snapshot.status !== "connected" &&
          store.liveSnapshot.status === "connected"
        ) {
          store.liveGeneration++;
          // Reminder catch-up waits for the recovery read after re-establishment.
          reminders?.stale();
          store.retryAttended();
          channelActivity.cancel();
          store.activityRosterKey = undefined;
          catchups.clear();
          catchupQueue.clear();
          store.dropHintConfirmations();
          channelWrites.cancelPendingRosterReads();
          requests.invalidate((filters) => !store.isArchiveRead(filters));
          repositories.clearHomes();
          agentLibrary.clear();
          sharedAgents.clear();
          workflows.interrupt();
          store.streamDropped = true;
          channels.staleHeads();
          channels.staleMetadata();
          for (const thread of threads) thread.stale();
          unread.stale();
          inboxFeed.stale();
        }
        // Access-revoked CLOSED is a refresh hint, not signed archive/membership
        // authority. Aggregate snapshots repeat failures; only react to a new one.
        const revoked = (route: LiveSnapshot["routes"][number]) =>
          route.channelId &&
          route.status === "error" &&
          route.error === "restricted: channel access revoked";
        const previous = new Set(
          store.liveSnapshot.routes.filter(revoked).map((r) => r.id),
        );
        if (
          snapshot.routes.some(
            (route) => revoked(route) && !previous.has(route.id),
          )
        )
          store.refreshRoster();
        store.liveSnapshot = snapshot;
        // Only live profiles traffic keeps unwatched authors' statuses current.
        statuses.live(
          snapshot.status === "connected" &&
            snapshot.routes.some(
              (route) => route.id === "profiles" && route.status === "live",
            ),
        );
        // A global route that failed before it established proves nothing, so
        // the finite reads stand in for its replay on this connection.
        if (snapshot.status === "connected")
          for (const route of snapshot.routes)
            if (
              (route.id === "profiles" || route.id === "membership") &&
              route.status === "error"
            ) {
              store.settleGlobal(route.id);
              store.settleCovered(route.id);
            }
        // Suspend every affected preview before any recheck: one revocation can
        // cancel another read, but must never leave its old public grant readable.
        const previews = snapshot.routes
          .filter(
            (route) =>
              revoked(route) &&
              !previous.has(route.id) &&
              route.channelId &&
              !channels.canParticipate(route.channelId) &&
              channels.queries.get?.(route.channelId)?.readOnly,
          )
          .map((route) => route.channelId as string);
        channels.suspendPreviews(previews);
        store.revalidatePreviews(previews);
        store.publishLive();
      },
      established(channelId, global, continuous) {
        if (store.closed) return;
        store.streamDropped = false;
        if (!channelId) {
          const first = store.refreshedGeneration !== store.liveGeneration;
          // A host that reports no route (an older broker) leaves both reads
          // to this connection's first establishment, in any order.
          if (global) {
            store.settleGlobal(global.route, global.continuous);
            store.settleCovered(global.route, global.continuous);
          } else {
            store.settleGlobal("membership");
            store.settleGlobal("profiles");
            store.settleCovered("membership");
            store.settleCovered("profiles");
          }
          if (first) {
            store.refreshedGeneration = store.liveGeneration;
            const timer = setTimeout(() => {
              timers.delete(timer);
              if (!store.closed) {
                agentLibrary.reconnect();
                sharedAgents.reconnect();
                store.activityRosterKey = undefined;
                store.refreshChannelActivity();
                inboxFeed.reconnect();
                workflows.reconnect();
                for (const refresh of refreshers) void refresh();
              }
            }, 0);
            timers.add(timer);
          }
          return;
        }
        for (const id of typeof channelId === "string"
          ? [channelId]
          : channelId) {
          if (!channels.canAccess(id)) continue;
          // The replay delivered every event in the channel since the dropped
          // connection last heard the relay: a view live at the drop is
          // contiguous again with no read. Any other view catches up.
          const resumed = !!continuous?.includes(id);
          for (const thread of threads)
            if (thread.channelId === id) void thread.established(resumed);
          const job = {
            generation: store.liveGeneration,
            state: "pending" as "pending" | "verified" | "deferred" | "error",
            error: undefined as string | undefined,
          };
          catchups.set(id, job);
          if (resumed && channels.resume(id)) job.state = "verified";
          else {
            channels.catchUpQueued(id);
            if (channels.retainedChannels().includes(id)) catchupQueue.add(id);
            else job.state = "deferred";
          }
        }
        store.publishLive();
        queueMicrotask(() => void store.catchUpNext());
      },
      recover() {
        if (store.closed) return;
        if (
          channels.rosterOwed() ||
          Date.now() - store.rosterReadAt >= ROSTER_BACKSTOP_INTERVAL
        )
          store.refreshRoster();
        // A failed repair retries on the next tick, as the roster does.
        if (
          unread.owed() ||
          Date.now() - store.unreadRepairedAt >= UNREAD_BACKSTOP_INTERVAL
        )
          store.repairUnread();
      },
      denied(channelId, reason) {
        if (!store.closed) channels.denyChannel(channelId, new Error(reason));
      },
    });
  }

  protected refreshChannelActivity() {
    const { transport, channelActivity, channels } = this;

    if (this.closed || !transport?.channelActivity) return;
    const preferences = this.sidebarPreferences.queries.snapshot().data;
    if (
      !this.activityDemand &&
      !Object.values(preferences?.sort ?? {}).some(sidebarSortNeedsActivity) &&
      !Object.values(preferences?.filters ?? {}).includes("active")
    ) {
      channelActivity.cancel();
      this.activityRosterKey = undefined;
      return;
    }
    const roster = channels.queries.list();
    if (roster.status !== "ready") return;
    const ids = roster.channels
      .filter((channel) => !channel.cached)
      .map((channel) => channel.id)
      .sort();
    const key = ids.join("\0");
    if (key === this.activityRosterKey) return;
    this.activityRosterKey = key;
    void channelActivity.refresh(ids).catch(() => {
      if (this.activityRosterKey === key) this.activityRosterKey = undefined;
    });
  }
}
