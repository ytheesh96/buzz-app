import type { ReadFilter } from "../events";
import { isTransientFailure, ReadError, readErrorKind } from "../errors";
import type { Catchup } from "./types";
import { RelaySessionInterests } from "./interests";

/** Channel demand and catch-up. */
export abstract class RelaySessionCatchup extends RelaySessionInterests {
  protected isChannelHead(filters: readonly ReadFilter[], channelId: string) {
    return filters.some(
      (filter) =>
        filter["#h"]?.includes(channelId) &&
        // Unread evidence also contains this channel, but is not a timeline head.
        filter.top_level === true &&
        filter.until === undefined &&
        filter.depth_limit === undefined &&
        filter.kinds?.includes(9),
    );
  }

  protected demandChannel(channelId: string): boolean {
    const { requests } = this;

    if (this.closed) return false;
    this.updateInterests();
    const job = this.catchups.get(channelId);
    if (
      !job ||
      job.generation !== this.liveGeneration ||
      job.state === "verified"
    )
      return false;
    if (job.retryAt && performance.now() < job.retryAt) {
      this.channels.catchUpFailed(channelId, job.error);
      return true;
    }
    if (job.state !== "pending") {
      job.state = "pending";
      job.error = undefined;
      this.channels.catchUpQueued(channelId);
      this.catchupQueue.add(channelId);
      this.publishLive();
    }
    if (this.catchupRunning.has(channelId))
      requests.promote((filters) => this.isChannelHead(filters, channelId));
    queueMicrotask(() => void this.catchUpNext());
    return true;
  }

  protected catchUpNext() {
    if (this.closed) return;
    // One retained catch-up at a time. Only the selected channel can use a
    // second slot; background recovery never drains the roster in parallel.
    while (this.catchupQueue.size && this.catchupRunning.size < 2) {
      const demanded = this.channels.demandedChannels();
      const channelId = this.catchupRunning.size
        ? demanded
            .slice(0, 1)
            .find(
              (id) => this.catchupQueue.has(id) && !this.catchupRunning.has(id),
            )
        : (demanded.find((id) => this.catchupQueue.has(id)) ??
          this.catchupQueue.values().next().value);
      if (!channelId) return;
      this.catchupQueue.delete(channelId);
      const job = this.catchups.get(channelId);
      if (
        !job ||
        job.generation !== this.liveGeneration ||
        !this.channels.canAccess(channelId)
      )
        continue;
      this.catchupRunning.set(channelId, job);
      void this.catchUpChannel(channelId, job);
    }
  }

  protected async catchUpChannel(channelId: string, job: Catchup) {
    const { requests } = this;

    const valid = () =>
      !this.closed &&
      job.generation === this.liveGeneration &&
      this.catchups.get(channelId) === job;
    try {
      // A pre-establishment finite read cannot satisfy the handoff obligation.
      requests.invalidate((filters) => this.isChannelHead(filters, channelId));
      const verified = await this.channels.catchUp(channelId);
      if (valid()) job.state = verified ? "verified" : "deferred";
    } catch (error) {
      if (!valid()) return;
      job.state = readErrorKind(error) === "cancelled" ? "deferred" : "error";
      job.error = job.state === "error" ? String(error) : undefined;
      job.transient = isTransientFailure(error);
      if (error instanceof ReadError && error.retryAfterMs !== undefined) {
        job.retryAt = performance.now() + error.retryAfterMs;
        // Keep lightweight obligations, not paced requests inside reader deadlines.
        for (const id of this.catchupQueue) {
          const queued = this.catchups.get(id);
          if (queued) {
            queued.state = "error";
            queued.error = job.error;
            queued.transient = job.transient;
            queued.retryAt = job.retryAt;
            this.channels.catchUpFailed(id, error);
          }
        }
        this.catchupQueue.clear();
      }
    } finally {
      if (this.catchupRunning.get(channelId) === job)
        this.catchupRunning.delete(channelId);
      this.publishLive();
      this.catchUpNext();
    }
  }
}
