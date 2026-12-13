import { ReadError } from "../errors";
import type { ChannelReadOptions } from "../contracts";
import { channelIdentity } from "../channel-labels";
import { hasTag, newer, tag, type RelayEvent } from "../events";
import { LARGE_READ_DEADLINE_MS } from "../reader";
import type { RosterRemoval } from "../channel-roster-persistence";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { CreationRead } from "./types";
import {
  CREATION_READ_CHANNELS,
  CREATION_RETRY_MS,
  CREATION_RETRY_MAX_MS,
  DISCOVERY_CONFIRM_LIMIT,
  isAbort,
} from "./helpers";
import { ChannelStoreHydration } from "./hydration";

/** Channel creation reads, applying discovery events, and listed or unlisted
 * checks. */
export abstract class ChannelStoreRoster extends ChannelStoreHydration {
  /** Whether a background read may run now: none ran, or a miss backed off. */
  protected retries(id: string) {
    const { creationReads } = this;

    const read = creationReads.get(id);
    return (
      !read || (read.retryAt !== undefined && performance.now() >= read.retryAt)
    );
  }

  protected missed(read: CreationRead) {
    read.complete = true;
    read.misses++;
    read.retryAt =
      performance.now() +
      Math.min(
        CREATION_RETRY_MS * 2 ** (read.misses - 1),
        CREATION_RETRY_MAX_MS,
      ) *
        (1 + Math.random() / 2);
  }

  protected async readCreations(
    events: readonly RelayEvent[],
    settings?: ChannelReadOptions,
  ) {
    const { transport, discovery, options, creationReads, controllers } = this;

    if (!transport || !discovery || options.cachedOnly) return;
    const pending = new Map<string, CreationRead>();
    const wanted = events.flatMap((event) => {
      const id = tag(event, "d");
      const identity = channelIdentity(event);
      if (
        event.kind !== 39000 ||
        tag(event, "t") !== "stream" ||
        event.pubkey !== transport.relayAuthor ||
        !id ||
        discovery.metadataVersion(id)?.id !== event.id ||
        discovery.get(id)?.parentChannelId ||
        !identity.creator ||
        (settings?.consistency !== "strong" && !this.retries(id))
      )
        return [];
      const read: CreationRead = {
        complete: false,
        misses: creationReads.get(id)?.misses ?? 0,
      };
      creationReads.set(id, read);
      pending.set(id, read);
      return [{ id, creator: identity.creator }];
    });
    if (!wanted.length) return;
    const creators = new Map(wanted.map(({ id, creator }) => [id, creator]));
    // One filter names many channels and their creators. Discovery accepts a
    // creation only from its own channel's creator, so a cross match is ignored.
    const filters = [];
    for (
      let offset = 0;
      offset < wanted.length;
      offset += CREATION_READ_CHANNELS
    ) {
      const chunk = wanted.slice(offset, offset + CREATION_READ_CHANNELS);
      filters.push({
        kinds: [9007],
        ...(settings?.consistency ? { consistency: settings.consistency } : {}),
        authors: [...new Set(chunk.map(({ creator }) => creator))],
        "#h": chunk.map(({ id }) => id),
        limit: 2 * chunk.length,
      });
    }
    const generation = this.epoch;
    const controller = new AbortController();
    controllers.add(controller);
    const reader = transport;
    return (async () => {
      // The shared reader accepts at most four filters per request.
      for (let offset = 0; offset < filters.length; offset += 4) {
        const receipts = await reader.read(filters.slice(offset, offset + 4), {
          priority:
            settings?.consistency === "strong"
              ? (settings.priority ?? "foreground")
              : "background",
          signal: settings?.signal
            ? AbortSignal.any([settings.signal, controller.signal])
            : controller.signal,
        });
        settings?.signal?.throwIfAborted();
        if (
          this.disposed ||
          generation !== this.epoch ||
          controller.signal.aborted
        )
          throw new DOMException("Stale creation resolution", "AbortError");
        const creations = receipts.filter((event) => event.kind === 9007);
        const proved = new Set(
          creations.flatMap((event) => {
            const coordinates = event.tags.filter(([name]) => name === "h");
            const id =
              coordinates.length === 1 && coordinates[0]?.length === 2
                ? coordinates[0][1]
                : undefined;
            return id && event.pubkey === creators.get(id) ? [id] : [];
          }),
        );
        for (const filter of filters.slice(offset, offset + 4)) {
          // A filter cut at its limit may have left a channel's creation out.
          const cut =
            creations.filter((event) =>
              event.tags.some(
                ([name, id]) => name === "h" && filter["#h"].includes(id ?? ""),
              ),
            ).length >= filter.limit;
          for (const id of filter["#h"]) {
            const read = pending.get(id);
            if (
              read &&
              creationReads.get(id) === read &&
              (!cut || proved.has(id))
            ) {
              if (proved.has(id)) read.complete = true;
              else this.missed(read);
            } else if (read && creationReads.get(id) === read)
              creationReads.delete(id);
          }
        }
        this.applyDiscovery(creations);
      }
    })()
      .catch((error) => {
        // Unavailable proof leaves an ordinary channel. A later metadata refresh
        // may retry after backing off; never turn a failed proof read into loss
        // of channel access. A cancelled read proved and cost nothing.
        for (const [id, read] of pending)
          if (!read.complete && creationReads.get(id) === read) {
            if (isAbort(error)) creationReads.delete(id);
            else this.missed(read);
          }
        throw error;
      })
      .finally(() => controllers.delete(controller));
  }

