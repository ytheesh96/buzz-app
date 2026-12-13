import type { ChannelReadOptions, ChannelQueries } from "../contracts";
import { WINDOW_PAGE_SIZE } from "../window";
import { saveData } from "../media";
import { relayDebug } from "../debug";
import { clientMetrics } from "../../developer/client-metrics";
import { locate } from "../history-seek";
import { publishStable } from "../../../shared/freeze-array.ts";
import type { Listener } from "./types";
import { noOpenDirectory, describe, isAbort, FRESH_FOR } from "./helpers";
import { ChannelStoreReferences } from "./references";

/** The read-model queries object (`ChannelQueries`) the session and UI read. */
export abstract class ChannelStoreQueries extends ChannelStoreReferences {
  /** The read-model queries, built once by the constructor. */
  protected createQueries(): ChannelQueries {
    const {
      discovery,
      transport,
      now,
      windows,
      directoryListeners,
      options,
      listListeners,
      windowListeners,
      persistence,
      warmCandidates,
      prepared,
      heads,
      controllers,
    } = this;
    const store = this;
    return Object.freeze({
      list: () => this.list,
      discoveryRevision: () => this.publishedDiscoveryRevision,
      get: (id: string) => {
        const channel = discovery?.get(id);
        const metadataCached = this.savedMetadata(id);
        return (
          channel && {
            ...channel,
            metadataPending: this.metadataPending(id),
            ...(metadataCached ? { metadataCached } : {}),
          }
        );
      },
      start(channel: Parameters<NonNullable<ChannelQueries["start"]>>[0]) {
        if (store.disposed || !transport || !discovery) return;
        const createdAt = Math.floor(now() / 1000);
        discovery.start({
          id: channel.id,
          name: channel.name,
          channelType: "solo",
          members: publishStable(
            [...new Set([transport.viewer, ...channel.members])].sort(),
          ),
          labels: channel.labels,
          creator: transport.viewer,
          createdAt,
          updatedAt: createdAt,
          ...(channel.ttlSeconds !== undefined
            ? { ttlSeconds: channel.ttlSeconds }
            : {}),
        });
        store.setList({ ...store.list, channels: discovery.channels() }, true);
      },
      abandon(channelId: string) {
        const wasAuthorized = store.authorized(channelId);
        if (!discovery?.abandon(channelId)) return;
        const commit = () => {
          const state = windows.get(channelId);
          if (state && !store.authorized(channelId)) store.evict(state);
          store.setList(
            { ...store.list, channels: discovery.channels() },
            true,
          );
        };
        if (
          wasAuthorized &&
          !store.authorized(channelId) &&
          transport?.abandonAccess
        )
          transport.abandonAccess(commit);
        else commit();
      },
      resolve: this.resolve.bind(this),
      searchPublic: this.searchPublic.bind(this),
      findLabeled: this.findLabeled.bind(this),
      channelIdentity: () =>
        transport ? transport.channelIdentity === true : undefined,
      matchPublic: this.matchPublic.bind(this),
      readDirectory: this.readDirectory.bind(this),
      anyChannel: this.anyChannel.bind(this),
      readMemberCounts: this.readMemberCounts.bind(this),
      directoryComplete: () =>
        this.publicDirectory?.generation === this.epoch &&
        (this.publicDirectory.refresh || this.publicDirectory.at !== undefined),
      openDirectory: () =>
        this.publicDirectory?.generation === this.epoch
          ? (this.publicDirectory.open ?? noOpenDirectory)
          : noOpenDirectory,
      browseDirectory: () =>
        this.publicDirectory?.generation === this.epoch
          ? (this.publicDirectory.pages ??
            this.publicDirectory.open ??
            noOpenDirectory)
          : noOpenDirectory,
      subscribeDirectory: (listener: Listener) =>
        this.subscribe(directoryListeners, listener),
      describe: this.describeReference.bind(this),
      revoked: (channelId: string) => discovery?.revoked(channelId) ?? false,
      // A cached-only store reads nothing: it says so, and offers no lookup.
      ...(options.cachedOnly
        ? { cachedOnly: true as const }
        : { refer: this.referChannel.bind(this) }),
      refreshRoster: this.refreshRoster.bind(this),
      subscribeList: (listener: Listener) =>
        this.subscribe(listListeners, listener),
      window: (channelId: string) =>
        windows.get(channelId)?.snapshot ?? this.idleWindow(channelId),
      subscribeWindow(channelId: string, listener: Listener) {
        const listeners = windowListeners.get(channelId) ?? new Set<Listener>();
        windowListeners.set(channelId, listeners);
        const release = store.subscribe(listeners, listener);
        return () => {
          release();
          if (!listeners.size) windowListeners.delete(channelId);
          store.trim();
        };
      },
      ensureList() {
        if (!persistence?.readStartup) void store.discover();
        else void store.restore().then(() => store.discover());
      },
      refreshList(settings?: Pick<ChannelReadOptions, "consistency">) {
        const strong = settings?.consistency === "strong";
        if (!persistence?.readStartup) void store.discover(true, strong);
        else void store.restore().then(() => store.discover(true, strong));
      },
      /** Background roster warm. The caller supplies preferred ids (e.g. starred);
       * the rest follow by recency of their retained head, never-fetched last. */
      warm(preferred: readonly string[]) {
        if (store.disposed || !transport || store.list.status !== "ready")
          return;
        const starred = new Set(preferred);
        store.warmPreferred = preferred;
        const eligible = new Set(
          store.list.channels
            .filter((channel) => !channel.archived || starred.has(channel.id))
            .map((channel) => channel.id),
        );
        for (const id of warmCandidates)
          if (!eligible.has(id)) warmCandidates.delete(id);
        for (const id of eligible)
          if (!store.warmEligible.has(id)) warmCandidates.add(id);
        store.warmEligible = eligible;
        void store.drainWarm();
      },
      ensure(channelId: string) {
        if (store.disposed || !transport || !store.authorized(channelId))
          return;
        store.intent = channelId;
        store.current = channelId;
        // Another channel's aux reads wait for its revisit; the opened channel
        // reads first.
        for (const other of windows.values())
          if (other.channelId !== channelId) other.auxRead?.controller.abort();
        const state = store.touch(channelId);
        const retained = prepared ? heads.peek(channelId) : undefined;
        if (retained && ["idle", "error"].includes(state.snapshot.status))
          store.adoptHead(state, retained);
        if (discovery?.isPending(channelId)) {
          // A chat still starting has no history yet; its own sends show locally.
          if (state.snapshot.status === "idle")
            store.setWindow(state, { status: "ready", hasMore: false });
          return;
        }
        clientMetrics.channelEnsured(
          channelId,
          !state.snapshot.rows.length
            ? "network"
            : state.restored
              ? "disk"
              : "memory",
        );
        if (!store.canReadRemote(channelId)) {
          store.revalidateCached(channelId);
          return;
        }
        if (transport.demand?.(channelId)) return;
        if (
          state.snapshot.status !== "idle" &&
          state.snapshot.status !== "error"
        ) {
          // Aux work a failed read left over resumes on revisit.
          void store.fillAux(state);
          if (prepared) {
            store.prepareMedia(channelId);
            const previous = heads.peek(channelId);
            // Revalidate a retained head on revisit after its freshness lease. A
            // detached segment is old history, not what the head refreshes.
            if (
              previous &&
              state.ceiling === undefined &&
              !state.controller &&
              (previous.cached || now() - previous.savedAt >= FRESH_FOR)
            )
              void store.loadPage(state, null);
          }
          return;
        }
        const head = prepared ? heads.get(channelId) : undefined;
        if (head) {
          store.adoptHead(state, head);
          store.prepareMedia(channelId);
        }
        if (head && !head.cached && now() - head.savedAt < FRESH_FOR) return;
        if (!head)
          store.setWindow(state, { status: "loading", error: undefined });
        void store.loadPage(state, null);
      },
      prepare(channelId: string) {
        if (
          !prepared ||
          store.disposed ||
          !transport ||
          !store.allowed?.has(channelId) ||
          !store.canReadRemote(channelId)
        )
          return;
        store.intent = channelId;
        const head = heads.get(channelId);
        if (head) store.prepareMedia(channelId);
        if (
          saveData() ||
          store.preparing ||
          (head && !head.cached && now() - head.savedAt < FRESH_FOR)
        ) {
          relayDebug(
            "prepare skip",
            channelId.slice(0, 8),
            saveData()
              ? "save-data"
              : store.preparing
                ? "in-flight"
                : head
                  ? head.cached
                    ? "cached-head"
                    : "fresh-head"
                  : "no-head",
          );
          return;
        }
        relayDebug(
          "prepare fetch",
          channelId.slice(0, 8),
          head ? (head.cached ? "cached-head" : "stale-head") : "no-head",
        );
        // One speculative head, no backlog from crossing sidebar rows. Keep it
        // foreground so selecting this same request cannot inherit a host-side
        // background wait; the other reader slots remain available for demand.
        store.preparing = true;
        void store
          .requestHead(channelId, "foreground")
          .catch(() => {})
          .finally(() => {
            store.preparing = false;
          });
      },
      refresh(channelId: string) {
        if (store.disposed || !transport || !store.authorized(channelId))
          return;
        const state = store.touch(channelId);
        if (!store.canReadRemote(channelId)) {
          store.revalidateCached(channelId);
          return;
        }
        if (transport.demand?.(channelId)) return;
        if (state.controller) return;
        if (!state.snapshot.rows.length)
          store.setWindow(state, { status: "loading", error: undefined });
        void store.loadPage(state, null);
      },
      loadOlder(channelId: string, rows = WINDOW_PAGE_SIZE, ahead = false) {
        if (store.disposed || !transport) return;
        if (!store.canReadRemote(channelId)) {
          store.revalidateCached(channelId);
          return;
        }
        const state = windows.get(channelId);
        if (
          state?.snapshot.status !== "ready" ||
          !state.snapshot.hasMore ||
          state.snapshot.loadingOlder ||
          state.snapshot.historyLimited ||
          !state.cursor ||
          state.controller ||
          (ahead && state.aheadFull)
        )
          return;
        store.setWindow(state, { loadingOlder: true, error: undefined });
        void store.loadPage(state, state.cursor, rows, ahead);
      },
      cancelOlder(channelId: string) {
        const state = windows.get(channelId);
        if (!state?.snapshot.loadingOlder) return;
        state.controller?.abort();
        state.controller = undefined;
        store.setWindow(state, { loadingOlder: false });
      },
      async seek(channelId: string, from: number, signal: AbortSignal) {
        const state = windows.get(channelId);
        if (
          store.disposed ||
          !transport ||
          !state ||
          state.snapshot.status !== "ready" ||
          !store.canReadRemote(channelId)
        )
          throw new Error("Channel history is unavailable");
        const rows = state.snapshot.rows.filter((row) => !row.membership);
        // Held rows answer when they reach below `from` and either hold a row
        // at or after it or end at the head.
        if (
          (!state.snapshot.hasMore ||
            rows.some((row) => row.createdAt < from)) &&
          (state.ceiling === undefined ||
            rows.some((row) => row.createdAt >= from))
        )
          return store.landing(state, from);
        const generation = state.generation;
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        controllers.add(controller);
        try {
          signal.throwIfAborted();
          const read = store.seekRead(channelId, controller.signal);
          let located = await locate(read, from, store.nowSeconds(), from > 0);
          if (located.kind === "newest" && state.ceiling !== undefined)
            located = {
              kind: "segment",
              page: await read(null, true),
              ceiling: null,
            };
          controller.signal.throwIfAborted();
          if (!store.live(state, generation))
            throw new DOMException("Stale history seek", "AbortError");
          if (located.kind === "segment")
            store.install(state, located.page, located.ceiling);
          return store.landing(state, from);
        } finally {
          signal.removeEventListener("abort", abort);
          controllers.delete(controller);
        }
      },
      loadNewer(channelId: string) {
        const state = windows.get(channelId);
        const from = state?.ceiling;
        if (
          store.disposed ||
          !transport ||
          !state ||
          from === undefined ||
          state.controller ||
          !store.canReadRemote(channelId)
        )
          return;
        const generation = state.generation;
        const controller = new AbortController();
        state.controller = controller;
        state.above = new Map();
        store.setWindow(state, { loadingNewer: true, error: undefined });
        void (async () => {
          try {
            const located = await locate(
              store.seekRead(state.channelId, controller.signal),
              from,
              store.nowSeconds(),
              true,
            );
            if (!store.live(state, generation) || controller.signal.aborted)
              return;
            // Nothing at or after the ceiling: the segment already ends at the head.
            const page = located.kind === "segment" ? located.page : undefined;
            const merged = new Map(
              state.events.map((event) => [event.id, event]),
            );
            for (const event of page?.events ?? []) merged.set(event.id, event);
            const head = located.kind !== "segment" || located.ceiling === null;
            if (head)
              for (const event of state.above?.values() ?? [])
                merged.set(event.id, event);
            const trimmed = store.trimOldest(state, [...merged.values()]);
            const dropped = trimmed.length < merged.size;
            state.events = trimmed;
            state.ceiling = head ? undefined : (located.ceiling ?? undefined);
            store.setWindow(state, {
              loadingNewer: undefined,
              freshness: "verified",
              ...(dropped ? { hasMore: true, historyLimited: false } : {}),
            });
            void store.fetchProfiles(state.snapshot.rows);
          } catch (error) {
            if (isAbort(error) || !store.live(state, generation)) return;
            store.setWindow(state, {
              loadingNewer: undefined,
              error: describe(error),
            });
          } finally {
            if (state.controller === controller) {
              state.controller = undefined;
              state.above = undefined;
            }
            // A read cancelled under the window (a stream drop) ends its page.
            if (
              !state.controller &&
              state.snapshot.loadingNewer &&
              !store.disposed &&
              windows.get(channelId) === state
            )
              store.setWindow(state, { loadingNewer: undefined });
          }
        })();
      },
      attach(channelId: string) {
        const state = windows.get(channelId);
        if (store.disposed || !transport || state?.ceiling === undefined)
          return;
        void store.reattach(state);
      },
    });
  }
}
