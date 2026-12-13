import { retryRead } from "../read-retry";
import { channelRowKind } from "../membership";
import { readErrorKind } from "../errors";
import type { ChannelMessage } from "../contracts";
import { hasTag, type RelayEvent } from "../events";
import type { ReadOptions, Priority } from "../reader";
import {
  noticeFilter,
  parseWindow,
  WINDOW_KINDS,
  WINDOW_PAGE_SIZE,
  windowFilter,
  type WindowCursor,
} from "../window";
import { listByteSize } from "../budget";
import { relayDebug } from "../debug";
import { SEEK_PAGE, type SeekRead } from "../history-seek";
import type { WindowPage } from "../window";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { WindowState, Head } from "./types";
import {
  EMPTY_ROWS,
  describe,
  isAbort,
  retainAbout,
  rowEventsOver,
  newestFirst,
  belowCursor,
  rowIds,
} from "./helpers";
import { ChannelStoreHeads } from "./heads";

/** Page and head reads, loading a window, seeking history and sliding or
 * trimming a window's rows. */
export abstract class ChannelStoreReads extends ChannelStoreHeads {
  /** A window page. A head read also asks, in the same request, for the
   * channel's newest membership notices, so that the head shows with them. */
  protected async readPage(
    channelId: string,
    cursor: WindowCursor | null,
    settings: ReadOptions,
    withNotices = false,
    limit?: number,
    full = true,
  ) {
    const { transport } = this;

    if (!transport) throw new Error("Relay is unavailable");
    const source = transport;
    const filters = [windowFilter(channelId, cursor, limit, full, true)];
    if (withNotices && !cursor)
      filters.push(noticeFilter(channelId, source.relayAuthor, null));
    const read = (signal?: AbortSignal) =>
      source.read(filters, {
        ...settings,
        ...(signal ? { signal } : {}),
      });
    // Head reads belong to session recovery; only manual pagination needs a
    // finite retry owner here.
    const received = cursor
      ? await retryRead(read, settings.signal ?? new AbortController().signal)
      : await read();
    // Pages never hold notices (see `WINDOW_KINDS`): any are the second filter's.
    const notices =
      filters.length > 1
        ? received.filter((event) => event.kind === 40099)
        : undefined;
    const events = notices
      ? received.filter((event) => event.kind !== 40099)
      : received;
    return {
      events,
      notices,
      page: parseWindow(channelId, cursor, transport.relayAuthor, events),
    };
  }

  protected async requestHead(
    channelId: string,
    priority: Priority,
  ): Promise<Head> {
    const {
      now,
      accessVersions,
      controllers,
      transport,
      heads,
      maxHistoryRows,
      maxHistoryBytes,
    } = this;

    const generation = this.epoch;
    const startedAt = now();
    const accessVersion = accessVersions.get(channelId) ?? 0;
    const controller = new AbortController();
    controllers.add(controller);
    let head: Head;
    try {
      if (this.disposed || !transport || !this.canReadRemote(channelId))
        throw new DOMException("Stale request", "AbortError");
      const source = transport;
      const { events, notices, page } = await this.readPage(
        channelId,
        null,
        { signal: controller.signal, priority },
        true,
      );
      if (
        this.disposed ||
        generation !== this.epoch ||
        accessVersion !== (accessVersions.get(channelId) ?? 0) ||
        !this.authorized(channelId)
      )
        throw new DOMException("Stale request", "AbortError");
      const retained = heads.peek(channelId);
      if (retained?.events === events) return retained;
      const rows = freezeArray(
        this.foldChannelMessages(
          channelId,
          transport.relayAuthor,
          page.events,
          retained?.rows,
        ),
      );
      // The reused rows share text with the events they came from. Keep those
      // events and take the new signed bounds for the current cursor.
      const retainedPage =
        retained && rows === retained.rows
          ? retained.events.filter((event) => event.kind !== 39006)
          : undefined;
      let retainedIndex = 0;
      head = {
        rows,
        cursor: page.cursor,
        hasMore: page.hasMore,
        events: retainedPage
          ? events.map((event) =>
              event.kind === 39006
                ? event
                : (retainedPage[retainedIndex++] ?? event),
            )
          : events,
        // Notices outside the channel are left to the window's own read,
        // which rejects them (see `fillNotices`).
        ...(notices?.every(
          (event) =>
            event.pubkey === source.relayAuthor &&
            hasTag(event, "h", channelId),
        )
          ? // Those below its rows wait for the page that reaches them.
            {
              notices: notices.sort(newestFirst),
              noticesRead: true as const,
            }
          : // Until a notice read replaces them, the last head's notices stand.
            retained?.notices
            ? { notices: retained.notices }
            : {}),
        savedAt: now(),
        readAt: startedAt,
        cached: false,
      };
      if (
        head.rows.length > maxHistoryRows ||
        listByteSize(head.rows) > maxHistoryBytes
      )
        throw new Error("Channel head exceeds the read budget");
    } catch (error) {
      relayDebug("head failed", channelId.slice(0, 8), readErrorKind(error));
      if (
        !this.disposed &&
        generation === this.epoch &&
        accessVersion === (accessVersions.get(channelId) ?? 0) &&
        readErrorKind(error) === "denied"
      )
        this.denyChannel(channelId, error, startedAt);
      throw error;
    } finally {
      controllers.delete(controller);
    }
    relayDebug(
      "head",
      channelId.slice(0, 8),
      `${head.rows.length} rows ${now() - startedAt}ms ${priority}`,
    );
    heads.set(channelId, head);
    this.setList(this.list);
    // Durable message warmth must not wait behind optional name enrichment.
    const savedProfiles =
      generation === this.epoch ? this.save(channelId, head) : undefined;
    void this.fetchProfiles(
      head.rows,
      priority === "background" && this.intent !== channelId
        ? channelId
        : undefined,
    ).then(() => {
      const current = heads.peek(channelId);
      if (generation === this.epoch && current?.events === head.events)
        this.save(channelId, current, savedProfiles);
    });
    if (this.intent === channelId) this.prepareMedia(channelId);
    return head;
  }

