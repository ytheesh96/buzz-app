import type { ReadOptions, RelayReader } from "../reader";
import { OBSERVER_KIND } from "../../agents/observer";
import { createProfileSearch } from "../profile-search";
import { PRODUCT_FEEDBACK_KIND } from "../product-feedback";
import type { LiveProvenance } from "../live";
import type { RelayEvent } from "../events";
import { readErrorKind } from "../errors";
import { RelaySessionReads } from "./reads";

/** Profile and directory reads, accepting verified events, and confirmations. */
export abstract class RelaySessionAccept extends RelaySessionReads {
  /** Builds `verified`; the constructor calls it in its original place. */
  protected createVerified(): RelayReader {
    const { nameSearch } = this;
    const store = this;
    return {
      read: this.readVerified.bind(this),
      ...(nameSearch
        ? {
            async searchProfiles(query, limit, page, settings) {
              const epoch = store.accessEpoch;
              const cleared = store.cacheClearEpoch;
              const events = await nameSearch(query, limit, page, settings);
              settings?.signal?.throwIfAborted();
              if (
                store.closed ||
                epoch !== store.accessEpoch ||
                cleared !== store.cacheClearEpoch
              )
                throw new DOMException("Stale profile search", "AbortError");
              return events;
            },
          }
        : {}),
    };
  }

  /** Builds `searchProfiles`; the constructor calls it in its original place. */
  protected createSearchProfiles() {
    const { verified } = this;
    return createProfileSearch(verified, Date.now, () =>
      this.profiles.queries.verifiedAuthority?.(),
    );
  }

  /** Directory reads bypass shared profile admission. Retry one access
   * invalidation here, where caller/cache/connection lifetimes are known. */
  protected directoryRead<T>(
    settings: ReadOptions | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const generation = this.liveGeneration;
    return this.finiteRead(undefined, settings, (signal) => {
      if (this.liveGeneration !== generation)
        throw new DOMException("Stale directory read", "AbortError");
      return this.directoryReadOnce({ ...settings, signal }, run);
    });
  }

  protected async directoryReadOnce<T>(
    settings: ReadOptions | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const cleared = this.cacheClearEpoch;
    const generation = this.liveGeneration;
    for (let attempt = 0; ; attempt++) {
      const epoch = this.accessEpoch;
      try {
        const result = await run();
        settings?.signal?.throwIfAborted();
        if (
          this.closed ||
          epoch !== this.accessEpoch ||
          cleared !== this.cacheClearEpoch ||
          generation !== this.liveGeneration
        )
          throw new DOMException("Stale directory read", "AbortError");
        return result;
      } catch (error) {
        if (
          attempt > 0 ||
          readErrorKind(error) !== "cancelled" ||
          this.closed ||
          settings?.signal?.aborted ||
          epoch === this.accessEpoch ||
          cleared !== this.cacheClearEpoch ||
          generation !== this.liveGeneration
        )
          throw error;
      }
    }
  }

