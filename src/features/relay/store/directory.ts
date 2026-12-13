import { metadataName, openMetadata, soloChannelMetadata } from "../discovery";
import { hasTag, newer, tag, type RelayEvent } from "../events";
import type { RelayReader } from "../reader";
import { compareIds } from "../message-order";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { PublicDirectory, DirectoryChannel } from "./types";
import {
  ANY_CHANNEL_BATCH,
  PUBLIC_CHANNEL_PAGE_TTL,
  PUBLIC_CHANNEL_OVERLAP,
  PUBLIC_CHANNEL_RECONCILE,
} from "./helpers";
import { ChannelStoreResolve } from "./resolve";

/** The public channel directory: its paged read, open channels and lookups. */
export abstract class ChannelStoreDirectory extends ChannelStoreResolve {
  protected latestPublicMetadata(
    events: readonly RelayEvent[],
    previous?: ReadonlyMap<string, RelayEvent>,
  ) {
    const latest = new Map(previous);
    for (const event of events) {
      const id = tag(event, "d");
      if (id) latest.set(id, newer(latest.get(id), event));
    }
    return latest;
  }

  protected directoryChannel(
    id: string,
    event: RelayEvent,
  ): DirectoryChannel | undefined {
    const name = openMetadata(event) && metadataName(event);
    if (!name) return undefined;
    const type = tag(event, "t");
    return Object.freeze({
      id,
      name,
      ...(type === "stream" || type === "forum" ? { channelType: type } : {}),
      ...(tag(event, "about") ? { description: tag(event, "about") } : {}),
      ...(hasTag(event, "archived", "true") ? { archived: true as const } : {}),
    });
  }

  protected openDirectoryChannels(events: readonly RelayEvent[]) {
    return freezeArray(
      [...this.latestPublicMetadata(events).entries()].flatMap(
        ([id, event]) => {
          const channel = this.directoryChannel(id, event);
          return channel ? [channel] : [];
        },
      ),
    );
  }

  /** A first read's channels, folded a page at a time: each page projects
   * only its own events, in the order the relay sent them. */
  protected directoryPages() {
    const latest = new Map<string, RelayEvent>();
    const channels = new Map<string, DirectoryChannel | undefined>();
    let folded = 0;
    return (events: readonly RelayEvent[]) => {
      for (const event of events.slice(folded)) {
        const id = tag(event, "d");
        if (!id) continue;
        const previous = latest.get(id);
        const next = newer(previous, event);
        if (next === previous) continue;
        latest.set(id, next);
        channels.set(id, this.directoryChannel(id, next));
      }
      folded = events.length;
      return freezeArray(
        [...channels.values()].filter(
          (channel): channel is DirectoryChannel => !!channel,
        ),
      );
    };
  }

  /** All open channels' metadata, newest first, through the relay's
   * `(until, before_id)` cursor. One read serves every keystroke: a caller
   * that stops waiting leaves it running for the next one. */
  protected async readPublicDirectory(
    relay: RelayReader & { relayAuthor: string },
    generation: number,
    signal: AbortSignal,
    events: RelayEvent[],
    landed: () => void,
    since?: number,
  ) {
    const { publicDirectoryPage, maxPublicDirectory } = this;

    let cursor: { until: number; before_id: string } | undefined;
    for (;;) {
      const page = await relay.read(
        [
          {
            kinds: [39000],
            authors: [relay.relayAuthor],
            limit: publicDirectoryPage,
            ...(since !== undefined ? { since } : {}),
            ...cursor,
          },
        ],
        { signal, priority: "foreground", fresh: true },
      );
      signal.throwIfAborted();
      if (this.disposed || generation !== this.epoch)
        throw new DOMException("Stale channel search", "AbortError");
      events.push(
        ...page.filter(
          (event) => event.kind === 39000 && event.pubkey === relay.relayAuthor,
        ),
      );
      if (page.length < publicDirectoryPage) return { partial: false };
      if (events.length >= maxPublicDirectory) return { partial: true };
      landed();
      // Relay query order is time descending, then ID ascending (also at ties).
      const last = [...page]
        .sort((a, b) => b.created_at - a.created_at || compareIds(a.id, b.id))
        .at(-1);
      if (
        !last ||
        (cursor &&
          (last.created_at > cursor.until ||
            (last.created_at === cursor.until && last.id <= cursor.before_id)))
      )
        throw new Error("Public channel search did not advance");
      cursor = { until: last.created_at, before_id: last.id };
    }
  }