  protected async loadPage(
    state: WindowState,
    cursor: WindowCursor | null,
    limit?: number,
    ahead = false,
  ): Promise<void> {
    const {
      transport,
      now,
      prepared,
      maxHistoryBytes,
      maxHistoryRows,
      windows,
    } = this;

    if (!transport || !this.canReadRemote(state.channelId)) return;
    const startedAt = now();
    const generation = state.generation;
    const controller = new AbortController();
    state.controller = controller;
    // Shown rows wait on this head read; a seek must not treat it as the end.
    if (!cursor && state.snapshot.status === "ready")
      this.setWindow(state, { refreshing: true });
    // The newest notices are read beside the head rather than after it.
    const besideHead = !cursor && state.ceiling === undefined;
    try {
      if (prepared && !cursor) {
        const head = await this.requestHead(state.channelId, "foreground");
        if (!this.live(state, generation)) return;
        // A reader paged back from the head keeps its older rows when the
        // newer head meets them; past a gap the head replaces them. Only rows
        // read prove continuity: the stream may have missed rows before one
        // it delivered.
        const ids = rowIds(state);
        if (
          !state.atHead &&
          besideHead &&
          (!head.hasMore ||
            head.events.some(
              (event) => ids.has(event.id) && !state.traffic.has(event.id),
            ))
        ) {
          this.accept(head.events);
          // Its newest notices came with it, or need their own read.
          if (head.noticesRead) {
            this.takeNotices(state, head.notices ?? [], null);
            state.noticeHead = false;
          } else void this.fillNotices(state, true);
          state.restored = false;
          state.readAt = head.readAt;
          this.setWindow(state, {
            freshness: head.cached ? "cached" : "verified",
          });
          return;
        }
        // The head replaces the window: the paged floor and live rows below
        // the head go with the rows they belonged to.
        const below = head.cursor;
        state.floor = undefined;
        if (below)
          for (const [id, event] of state.traffic)
            if (belowCursor(event, below)) state.traffic.delete(id);
        this.adoptHead(state, head);
        return;
      }
      // An older page's aux closure costs the relay far more than its rows
      // (seconds against a tenth of one): rows show first, aux follows.
      const reading = this.readPage(
        state.channelId,
        cursor,
        { signal: controller.signal },
        false,
        limit,
        !cursor,
      );
      if (besideHead) void this.fillNotices(state, true);
      const { page } = await reading;
      // A settled catch-up aborts an older read that has already resolved.
      if (!this.live(state, generation) || controller.signal.aborted) return;
      const combined = new Map(
        (cursor ? state.events : []).map((event) => [event.id, event]),
      );
      for (const event of page.events) combined.set(event.id, event);
      let retained = [...combined.values()];
      const fold = (events: readonly RelayEvent[]) =>
        freezeArray(
          this.foldChannelMessages(
            state.channelId,
            transport.relayAuthor,
            events,
          ),
        );
      // A fold makes at most one row per row event, so a slide's trial
      // windows fold only when their row events pass the row limit.
      const over = (
        events: readonly RelayEvent[],
        folded?: readonly ChannelMessage[],
      ) =>
        listByteSize(events) > maxHistoryBytes ||
        (rowEventsOver(events, maxHistoryRows) &&
          (folded ?? fold(events)).length > maxHistoryRows);
      let rows = fold(retained);
      // An older page past the budget slides the window down to it.
      let ceiling: number | undefined;
      // A read-ahead page past the budget is dropped: the reader at the head
      // keeps its rows, and read-ahead stops until the reader pages.
      if (
        cursor &&
        ahead &&
        state.ceiling === undefined &&
        over(retained, rows)
      ) {
        state.aheadFull = true;
        this.setWindow(state, { loadingOlder: false });
        return;
      }
      if (cursor && over(retained, rows)) {
        const slid = this.slideOlder(
          state,
          page.events,
          (events) => !over(events),
        );
        if (slid) {
          retained = slid.events;
          rows = fold(retained);
          ceiling = slid.ceiling;
        }
      }
      if (over(retained, rows)) {
        this.setWindow(state, {
          loadingOlder: false,
          historyLimited: true,
          error: undefined,
        });
        return;
      }
      state.events = retained;
      if (!ahead) state.aheadFull = undefined;
      if (ceiling !== undefined) {
        state.ceiling = ceiling;
        this.dropStrayTraffic(state);
      }
      state.atHead = !cursor;
      if (!cursor) this.attached(state);
      this.moveCursor(state, page.cursor);
      state.restored = false;
      if (this.dropped && !cursor) {
        state.kept = rowIds(state);
        state.keptLive = false;
      }
      if (state.grantKept && !cursor) state.grantKept = rowIds(state);
      this.setWindow(state, {
        status: "ready",
        rows,
        hasMore: page.hasMore && page.cursor !== null,
        loadingOlder: false,
        error: undefined,
        freshness: "verified",
      });
      void this.fillNotices(state, !cursor && !besideHead);
      if (cursor) {
        const pageRows = page.events.filter((event) =>
          WINDOW_KINDS.includes(event.kind),
        );
        if (pageRows.length)
          state.auxPages.push({
            cursor,
            floor: Math.min(...pageRows.map((event) => event.created_at)),
            rows: new Set(pageRows.map((event) => event.id)),
            ...(ahead ? { ahead } : {}),
          });
        void this.fillAux(state);
      }
      void this.fetchProfiles(rows);
    } catch (error) {
      if (!this.live(state, generation)) return;
      if (isAbort(error)) {
        // A read cancelled under the window (a stream drop) ends its page.
        if (cursor && !controller.signal.aborted)
          this.setWindow(state, { loadingOlder: false });
        return;
      }
      // A denied revalidation must not keep exposing a cached head.
      const denied = readErrorKind(error) === "denied";
      if (denied) {
        this.denyChannel(state.channelId, error, startedAt);
        return;
      }
      // A large page can pass the reader's response budget where the same
      // range in default pages fits.
      if (
        cursor &&
        limit !== undefined &&
        limit > WINDOW_PAGE_SIZE &&
        readErrorKind(error) === "invalid-response"
      )
        return this.loadPage(state, cursor, WINDOW_PAGE_SIZE);
      this.setWindow(
        state,
        cursor || state.snapshot.rows.length
          ? { loadingOlder: false, error: describe(error), freshness: "cached" }
          : {
              status: "error",
              rows: EMPTY_ROWS,
              loadingOlder: false,
              error: describe(error),
            },
      );
    } finally {
      if (state.controller === controller) state.controller = undefined;
      // Aborted reads end here too; a newer head read keeps the flag.
      if (
        !state.controller &&
        state.snapshot.refreshing &&
        !this.disposed &&
        windows.get(state.channelId) === state
      )
        this.setWindow(state, { refreshing: undefined });
    }
  }

