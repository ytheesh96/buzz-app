import { readErrorKind } from "../errors";
import type { ChannelReadOptions } from "../contracts";
import { hasTag, tag, type RelayEvent } from "../events";
import { ChannelStoreDiscover } from "./discover";

/** Resolving channels by id for the reader. */
export abstract class ChannelStoreResolve extends ChannelStoreDiscover {
  /** Resolve only returned/demanded nonmember channels, through the verified reader.
   *
   * Search, channel-writes.ts `refresh`, findLabeled, and session.ts membership
   * hints rely on these properties. The create-channel path guards them with real-store tests
   * in channel-writes.test.ts rather than through this store's own suite:
   * - The id filter keeps every channel the store does not yet authorize, so a
   *   just-created channel is confirmed by one exact `#d` read instead of the
   *   full viewer-roster rediscovery. Skipping such ids would send every create
   *   back through the full pass. Session hints route held channels to the full
   *   pass because this filter skips them (including unarchive triggers). See
   *   "admits a created ... channel through the store's exact read without
   *   rediscovering the roster". A member addition to a joined channel is
   *   confirmed by `refreshRoster` below, not by widening this filter.
   * - Events apply through `applyDiscovery`, which always commits the list as
   *   `ready`. Only resolve into a list discovery has already made ready; on an
   *   idle, loading or error list this would publish a ready list holding just
   *   these channels and hide a failed initial discovery. See "creates a channel
   *   during initial discovery without committing a list of only that channel";
   *   its check that every ready snapshot carries the first page's channel is
   *   the canonical regression test.
   * - Every call is a fresh read that the reader never merges with an identical
   *   read in flight. The session coalesces hints across deliveries and skips
   *   ids it is already confirming; a full pass that starts later retires
   *   those confirmations, so a delayed grant cannot outlive the complete roster. */
  protected async resolve(
    channelIds: readonly string[],
    settings?: ChannelReadOptions,
    unnamed = false,
  ) {
    const { transport, discovery, options, now, checkedMetadata } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    // `unnamed` also reads an authorized channel whose metadata has not
    // arrived yet (the full pass applies rosters before it reads names):
    // a label lookup needs its creator and labels now, not after the pass.
    const ids = [...new Set(channelIds)].filter(
      (id) =>
        !discovery.authorized(id) ||
        discovery.get(id)?.cached ||
        !discovery.metadataVersion(id) ||
        (unnamed && !discovery.named(id)) ||
        (settings?.consistency === "strong" &&
          !discovery.get(id)?.parentChannelId),
    );
    if (!ids.length) return;
    if (ids.length > 128) throw new Error("Too many search result channels");
    const generation = this.epoch;
    const started = new Map(
      ids.map((id) => [id, discovery.metadataVersion(id)]),
    );
    const cachedRosters = discovery.rosterVersions();
    const observedAt = now();
    let events: readonly RelayEvent[];
    try {
      events = await transport.read(
        [
          {
            kinds: [39000],
            ...(settings?.consistency
              ? { consistency: settings.consistency }
              : {}),
            authors: [transport.relayAuthor],
            "#d": ids,
            limit: ids.length + 1,
          },
          {
            kinds: [39002],
            ...(settings?.consistency
              ? { consistency: settings.consistency }
              : {}),
            authors: [transport.relayAuthor],
            "#d": ids,
            "#p": [transport.viewer],
            limit: ids.length + 1,
          },
        ],
        { ...settings, fresh: true },
      );
    } catch (error) {
      const [id] = ids;
      if (
        !this.disposed &&
        generation === this.epoch &&
        !settings?.signal?.aborted &&
        ids.length === 1 &&
        id &&
        discovery.get(id)?.cached &&
        readErrorKind(error) === "denied"
      )
        this.denyChannel(id, error, observedAt);
      throw error;
    }
    settings?.signal?.throwIfAborted();
    if (this.disposed || generation !== this.epoch)
      throw new DOMException("Stale channel resolution", "AbortError");
    if (
      [39000, 39002].some(
        (kind) =>
          events.filter((event) => event.kind === kind).length > ids.length,
      )
    )
      throw new Error("Channel discovery exceeded its read budget");
    // Capture access immediately before applying the response. A preview can
    // become readable again through new metadata as well as a CLOSED recovery.
    const unreadable = ids.filter((id) => !this.authorized(id));
    // Successful verified lookup may restore the same public version after CLOSED.
    // Missing/failed evidence leaves a suspension recoverable rather than granting access.
    const resumed: string[] = [];
    for (const id of ids) {
      if (
        events.some(
          (event) =>
            event.pubkey === transport.relayAuthor &&
            tag(event, "d") === id &&
            (event.kind === 39000 ||
              (event.kind === 39002 && hasTag(event, "p", transport.viewer))),
        )
      ) {
        if (
          discovery.resume(
            id,
            events.find(
              (event) =>
                event.kind === 39000 &&
                event.pubkey === transport.relayAuthor &&
                tag(event, "d") === id,
            ),
          )
        )
          resumed.push(id);
      }
    }
    for (const id of ids) checkedMetadata.add(id);
    // A bounded exact roster fills omissions from capped discovery. Apply grants
    // before private metadata so a newly resolved member never transiently loses access.
    this.applyDiscovery(
      [
        ...events.filter((event) => event.kind === 39002),
        ...events.filter((event) => event.kind !== 39002),
      ],
      {
        readProof: settings?.consistency !== "strong",
        // Exact-read omissions can deny access below.
        deferPreviewAccessRestored: true,
        observedAt,
      },
    );
    if (resumed.length) this.setList(this.list, true);
    // Exact viewer-scoped omission is complete for this ID, unlike a capped
    // global roster. Cached membership cannot fall back to public metadata.
    for (const id of ids) {
      if (
        discovery.get(id)?.cached &&
        discovery.rosterVersions().get(id) === cachedRosters.get(id) &&
        !events.some(
          (event) =>
            event.kind === 39002 &&
            event.pubkey === transport.relayAuthor &&
            tag(event, "d") === id &&
            hasTag(event, "p", transport.viewer),
        )
      )
        this.denyChannel(
          id,
          new Error("Conversation is unavailable"),
          observedAt,
        );
      if (
        !events.some(
          (event) =>
            event.kind === 39000 &&
            event.pubkey === transport.relayAuthor &&
            tag(event, "d") === id,
        )
      ) {
        if (this.omittedPreview(id, events, started))
          this.denyChannel(
            id,
            new Error("Conversation is unavailable"),
            observedAt,
          );
      } else if (!discovery.named(id))
        throw new Error("Channel metadata capacity unavailable");
    }
    if (unreadable.some(this.authorized.bind(this)))
      transport.previewAccessRestored?.();
    if (settings?.viewerLookup) transport.resolved?.(ids);
    if (settings?.consistency === "strong")
      await this.readCreations(
        ids.flatMap((id) => {
          const current = discovery.metadataVersion(id);
          return current ? [current] : [];
        }),
        settings,
      );
  }
}
