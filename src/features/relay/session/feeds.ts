import { createReadState } from "../read-state";
import { createUnread } from "../unread";
import { createInboxFeed } from "../inbox-feed";
import type { ChannelReadOptions } from "../contracts";
import { ReadError } from "../errors";
import { createThreadFollowSync } from "../follow-manager";
import { browserThreadFollows } from "../thread-follows";
import { publishStable } from "../../../shared/freeze-array.ts";
import { RelaySessionServices } from "./services";

/** Channel queries, read state, thread follows, unread and the inbox feed. */
export abstract class RelaySessionFeeds extends RelaySessionServices {
  /** Builds `channelQueries`; the constructor calls it in its original place. */
  protected createChannelQueries() {
    const { channels, channelActivity, projectedChannels, transport } = this;
    const store = this;
    return Object.freeze({
      ...channels.queries,
      // Viewer surfaces promote their lookups by default. Explicit agent lookups
      // extend discovery without turning watch-only channels into mention targets.
      ...(channels.queries.resolve && {
        resolve: async (
          ids: readonly string[],
          options?: ChannelReadOptions,
        ) => {
          const viewerLookup = options?.viewerLookup !== false;
          if (!viewerLookup) {
            if (channels.queries.list().status !== "ready")
              throw new ReadError(
                "unavailable",
                "Channels are not discovered yet.",
              );
            for (const id of ids) this.learnedByAgents(id);
          }
          await channels.queries.resolve?.(ids, { ...options, viewerLookup });
        },
      }),
      list() {
        const snapshot = channels.queries.list();
        const activityRevision = channelActivity.revision();
        if (
          snapshot === store.sourceChannelList &&
          activityRevision === store.channelActivityRevision
        )
          return store.activityChannelList;
        store.sourceChannelList = snapshot;
        store.channelActivityRevision = activityRevision;
        const projected = snapshot.channels.map((channel) => {
          const lastActivityAt = channelActivity.last(channel.id);
          if (!channelActivity.known(channel.id)) return channel;
          const previous = projectedChannels.get(channel);
          if (previous && previous.lastActivityAt === lastActivityAt)
            return previous;
          const next = Object.freeze({
            ...channel,
            lastActivityAt,
            activityKnown: true as const,
          });
          projectedChannels.set(channel, next);
          return next;
        });
        store.activityChannelList = Object.freeze({
          ...snapshot,
          activityStatus: channelActivity.status(),
          ...(channelActivity.transient() && {
            activityTransient: true as const,
          }),
          channels: projected.every(
            (channel, index) => channel === snapshot.channels[index],
          )
            ? snapshot.channels
            : publishStable(projected),
        });
        return store.activityChannelList;
      },
      ...(transport?.channelActivity && {
        demandActivity() {
          store.activityDemand++;
          store.refreshChannelActivity();
          let released = false;
          return () => {
            if (released) return;
            released = true;
            store.activityDemand--;
            store.refreshChannelActivity();
          };
        },
      }),
      subscribeList(listener: () => void) {
        const offChannels = channels.queries.subscribeList(listener);
        const offActivity = channelActivity.subscribe(listener);
        return () => {
          offChannels();
          offActivity();
        };
      },
    });
  }

  /** Builds `reads`; the constructor calls it in its original place. */
  protected createReads() {
    const { transport, requests, readStorage, readLock, options, readScope } =
      this;
    return createReadState({
      viewer: transport?.viewer ?? "",
      reader: requests.reader,
      host: transport?.readState,
      storage: readStorage,
      lock: readLock,
      floor: options.readStateFloor,
      notify: this.notify.bind(this),
      broadcastName: transport?.readState
        ? `buzz-read-state:${readScope}`
        : undefined,
    });
  }

  /** Builds `threadFollows`; the constructor calls it in its original place. */
  protected createThreadFollows() {
    const {
      transport,
      requests,
      readStorage,
      readLock,
      options,
      readScope,
      reads,
    } = this;
    return createThreadFollowSync({
      viewer: transport?.viewer ?? "",
      reader: requests.reader,
      host: transport?.readState,
      storage: readStorage,
      lock: readLock,
      legacy: options.threadFollows ?? browserThreadFollows(readScope),
      notify: this.notify.bind(this),
      capacity: reads,
      broadcastName: transport?.readState
        ? `buzz-read-state:${readScope}`
        : undefined,
    });
  }

  /** Builds `unread`; the constructor calls it in its original place. */
  protected createUnread() {
    const { profiles, reads, channels, requests, transport, threadFollows } =
      this;
    return createUnread({
      profiles: profiles.queries,
      reads,
      channels: channels.queries,
      // Repair owns evidence only, not timeline/history ingestion. The shared
      // scheduler and verified transport stay shared; unread fences access epochs.
      reader: requests.reader,
      viewer: transport?.viewer ?? "",
      relayAuthor: transport?.relayAuthor ?? "",
      workflowAuthority: transport?.archiveAuthority,
      ...(transport?.archiveAuthority
        ? { signingAuthority: transport.archiveAuthority }
        : {}),
      notify: this.notify.bind(this),
      follows: threadFollows,
    });
  }

  /** Builds `inboxFeed`; the constructor calls it in its original place. */
  protected createInboxFeed() {
    const { transport, unread, channels } = this;
    return createInboxFeed({
      reactionReader: {
        read: (filters, settings) =>
          this.finiteRead(filters, settings, (signal) =>
            this.relayRead(filters, { ...settings, signal }),
          ),
      },
      relayAuthor: transport?.relayAuthor,
      signingAuthority: transport?.archiveAuthority,
      // A withheld auxiliary event is not proof of an exhausted history page.
      // Fail closed at raw/admitted admission; do not relax reference visibility.
      reader: {
        read: (filters, settings) =>
          this.finiteRead(filters, settings, (signal) =>
            this.readVerified(
              filters,
              { ...settings, signal },
              true,
              (visible, raw) => {
                const admitted = new Set(visible.map((event) => event.id));
                if (
                  raw.some(
                    (event) =>
                      [40003, 5, 9005].includes(event.kind) &&
                      !admitted.has(event.id),
                  )
                )
                  throw new Error(
                    "Inbox message updates could not be verified for current access. Retry inbox.",
                  );
              },
            ),
          ),
      },
      retainedEvent: unread.event,
      retainedEditIds: unread.retainedEditIds,
      addressedRead: (filter, signal, prepare) =>
        this.finiteRead([filter], { signal }, (signal) =>
          this.readVerified([filter], { signal }, true, prepare),
        ),
      channels: channels.queries,
      viewer: transport?.viewer ?? "",
      notify: this.notify.bind(this),
    });
  }
}
