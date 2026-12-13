import { channelRowKind, messagePreview } from "../membership";
import { MessageProjection } from "../message-projection";
import type { ChannelList, ChannelSummary, ChannelWindow } from "../contracts";
import type { WindowCursor } from "../window";
import { clientMetrics } from "../../developer/client-metrics";
import { publishStable } from "../../../shared/freeze-array.ts";
import type { Listener, WindowState } from "./types";
import { EMPTY_ROWS, sameKeys } from "./helpers";
import { ChannelStoreFold } from "./fold";

/** Listeners, list and preview publication, and the retained history windows:
 * their snapshots, eviction and touch order. */
export abstract class ChannelStoreWindows extends ChannelStoreFold {
  protected subscribe(listeners: Set<Listener>, listener: Listener) {
    const callback = () => listener();
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
    };
  }

  // A chat this device is starting is a Solo chat, not a temporary room, so
  // it lists and opens before its metadata arrives.
  protected metadataPending(id: string) {
    const { discovery, checkedMetadata } = this;

    return discovery &&
      !discovery.isPending(id) &&
      !discovery.metadataVersion(id) &&
      !checkedMetadata.has(id)
      ? true
      : undefined;
  }

  protected savedMetadata(id: string) {
    const { pendingMetadata } = this;

    return pendingMetadata.has(id) ? (true as const) : undefined;
  }

  protected previewOf(id: string) {
    const { windows, tails, heads } = this;

    return (
      windows.get(id)?.preview ??
      tails.peek(id)?.preview ??
      messagePreview(heads.peek(id)?.rows)
    );
  }

  /** Live traffic moves only the previews of the channels it reaches. Patch
   * those rows rather than rebuild the list for each message. A changed
   * roster still rebuilds it. */
  protected setPreviews(ids: ReadonlySet<string>) {
    const { discovery, listListeners } = this;

    if ((discovery?.revision ?? 0) !== this.publishedDiscoveryRevision)
      return this.setList(this.list);
    const patched = new Map<string, ChannelSummary>();
    for (const channel of this.list.channels) {
      if (!ids.has(channel.id)) continue;
      const preview = this.previewOf(channel.id);
      if (preview !== channel.preview)
        patched.set(channel.id, Object.freeze({ ...channel, preview }));
    }
    if (!patched.size) return;
    this.list = Object.freeze({
      ...this.list,
      channels: publishStable(
        this.list.channels.map((channel) => patched.get(channel.id) ?? channel),
      ),
    });
    this.notify(listListeners);
  }

  protected setList(next: ChannelList, discoveryChanged = false) {
    const { checkedMetadata, discovery, directory, listListeners } = this;

    const previous = new Map(
      this.list.channels.map((channel) => [channel.id, channel]),
    );
    const retained = new Set(next.channels.map((channel) => channel.id));
    for (const id of checkedMetadata)
      if (!retained.has(id)) checkedMetadata.delete(id);
    const channels = next.channels.map((channel) => {
      const pending = this.metadataPending(channel.id);
      const metadataCached = this.savedMetadata(channel.id);
      const preview = this.previewOf(channel.id);
      const old = previous.get(channel.id);
      return old &&
        old.name === channel.name &&
        old.description === channel.description &&
        old.metadataPending === pending &&
        old.metadataCached === metadataCached &&
        old.visibility === channel.visibility &&
        old.joinRole === channel.joinRole &&
        old.viewerMembership?.pubkey === channel.viewerMembership?.pubkey &&
        old.viewerMembership?.joined === channel.viewerMembership?.joined &&
        old.viewerRole === channel.viewerRole &&
        old.preview === preview &&
        old.hidden === channel.hidden &&
        old.private === channel.private &&
        old.autoJoin === channel.autoJoin &&
        old.channelType === channel.channelType &&
        old.parentChannelId === channel.parentChannelId &&
        old.huddle === channel.huddle &&
        old.updatedAt === channel.updatedAt &&
        old.archived === channel.archived &&
        old.ttlSeconds === channel.ttlSeconds &&
        old.readOnly === channel.readOnly &&
        old.cached === channel.cached &&
        old.pending === channel.pending &&
        sameKeys(old.members, channel.members) &&
        sameKeys(old.owners, channel.owners) &&
        sameKeys(old.participants, channel.participants)
        ? old
        : Object.freeze({
            ...channel,
            metadataPending: pending,
            ...(metadataCached ? { metadataCached } : {}),
            preview,
          });
    });
    const sameChannels =
      channels.length === this.list.channels.length &&
      channels.every((channel, index) => channel === this.list.channels[index]);
    const discoveryRevision = discovery?.revision ?? 0;
    if (
      !discoveryChanged &&
      discoveryRevision === this.publishedDiscoveryRevision &&
      sameChannels &&
      next.status === this.list.status &&
      next.coverage === this.list.coverage &&
      next.error === this.list.error &&
      next.rosterAsOf === this.list.rosterAsOf
    )
      return;
    this.list = Object.freeze({
      ...next,
      channels: sameChannels ? this.list.channels : publishStable(channels),
    });
    if (!sameChannels)
      directory.protect(
        this.list.channels.flatMap((channel) => channel.participants ?? []),
      );
    this.publishedDiscoveryRevision = discoveryRevision;
    this.notify(listListeners);
  }

  /** A head read replaces a detached segment: its rows and floor go with it.
   * Live rows that arrived above it during the read join the head. */
  protected attached(state: WindowState) {
    if (state.ceiling === undefined) return;
    state.ceiling = undefined;
    state.floor = undefined;
    if (state.above?.size)
      state.events = [
        ...new Map(
          [...state.events, ...state.above.values()].map((event) => [
            event.id,
            event,
          ]),
        ).values(),
      ];
    state.above = undefined;
  }

  protected moveCursor(state: WindowState, cursor: WindowCursor | null) {
    state.cursor = cursor;
    state.floor = Math.min(state.floor ?? Infinity, cursor?.createdAt ?? 0);
  }

  protected setWindow(state: WindowState, patch: Partial<ChannelWindow>) {
    const { transport, local, profiling, windowListeners } = this;

    let rows = patch.rows ?? state.snapshot.rows;
    if (this.authorized(state.channelId) && transport) {
      // Session reads (agents, search, previews), the live tail and the
      // viewer's own confirmed sends can carry rows from before the loaded
      // history. Showing one leaves a gap that a later page fills mid-list,
      // where the timeline can neither anchor the reader nor tell it from new
      // arrivals. That page shows them instead. Until a page sets the floor,
      // history's extent is unknown, not unbounded: every row, read (a Huddle
      // card, say), live or replayed, waits for the first page, so the view
      // loads in one piece.
      const more = patch.hasMore ?? state.snapshot.hasMore;
      const floor = more ? (state.floor ?? Infinity) : undefined;
      const shown = (event: import("../events").EventData) =>
        !channelRowKind(event.kind) ||
        ((floor === undefined || event.created_at >= floor) &&
          (state.ceiling === undefined || event.created_at < state.ceiling));
      // Notices read beside a head wait for a page to land (see `adoptHead`).
      const notices = state.floor === undefined ? [] : state.notices.values();
      const combined = new Map<string, import("../events").EventData>();
      for (const source of [state.events, notices, state.traffic.values()])
        for (const event of source)
          if (shown(event))
            combined.set(event.id, event as import("../events").EventData);
      const ownIds = new Set<string>();
      const known = (id: string) => combined.has(id) || ownIds.has(id);
      const outbox = local?.snapshot() ?? [];
      // An unconfirmed send's row is the only place that offers Retry. Only
      // rows the outbox still holds need the exemption.
      state.sent = new Set(
        outbox
          .filter(
            ({ event, delivery }) =>
              state.sent.has(event.id) ||
              (delivery !== "seen" && channelRowKind(event.kind)),
          )
          .map(({ event }) => event.id),
      );
      // Likewise a confirmed send waits for the page that holds it.
      const own = outbox.filter(
        ({ event }) => state.sent.has(event.id) || shown(event),
      );
      for (const item of own)
        if (
          [9, 40002, 40008].includes(item.event.kind) &&
          item.event.tags.some(
            (tag) => tag[0] === "h" && tag[1] === state.channelId,
          )
        )
          ownIds.add(item.event.id);
      const operations = own.filter((item) =>
        item.event.tags.some(
          (tag) =>
            (tag[0] === "h" && tag[1] === state.channelId) ||
            (tag[0] === "e" && known(tag[1] ?? "")),
        ),
      );
      for (const item of operations) {
        if (
          item.delivery === "failed" &&
          ![9, 40002, 40008].includes(item.event.kind)
        )
          continue;
        combined.set(item.event.id, item.event);
      }
      rows = profiling.measure("view.reconcile", state.channelId, () =>
        state.projection.reconcile([...combined.values()], operations),
      );
    }
    const next = {
      ...state.snapshot,
      ...patch,
      rows,
      hasNewer: state.ceiling !== undefined || undefined,
    };
    if (
      Object.entries(next).every(
        ([key, value]) => value === state.snapshot[key as keyof ChannelWindow],
      )
    )
      return;
    const previousPreview = state.preview;
    if (rows.length && !state.snapshot.rows.length)
      clientMetrics.channelData(
        state.channelId,
        state.restored ? "disk" : "network",
      );
    state.snapshot = Object.freeze(next);
    this.notify(windowListeners.get(state.channelId));
    if (state.ceiling === undefined) state.preview = messagePreview(rows);
    if (previousPreview !== state.preview) this.setList(this.list);
  }

  protected idleWindow(channelId: string): ChannelWindow {
    const { idleWindows, windows, windowListeners } = this;

    let snapshot = idleWindows.get(channelId);
    if (!snapshot) {
      snapshot = Object.freeze({
        channelId,
        status: "idle",
        rows: EMPTY_ROWS,
        hasMore: true,
        loadingOlder: false,
        error: undefined,
      });
      idleWindows.set(channelId, snapshot);
      if (idleWindows.size > 256)
        for (const id of idleWindows.keys()) {
          if (
            !windows.has(id) &&
            !windowListeners.has(id) &&
            id !== channelId
          ) {
            idleWindows.delete(id);
            break;
          }
        }
    }
    return snapshot;
  }

  protected evict(state: WindowState) {
    const { windows, windowListeners } = this;

    windows.delete(state.channelId);
    clearTimeout(state.auxRetry);
    state.generation++;
    state.controller?.abort();
    state.noticeRead?.controller.abort();
    this.dropAux(state);
    state.events = [];
    state.notices.clear();
    state.floor = undefined;
    state.snapshot = this.idleWindow(state.channelId);
    this.notify(windowListeners.get(state.channelId));
  }

  protected trim(protectedWindow?: WindowState) {
    const { windows, maxWindows, prepared, windowListeners } = this;

    while (windows.size > maxWindows) {
      const oldest = [...windows.values()].find(
        (state) =>
          !prepared ||
          (state !== protectedWindow &&
            !windowListeners.get(state.channelId)?.size),
      );
      if (!oldest) break; // Never discard a mounted reader's anchor for speculation.
      this.evict(oldest);
    }
  }

  protected touch(channelId: string): WindowState {
    const { windows, tails, transport, profiling, clock, directory } = this;

    let state = windows.get(channelId);
    if (state) {
      windows.delete(channelId);
      windows.set(channelId, state);
      return state;
    }
    state = {
      traffic: new Map(
        (tails.peek(channelId)?.events ?? []).map((event) => [event.id, event]),
      ),
      projection: new MessageProjection(
        channelId,
        transport?.relayAuthor ?? "",
        profiling,
        clock,
        transport?.archiveAuthority,
        directory.queries.owner,
      ),
      channelId,
      snapshot: this.idleWindow(channelId),
      cursor: null,
      events: [],
      notices: new Map(),
      auxPages: [],
      atHead: true,
      sent: new Set(),
      generation: 0,
    };
    windows.set(channelId, state);
    // A reader can ensure its window before attaching its listener. Keep the
    // new window through insertion so live demand can find it.
    this.trim(state);
    return state;
  }

  protected authorized(id: string) {
    const { discovery } = this;
    return discovery?.canAccess(id) ?? false;
  }

  protected canReadRemote(id: string) {
    const { options, discovery } = this;
    return (
      !options.cachedOnly &&
      this.authorized(id) &&
      !discovery?.get(id)?.cached &&
      !discovery?.isPending(id)
    );
  }

  protected live(state: WindowState, generation: number) {
    const { windows } = this;
    return (
      !this.disposed &&
      this.authorized(state.channelId) &&
      windows.get(state.channelId) === state &&
      state.generation === generation
    );
  }
}
