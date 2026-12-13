import { channelRowKind } from "../membership";
import { ReadError, readErrorKind } from "../errors";
import type { RelayEvent } from "../events";
import { RESUME_READ_AGE } from "../live";
import type { Head, OmittedPreview } from "./types";
import {
  DISCOVERY_LIMIT,
  describe,
  isAbort,
  CATCH_UP_PAGES,
  rowIds,
} from "./helpers";
import { ChannelStoreTraffic } from "./traffic";

/** The store object `createChannelStore` returns. */
export abstract class ChannelStoreApi extends ChannelStoreTraffic {
  /** The store object, built once by `createChannelStore`. */
  api() {
    const {
      queries,
      discovery,
      windowListeners,
      transport,
      pendingMetadata,
      options,
      controllers,
      now,
      heads,
      windows,
    } = this;
    const store = this;
    return {
      queries,
      roster: () => this.rosterRefresh,
      /** A full roster read is still due: the last one did not verify, a
       * retired exact confirmation left a strong read owed, or a metadata
       * confirmation failed. */
      rosterOwed: () =>
        this.rosterRefresh.state !== "verified" ||
        this.strongListAgain ||
        this.metadataOwed,
      /** Preserve a retired exact confirmation's routing without scheduling work.
       * The next refresh/Retry owns dispatch and the existing cooldown. */
      requireStrongListRead() {
        if (!store.disposed) store.strongListAgain = true;
      },
      retryList() {
        if (
          store.rosterRefresh.state === "error" ||
          store.rosterRefresh.state === "deferred" ||
          store.metadataOwed
        )
          void store.discover(true);
      },
      restore: this.restore.bind(this),
      canAccess: this.authorized.bind(this),
      canParticipate: (id: string) => discovery?.canParticipate(id) ?? false,
      canWrite: (id: string) => discovery?.canWrite(id) ?? false,
      /** A reader has this conversation's timeline mounted. */
      watched: (id: string) => !!windowListeners.get(id)?.size,
      unlisted: this.unlisted.bind(this),
      purgeAccess: this.purgeAccess.bind(this),
      denyChannel: this.denyChannel.bind(this),
      suspendPreviews(ids: readonly string[]) {
        let changed = false;
        for (const id of ids)
          changed = (discovery?.suspend(id) ?? false) || changed;
        if (changed)
          transport?.revokeAccess(() => store.setList(store.list, true), ids);
      },
      suspendedPreviews: () => discovery?.suspendedChannels() ?? [],
      acceptDiscovery: this.applyDiscovery.bind(this),
      accept: this.accept.bind(this),
      clearCache: this.clearCache.bind(this),
      dispose: this.dispose.bind(this),
      /** A dropped stream also ends the relay's confirmation of the metadata
       * of every channel the viewer can read, joined or a public preview: the
       * channel may turn private meanwhile, and the replay after a reconnect
       * can arrive before a read asks again. Until a fresh read, the metadata
       * counts as only saved (`metadataCached`), and the next discovery or
       * `confirmMetadata` reads it again. */
      staleMetadata() {
        if (store.disposed || !transport || !discovery) return;
        let changed = false;
        for (const id of discovery.metadataIds())
          if (store.authorized(id) && !pendingMetadata.has(id)) {
            pendingMetadata.add(id);
            changed = true;
          }
        if (changed) store.setList(store.list, true);
      },
      /** Reads again the metadata still unconfirmed, as after a continuous
       * resume that skips the roster read and so the discovery that would. In
       * discovery's bounded batches, beside a discovery already reading it.
       * One that does not finish, failed or cancelled, owes a discovery
       * (`rosterOwed`), which recovery and Retry dispatch within the relay's
       * cooldown. */
      async confirmMetadata() {
        if (
          store.disposed ||
          !transport ||
          !discovery ||
          options.cachedOnly ||
          store.confirmingMetadata ||
          store.listBusy
        )
          return;
        const ids = [...pendingMetadata].filter(store.authorized.bind(store));
        if (!ids.length) return;
        const generation = store.epoch;
        const controller = new AbortController();
        controllers.add(controller);
        store.confirmingMetadata = true;
        let finished = false;
        const omittedPreviews = new Map<string, OmittedPreview>();
        try {
          for (let offset = 0; offset < ids.length; offset += DISCOVERY_LIMIT) {
            const batch = ids.slice(offset, offset + DISCOVERY_LIMIT);
            const versions = new Map(
              batch.map((id) => [id, discovery.metadataVersion(id)]),
            );
            const observedAt = now();
            const metadata = await transport.read(
              [
                {
                  kinds: [39000],
                  authors: [transport.relayAuthor],
                  "#d": batch,
                  limit: DISCOVERY_LIMIT,
                },
              ],
              {
                signal: controller.signal,
                priority: "background",
                fresh: true,
              },
            );
            if (store.disposed || generation !== store.epoch) return;
            store.applyDiscovery(metadata);
            for (const id of batch)
              if (
                !discovery.authorized(id) &&
                store.omittedPreview(id, metadata, versions)
              )
                omittedPreviews.set(id, {
                  version: versions.get(id),
                  observedAt,
                });
          }
          finished = true;
          store.denyOmitted(omittedPreviews);
        } catch (error) {
          if (
            !store.disposed &&
            generation === store.epoch &&
            error instanceof ReadError &&
            error.retryAfterMs !== undefined
          )
            store.listRetryAt = performance.now() + error.retryAfterMs;
        } finally {
          controllers.delete(controller);
          store.confirmingMetadata = false;
          // A revocation elsewhere cancels this read too, but not the need.
          if (
            !finished &&
            !store.disposed &&
            [...pendingMetadata].some(store.authorized.bind(store))
          )
            store.metadataOwed = true;
        }
      },
      /** A disconnected stream invalidates a head's freshness lease, not its content.
       * Inactive cached heads will revalidate when demanded, without an all-roster read.
       * The session drops its queued catch-ups with the stream, so an empty window
       * that only a queued catch-up marked loading becomes idle: the next ensure()
       * reads it again. Running reads settle their own windows when cancelled.
       * The rows held now are what the catch-up must reach; a second drop before
       * one completes keeps that snapshot, and a window reading its head before
       * the stream is back takes one from that read. */
      staleHeads() {
        store.streamDrops++;
        store.dropped = true;
        for (const [id, head] of heads.entries())
          heads.set(id, { ...head, cached: true });
        for (const state of windows.values()) {
          if (state.grantKept) {
            state.kept ??= state.grantKept;
            state.keptLive = false;
            state.grantKept = undefined;
          } else if (!state.kept) {
            state.kept = rowIds(state);
            state.keptLive =
              state.snapshot.freshness === "verified" &&
              now() - (state.readAt ?? -Infinity) <= RESUME_READ_AGE;
          }
          store.setWindow(state, {
            freshness: "cached",
            ...(state.snapshot.status === "loading" &&
            !state.snapshot.rows.length &&
            !state.controller
              ? { status: "idle" }
              : {}),
          });
        }
      },
      /** Revalidate only a retained reader after establishing the stream. An unopened
       * channel needs no eager HTTP head; its normal ensure() owns that finite handoff.
       * Live replay covers minutes, not a long disconnect, so the head may stop short
       * of the rows the reader kept across the drop: page back from it until one is
       * reached, merging each page as it lands. Past the page bound, or when a page
       * fails or is cancelled, the kept rows go and the window continues from the
       * pages read rather than showing a gap as history. */
      async catchUp(channelId: string) {
        const cached = heads.peek(channelId);
        if (cached) heads.set(channelId, { ...cached, cached: true });
        const retained = windows.get(channelId);
        if (!retained) return false;
        // A detached segment is not what the head reaches: return to the head,
        // keeping the segment until the head lands.
        if (retained.ceiling !== undefined) {
          await store.reattach(retained);
          return retained.ceiling === undefined;
        }
        const epochAtStart = store.epoch;
        const generation = retained.generation;
        const valid = () =>
          store.epoch === epochAtStart && store.live(retained, generation);
        if (!retained.snapshot.rows.length)
          store.setWindow(retained, { status: "loading", error: undefined });
        // A grant's rows stay owed until a fill started after it takes them: a
        // fill already running may have read its head before the grant.
        if (retained.grantKept) {
          retained.kept ??= retained.grantKept;
          retained.grantKept = undefined;
        }
        const kept = retained.kept ?? rowIds(retained);
        const dropsAtStart = store.streamDrops;
        const startedAt = now();
        /** What the reader keeps once this fill has settled continuity: nothing,
         * or every row when the stream dropped meanwhile (staleHeads() ran before
         * the page was observed, with this fill still open). */
        const keptAfter = () =>
          store.streamDrops === dropsAtStart ? undefined : rowIds(retained);
        type Page = Pick<Head, "events" | "cursor" | "hasMore">;
        let page: Page | undefined;
        let contiguous = true;
        /** The kept rows sit below a hole the pages read never closed. They go,
         * by exclusion so rows the stream delivered meanwhile stay, and the
         * window continues from the last page. */
        const settle = (last: Page) => {
          // An older read in flight continues from the cursor this replaces;
          // its rows would merge below the hole and move the floor past it.
          if (retained.snapshot.loadingOlder) retained.controller?.abort();
          retained.events = retained.events.filter(
            (event) => !kept.has(event.id),
          );
          for (const id of kept) retained.traffic.delete(id);
          retained.kept = keptAfter();
          retained.floor = undefined;
          retained.atHead = true;
          store.moveCursor(retained, last.cursor);
          store.setWindow(retained, {
            hasMore: last.hasMore,
            historyLimited: false,
            loadingOlder: false,
          });
        };
        const controller = new AbortController();
        controllers.add(controller);
        try {
          const priority =
            store.current === channelId ? "foreground" : "background";
          const head = await store.requestHead(channelId, priority);
          if (!valid())
            throw new DOMException("Stale live catch-up", "AbortError");
          // Live replay covers minutes; notices from a longer drop come with the
          // head, or by their own read when it had none.
          if (head.noticesRead) {
            store.takeNotices(retained, head.notices ?? [], null);
            retained.noticeHead = false;
          } else void store.fillNotices(retained, true);
          retained.restored = false;
          retained.readAt = head.readAt;
          store.accept(head.events);
          page = head;
          const reached = (last: Page) =>
            !last.hasMore ||
            last.events.some(
              (event) => channelRowKind(event.kind) && kept.has(event.id),
            );
          contiguous = !kept.size || reached(page);
          for (let pages = 0; !contiguous && page.cursor; pages++) {
            if (pages >= CATCH_UP_PAGES) {
              settle(page);
              break;
            }
            page = (
              await store.readPage(channelId, page.cursor, {
                signal: controller.signal,
                priority,
              })
            ).page;
            if (!valid())
              throw new DOMException("Stale live catch-up", "AbortError");
            store.accept(page.events);
            contiguous = reached(page);
          }
          // A late event (a scheduled send released within its window) keeps an
          // older created_at, so it can sit below the kept row reached, where no
          // older page goes. Read on through the overlap below the newest kept
          // row, within the kept rows; the window's cursor stays where it was.
          // Continuity is already settled, so its own page bound only stops it.
          const keptAt = retained.events
            .filter((event) => kept.has(event.id))
            .map((event) => event.created_at);
          const lag = transport?.liveLag;
          if (contiguous && keptAt.length && lag !== undefined) {
            const floor = Math.max(
              Math.max(...keptAt) - lag,
              Math.min(...keptAt),
            );
            let gap: Page = page;
            let oldest = Math.min(
              ...gap.events.map((event) => event.created_at),
            );
            for (
              let pages = 0;
              gap.hasMore &&
              gap.cursor &&
              oldest > floor &&
              pages < CATCH_UP_PAGES;
              pages++
            ) {
              gap = (
                await store.readPage(channelId, gap.cursor, {
                  signal: controller.signal,
                  priority,
                })
              ).page;
              if (!valid())
                throw new DOMException("Stale live catch-up", "AbortError");
              store.accept(gap.events);
              oldest = Math.min(
                oldest,
                ...gap.events.map((event) => event.created_at),
              );
            }
          }
          if (!valid())
            throw new DOMException("Stale live catch-up", "AbortError");
          if (retained.atHead) store.moveCursor(retained, page.cursor);
          retained.kept = keptAfter();
          // The descent below the newest notices waits for the floor set here.
          void store.fillNotices(retained, false);
          void store.fillAux(retained);
          // A drop mid-fill has marked the window cached; the stream is retrying.
          store.setWindow(retained, {
            ...(retained.atHead ? { hasMore: page.hasMore } : {}),
            status: "ready",
            freshness:
              store.streamDrops === dropsAtStart ? "verified" : "cached",
            error: undefined,
          });
          // Notices that landed before the head show with it (see `adoptHead`).
          store.keepNotices(retained);
          store.nameNotices(retained);
          return true;
        } catch (error) {
          if (!valid())
            throw new DOMException("Stale live catch-up", "AbortError");
          // A denied head has purged in requestHead; a page denied after it must too.
          if (readErrorKind(error) === "denied") {
            store.denyChannel(channelId, error, startedAt);
            throw error;
          }
          // An interrupted fill would show its open hole as history until the
          // next catch-up closes it. Settle on the pages that landed; a cancelled
          // read's stream drop has already marked the window cached.
          const interrupted = contiguous ? undefined : page;
          if (interrupted) settle(interrupted);
          if (!isAbort(error))
            store.setWindow(retained, {
              status: retained.snapshot.rows.length ? "ready" : "error",
              freshness: "cached",
              error: describe(error),
            });
          throw error;
        } finally {
          controllers.delete(controller);
        }
      },
      /** Also settles queued obligations refused before catchUp could dispatch. */
      catchUpFailed(channelId: string, error: unknown) {
        const state = windows.get(channelId);
        if (
          store.disposed ||
          !state ||
          !store.authorized(channelId) ||
          isAbort(error)
        )
          return;
        store.setWindow(state, {
          status: state.snapshot.rows.length ? "ready" : "error",
          freshness: "cached",
          error: describe(error),
        });
      },
      /** The stream re-established a channel whose replay was continuous: it
       * delivered every event in the channel since the connection that dropped
       * last heard the relay. A window whose rows reached the live stream when it
       * dropped is then contiguous to live again, so it is verified with no
       * read. Any other window returns false and catches up. */
      resume(channelId: string): boolean {
        const state = windows.get(channelId);
        if (
          store.disposed ||
          !state?.keptLive ||
          state.grantKept ||
          !store.authorized(channelId)
        )
          return false;
        store.dropped = false;
        const head = heads.peek(channelId);
        if (head) heads.set(channelId, { ...head, cached: true });
        state.kept = undefined;
        state.keptLive = undefined;
        store.setWindow(state, { freshness: "verified", error: undefined });
        // The replay holds only the outage's notices: finish a notice read that
        // failed or was cut before the drop. It reads nothing when none is owed.
        // So for an aux read.
        void store.fillNotices(state, false);
        void store.fillAux(state);
        return true;
      },
      /** A grant for the channel reached the session. The relay may have left
       * the channel out of the stream until now, so a continuous replay before it
       * proves nothing: the next catch-up reaches the rows held now. The grant
       * reaches the session before the batch it re-sends can deliver anything,
       * and before that batch's report. */
      granted(channelId: string) {
        const state = windows.get(channelId);
        if (store.disposed || !state) return;
        state.grantKept ??= rowIds(state);
      },
      retainedChannels: () => [...windows.keys()],
      retainedEvent(id: string) {
        for (const state of windows.values()) {
          if (!store.authorized(state.channelId)) continue;
          const event = state.events.find((candidate) => candidate.id === id);
          if (event) return event;
        }
      },
      retainedEvents(): RelayEvent[] {
        return [...windows.values()].flatMap((state) =>
          store.authorized(state.channelId) ? [...state.events] : [],
        );
      },
      demandedChannels: () => [
        ...new Set([
          ...(this.current && windows.has(this.current) ? [this.current] : []),
          ...[...windows.keys()].reverse(),
        ]),
      ],
      /** A catch-up head read is queued: the rows wait to be revalidated, an
       * empty window is loading, and an earlier failure is no longer the answer.
       * catchUp settles it again. */
      catchUpQueued(channelId: string) {
        // The stream is up for this channel, whether or not a window is retained
        // to catch up: heads read from here on are not snapshotted.
        store.dropped = false;
        const head = heads.peek(channelId);
        if (head) heads.set(channelId, { ...head, cached: true });
        const state = windows.get(channelId);
        if (state) {
          // This establishment's replay may stop short of the kept rows. A window
          // with none (resumed with no read, or not dropped) takes the rows held
          // at a grant since, or else the rows it holds now: they reached the
          // stream, and rows it delivers from here on are newer than any gap. A
          // drop before the catch-up settles keeps them.
          state.kept ??= state.grantKept ?? rowIds(state);
          state.keptLive = false;
          store.setWindow(state, {
            freshness: "cached",
            error: undefined,
            ...(state.snapshot.rows.length ? {} : { status: "loading" }),
          });
        }
      },
      diagnostics: () => ({
        heads: heads.stats(),
        media: this.media.stats(),
        historyRows: [...windows.values()].reduce(
          (sum, state) => sum + state.snapshot.rows.length,
          0,
        ),
      }),
    };
  }
}