  protected applyDiscovery(
    events: readonly RelayEvent[],
    {
      complete,
      started,
      cached = false,
      readProof = true,
      deferPreviewAccessRestored = false,
      observedAt = this.now(),
      scanObservations,
    }: {
      complete?: ReadonlySet<string> | undefined;
      started?: ReadonlyMap<string, RelayEvent>;
      cached?: boolean;
      readProof?: boolean;
      deferPreviewAccessRestored?: boolean;
      observedAt?: number;
      scanObservations?: Set<string>;
    } = {},
  ) {
    const {
      transport,
      discovery,
      windows,
      now,
      persistence,
      pendingMetadata,
      heads,
      tails,
      accessVersions,
      options,
      prepared,
      queries,
    } = this;

    if (this.disposed || !transport || !discovery) return;
    const unreadable = new Set<string>();
    if (
      !cached &&
      !deferPreviewAccessRestored &&
      transport.previewAccessRestored
    )
      for (const event of events) {
        if (
          event.pubkey !== transport.relayAuthor ||
          (event.kind !== 39000 && event.kind !== 39002)
        )
          continue;
        const id = tag(event, "d");
        if (id && !this.authorized(id)) unreadable.add(id);
      }
    if (!cached) this.discoveryObserved = true;
    if (complete) started ??= discovery.rosterVersions();
    const accessRevision = discovery.accessRevision;
    const overflowRevision = discovery.overflowRevision;
    if (cached) discovery.restrictToKnown();
    const starting = [...windows.keys()].filter((id) =>
      discovery.isPending(id),
    );
    let discoveryChanged = false;
    const receivedAt = now();
    const removals = new Map<string, RosterRemoval>();
    for (const event of events) {
      if (
        persistence?.roster &&
        !cached &&
        event.kind === 39002 &&
        event.pubkey === transport.relayAuthor &&
        !hasTag(event, "p", transport.viewer)
      ) {
        const id = tag(event, "d");
        const previous = id ? discovery.rosterVersion(id) : undefined;
        if (
          id &&
          previous?.id !== event.id &&
          newer(previous, event) === event
        ) {
          const { id: eventId, created_at } = event;
          removals.set(id, {
            observedAt,
            version: { id: eventId, created_at },
          });
        }
      }
      discoveryChanged =
        discovery.accept(
          event,
          cached,
          observedAt,
          receivedAt,
          scanObservations,
        ) || discoveryChanged;
      if (event.kind === 39000) {
        const id = tag(event, "d");
        if (id && discovery.metadataVersion(id)?.id === event.id) {
          if (cached) pendingMetadata.add(id);
          else pendingMetadata.delete(id);
        }
      }
    }
    if (discovery.overflowRevision !== overflowRevision) {
      this.coverage = "partial";
      complete = undefined;
    }
    // Only a complete viewer-scoped roster read proves absence; capped reads and live traffic never revoke by omission.
    if (complete && started) {
      discovery.retain(complete, started);
      this.coverage = undefined;
    }
    const confirmed = this.list.channels.filter(
      (channel) =>
        channel.cached &&
        !discovery.get(channel.id)?.cached &&
        discovery.canAccess(channel.id),
    );
    const readable = discovery.readable();
    const channels = freezeArray(discovery.channels(readable));
    // A system channel never lists but stays readable: its saved history is
    // kept and restored like any other channel's.
    const nextAllowed = new Set(readable.map((channel) => channel.id));
    const known = new Set([
      ...(this.allowed ?? []),
      ...windows.keys(),
      ...heads.keys(),
      ...tails.keys(),
    ]);
    const lost = [...known].filter((id) => !this.authorized(id));
    const revoked = lost.length > 0;
    for (const id of lost) {
      accessVersions.set(id, (accessVersions.get(id) ?? 0) + 1);
      void persistence?.remove(id).catch(() => {});
    }
    if (revoked) void options.channelMedia?.forget(lost).catch(() => {});
    this.allowed = nextAllowed;
    let appliedEpoch = this.epoch;
    const commit = () => {
      for (const state of [...windows.values()])
        if (!this.authorized(state.channelId)) this.evict(state);
      for (const id of heads.keys()) if (!this.authorized(id)) heads.delete(id);
      for (const id of tails.keys()) if (!this.authorized(id)) tails.delete(id);
      if (complete) {
        void persistence?.retain([...nextAllowed]).catch(() => {});
        void options.channelMedia?.retain([...nextAllowed]).catch(() => {});
      }
      appliedEpoch = this.epoch;
      const asOf = now();
      const rosterAsOf = complete ? asOf : this.list.rosterAsOf;
      this.setList(
        {
          status: "ready",
          channels,
          ...(this.coverage ? { coverage: this.coverage } : {}),
          asOf,
          ...(rosterAsOf !== undefined ? { rosterAsOf } : {}),
        },
        // Subscribers take a new `asOf` as a discovery revision. A lookup that
        // changed nothing, as searches and catch-up repeat for open channels
        // the viewer has not joined, publishes nothing.
        discoveryChanged || !!complete || cached || revoked,
      );
    };
    // Commit the final channel list before any projection subscriber runs.
    // A session-only generic view can retain channels unknown to this store.
    if (discovery.accessRevision !== accessRevision)
      transport.revokeAccess(commit);
    else commit();
    // Discovery authorizes disk reuse, not speculative reads of the roster.
    // Network heads belong to explicit demand/intent and retained live catch-up.
    // Only a whole roster, saved or complete, can authorize the saved heads: a
    // lookup for one channel would skip the rest, and the roster completing
    // after the restore began would then discard every saved head.
    if (prepared && !this.hydration && (cached || complete)) {
      const reveal = this.revealHydration;
      this.hydration = this.hydrate().finally(() => reveal?.());
    }
    // A started chat the relay just confirmed now reads its history and live tail.
    for (const id of starting) {
      const state = windows.get(id);
      if (!state || discovery.isPending(id) || !this.authorized(id)) continue;
      this.setWindow(state, { status: "idle" });
      if (this.current === id) queries.ensure(id);
    }
    if (!cached) {
      // Catch-up delivers many batches: coalesce them into one snapshot write,
      // except revocation, which must not leave denied content on disk.
      if (persistence?.roster) {
        if (complete) {
          this.completeRosterRevision++;
          this.pendingCompleteRoster = { ids: complete, startedAt: observedAt };
        }
        for (const [id, removal] of removals)
          this.queueRosterRemoval(id, removal);
        if (revoked) {
          for (const id of lost)
            if (!removals.has(id) && (!complete || complete.has(id)))
              this.queueRosterRemoval(id, { observedAt });
          this.saveDiscovery();
        } else
          this.discoverySave ??= setTimeout(this.saveDiscovery.bind(this), 500);
      }
      for (const channel of confirmed) {
        // Disk rows were display-only during hydration. Fresh membership now
        // makes that verified evidence usable for explicit read intent too.
        const saved = heads.peek(channel.id);
        if (saved) transport.restored?.(saved.events);
        if (windows.has(channel.id)) queries.ensure(channel.id);
      }
    }
    if (!cached && !this.disposed && readProof)
      void this.readCreations(events).catch(() => {});
    if (!this.disposed && appliedEpoch === this.epoch) {
      for (const id of unreadable) {
        if (!this.authorized(id)) continue;
        transport.previewAccessRestored?.();
        break;
      }
    }
    return !this.disposed && appliedEpoch === this.epoch;
  }

