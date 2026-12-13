import { ReadError } from "../errors";
import type {
  ChannelReadOptions,
  ChannelSummary,
  PublicChannelSearch,
} from "../contracts";
import { metadataName, openMetadata } from "../discovery";
import {
  channelIdentity,
  channelIdentityUnsupported,
  channelLabelTags,
  compareChannelAge,
} from "../channel-labels";
import { hasTag, newer, tag, type RelayEvent } from "../events";
import type { ReadOptions } from "../reader";
import {
  MEMBER_COUNT_CHUNK,
  PUBLIC_CHANNEL_RESERVE_BYTES,
  LABELED_CHANNEL_PAGE,
  REFERENCE_TTL,
  isAbort,
  publicRank,
} from "./helpers";
import { ChannelStoreDirectory } from "./directory";

/** Public channel search, member counts and label lookups. */
export abstract class ChannelStoreSearch extends ChannelStoreDirectory {
  /** How many members each open channel has, for browsing. Joined channels
   * answer from their roster; others read the relay-signed roster, which an
   * open channel publishes to anyone. Display only: never grants access. */
  protected async readMemberCounts(
    channelIds: readonly string[],
    settings?: { signal?: AbortSignal | undefined },
  ): Promise<{
    counts: ReadonlyMap<string, number>;
    failed: readonly string[];
  }> {
    const { transport, discovery, options, now } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    const relay = transport;
    const generation = this.epoch;
    if (this.memberCounts?.generation !== generation)
      this.memberCounts = { generation, counts: new Map() };
    const { counts } = this.memberCounts;
    const answer = new Map<string, number>();
    const missing: string[] = [];
    for (const id of new Set(channelIds)) {
      const members = discovery.authorized(id)
        ? discovery.get(id)?.members?.length
        : undefined;
      const known = counts.get(id);
      if (members !== undefined) answer.set(id, members);
      else if (known && now() - known.at < REFERENCE_TTL)
        answer.set(id, known.count);
      else missing.push(id);
    }
    // A roster can run to hundreds of KB, so reads stay small and run side
    // by side. Each keeps what it found even when another fails.
    const failed: string[] = [];
    const chunks: string[][] = [];
    for (let start = 0; start < missing.length; start += MEMBER_COUNT_CHUNK)
      chunks.push(missing.slice(start, start + MEMBER_COUNT_CHUNK));
    const read = async (ids: string[]) => {
      const events = await relay.read(
        [
          {
            kinds: [39002],
            authors: [relay.relayAuthor],
            "#d": ids,
            limit: ids.length,
          },
        ],
        {
          ...(settings?.signal ? { signal: settings.signal } : {}),
          // On screen now, so it doesn't queue behind background lookups.
          priority: "foreground",
          fresh: true,
        },
      );
      if (
        settings?.signal?.aborted ||
        this.disposed ||
        generation !== this.epoch
      )
        return;
      const latest = new Map<string, RelayEvent>();
      for (const event of events) {
        const id = tag(event, "d");
        if (
          event.kind === 39002 &&
          event.pubkey === relay.relayAuthor &&
          id &&
          ids.includes(id)
        )
          latest.set(id, newer(latest.get(id), event));
      }
      for (const [id, event] of latest) {
        const count = new Set(
          event.tags.flatMap(([name, value]) =>
            name === "p" && value ? [value] : [],
          ),
        ).size;
        counts.set(id, { count, at: now() });
        answer.set(id, count);
      }
    };
    await Promise.all(
      chunks.map((ids) => read(ids).catch(() => failed.push(...ids))),
    );
    settings?.signal?.throwIfAborted();
    if (this.disposed || generation !== this.epoch)
      throw new DOMException("Stale member counts", "AbortError");
    return { counts: answer, failed };
  }

