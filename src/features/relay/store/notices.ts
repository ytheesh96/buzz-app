import { retryRead } from "../read-retry";
import { ReadError, readErrorKind } from "../errors";
import { hasTag, type RelayEvent } from "../events";
import {
  NOTICE_PAGE_SIZE,
  noticeFilter,
  parseWindow,
  windowFilter,
  type WindowCursor,
} from "../window";
import { listByteSize } from "../budget";
import { relayDebug } from "../debug";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { WindowState } from "./types";
import {
  AUX_PAGE,
  isAbort,
  MAX_NOTICES,
  retainAbout,
  newestFirst,
  noticeCursor,
  rowIds,
} from "./helpers";
import { ChannelStoreMedia } from "./media";

/** Relay membership notices and the aux closure (the events rows need beyond
 * their page), read apart from the pages. */
export abstract class ChannelStoreNotices extends ChannelStoreMedia {
  /** Read the names of a window's shown notice rows, then save its head with
   * them. */
  protected nameNotices(
    state: WindowState,
    rows = state.snapshot.rows.filter((row) => row.membership),
  ) {
    const { heads, windows } = this;

    if (!rows.length) return;
    const head = heads.peek(state.channelId);
    const named = head && this.profileSignature(state.channelId, head);
    void this.fetchProfiles(rows).then(() => {
      const current = heads.peek(state.channelId);
      if (current?.notices?.length && windows.get(state.channelId) === state)
        this.save(
          state.channelId,
          current,
          current === head ? named : undefined,
        );
    });
  }

  /** Keep the newest notices among a window's head rows with the head, so a
   * later adoption shows them with its rows. */
  protected keepNotices(state: WindowState) {
    const { heads } = this;

    const head = heads.peek(state.channelId);
    // Notices are signed and immutable: those in the head's range belong to
    // it, whichever read put the window's rows there.
    if (!head || state.ceiling !== undefined) return;
    const floor = head.hasMore ? (head.cursor?.createdAt ?? 0) : 0;
    const notices = [...state.notices.values()]
      .filter((event) => event.created_at >= floor)
      .sort(newestFirst)
      .slice(0, NOTICE_PAGE_SIZE);
    if (
      notices.length === (head.notices?.length ?? 0) &&
      notices.every((event, index) => event === head.notices?.[index])
    )
      return;
    const kept = { ...head, notices };
    heads.set(state.channelId, kept);
    this.save(state.channelId, kept);
  }

  /** Read a window's membership notices newest first, down to the oldest page
   * read. Pages leave notices out (see `WINDOW_KINDS`), so the messages show
   * first and the notices between them follow. A head read asks for the newest
   * notices again; when those do not meet the notices held, the descent starts
   * over from them. A failed read only leaves notices out until the next page
   * or head read. */
  /** Hold one page of a window's notices read from `cursor` (null: the
   * newest), and move `noticeCursor` to where the next older read starts. */
  protected takeNotices(
    state: WindowState,
    events: readonly RelayEvent[],
    cursor: WindowCursor | null,
  ) {
    const { transport } = this;

    if (
      events.some(
        (event) =>
          event.kind !== 40099 ||
          event.pubkey !== transport?.relayAuthor ||
          !hasTag(event, "h", state.channelId),
      )
    )
      throw new Error("Membership notices are outside their channel");
    let known: RelayEvent | undefined;
    for (const event of state.notices.values())
      if (!known || newestFirst(event, known) < 0) known = event;
    for (const event of events) state.notices.set(event.id, event);
    const last = [...events].sort(newestFirst).at(-1);
    const next = noticeCursor(events);
    if (
      cursor &&
      next &&
      (next.createdAt > cursor.createdAt ||
        (next.createdAt === cursor.createdAt && next.eventId <= cursor.eventId))
    )
      throw new Error("Membership notices did not advance");
    // A head read that reaches the notices held continues their descent.
    const met =
      known !== undefined &&
      last !== undefined &&
      (last.created_at < known.created_at ||
        events.some((event) => event.id === known?.id));
    if (cursor || !next || !met || state.noticeCursor === undefined)
      state.noticeCursor = next;
  }