  /** The viewer's signed rosters among `batch`, at most DISCOVERY_CONFIRM_LIMIT
   * ids, by one exact viewer-scoped read. */
  protected async readListed(
    batch: readonly string[],
    strong: boolean,
    signal: AbortSignal,
  ) {
    const { transport } = this;

    if (!transport) throw new Error("Relay is unavailable");
    const events = await transport.read(
      [
        {
          kinds: [39002],
          ...(strong ? { consistency: "strong" as const } : {}),
          authors: [transport.relayAuthor],
          "#d": batch,
          "#p": [transport.viewer],
          limit: batch.length + 1,
        },
      ],
      // Up to DISCOVERY_CONFIRM_LIMIT full rosters: a large read too.
      { signal, fresh: true, deadlineMs: LARGE_READ_DEADLINE_MS },
    );
    if (
      events.length > batch.length ||
      events.some(
        (event) =>
          event.kind !== 39002 ||
          event.pubkey !== transport.relayAuthor ||
          !hasTag(event, "p", transport.viewer) ||
          !batch.includes(tag(event, "d") ?? ""),
      )
    )
      throw new ReadError(
        "invalid-response",
        "Channel discovery confirmation exceeded its read budget",
      );
    return events;
  }

  /** Of `ids`, those the writer's signed rosters do not list the viewer in.
   * Reads only: it confirms an omission before irreversible cleanup. */
  protected async unlisted(ids: readonly string[], signal: AbortSignal) {
    const { options } = this;

    if (this.disposed || options.cachedOnly)
      throw new Error("Relay is unavailable");
    const listed = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += DISCOVERY_CONFIRM_LIMIT)
      for (const event of await this.readListed(
        ids.slice(offset, offset + DISCOVERY_CONFIRM_LIMIT),
        true,
        signal,
      ))
        listed.add(tag(event, "d") ?? "");
    return ids.filter((id) => !listed.has(id));
  }
}