  /** The shared directory read for this epoch: the one in flight, a
   * finished one still fresh, or a new full read or delta. Candidates only:
   * a page never grants access by itself. */
  protected currentPublicDirectory(
    relay: RelayReader & { relayAuthor: string },
    generation: number,
  ): PublicDirectory {
    const {
      now,
      controllers,
      directoryListeners,
      maxPublicDirectory,
      listListeners,
    } = this;

    if (
      this.publicDirectory?.generation !== generation ||
      (this.publicDirectory.at !== undefined &&
        (this.publicDirectory.reconcile ||
          now() < this.publicDirectory.started ||
          now() - this.publicDirectory.fullAt >= PUBLIC_CHANNEL_RECONCILE ||
          now() - this.publicDirectory.at >= PUBLIC_CHANNEL_PAGE_TTL))
    ) {
      const controller = new AbortController();
      controllers.add(controller);
      // A refresh keeps naming the prior read's channels until it completes;
      // mounted `#name` links do not blink off while the pages are in flight.
      const prior =
        this.publicDirectory?.generation === generation
          ? this.publicDirectory
          : undefined;
      const events: RelayEvent[] = [];
      const started = now();
      const incremental =
        prior?.at !== undefined &&
        prior.partial === false &&
        !prior.reconcile &&
        started >= prior.started &&
        started - prior.fullAt < PUBLIC_CHANNEL_RECONCILE;
      const since = incremental
        ? Math.max(
            0,
            Math.floor((prior.started - PUBLIC_CHANNEL_OVERLAP) / 1000),
          )
        : undefined;
      let land = () => {};
      const next = () => new Promise<void>((settle) => (land = settle));
      const fold = this.directoryPages();
      const read = (since?: number) =>
        this.readPublicDirectory(
          relay,
          generation,
          controller.signal,
          events,
          () => {
            const landed = land;
            entry.page = next();
            landed();
            // A first read shows its channels a page at a time, so browsing
            // starts on the first page; a refresh keeps the prior ones whole.
            // Only browsing hears pages: name references wait for the end.
            if (!entry.refresh) {
              entry.pages = fold(events);
              this.notify(directoryListeners);
            }
          },
          since,
        );
      const entry: PublicDirectory = {
        generation,
        refresh: !!prior?.open,
        started,
        fullAt: incremental ? prior.fullAt : started,
        incremental,
        events,
        ...(prior ? { previous: this.latestPublicMetadata(prior.events) } : {}),
        page: next(),
        read: read(since).then((result) => {
          if (incremental) {
            const merged = [
              ...this.latestPublicMetadata(events, entry.previous).values(),
            ];
            if (result.partial || merged.length > maxPublicDirectory) {
              // An incomplete delta cannot advance a complete directory.
              entry.incremental = false;
              entry.fullAt = started;
              events.length = 0;
              return read();
            }
            events.splice(0, events.length, ...merged);
          }
          return result;
        }),
        ...(prior?.open ? { open: prior.open } : {}),
      };
      this.publicDirectory = entry;
      // A failed read is not reused: the expired prior entry comes back, so
      // its names survive and the next keystroke starts again.
      void entry.read.then(
        ({ partial }) => {
          controllers.delete(controller);
          entry.at = now();
          entry.partial = partial;
          delete entry.previous;
          delete entry.pages;
          // Name references in mounted rows read the directory through the
          // list subscription; the list itself is unchanged.
          entry.open = this.openDirectoryChannels(entry.events);
          this.notify(listListeners);
          this.notify(directoryListeners);
          land();
        },
        () => {
          controllers.delete(controller);
          if (this.publicDirectory === entry) {
            this.publicDirectory = prior;
            if (entry.pages) this.notify(directoryListeners);
          }
          land();
        },
      );
    }
    return this.publicDirectory;
  }

  /** Read the whole open-channel directory, for browsing. Shares the search
   * read; `openDirectory` then names its channels. Never resolves them. */
  protected async readDirectory(
    settings?: { signal?: AbortSignal | undefined },
    recover = true,
  ): Promise<{ partial: boolean }> {
    const { transport, discovery, options } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    if (this.list.status !== "ready")
      throw new Error("Channel list is not ready for channel browsing");
    const generation = this.epoch;
    const signal = settings?.signal;
    signal?.throwIfAborted();
    const read = this.currentPublicDirectory(transport, generation).read;
    const stale = new DOMException("Stale channel directory", "AbortError");
    try {
      const result = await (signal
        ? Promise.race([
            read,
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              }),
            ),
          ])
        : read);
      if (this.disposed || generation !== this.epoch) throw stale;
      return result;
    } catch (error) {
      // An access change since this read began voids whatever it settled
      // with. One restarts it, as searchPublic does; further changes and
      // network failures keep the caller's retry.
      if (
        recover &&
        !this.disposed &&
        !signal?.aborted &&
        generation !== this.epoch &&
        this.revokedEpoch === this.epoch
      )
        return this.readDirectory(settings, false);
      throw error;
    }
  }

  /** Whether the relay holds any stream or forum channel, Solo chats left
   * out, from one small capped read. Cheaper than the directory when only
   * existence matters. A full batch of Solo chats counts as not new. */
  protected async anyChannel(settings?: {
    signal?: AbortSignal | undefined;
  }): Promise<boolean> {
    const { transport, options } = this;

    if (this.disposed || !transport || options.cachedOnly)
      throw new Error("Relay is unavailable");
    const relay = transport;
    const generation = this.epoch;
    const signal = settings?.signal;
    signal?.throwIfAborted();
    // DMs and system channels carry their own `t`; Solo chats are streams
    // with a Solo label, so they are skipped here.
    const events = await relay.read(
      [
        {
          kinds: [39000],
          authors: [relay.relayAuthor],
          "#t": ["stream", "forum"],
          limit: ANY_CHANNEL_BATCH,
        },
      ],
      { ...(signal ? { signal } : {}), priority: "foreground", fresh: true },
    );
    if (this.disposed || generation !== this.epoch)
      throw new DOMException("Stale channel check", "AbortError");
    const channels = events.filter(
      (event) => event.kind === 39000 && event.pubkey === relay.relayAuthor,
    );
    if (
      channels.some(
        (event) =>
          (tag(event, "t") === "stream" || tag(event, "t") === "forum") &&
          !soloChannelMetadata(event),
      )
    )
      return true;
    // A full batch of Solo chats is not an empty community either: settle
    // rather than read again on every launch.
    return events.length >= ANY_CHANNEL_BATCH;
  }
}
