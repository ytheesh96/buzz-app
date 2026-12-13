import { ReadError } from "../errors";
import type { ChannelReadOptions } from "../contracts";
import { hasTag, tag } from "../events";
import { createMediaPreparation, saveData } from "../media";
import { describe, FRESH_FOR } from "./helpers";
import { ChannelStoreSearch } from "./search";

/** Roster refresh, revalidating cached heads, clearing the cache and warming
 * heads in the background. */
export abstract class ChannelStoreCache extends ChannelStoreSearch {
  /** Re-read one authorized channel's relay-signed roster and merge it into the
   * ready list: one exact `#d` read of a single 39002, instead of the full
   * viewer-roster rediscovery, when an agent is added to a joined channel.
   *
   * This is a separate entry point because `resolve` deliberately skips ids the
   * store already authorizes: its exact read carries cached-denial semantics for
   * restored channels, which a member addition must not inherit. The agent-add
   * path in channel-writes.ts `refresh` guards this method with real-store tests
   * in channel-writes.test.ts; the merge itself is covered in store.test.ts.
   * - Only an id the store authorizes is read. Admitting a channel the list lacks
   *   is `resolve`'s job, and a denied id never regains access here: the method
   *   returns without a read, so cached denials stay as they were.
   * - The roster applies through `applyDiscovery`, which always commits the list
   *   as `ready`, so this rejects unless discovery has already made the list
   *   ready (the same guard `resolve` relies on; see its docstring).
   * - The read is viewer-scoped (`#p`), so the relay never answers with a roster
   *   this viewer is absent from. An omitted roster changes nothing: revocation
   *   by omission stays with the complete viewer-roster pass and live traffic. */
  protected async refreshRoster(
    channelId: string,
    settings?: ChannelReadOptions,
  ) {
    const { transport, discovery, options, now } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    if (this.list.status !== "ready")
      throw new Error("Channel list is not ready for a roster refresh");
    if (!discovery.authorized(channelId)) return false;
    const generation = this.epoch;
    const observedAt = now();
    const events = await transport.read(
      [
        {
          kinds: [39002],
          ...(settings?.consistency
            ? { consistency: settings.consistency }
            : {}),
          authors: [transport.relayAuthor],
          "#d": [channelId],
          "#p": [transport.viewer],
          limit: 2,
        },
      ],
      { ...settings, fresh: true },
    );
    settings?.signal?.throwIfAborted();
    // A list that stopped being ready in flight needs the full pass to become
    // ready again; committing this roster now would hide that from the user.
    if (
      this.disposed ||
      generation !== this.epoch ||
      this.list.status !== "ready"
    )
      throw new DOMException("Stale roster refresh", "AbortError");
    if (
      events.length > 1 ||
      events.some(
        (event) =>
          event.kind !== 39002 ||
          event.pubkey !== transport.relayAuthor ||
          tag(event, "d") !== channelId ||
          !hasTag(event, "p", transport.viewer),
      )
    )
      throw new ReadError(
        "invalid-response",
        "Channel roster refresh exceeded its read budget",
      );
    if (events.length) this.applyDiscovery(events, { observedAt });
    const roster = events[0];
    return (
      !!roster &&
      discovery.rosterVersions().get(channelId)?.id === roster.id &&
      discovery.authorized(channelId) &&
      !discovery.get(channelId)?.cached
    );
  }

  protected revalidateCached(channelId: string) {
    const { options, discovery, cachedResolutions, controllers, windows } =
      this;

    if (
      this.disposed ||
      options.cachedOnly ||
      !discovery?.get(channelId)?.cached ||
      this.listBusy ||
      this.rosterRefresh.state === "idle" ||
      cachedResolutions.has(channelId)
    )
      return;
    const controller = new AbortController();
    controllers.add(controller);
    cachedResolutions.add(channelId);
    void this.resolve([channelId], { signal: controller.signal })
      .catch((error) => {
        const state = windows.get(channelId);
        if (
          !this.disposed &&
          !controller.signal.aborted &&
          state &&
          this.authorized(channelId)
        )
          this.setWindow(state, { error: describe(error) });
      })
      .finally(() => {
        controllers.delete(controller);
        cachedResolutions.delete(channelId);
      });
  }

  protected async clearCache() {
    const {
      creationReads,
      discovery,
      warmCandidates,
      controllers,
      windows,
      heads,
      tails,
      persistence,
    } = this;

    this.epoch++;
    this.cleared++;
    creationReads.clear();
    this.hydration = undefined;
    this.revealHydration?.();
    this.initialHydration = new Promise<void>((resolve) => {
      this.revealHydration = resolve;
    });
    this.startup = Promise.resolve();
    this.discoveryObserved = true;
    discovery?.clearCached();
    warmCandidates.clear();
    this.warmEligible.clear();
    this.warmPreferred = [];
    this.media.dispose();
    this.media = createMediaPreparation();
    for (const controller of controllers) controller.abort();
    for (const state of [...windows.values()]) this.evict(state);
    heads.clear();
    tails.clear();
    if (discovery)
      this.setList({ ...this.list, channels: discovery.channels() });
    this.resetReferences();
    clearTimeout(this.discoverySave);
    this.discoverySave = undefined;
    this.pendingCompleteRoster = undefined;
    this.pendingRosterRemovals.clear();
    clearTimeout(this.profileSave);
    this.profileSave = undefined;
    this.mirrored = undefined;
    this.savedVerified = [];
    this.savedAuthority = undefined;
    await persistence?.clear();
  }

  protected nextWarmId(): string | undefined {
    const { warmCandidates, heads } = this;

    for (const channelId of this.warmPreferred)
      if (warmCandidates.has(channelId)) return channelId;
    let best: string | undefined;
    let bestSavedAt = -1;
    for (const channelId of warmCandidates) {
      const savedAt = heads.peek(channelId)?.savedAt ?? 0;
      if (savedAt > bestSavedAt) {
        best = channelId;
        bestSavedAt = savedAt;
      }
    }
    return best;
  }

  protected async drainWarm() {
    const { warmCandidates, transport, windows, heads, now } = this;

    if (this.warming || saveData()) return;
    this.warming = true;
    try {
      while (warmCandidates.size) {
        const generation = this.epoch;
        const channelId = this.nextWarmId();
        if (!channelId) break;
        warmCandidates.delete(channelId);
        if (this.disposed || generation !== this.epoch) {
          warmCandidates.clear();
          this.warmPreferred = [];
          return;
        }
        if (!transport || !this.authorized(channelId)) continue;
        if (windows.has(channelId)) continue; // An open channel is demand-owned.
        const head = heads.peek(channelId);
        if (head && !head.cached && now() - head.savedAt < FRESH_FOR) continue;
        await this.requestHead(channelId, "background").catch(() => {});
      }
    } finally {
      this.warming = false;
    }
  }
}