  protected async fillNotices(state: WindowState, head: boolean) {
    const { transport, controllers } = this;

    // Notices are read down from the head; a detached segment shows none.
    if (state.ceiling !== undefined) return;
    if (head) state.noticeHead = true;
    const reading = state.noticeRead;
    if (
      reading?.generation === state.generation &&
      !reading.controller.signal.aborted
    )
      return;
    reading?.controller.abort();
    if (!transport) return;
    const source = transport;
    const { channelId, generation } = state;
    const controller = new AbortController();
    const current = { controller, generation };
    state.noticeRead = current;
    controllers.add(controller);
    let top = false;
    try {
      while (this.live(state, generation) && this.canReadRemote(channelId)) {
        top = state.noticeHead === true || state.noticeCursor === undefined;
        let cursor: WindowCursor | null = null;
        if (!top) {
          const next = state.noticeCursor;
          if (
            !next ||
            next.createdAt < (state.floor ?? Infinity) ||
            state.notices.size >= MAX_NOTICES
          )
            break;
          cursor = next;
        }
        state.noticeHead = false;
        const events = await retryRead(
          (signal) =>
            source.read([noticeFilter(channelId, source.relayAuthor, cursor)], {
              signal,
            }),
          controller.signal,
        );
        if (!this.live(state, generation) || controller.signal.aborted) return;
        this.takeNotices(state, events, cursor);
        if (top) this.keepNotices(state);
        // Read beside the head, notices wait for its rows (see `adoptHead`).
        if (state.floor === undefined) continue;
        this.setWindow(state, {});
        // The page's name read ran before these rows existed.
        const added = new Set(events.map((event) => event.id));
        this.nameNotices(
          state,
          state.snapshot.rows.filter((row) => added.has(row.id)),
        );
      }
    } catch (error) {
      // The next page read retries a failed head read from the top.
      if (top) state.noticeHead = true;
      if (!isAbort(error))
        relayDebug(
          "notices failed",
          channelId.slice(0, 8),
          readErrorKind(error),
        );
    } finally {
      controllers.delete(controller);
      if (state.noticeRead === current) state.noticeRead = undefined;
    }
  }

  /** End aux work for rows the window is replacing or dropping. */
  protected dropAux(state: WindowState) {
    if (state.auxRead) {
      state.auxRead.dropped = true;
      state.auxRead.controller.abort();
    }
    state.auxPages = [];
  }

