import {
  isWorkflowOperation,
  validateWorkflowEvent,
} from "../../workflows/protocol";
import { PRODUCT_FEEDBACK_KIND } from "../product-feedback";
import type { ReadFilter, EventData } from "../events";
import { accessOnce, eventVisibility } from "../event-access";
import { freezeArray } from "../../../shared/freeze-array.ts";
import { EMPTY_LOCAL_WRITES, isProfileFilter, isProfileRead } from "./helpers";
import { RelaySessionBasics } from "./basics";

/** Local evidence: retained events, owner-mention access, visibility of local
 * sends, and archive reads. */
export abstract class RelaySessionLocal extends RelaySessionBasics {
  protected rawLocal() {
    return this.writes?.local.snapshot() ?? EMPTY_LOCAL_WRITES;
  }

  protected retainedThreadEvent(id: string) {
    const { threads } = this;

    for (const thread of threads) {
      if (!this.canAccess(thread.channelId)) continue;
      const event = thread.event(id);
      if (event) return event;
    }
  }

  protected retainedThreadEvents() {
    const { threads } = this;

    return [...threads].flatMap((thread) =>
      this.canAccess(thread.channelId) ? thread.events() : [],
    );
  }

  protected retainedEvent(id: string) {
    return this.retainedThreadEvent(id) ?? this.retainedChannelEvent(id);
  }

  protected canReadRemote(id: string) {
    const { options } = this;
    return (
      !options.cachedOnly &&
      this.canAccess(id) &&
      !this.channels.queries.get?.(id)?.cached
    );
  }

  protected canConfirmOwnerMentions(id: string) {
    const { options } = this;

    if (
      this.closed ||
      this.revoking ||
      this.cacheClearing ||
      options.cachedOnly
    )
      return false;
    const channel = this.channels.queries.get?.(id);
    // The general history gate admits unknown channels during discovery.
    // Only confirmed sends in a known channel can become evidence.
    return (
      !!channel &&
      !channel.cached &&
      !channel.pending &&
      !channel.metadataPending &&
      this.canAccess(id)
    );
  }

  protected canReadOwnerMentions(id: string) {
    const { channels } = this;

    // HTTP can confirm a send during a socket drop. Keep that receipt locally
    // and withhold it until fresh channel metadata confirms read access.
    return (
      this.canConfirmOwnerMentions(id) &&
      !channels.queries.get?.(id)?.metadataCached
    );
  }

  protected localEvidence() {
    const raw = this.rawLocal();
    if (this.localIndex?.raw !== raw)
      this.localIndex = {
        raw,
        byId: new Map(raw.map(({ event }) => [event.id, event])),
      };
    return this.localIndex.byId;
  }

  protected visibility(events: readonly EventData[] = [], remote = false) {
    const { recent } = this;

    const local = this.localEvidence();
    const batch = new Map(events.map((event) => [event.id, event]));
    return eventVisibility(
      // Remote visibility filters one accept() batch and is never retained.
      // Remote access builds the channel's discovery summary: read it once.
      remote ? accessOnce(this.canReadRemote.bind(this)) : this.canAccess,
      // Retained view targets survive shared-cache eviction. They are evidence,
      // not an access grant: eventVisibility still checks every referenced target.
      (id) =>
        batch.get(id) ??
        local.get(id) ??
        recent.peek(id)?.event ??
        this.retainedEvent(id) ??
        this.unread.event(id),
    );
  }

  // Workflow deletions name an address, not a message. They can describe local
  // delivery without supplying source-channel evidence for the live/watch stream.
  protected ownWorkflowDeletion(event: EventData) {
    const { transport } = this;

    if (event.kind !== 5 || !isWorkflowOperation(event)) return false;
    try {
      const { channelId } = validateWorkflowEvent(
        event,
        transport?.viewer ?? "",
      );
      return this.canAccess(channelId);
    } catch {
      return false;
    }
  }

  protected local() {
    const raw = this.rawLocal();
    if (!raw.length) {
      this.shownLocal = EMPTY_LOCAL_WRITES;
      return this.shownLocal;
    }
    const visible = this.visibility();
    const next = raw.filter(
      ({ event }) =>
        event.kind !== PRODUCT_FEEDBACK_KIND &&
        (visible(event) || this.ownWorkflowDeletion(event)),
    );
    if (
      next.length !== this.shownLocal.length ||
      next.some((item, index) => item !== this.shownLocal[index])
    )
      this.shownLocal = freezeArray(next);
    return this.shownLocal;
  }

  /** Builds `localViews`; the constructor calls it in its original place. */
  protected createLocalViews() {
    const { writes } = this;
    return writes
      ? { snapshot: this.local.bind(this), subscribe: writes.local.subscribe }
      : undefined;
  }

  /** A profile read survives a channel access change, never a full cache clear. */
  protected profileReadSurvives(
    filters: readonly ReadFilter[],
    cleared: number,
  ) {
    return isProfileRead(filters) && cleared === this.cacheClearEpoch;
  }

  // Signed archive snapshots and role consent are relay-wide. Channel changes
  // and live-socket outages cannot retire their independent HTTP/IPC reads.
  protected isArchiveFilter(filter: ReadFilter) {
    const { transport } = this;
    return (
      !!transport?.archiveAuthority &&
      filter.kinds?.length === 1 &&
      (filter.kinds[0] === 13535 || filter.kinds[0] === 13534) &&
      filter.authors?.length === 1 &&
      filter.authors[0] === transport.archiveAuthority &&
      Object.keys(filter).every((key) =>
        ["kinds", "authors", "limit"].includes(key),
      )
    );
  }

  protected isArchiveRead(filters: readonly ReadFilter[]) {
    return (
      filters.some(this.isArchiveFilter.bind(this)) &&
      filters.every(
        (filter) => this.isArchiveFilter(filter) || isProfileFilter(filter),
      )
    );
  }
}
