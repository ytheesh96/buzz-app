import { channelRowKind, messagePreview } from "../membership";
import type { RelayEvent } from "../events";
import { createMediaPreparation } from "../media";
import { compareIds } from "../message-order";
import { freezeArray } from "../../../shared/freeze-array.ts";
import { EMPTY_ROWS } from "./helpers";
import { ChannelStoreQueries } from "./queries";

/** Accepting verified traffic, purging access, and disposal. */
export abstract class ChannelStoreTraffic extends ChannelStoreQueries {
  /** Verified traffic shares the same fold as reads and local intent. Window bounds remain read-owned. */
  protected accept(events: readonly RelayEvent[], liveDelivered = false) {
    const {
      transport,
      tails,
      heads,
      previewFolds,
      windows,
      foldOwners,
      local,
    } = this;

    if (this.disposed || !transport) return;
    const generation = this.epoch;
    const changedChannels = new Set(
      events.flatMap((event) =>
        event.tags.flatMap(([name, value]) =>
          name === "h" && value !== undefined ? [value] : [],
        ),
      ),
    );
    for (const channelId of changedChannels) {
      if (!this.authorized(channelId)) continue;
      const merged = new Map(
        (tails.peek(channelId)?.events ?? []).map((event) => [event.id, event]),
      );
      for (const event of events)
        if (event.tags.some((tag) => tag[0] === "h" && tag[1] === channelId))
          merged.set(event.id, event);
      const retained = [...merged.values()]
        .sort((a, b) => b.created_at - a.created_at || compareIds(a.id, b.id))
        .slice(0, 256);
      const previous = tails.peek(channelId);
      const head = heads.peek(channelId)?.events;
      const folded = previous && previewFolds.get(previous);
      // Events seen before leave the preview as their last fold found it.
      let inputs =
        folded &&
        folded.head === this.markHead(head) &&
        !this.ownersChanged(folded.owners) &&
        this.sameEvents(previous.events, retained)
          ? folded
          : undefined;
      let preview = previous?.preview;
      if (!windows.has(channelId) && !inputs) {
        const rows = this.foldChannelMessages(
          channelId,
          transport.relayAuthor,
          [
            ...new Map(
              [...(head ?? []), ...retained].map((event) => [event.id, event]),
            ).values(),
          ],
        );
        preview = messagePreview(rows);
        inputs = { owners: foldOwners.get(rows), head: this.markHead(head) };
      }
      const tail = { events: retained, preview };
      if (inputs) previewFolds.set(tail, inputs);
      tails.set(channelId, tail, this.tailBytes(tail));
    }
    for (const state of windows.values()) {
      if (this.disposed || generation !== this.epoch) return;
      if (!this.authorized(state.channelId)) continue;
      const ids = new Set(state.events.map((event) => event.id));
      const incomingIds = new Set<string>();
      const incoming: RelayEvent[] = [];
      let changed = true;
      while (changed && incomingIds.size < events.length) {
        changed = false;
        for (const event of events) {
          if (
            ids.has(event.id) ||
            incomingIds.has(event.id) ||
            !(
              channelRowKind(event.kind) ||
              [40003, 5, 9005, 7, 39005].includes(event.kind)
            )
          )
            continue;
          if (
            !event.tags.some(
              (tag) =>
                (tag[0] === "h" && tag[1] === state.channelId) ||
                (tag[0] === "e" &&
                  (ids.has(tag[1] ?? "") || incomingIds.has(tag[1] ?? ""))),
            )
          )
            continue;
          // Rows above a detached segment would show past its gap.
          if (
            state.ceiling !== undefined &&
            channelRowKind(event.kind) &&
            event.created_at >= state.ceiling
          ) {
            state.above?.set(event.id, event);
            continue;
          }
          incoming.push(event);
          incomingIds.add(event.id);
          changed = true;
        }
      }
      if (!incoming.length) continue;
      const localIds = new Set(
        (local?.snapshot() ?? []).map((item) => item.event.id),
      );
      const merged = [...state.events, ...incoming];
      // A full window drops its oldest rows; older pages read them again. An
      // older page in flight lands below the rows held and slides the window
      // within its budget then: trimming under it would cancel it each time.
      const retained = state.snapshot.loadingOlder
        ? merged
        : this.trimOldest(state, merged, localIds);
      const trimmed = retained.length < merged.length;
      const retainedIds = trimmed
        ? new Set(retained.map((event) => event.id))
        : undefined;
      if (retainedIds) {
        for (const id of state.traffic.keys())
          if (!retainedIds.has(id)) state.traffic.delete(id);
      }
      for (const event of incoming)
        if (!retainedIds || retainedIds.has(event.id))
          state.traffic.set(event.id, event);
      state.events = retained;
      this.setWindow(
        state,
        trimmed
          ? { hasMore: true, historyLimited: false, loadingOlder: false }
          : {},
      );
      if (this.disposed || generation !== this.epoch) return;
      // Live events reach everyone at once. Spread the resulting profile reads.
      void this.fetchProfiles(
        state.snapshot.rows.slice(-12),
        undefined,
        liveDelivered,
      );
    }
    for (const channelId of changedChannels) {
      const tail = tails.peek(channelId);
      const state = windows.get(channelId);
      if (tail && state) {
        // A detached window shows an older segment; live messages still
        // move its preview.
        if (state.ceiling !== undefined)
          state.preview =
            messagePreview(
              this.foldChannelMessages(channelId, transport.relayAuthor, [
                ...(heads.peek(channelId)?.events ?? []),
                ...tail.events,
              ]),
            ) ?? state.preview;
        const next = { ...tail, preview: state.preview };
        tails.set(channelId, next, this.tailBytes(next));
      }
    }
    this.setPreviews(changedChannels);
  }

