import type { RelayEvent } from "../events";
import { RelaySessionObject } from "./object";

/** Preview revalidation, roster refresh and membership hint confirmation. */
export abstract class RelaySessionRoster extends RelaySessionObject {
  protected revalidatePreviews(ids: readonly string[]) {
    const { channels, lifetime } = this;

    if (!channels.queries.resolve) return;
    for (let start = 0; start < ids.length; start += 128) {
      this.previewChecks++;
      void channels.queries
        .resolve(ids.slice(start, start + 128), { signal: lifetime.signal })
        // A failed/cancelled lookup stays suspended until fresh signed
        // metadata arrives. Session recovery retries it; it is not a denial.
        .catch(() => {})
        .finally(() => {
          this.previewChecks--;
          this.publishLive();
        });
    }
    if (ids.length) this.publishLive();
  }

  protected refreshRoster(strong = false) {
    const { timers } = this;

    if (this.closed) return;
    this.strongRosterRefresh ||=
      strong || this.hintQueue.size > 0 || this.hintReads.size > 0;
    // The full pass covers every grant still waiting for its exact read.
    this.rosterOwesGrants ||= this.hintQueue.size > 0;
    this.hintQueue.clear();
    if (this.rosterTimer) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      this.rosterTimer = undefined;
      const consistency = this.strongRosterRefresh
        ? { consistency: "strong" as const }
        : {};
      this.strongRosterRefresh = false;
      if (!this.closed) this.channels.queries.refreshList?.(consistency);
    }, 0);
    this.rosterTimer = timer;
    timers.add(timer);
  }

  protected held(id: string) {
    const { channels } = this;

    const summary = channels.queries.get?.(id);
    return !!summary && !summary.cached && channels.canParticipate(id);
  }

  /** Retire every queued and in-flight exact confirmation. Retirement is
   * intentional, so unlike a failed lookup it schedules no fallback; the
   * superseding full pass, establishment or Retry owns recovery. */
  protected retireHintConfirmations() {
    this.hintQueue.clear();
    for (const controller of new Set(this.hintReads.values()))
      controller.abort();
    this.hintReads.clear();
  }

  /** A cache clear, a disconnect or a list that leaves ready drops hints with
   * the rest of the session's reader work, before a queued batch's timer can
   * dispatch it into the new epoch. Transfer their writer requirement to the
   * store without scheduling work: a ready commit must not hide a failed
   * discovery, and the next establishment's full pass or Retry owns recovery. */
  protected dropHintConfirmations() {
    const { hintQueue, hintReads, channels } = this;

    if (hintQueue.size > 0 || hintReads.size > 0)
      channels.requireStrongListRead();
    this.rosterOwesGrants = false;
    this.retireHintConfirmations();
  }

  /** A full pass that starts after an exact read was issued supersedes that
   * confirmation: a delayed grant must not land on a roster a newer complete
   * read already settled. The pass inherits the grants it retired. A verified
   * roster settles them and a failed one keeps its error for deliberate Retry,
   * but a pass interrupted by a concurrent revocation ends deferred having
   * settled nothing, so it reruns instead of leaving those grants to Retry,
   * another hint or a reconnect. */
  protected settleHintConfirmations(strong = false) {
    const { state } = this.channels.roster();
    if (state === "pending") {
      this.rosterOwesGrants ||=
        this.hintQueue.size > 0 || this.hintReads.size > 0;
      this.retireHintConfirmations();
      // A replica pass cannot settle the writer-backed confirmations it retired.
      if (this.rosterOwesGrants && !strong) this.refreshRoster(true);
    } else if (state === "deferred" && this.rosterOwesGrants)
      this.refreshRoster(true);
    else this.rosterOwesGrants = false;
  }

  protected confirmMembershipHints(hints: readonly RelayEvent[]) {
    const { channels, hintQueue, timers } = this;

    for (const hint of hints) {
      const destinations = hint.tags.filter(([name]) => name === "h");
      const id = destinations[0]?.[1];
      // Held channels include unarchive/re-add hints; resolve skips them.
      // An exact lookup may extend a ready list, never certify initial discovery.
      // A full pass already scheduled covers every grant in the same burst.
      if (
        hint.kind !== 44100 ||
        destinations.length !== 1 ||
        !id ||
        this.rosterTimer !== undefined ||
        channels.queries.list().status !== "ready" ||
        this.held(id)
      ) {
        this.refreshRoster(true);
        return;
      }
      hintQueue.add(id);
    }
    if (!hintQueue.size || this.hintTimer) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      this.hintTimer = undefined;
      this.confirmQueuedHints();
    }, 0);
    this.hintTimer = timer;
    timers.add(timer);
  }

  protected confirmQueuedHints() {
    const { hintQueue, hintReads, channels, lifetime } = this;

    const wanted = [...hintQueue].filter((id) => !hintReads.has(id));
    hintQueue.clear();
    if (this.closed || !wanted.length) return;
    if (channels.queries.list().status !== "ready") {
      this.refreshRoster(true);
      return;
    }
    const cleared = this.cacheClearEpoch;
    const generation = this.liveGeneration;
    const current = () =>
      !this.closed &&
      cleared === this.cacheClearEpoch &&
      generation === this.liveGeneration;
    for (let start = 0; start < wanted.length; start += 128) {
      const batch = wanted.slice(start, start + 128);
      const controller = new AbortController();
      for (const id of batch) hintReads.set(id, controller);
      // Only a genuine lookup failure or a channel still not held falls back to
      // the full pass. A retired confirmation was superseded on purpose.
      const intact = () => current() && !controller.signal.aborted;
      void (
        channels.queries.resolve?.(batch, {
          consistency: "strong",
          signal: AbortSignal.any([lifetime.signal, controller.signal]),
        }) ?? Promise.resolve()
      )
        .then(() => {
          if (intact() && !batch.every(this.held.bind(this)))
            this.refreshRoster(true);
        })
        .catch(() => {
          if (intact()) this.refreshRoster(true);
        })
        .finally(() => {
          for (const id of batch)
            if (hintReads.get(id) === controller) hintReads.delete(id);
          if (current()) this.publishLive();
        });
    }
  }
}
