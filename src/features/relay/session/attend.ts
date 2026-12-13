import { freezeArray } from "../../../shared/freeze-array.ts";
import { RelaySessionFeeds } from "./feeds";

/** Control listeners, attended channels, and live view publication. */
export abstract class RelaySessionAttend extends RelaySessionFeeds {
  protected listenForControl() {
    const { controlListeners } = this;
    return this.traffic?.controlAgents?.([
      ...new Set([...controlListeners].flatMap(({ agents }) => [...agents])),
    ]);
  }

  protected knownToViewer(id: string) {
    this.viewerKnown.add(id);
    this.learnedForAgents.delete(id);
  }

  /** An agents' read of a channel the session does not know now. */
  protected learnedByAgents(id: string) {
    if (!this.viewerKnown.has(id) && !this.channels.queries.get?.(id))
      this.learnedForAgents.add(id);
  }

  /** Forgets the reads made, and any wait for them, so channels still
   * unknown are read again; a reconnect or new `attend` also starts the wait
   * over from `ATTEND_RETRY_MS`. */
  protected retryAttended(restart = true) {
    const { timers } = this;

    if (this.attendRetry) {
      clearTimeout(this.attendRetry);
      timers.delete(this.attendRetry);
      this.attendRetry = undefined;
    }
    this.attendChecked.clear();
    if (restart) this.attendDelay = this.ATTEND_RETRY_MS;
  }

  protected retryAttendedLater() {
    const { timers } = this;

    if (this.closed || this.attendRetry) return;
    const delay = this.attendDelay;
    this.attendDelay = Math.min(delay * 2, this.ATTEND_RETRY_MAX_MS);
    this.attendRetry = setTimeout(() => {
      this.retryAttended(false);
      this.updateInterests();
    }, delay);
    timers.add(this.attendRetry);
  }

  /** Reads the metadata of attended channels not known. Only into a ready
   * list: a lookup may extend one, never stand in for initial discovery. A
   * channel still unknown after its read, because the read failed or found
   * nothing the viewer may read, is read again after a wait that doubles up
   * to `ATTEND_RETRY_MAX_MS`, or once discovery is after a reconnect: it may
   * have turned public since. So is one that becomes unknown again, as when
   * newer metadata makes it private. */
  protected resolveAttended() {
    const { lifetime } = this;

    const resolve = this.channels.queries.resolve;
    if (
      this.closed ||
      !resolve ||
      this.channels.queries.list().status !== "ready"
    )
      return;
    const unknown = [...new Set([...this.attended].flat())].filter(
      (id) => !this.channels.queries.get?.(id),
    );
    for (const id of this.attendChecked)
      if (this.channels.queries.get?.(id)) this.attendChecked.delete(id);
    if (!unknown.length) this.attendDelay = this.ATTEND_RETRY_MS;
    if (
      unknown.some(
        (id) => this.attendChecked.has(id) && !this.attendReading.has(id),
      )
    )
      this.retryAttendedLater();
    // One whose read is still in flight is checked by that read: a new
    // attendance or a retry must not queue a second read of it.
    const fresh = unknown.filter(
      (id) => !this.attendChecked.has(id) && !this.attendReading.has(id),
    );
    for (const id of unknown) this.attendChecked.add(id);
    for (const id of fresh) {
      this.attendReading.add(id);
      this.learnedByAgents(id);
    }
    for (let start = 0; start < fresh.length; start += 128) {
      const queued = fresh.slice(start, start + 128);
      const lookUp = () => {
        // A channel no attendance wants now, or known since, is not read:
        // its batch would delay the reads that current watches wait for.
        // A skipped channel keeps its agents-only mark: another agents' read
        // may share it, and a viewer's lookup or join clears it.
        const wanted = new Set([...this.attended].flat());
        const batch = queued.filter(
          (id) => wanted.has(id) && !this.channels.queries.get?.(id),
        );
        for (const id of queued)
          if (!batch.includes(id)) this.attendReading.delete(id);
        if (!batch.length) return Promise.resolve();
        // In the background lane, so an interactive read never waits behind it.
        return resolve(batch, {
          signal: lifetime.signal,
          priority: "background",
        })
          .catch(() => {})
          .finally(() => {
            for (const id of batch) this.attendReading.delete(id);
            this.updateInterests();
          });
      };
      this.attendLookups = this.attendLookups.then(lookUp, lookUp);
    }
  }

  protected publishLive() {
    if (this.closed) return;
    const suspended = this.channels.suspendedPreviews().length > 0;
    this.liveView = Object.freeze({
      ...this.liveSnapshot,
      ...(suspended
        ? {
            error: "Public preview access needs rechecking.",
          }
        : {}),
      roster: this.channels.roster(),
      heads: freezeArray(
        [...this.catchups].map(([channelId, { state, error, transient }]) =>
          Object.freeze({
            channelId,
            state,
            ...(error ? { error } : {}),
            ...(error && transient ? { transient: true as const } : {}),
          }),
        ),
      ),
      ...(suspended
        ? { previews: this.previewChecks ? "checking" : "suspended" }
        : {}),
    });
    for (const listener of this.liveListeners) this.notify(listener);
  }

  /** Builds `live`; the constructor calls it in its original place. */
  protected createLive() {
    const { liveListeners, channels } = this;
    const store = this;
    return Object.freeze({
      snapshot: () => this.liveView,
      subscribe(listener: () => void) {
        liveListeners.add(listener);
        return () => {
          liveListeners.delete(listener);
        };
      },
      retry(background?: boolean) {
        channels.retryList();
        store.revalidatePreviews(channels.suspendedPreviews());
        for (const id of channels.demandedChannels()) store.demandChannel(id);
        // A reconnect wait is live's own spread; the recovery timer keeps it.
        if (!(background && store.liveView.status === "retrying"))
          store.traffic?.retry();
      },
    });
  }
}