  /** Seek reads: window pages of `SEEK_PAGE` rows, bare for probes. */
  protected seekRead(channelId: string, signal: AbortSignal): SeekRead {
    const { transport } = this;
    return async (cursor, full) => {
      if (!transport) throw new Error("Relay is unavailable");
      const source = transport;
      const events = await retryRead(
        (attempt) =>
          source.read([windowFilter(channelId, cursor, SEEK_PAGE, full)], {
            signal: attempt,
          }),
        signal,
      );
      return parseWindow(channelId, cursor, source.relayAuthor, events);
    };
  }

  protected nowSeconds() {
    const { now } = this;
    return Math.floor(now() / 1000);
  }

  /** Message rows, oldest first; the first at or after `from`, else the newest. */
  protected landing(state: WindowState, from: number) {
    const rows = state.snapshot.rows.filter((row) => !row.membership);
    return (rows.find((row) => row.createdAt >= from) ?? rows.at(-1))?.id;
  }

  /** Replace a detached window with the head, cancelling its reads. The
   * segment stays until the head page lands; live rows wait for it. */
  protected reattach(state: WindowState) {
    const { windows } = this;

    state.controller?.abort();
    state.controller = undefined;
    // The segment's aux work waits for the head: it ends with the rows the
    // head replaces, or continues past a failed read.
    state.auxPaused = true;
    state.auxRead?.controller.abort();
    const above = new Map<string, RelayEvent>();
    state.above = above;
    state.generation++;
    this.setWindow(state, { loadingOlder: false, loadingNewer: undefined });
    // A failed read leaves the segment; the next head read has these rows.
    return this.loadPage(state, null).finally(() => {
      if (state.above === above) state.above = undefined;
      state.auxPaused = undefined;
      if (state.ceiling === undefined) this.dropAux(state);
      else if (windows.get(state.channelId) === state) void this.fillAux(state);
    });
  }

