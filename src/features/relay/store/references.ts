import { viewerMember } from "../membership";
import { ReadError } from "../errors";
import type { ChannelReference } from "../contracts";
import { metadataName, openMetadata } from "../discovery";
import { hasTag, tag } from "../events";
import { REFERENCE_TTL, REFERENCE_RETRY } from "./helpers";
import { ChannelStoreCache } from "./cache";

/** Channel references named in messages, looked up on demand, and restore. */
export abstract class ChannelStoreReferences extends ChannelStoreCache {
  protected currentReferences() {
    const { references } = this;

    if (references.generation !== this.epoch) {
      references.generation = this.epoch;
      references.withheld.clear();
      references.retryAt.clear();
      references.queue.clear();
      references.pending.clear();
      // A queued microtask from the old epoch drops its batch.
      references.scheduled = false;
    }
    return references;
  }

  /** Cache and access resets drop every answer. Mounted links still show the
   * old one until notified, and an in-flight lookup's reply is dropped, so
   * notify them and look their channels up again. */
  protected resetReferences() {
    const { demand } = this;

    this.currentReferences();
    if (this.referenceWake) clearTimeout(this.referenceWake.timer);
    this.referenceWake = undefined;
    this.setList(this.list, true);
    for (const id of demand.keys()) this.lookUpReference(id);
    this.wakeReferences();
  }

  protected describeReference(id: string): ChannelReference {
    const { discovery } = this;

    const channel = discovery?.get(id);
    if (channel) {
      const joined = !!discovery && viewerMember(channel, discovery.viewer);
      return {
        state: "found",
        name: channel.name,
        ...(channel.description ? { description: channel.description } : {}),
        ...(channel.channelType ? { channelType: channel.channelType } : {}),
        private: !!channel.private,
        hidden: !!channel.hidden,
        archived: !!channel.archived,
        joined: !!joined,
        ...(channel.members?.length ? { members: channel.members.length } : {}),
      };
    }
    const state = this.currentReferences();
    const looking = state.queue.has(id) || state.pending.has(id);
    // A public channel the viewer has left: its signed open metadata stays
    // public even while discovery denies reading it as a member, until a
    // lookup confirms it is still open.
    const event = discovery?.metadataVersion(id);
    const name = event && openMetadata(event) && metadataName(event);
    if (event && name) {
      const type = tag(event, "t");
      const about = tag(event, "about");
      return {
        state: "found",
        name,
        ...(about ? { description: about } : {}),
        ...(type === "stream" || type === "forum" ? { channelType: type } : {}),
        private: false,
        hidden: false,
        archived: hasTag(event, "archived", "true"),
        joined: false,
        readable: false,
        ...(state.withheld.has(id) ? { answered: true as const } : {}),
        ...(looking ? { looking: true as const } : {}),
      };
    }
    return state.withheld.has(id)
      ? { state: "withheld" }
      : looking
        ? { state: "looking" }
        : { state: "unknown" };
  }

  /** When a demanded reference may be looked up again: its withheld answer
   * expires, or its backoff ends. */
  protected referenceDue(id: string) {
    const state = this.currentReferences();
    const checked = state.withheld.get(id);
    return Math.max(
      checked === undefined ? 0 : checked + REFERENCE_TTL,
      state.retryAt.get(id) ?? 0,
    );
  }

  /** One timer for the earliest demanded recheck. */
  protected wakeReferences() {
    const { demand, now } = this;

    if (this.disposed) return;
    let at = Number.POSITIVE_INFINITY;
    for (const id of demand.keys()) {
      const due = this.referenceDue(id);
      if (due > now()) at = Math.min(at, due);
    }
    if (this.referenceWake && this.referenceWake.at <= at) return;
    if (this.referenceWake) clearTimeout(this.referenceWake.timer);
    this.referenceWake = undefined;
    if (at === Number.POSITIVE_INFINITY) return;
    this.referenceWake = {
      at,
      timer: setTimeout(() => {
        this.referenceWake = undefined;
        for (const id of demand.keys()) this.lookUpReference(id);
        this.wakeReferences();
      }, at - now()),
    };
  }

  protected lookUpReference(id: string) {
    const { transport, discovery, options, now, listListeners } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly) return;
    // Discovery's admission, not a found name, decides: a left channel's
    // messages need a fresh lookup.
    if (this.list.status !== "ready") return;
    // A known channel needs no lookup, but a link names it in the viewer's
    // own traffic, as the lookup would have had it been unknown.
    if (discovery.get(id)) return transport.resolved?.([id]);
    const state = this.currentReferences();
    if (
      state.queue.has(id) ||
      state.pending.has(id) ||
      now() < this.referenceDue(id)
    )
      return;
    state.queue.add(id);
    if (state.scheduled) return;
    state.scheduled = true;
    // `state` is shared across epochs; this batch belongs to this one.
    const generation = this.epoch;
    queueMicrotask(() => {
      if (generation !== this.epoch) return;
      state.scheduled = false;
      const ids = [...state.queue];
      state.queue.clear();
      // `resolve` bounds one exact read to 128 channels.
      for (let start = 0; start < ids.length; start += 128) {
        const batch = ids.slice(start, start + 128);
        for (const id of batch) state.pending.add(id);
        this.resolve(batch, {
          priority: "background",
          viewerLookup: true,
        }).then(
          () => {
            if (generation !== this.epoch) return;
            for (const id of batch) {
              state.pending.delete(id);
              state.retryAt.delete(id);
              if (discovery?.get(id)) state.withheld.delete(id);
              else state.withheld.set(id, now());
            }
            this.setList(this.list, true);
            this.wakeReferences();
          },
          (error: unknown) => {
            if (generation !== this.epoch) return;
            const wait = Math.max(
              REFERENCE_RETRY,
              error instanceof ReadError ? (error.retryAfterMs ?? 0) : 0,
            );
            for (const id of batch) {
              state.pending.delete(id);
              state.retryAt.set(id, now() + wait);
            }
            // Arm the retry first, so a throwing listener can't skip it.
            this.wakeReferences();
            // Its links stop waiting through the backoff.
            this.notify(listListeners);
          },
        );
      }
      // Their links now wait for these answers, once per batch and after the
      // reads start. A withheld answer stays on screen while it is rechecked.
      if (ids.some((id) => !state.withheld.has(id))) this.notify(listListeners);
    });
  }

  protected referChannel(id: string) {
    const { demand } = this;

    demand.set(id, (demand.get(id) ?? 0) + 1);
    this.lookUpReference(id);
    // A link remounted during a backoff or a withheld answer's lifetime is
    // suppressed above; it still needs the wake-up at that deadline.
    this.wakeReferences();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (demand.get(id) ?? 1) - 1;
      if (count) demand.set(id, count);
      else demand.delete(id);
    };
  }

  protected restore() {
    const { prepared, persistence, options } = this;

    if (!prepared || !persistence) return Promise.resolve();
    // A reload skips the saved roster but keeps the profile mirror, which
    // only a restore lets it write.
    this.startup ??= options.revalidate
      ? this.restoreProfiles()
      : this.restoreStartup();
    return this.startup;
  }
}