  /** Re-evaluate retained channel inputs at the session's access boundary, not
   * only the revoked channel: an auxiliary may reference several channels. */
  protected purgeAccess(
    visible: (events: readonly RelayEvent[]) => readonly RelayEvent[],
  ) {
    const {
      creationReads,
      warmCandidates,
      controllers,
      heads,
      transport,
      tails,
      windows,
      persistence,
      queries,
    } = this;

    const hadHydration = this.hydration !== undefined;
    this.epoch++;
    for (const [id, read] of creationReads)
      if (!read.complete || !this.authorized(id)) creationReads.delete(id);
    this.revokedEpoch = this.epoch;
    this.hydration = undefined;
    this.revealHydration?.();
    this.initialHydration = new Promise<void>((resolve) => {
      this.revealHydration = resolve;
    });
    for (const id of this.warmEligible)
      if (!this.authorized(id)) {
        this.warmEligible.delete(id);
        warmCandidates.delete(id);
      }
    this.media.dispose();
    this.media = createMediaPreparation();
    for (const controller of controllers) controller.abort();
    for (const [id, head] of heads.entries()) {
      if (!transport || !this.authorized(id)) {
        heads.delete(id);
        continue;
      }
      const events = visible(head.events);
      if (events.length !== head.events.length)
        heads.set(id, {
          ...head,
          events,
          rows: freezeArray(
            this.foldChannelMessages(id, transport.relayAuthor, events),
          ),
        });
    }
    for (const [id, tail] of tails.entries()) {
      if (!transport || !this.authorized(id)) {
        tails.delete(id);
        continue;
      }
      const events = visible(tail.events);
      tails.set(id, {
        events,
        preview: messagePreview(
          this.foldChannelMessages(id, transport.relayAuthor, [
            ...(heads.peek(id)?.events ?? []),
            ...events,
          ]),
        ),
      });
    }
    for (const state of [...windows.values()]) {
      if (!this.authorized(state.channelId)) {
        state.generation++;
        state.controller?.abort();
        state.controller = undefined;
        state.events = [];
        state.notices.clear();
        state.noticeCursor = undefined;
        state.traffic.clear();
        this.setWindow(state, {
          rows: EMPTY_ROWS,
          loadingOlder: false,
          status: "idle",
        });
        continue;
      }
      state.generation++;
      state.controller?.abort();
      state.controller = undefined;
      state.events = visible([...state.events, ...state.traffic.values()]);
      state.notices = new Map(
        visible([...state.notices.values()]).map((event) => [event.id, event]),
      );
      state.traffic.clear();
      // Before its first page a window shows none of its rows (see
      // `setWindow`): ready would leave it blank with no read owed. It goes
      // idle so its next ensure() reads the page, and an open one reads it now.
      const paged = state.floor !== undefined || !state.snapshot.hasMore;
      this.setWindow(state, {
        loadingOlder: false,
        status: paged && state.events.length ? "ready" : "idle",
      });
    }
    // Disk heads also carry profile and cross-channel auxiliary evidence. Drop
    // this disposable cache conservatively; pending writes use separate storage.
    if (hadHydration) void persistence?.retain([]).catch(() => {});
    this.setList(this.list);
    this.resetReferences();
    const open = this.current ? windows.get(this.current) : undefined;
    if (open?.snapshot.status === "idle" && this.authorized(open.channelId))
      queries.ensure(open.channelId);
  }

  protected dispose() {
    const {
      unsubscribeLocal,
      unsubscribeProfiles,
      unsubscribeStatuses,
      creationReads,
      controllers,
      windows,
      heads,
      tails,
      persistence,
    } = this;

    this.disposed = true;
    clearTimeout(this.discoverySave);
    clearTimeout(this.profileSave);
    if (this.referenceWake) clearTimeout(this.referenceWake.timer);
    this.referenceWake = undefined;
    unsubscribeLocal?.();
    unsubscribeProfiles();
    unsubscribeStatuses?.();
    this.epoch++;
    creationReads.clear();
    this.media.dispose();
    for (const controller of controllers) controller.abort();
    for (const state of windows.values()) {
      state.generation++;
      state.controller?.abort();
      clearTimeout(state.auxRetry);
    }
    windows.clear();
    heads.clear();
    tails.clear();
    persistence?.close();
  }
}