  /** Add the aux closure to older pages shown without it, one read at a time. */
  protected async fillAux(state: WindowState) {
    const { transport, controllers, local, maxHistoryBytes, windows } = this;

    const reading = state.auxRead;
    if (
      reading?.generation === state.generation &&
      !reading.controller.signal.aborted
    )
      return;
    if (!transport || !state.auxPages.length || state.auxPaused) return;
    // Only the open channel reads aux; another channel's wait for its
    // revisit (see `ensure`).
    if (this.current !== state.channelId) return;
    if (performance.now() < (state.auxRetryAt ?? 0)) return;
    const source = transport;
    const { channelId, generation } = state;
    const controller = new AbortController();
    const mine: NonNullable<WindowState["auxRead"]> = {
      controller,
      generation,
    };
    state.auxRead = mine;
    // A read lost to anything but dropAux is read again with the next fill.
    const keep = (page: WindowState["auxPages"][number]) => {
      if (!mine.dropped) state.auxPages.unshift(page);
    };
    controllers.add(controller);
    // Pages that failed in this fill: the drain reads each other page once
    // before it stops on them.
    const failed = new Set<WindowState["auxPages"][number]>();
    let failure: unknown;
    try {
      while (this.live(state, generation) && this.canReadRemote(channelId)) {
        const next = state.auxPages.shift();
        if (!next) break;
        if (failed.has(next)) {
          state.auxPages.unshift(next);
          break;
        }
        // A page whose rows the window has since dropped needs no aux.
        const held = rowIds(state);
        if (![...next.rows].some((id) => held.has(id))) continue;
        const page = next;
        const { cursor } = page;
        const chunk = Math.min(page.rows.size, page.limit ?? AUX_PAGE);
        let events: readonly RelayEvent[];
        try {
          // Foreground on purpose: a window reads one aux part and one older
          // page at a time, and only the open window starts them. A read the
          // reader scrolled into survives a switch, so read-ahead can hold a
          // few of the reader's slots, which its cap leaves room for. The
          // rows' thread summaries came with them.
          events = await retryRead(
            (signal) =>
              source.read(
                [windowFilter(channelId, cursor, chunk, true, false)],
                { signal },
              ),
            controller.signal,
          );
        } catch (error) {
          // A closure past the response budget reads again in smaller parts.
          if (
            readErrorKind(error) === "invalid-response" &&
            chunk > 1 &&
            this.live(state, generation)
          ) {
            keep({ ...page, limit: Math.ceil(chunk / 2) });
            continue;
          }
          // A failure with no retry hint goes behind the other pages, so it
          // does not hold their aux back.
          if (
            isAbort(error) ||
            (error instanceof ReadError && error.retryAfterMs !== undefined)
          ) {
            keep(page);
            throw error;
          }
          if (mine.dropped) throw error;
          failed.add(page);
          state.auxPages.push(page);
          failure = error;
          continue;
        }
        if (!this.live(state, generation) || controller.signal.aborted)
          return keep(page);
        const read = parseWindow(channelId, cursor, source.relayAuthor, events);
        // A row written into the range since the page was read takes a place
        // in this limited read: continue until every row of the page is read.
        const seen = new Set(read.events.map((event) => event.id));
        const rest = new Set([...page.rows].filter((id) => !seen.has(id)));
        if (read.cursor && rest.size && read.cursor.createdAt >= page.floor)
          state.auxPages.unshift({ ...page, cursor: read.cursor, rows: rest });
        // Only aux about rows the window still holds: a row it has since
        // dropped stays dropped. The closure spans the events held too, so a
        // held edit's deletion arrives.
        const ids = new Set(state.events.map((event) => event.id));
        const added = retainAbout(read.events, rowIds(state)).filter(
          (event) => !ids.has(event.id),
        );
        if (!added.length) continue;
        const fold = (events: readonly RelayEvent[]) =>
          freezeArray(
            this.foldChannelMessages(channelId, source.relayAuthor, events),
          );
        let merged: readonly RelayEvent[] = [...state.events, ...added];
        let rows = fold(merged);
        let slide = false;
        // A read-ahead page's closure keeps the window at the head: past the
        // budget it drops the oldest rows instead.
        if (page.ahead && state.ceiling === undefined) {
          // As the live trim: the viewer's own sends are not counted.
          const own = new Set(
            (local?.snapshot() ?? []).map((item) => item.event.id),
          );
          const trimmed = this.trimOldest(state, merged, own);
          if (trimmed !== merged) {
            merged = trimmed;
            rows = fold(merged);
            slide = true;
          }
        }
        // Past the byte budget the closure slides the window down to the
        // rows paged to, as an older page does. One that leaves no row to
        // show, or is larger than the whole budget, applies as is.
        else if (listByteSize(merged) > maxHistoryBytes) {
          const slid = this.slideOlder(
            state,
            added,
            (events) => listByteSize(events) <= maxHistoryBytes,
          );
          const floor = state.floor ?? -Infinity;
          const slidRows = slid && fold(slid.events);
          if (slid && slidRows?.some((row) => row.createdAt >= floor)) {
            merged = slid.events;
            rows = slidRows;
            state.ceiling = slid.ceiling;
            state.atHead = false;
            slide = true;
          }
        }
        state.events = merged;
        if (slide) this.dropStrayTraffic(state);
        this.setWindow(state, { rows });
      }
      if (failure !== undefined) throw failure;
    } catch (error) {
      if (error instanceof ReadError && error.retryAfterMs !== undefined) {
        state.auxRetryAt = performance.now() + error.retryAfterMs;
        clearTimeout(state.auxRetry);
        state.auxRetry = setTimeout(() => {
          // Timers can fire a fraction of a millisecond before the hint.
          delete state.auxRetryAt;
          if (windows.get(channelId) === state) void this.fillAux(state);
        }, error.retryAfterMs);
      }
      if (!isAbort(error))
        relayDebug("aux failed", channelId.slice(0, 8), readErrorKind(error));
    } finally {
      controllers.delete(controller);
      if (state.auxRead === mine) state.auxRead = undefined;
      // A generation change the window survives (an access purge) ends this
      // fill but not its work.
      if (
        !mine.dropped &&
        state.generation !== generation &&
        windows.get(channelId) === state
      )
        void this.fillAux(state);
    }
  }
}