  protected async searchPublic(
    query: string,
    settings?: ReadOptions & {
      limit?: number;
      exact?: boolean;
      progress?: ((found: PublicChannelSearch) => void) | undefined;
    },
    recover = true,
  ): Promise<PublicChannelSearch> {
    const { transport, discovery, options } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    const needle = query.trim().toLowerCase().replace(/^#/, "");
    if (!needle) return { channels: [], partial: false };
    if (this.list.status !== "ready")
      throw new Error("Channel list is not ready for channel search");
    const generation = this.epoch;
    // Candidates only: `resolve` below re-reads each match, so a reused page
    // never grants access by itself.
    const entry = this.currentPublicDirectory(transport, generation);
    const signal = settings?.signal;
    const limit = settings?.limit ?? 8;
    const resolved = new Set<string>();
    const refreshRequired = new ReadError(
      "unavailable",
      "Public channel directory changed during search",
    );
    // Ranks the pages read so far. Exact resolution, not a page, owns access:
    // it re-reads the signed metadata and the viewer roster for each match
    // before granting a preview. The final answer re-reads every match; pages
    // in flight resolve at most `limit` channels in all and leave every
    // search in flight, and one that joins later (`in:team data` runs two),
    // one response byte budget for its final answer, so a long read
    // cannot fill discovery or crowd out a better match on a later page.
    const answer = async (final: boolean, readSignal?: AbortSignal) => {
      // Saved names are candidates only: each match still resolves freshly.
      // Only the new scan contributes to the final answer.
      const latest = this.latestPublicMetadata(
        entry.events,
        !final ? entry.previous : undefined,
      );
      const candidates = [...latest.entries()]
        .flatMap(([id, event]) => {
          const name = metadataName(event);
          // Rank last: it is the costly check.
          const rank =
            name &&
            openMetadata(event) &&
            !event.tags.some(
              ([key, value]) => key === "archived" && value === "true",
            ) &&
            !discovery.authorized(id)
              ? publicRank(name, needle, settings?.exact)
              : undefined;
          return name && rank !== undefined ? [{ id, name, rank }] : [];
        })
        // Best match first before the cut, so an exact name is never dropped.
        .sort(
          (a, b) =>
            a.rank - b.rank ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        );
      const ids = candidates.slice(0, limit).map(({ id }) => id);
      const unresolved = final
        ? ids
        : ids
            .filter((id) => !resolved.has(id))
            .slice(
              0,
              discovery.byteHeadroom() - this.publicSearchReserve >=
                PUBLIC_CHANNEL_RESERVE_BYTES * 2
                ? Math.max(0, limit - resolved.size)
                : 0,
            );
      if (unresolved.length) {
        await this.resolve(unresolved, {
          ...settings,
          ...(readSignal ? { signal: readSignal } : {}),
          viewerLookup: true,
        });
        const stale = new Set(
          unresolved.filter((id) => {
            const current = discovery.metadataVersion(id);
            const candidate = latest.get(id);
            return (
              !current ||
              !candidate ||
              !openMetadata(current) ||
              hasTag(current, "archived", "true") ||
              metadataName(current) !== metadataName(candidate)
            );
          }),
        );
        if (stale.size) {
          // Exact reads can beat directory pages. Retain their signed newer
          // versions, and never discard a newer page that landed meanwhile.
          const kept = this.latestPublicMetadata(entry.events);
          for (const id of stale) {
            const current = discovery.metadataVersion(id);
            const landed = kept.get(id);
            const candidate = latest.get(id);
            if (current) kept.set(id, newer(landed, newer(candidate, current)));
            else if (
              !landed ||
              !candidate ||
              newer(candidate, landed).id === candidate.id
            )
              kept.delete(id);
          }
          // Keep the in-flight array: subsequent pages append here.
          entry.events.splice(0, entry.events.length, ...kept.values());
          for (const id of stale) entry.previous?.delete(id);
          if (final && entry.incremental) {
            entry.reconcile = true;
            // Only the answer that found stale candidates needs to restart.
            // Avoid an unbounded tail that could consume discovery capacity.
            throw refreshRequired;
          }
        }
        for (const id of unresolved) resolved.add(id);
      }
      // A better match past the budget does not hide the rows already shown.
      return (final ? ids : candidates.map(({ id }) => id))
        .flatMap((id) => {
          const channel = resolved.has(id) && this.previewable(id);
          return channel &&
            publicRank(channel.name, needle, settings?.exact) !== undefined
            ? [channel]
            : [];
        })
        .slice(0, limit);
    };
    signal?.throwIfAborted();
    const aborted = new Promise<never>((_, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
    // A search that joins a read in flight ranks its landed pages at once.
    let page =
      entry.events.length || entry.previous?.size
        ? Promise.resolve()
        : entry.page;
    this.publicSearchReserve += PUBLIC_CHANNEL_RESERVE_BYTES;
    try {
      for (;;) {
        const result = await Promise.race([
          entry.read,
          page.then(() => undefined),
          aborted,
        ]);
        if (this.disposed || generation !== this.epoch)
          throw new DOMException("Stale channel search", "AbortError");
        if (result) {
          const channels = await answer(true);
          signal?.throwIfAborted();
          if (this.disposed || generation !== this.epoch)
            throw new DOMException("Stale channel search", "AbortError");
          this.recentPublic = { generation, ids: channels.map(({ id }) => id) };
          return { channels, partial: result.partial };
        }
        // A page that lands while this one is ranked wakes the next turn at once.
        page = entry.page;
        if (settings?.progress) {
          const provisional = new AbortController();
          try {
            const channels = await Promise.race([
              answer(false, provisional.signal).catch(() =>
                entry.read.then(() => undefined),
              ),
              entry.read.then(
                () => undefined,
                () => new Promise<never>(() => {}),
              ),
              aborted,
            ]);
            // A completed directory supersedes provisional work and its errors.
            if (!channels) continue;
            // Kept for the next keystroke too: its fallback would otherwise lose
            // these rows until its own first page resolves.
            if (generation === this.epoch)
              this.recentPublic = {
                generation,
                ids: channels.map(({ id }) => id),
              };
            signal?.throwIfAborted();
            settings.progress({ channels, partial: false });
          } finally {
            provisional.abort();
          }
        }
      }
    } catch (error) {
      if (
        !this.disposed &&
        !signal?.aborted &&
        (error === refreshRequired ||
          (isAbort(error) &&
            generation !== this.epoch &&
            this.revokedEpoch === this.epoch))
      ) {
        // One local invalidation restarts immediately. Further changes use
        // the existing retry owner; network failures keep its normal backoff.
        if (recover) return this.searchPublic(query, settings, false);
        throw refreshRequired;
      }
      throw error;
    } finally {
      this.publicSearchReserve -= PUBLIC_CHANNEL_RESERVE_BYTES;
    }
  }

  /** NIP-CL lookup: the channels `creator` made with `label`, oldest first.
   * The page only names candidates; `resolve` re-reads each one before it
   * becomes readable through `get`. Matches never enter `list()`. */
  protected async findLabeled(
    query: Readonly<{ creator: string; label: string }>,
    settings?: ChannelReadOptions,
  ): Promise<readonly ChannelSummary[]> {
    const { transport, discovery, options } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly)
      throw new Error("Relay is unavailable");
    // An old relay ignores the label filter; "none found" would be a guess.
    if (!transport.channelIdentity) throw channelIdentityUnsupported();
    if (!/^[0-9a-f]{64}$/.test(query.creator))
      throw new Error("Choose a valid channel creator.");
    channelLabelTags([query.label]);
    const generation = this.epoch;
    const events = await transport.read(
      [
        {
          kinds: [39000],
          ...(settings?.consistency
            ? { consistency: settings.consistency }
            : {}),
          authors: [transport.relayAuthor],
          "#P": [query.creator],
          "#t": [query.label],
          limit: LABELED_CHANNEL_PAGE,
        },
      ],
      { ...settings, fresh: true },
    );
    settings?.signal?.throwIfAborted();
    if (this.disposed || generation !== this.epoch)
      throw new DOMException("Stale channel lookup", "AbortError");
    // Check the relay's answer: only relay-signed metadata whose creator and
    // labels match. A label alone proves nothing; the creator tag does.
    const ids = [
      ...new Set(
        events.flatMap((event) => {
          const id = tag(event, "d");
          const identity = channelIdentity(event);
          return event.kind === 39000 &&
            event.pubkey === transport.relayAuthor &&
            id &&
            identity.creator === query.creator &&
            identity.labels.includes(query.label)
            ? [id]
            : [];
        }),
      ),
    ];
    if (ids.length)
      await this.resolve(ids, { ...settings, viewerLookup: true }, true);
    if (this.disposed || generation !== this.epoch)
      throw new DOMException("Stale channel lookup", "AbortError");
    return ids
      .flatMap((id) => {
        const channel = discovery.get(id);
        return channel &&
          channel.creator === query.creator &&
          channel.labels?.includes(query.label)
          ? [channel]
          : [];
      })
      .sort(compareChannelAge);
  }

  /** An open channel's current read-only preview, as name search admits it. */
  protected previewable(id: string) {
    const { discovery } = this;

    const channel = discovery?.get(id);
    return channel?.readOnly &&
      !discovery?.authorized(id) &&
      !channel.archived &&
      !channel.cached
      ? channel
      : undefined;
  }

  protected matchPublic(
    query: string,
    settings?: { exact?: boolean },
  ): readonly ChannelSummary[] {
    const needle = query.trim().toLowerCase().replace(/^#/, "");
    if (
      !needle ||
      this.disposed ||
      this.recentPublic?.generation !== this.epoch
    )
      return [];
    return this.recentPublic.ids
      .flatMap((id) => {
        const channel = this.previewable(id);
        const rank =
          channel && publicRank(channel.name, needle, settings?.exact);
        return channel && rank !== undefined ? [{ channel, rank }] : [];
      })
      .sort((a, b) => a.rank - b.rank)
      .map(({ channel }) => channel);
  }
}