  protected accept(
    events: readonly RelayEvent[],
    channelTraffic = true,
    beforeInbox?: (
      events: readonly RelayEvent[],
      raw: readonly RelayEvent[],
    ) => void,
    signal?: AbortSignal,
    provenance?: LiveProvenance,
  ): readonly RelayEvent[] {
    const { typing, profiling, ownerMentionStore, recent, observations } = this;

    if (this.closed) return [];
    const incomingPhase = provenance?.channelId ? provenance.phase : undefined;
    // Authority precedes every projection, even in a batch containing both a
    // membership removal and message content. Store reads apply discovery at
    // their own completeness boundary instead.
    if (
      channelTraffic &&
      events.some((event) => [39000, 39002].includes(event.kind))
    )
      this.channels.acceptDiscovery(events);
    // Ephemeral typing and observer telemetry never enter retained content views.
    const visible = events
      .filter(
        (event) =>
          event.kind !== OBSERVER_KIND &&
          event.kind !== 20002 &&
          event.kind !== PRODUCT_FEEDBACK_KIND,
      )
      .filter(this.visibility(events, true));
    const epoch = this.accessEpoch;
    beforeInbox?.(visible, events);
    if (
      beforeInbox &&
      (this.closed ||
        epoch !== this.accessEpoch ||
        signal?.aborted ||
        this.cacheClearing)
    )
      throw new DOMException("Stale Inbox read", "AbortError");
    typing.accept(visible);
    if (this.closed || epoch !== this.accessEpoch) return [];
    const typingOnly =
      events.length > 0 && events.every((event) => event.kind === 20002);
    profiling.measure(
      "events.reconcile",
      events[0]?.id ?? "empty",
      () => {
        for (const event of visible) {
          ownerMentionStore?.confirm(
            event,
            this.canConfirmOwnerMentions.bind(this),
          );
          const previous = recent.peek(event.id);
          // Replay can precede a fresh live copy. Keep alert receipt separate from content receipt.
          const incoming = [9, 40002, 40008].includes(event.kind)
            ? incomingPhase === "live" || previous?.incoming === "live"
              ? "live"
              : previous?.incoming === "replay" ||
                  (incomingPhase === "replay" &&
                    !previous &&
                    !this.unread.event(event.id))
                ? "replay"
                : undefined
            : undefined;
          recent.set(event.id, {
            event,
            revision: ++this.revision,
            ...(incoming ? { incoming } : {}),
          });
        }
        if (!typingOnly) {
          this.activity.messagesChanged(visible);
          if (this.closed || epoch !== this.accessEpoch) return;
          this.reads.accept(visible);
          this.threadFollows.accept(visible);
          this.unread.accept(visible);
          // The outbox matches exact local IDs. An own workflow-deletion echo
          // can acknowledge delivery without entering retained views or watches.
          this.writes?.observe([
            ...visible,
            ...events.filter(this.ownWorkflowDeletion.bind(this)),
          ]);
          if (epoch !== this.accessEpoch) return;
          // A profile read's signal lets the directory publish its pages once.
          this.profiles.accept(visible, signal);
          if (epoch !== this.accessEpoch) return;
          this.emoji.accept(visible);
          if (epoch !== this.accessEpoch) return;
        }
        // Expiry and retained evidence can change independently of this batch.
        this.statuses.accept(visible);
        if (epoch !== this.accessEpoch) return;
        if (channelTraffic)
          this.channels.accept(visible, provenance?.phase === "live");
        this.batchLocal = undefined;
        try {
          for (const listener of observations) {
            if (this.closed || epoch !== this.accessEpoch) return;
            listener(visible);
          }
        } finally {
          this.batchLocal = undefined;
        }
      },
      visible.length,
    );
    return visible;
  }

  /** The relay's ACK or read-back verifies an own send before any live echo. */
  protected acceptOwnActivity(event: RelayEvent) {
    const channelId = event.tags.find(([name]) => name === "h")?.[1];
    if (!this.cacheClearing && channelId && this.canReadRemote(channelId))
      this.channelActivity.accept([event]);
  }

  protected confirm(event: RelayEvent, attempt = 0) {
    const { pendingConfirmation, timers } = this;

    if (this.closed || (attempt === 0 && pendingConfirmation.has(event.id)))
      return;
    pendingConfirmation.add(event.id);
    void this.verified
      .read([{ ids: [event.id], limit: 1 }], {
        priority: attempt === 0 ? "foreground" : "background",
      })
      .catch(() => [])
      .then((events) => {
        if (this.closed) return;
        if (events.some(({ id }) => id === event.id))
          this.acceptOwnActivity(event);
        const operation = this.writes?.outbox
          .snapshot()
          .find((item) => item.event.id === event.id);
        if (!operation || operation.delivery === "seen" || attempt >= 4) {
          pendingConfirmation.delete(event.id);
          return;
        }
        const timer = setTimeout(() => {
          timers.delete(timer);
          this.confirm(event, attempt + 1);
        }, [500, 1500, 4000, 10000][attempt]);
        timers.add(timer);
      });
  }
}
