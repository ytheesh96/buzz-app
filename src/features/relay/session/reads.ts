import type { ReadOptions } from "../reader";
import { PRODUCT_FEEDBACK_KIND } from "../product-feedback";
import type { ReadFilter, RelayEvent } from "../events";
import { ReadError, readErrorKind } from "../errors";
import { RelaySessionAccess } from "./access";

/** Verified reads (`readVerified`) and plain relay reads. */
export abstract class RelaySessionReads extends RelaySessionAccess {
  // Keep ordinary reads on their existing promise chain; page metadata is opt-in.
  protected readVerified(
    filters: readonly ReadFilter[],
    settings: ReadOptions | undefined,
    channelTraffic: true,
    beforeInbox: undefined,
    page: { withRelayCount: true },
  ): Promise<{ events: readonly RelayEvent[]; relayCount: number }>;
  protected readVerified(
    filters: readonly ReadFilter[],
    settings?: ReadOptions,
    channelTraffic?: boolean,
    beforeInbox?: (
      events: readonly RelayEvent[],
      raw: readonly RelayEvent[],
    ) => void,
  ): Promise<readonly RelayEvent[]>;
  protected async readVerified(
    filters: readonly ReadFilter[],
    settings?: ReadOptions,
    channelTraffic = true,
    beforeInbox?: (
      events: readonly RelayEvent[],
      raw: readonly RelayEvent[],
    ) => void,
    page?: { withRelayCount: true },
  ) {
    const { transport, options, requests } = this;

    // A null session can never acquire a transport; retrying it cannot recover.
    if (!transport) throw new Error("Relay is disconnected");
    if (
      options.cachedOnly ||
      filters.some((filter) =>
        filter["#h"]?.some((id) => this.channels.queries.get?.(id)?.cached),
      )
    )
      throw new ReadError(
        "unavailable",
        "Reconnect to refresh conversation access.",
      );
    // A chat this device is still starting has nothing to read until the
    // relay has its create; reading sooner would be refused as a denial.
    const starts = [
      ...new Set(filters.flatMap((filter) => filter["#h"] ?? [])),
    ].flatMap((id) => {
      const start = this.startingChannel(id);
      // A start that made no chat has nothing to read; asking the relay
      // would only be refused as lost access.
      return start
        ? [
            start.catch(() => {
              throw new ReadError("unavailable", "This chat isn't available.");
            }),
          ]
        : [];
    });
    if (starts.length) {
      const aborted = settings?.signal;
      aborted?.throwIfAborted();
      let stop = () => {};
      await Promise.race([
        Promise.all(starts),
        ...(aborted
          ? [
              new Promise<void>((resolve) => {
                const done = () => resolve();
                aborted.addEventListener("abort", done, { once: true });
                stop = () => aborted.removeEventListener("abort", done);
              }),
            ]
          : []),
      ]).finally(() => stop());
      aborted?.throwIfAborted();
    }
    const epoch = this.accessEpoch;
    const cleared = this.cacheClearEpoch;
    let events: readonly RelayEvent[];
    try {
      events = await requests.reader.read(filters, settings);
    } catch (error) {
      // A single explicit channel has an unambiguous denial owner. A failed
      // broad/multi-channel read is not evidence that every channel was revoked.
      const ids = new Set(filters.flatMap((filter) => filter["#h"] ?? []));
      const [id] = ids;
      if (
        channelTraffic &&
        !this.closed &&
        epoch === this.accessEpoch &&
        readErrorKind(error) === "denied" &&
        ids.size === 1 &&
        id !== undefined &&
        filters.every((filter) => filter["#h"]?.length)
      )
        this.channels.denyChannel(id, error);
      throw error;
    }
    // A profile read stays valid across an access change; see isProfileFilter.
    if (
      this.closed ||
      (epoch !== this.accessEpoch &&
        !this.profileReadSurvives(filters, cleared))
    )
      throw new DOMException("Stale relay read", "AbortError");
    const relayCount = events.length;
    // A broken or stale transport must not promote private sidecar events into
    // finite reads, retained views, or store discovery.
    events = events.filter((event) => event.kind !== PRODUCT_FEEDBACK_KIND);
    // Ranked global search needs channel authority before visibility filtering.
    // Store metadata reads use channelTraffic=false, so this cannot recurse.
    // So does a read of every channel that asks for it, of any kinds.
    const chat = (kind: number) => [9, 40002, 40008].includes(kind);
    const broad = !!settings?.resolveChannels;
    const resolves = (filter: ReadFilter, broad: boolean) =>
      (broad ||
        filter.search !== undefined ||
        !!filter.authors?.length ||
        filter.since !== undefined ||
        filter.until !== undefined) &&
      !filter["#h"]?.length &&
      !!filter.kinds?.length &&
      (broad || filter.kinds.every(chat));
    if (channelTraffic && filters.every((filter) => resolves(filter, broad))) {
      // A lookup may extend a discovered list, never stand in for it.
      if (broad && this.channels.queries.list().status !== "ready")
        throw new ReadError("unavailable", "Channels are not discovered yet.");
      const ids = [
        ...new Set(
          events.flatMap((event) => {
            const tags = event.tags.filter(([name]) => name === "h");
            return (broad || chat(event.kind)) &&
              tags.length === 1 &&
              tags[0]?.[1]
              ? [tags[0][1]]
              : [];
          }),
        ),
      ];
      // What only `resolveChannels` looks up is known for agents alone.
      const viewers = filters.every((filter) => resolves(filter, false));
      if (!viewers) for (const id of ids) this.learnedByAgents(id);
      await this.channels.queries.resolve?.(
        ids,
        viewers ? { ...settings, viewerLookup: true } : settings,
      );
      // A read of every channel keeps what visibility keeps below.
      if (!broad)
        events = events.filter((event) => {
          const destinations = event.tags.filter(([name]) => name === "h");
          const id = destinations[0]?.[1];
          return (
            destinations.length === 1 &&
            !!id &&
            !!this.channels.queries.get?.(id)
          );
        });
      settings?.signal?.throwIfAborted();
      if (this.closed || epoch !== this.accessEpoch)
        throw new DOMException("Stale relay search", "AbortError");
    }
    const visible = this.accept(
      events,
      channelTraffic,
      beforeInbox,
      settings?.signal,
    );
    // Discovery must see signed grants/removals even when their channel is
    // currently denied; only the store interprets roster completeness.
    const result = channelTraffic
      ? visible
      : events.filter(
          (event) =>
            [39000, 39002, 9007].includes(event.kind) ||
            visible.includes(event),
        );
    return page ? { events: result, relayCount } : result;
  }

  /** The relay's verified answer only: no projection, discovery or inbox. */
  protected async relayRead(
    filters: readonly ReadFilter[],
    settings: ReadOptions,
  ): Promise<readonly RelayEvent[]> {
    const { options, requests } = this;

    if (options.cachedOnly)
      throw new ReadError(
        "unavailable",
        "Reconnect to refresh conversation access.",
      );
    const epoch = this.accessEpoch;
    const events = await requests.reader.read(filters, settings);
    if (this.closed || epoch !== this.accessEpoch)
      throw new DOMException("Stale relay read", "AbortError");
    return events.filter((event) => event.kind !== PRODUCT_FEEDBACK_KIND);
  }
}