  /** Replace the window with a seek page; a null ceiling is the head page. */
  protected install(
    state: WindowState,
    page: WindowPage,
    ceiling: number | null,
  ) {
    state.controller?.abort();
    this.dropAux(state);
    state.controller = undefined;
    state.generation++;
    state.events = page.events;
    state.atHead = ceiling === null;
    state.ceiling = ceiling ?? undefined;
    state.floor = undefined;
    state.kept = undefined;
    state.grantKept = undefined;
    state.restored = false;
    this.moveCursor(state, page.cursor);
    this.setWindow(state, {
      status: "ready",
      hasMore: page.hasMore && page.cursor !== null,
      loadingOlder: false,
      loadingNewer: undefined,
      refreshing: undefined,
      historyLimited: false,
      error: undefined,
      freshness: "verified",
    });
    void this.fetchProfiles(state.snapshot.rows);
  }

  /** An older page past the history budget: keep its rows and the oldest
   * held rows that `fit` with them, and detach below the newest rows dropped.
   * No kept row shares the ceiling's second, so a newer read resumes there
   * without a gap or a repeat. Undefined when no rows fit. */
  protected slideOlder(
    state: WindowState,
    page: readonly RelayEvent[],
    fits: (events: readonly RelayEvent[]) => boolean,
  ) {
    const held = new Set(state.events.map((event) => event.id));
    const events = [
      ...state.events,
      ...page.filter((event) => !held.has(event.id)),
    ];
    const rows = events
      .filter((event) => channelRowKind(event.kind))
      .sort(newestFirst)
      .reverse();
    const take = (count: number) =>
      retainAbout(events, new Set(rows.slice(0, count).map((row) => row.id)));
    // The most rows that fit: binary search, as more rows never fit better.
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(take(mid))) low = mid;
      else high = mid - 1;
    }
    const above = rows[low];
    while (low && rows[low - 1]?.created_at === above?.created_at) low--;
    if (!low || !above) return undefined;
    return { events: take(low), ceiling: above.created_at };
  }

  /** Forget live rows a slide dropped from the window: kept, they would
   * outlive both budgets and show again once it returns to the head. */
  protected dropStrayTraffic(state: WindowState) {
    const ids = new Set(state.events.map((event) => event.id));
    for (const id of state.traffic.keys())
      if (!ids.has(id)) state.traffic.delete(id);
  }

  /** Keep a window within the history budget by dropping its oldest rows,
   * besides the uncounted `own` ones: the next older page continues from the
   * oldest row kept. */
  protected trimOldest(
    state: WindowState,
    events: readonly RelayEvent[],
    own: ReadonlySet<string> = new Set(),
  ) {
    const { maxHistoryRows, maxHistoryBytes } = this;

    let counted = 0;
    for (const event of events)
      if (channelRowKind(event.kind) && !own.has(event.id)) counted++;
    if (counted <= maxHistoryRows && listByteSize(events) <= maxHistoryBytes)
      return events;
    const rows = events
      .filter((event) => channelRowKind(event.kind) && !own.has(event.id))
      .sort(newestFirst);
    const retain = (kept: readonly RelayEvent[]) =>
      retainAbout(events, new Set([...own, ...kept.map((event) => event.id)]));
    let kept = rows.slice(0, maxHistoryRows);
    let retained = retain(kept);
    while (kept.length > 1 && listByteSize(retained) > maxHistoryBytes) {
      kept = kept.slice(0, -Math.max(1, Math.ceil(kept.length / 4)));
      retained = retain(kept);
    }
    // Only dropping rows paging read moves the next older read; a kept live
    // row below the cursor (a late send) must not skip the rows under it.
    // Paged rows sit at or above the cursor in the relay's order.
    const { cursor } = state;
    const paged = (event: RelayEvent) => !cursor || !belowCursor(event, cursor);
    const keptIds = new Set(kept.map((event) => event.id));
    const oldest = kept.at(-1);
    if (
      oldest &&
      rows.some((event) => paged(event) && !keptIds.has(event.id))
    ) {
      state.floor = undefined;
      this.moveCursor(state, {
        createdAt: oldest.created_at,
        eventId: oldest.id,
      });
    }
    return retained;
  }
}
