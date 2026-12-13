import { rowProfileIds } from "../membership";
import type { ChannelMessage, ChannelWindow } from "../contracts";
import { relayDebug } from "../debug";
import type { WindowState, Head } from "./types";
import { rowIds } from "./helpers";
import { ChannelStoreWindows } from "./windows";

/** Media preparation for open and warm channels, profile reads for rows, and
 * adopting a head into a window. */
export abstract class ChannelStoreMedia extends ChannelStoreWindows {
  protected prepareMedia(channelId: string) {
    const { mediaIntents } = this;

    const previous = mediaIntents.indexOf(channelId);
    if (previous >= 0) mediaIntents.splice(previous, 1);
    mediaIntents.unshift(channelId);
    mediaIntents.length = Math.min(3, mediaIntents.length);
    const urls = mediaIntents.flatMap(this.mediaUrlsFor.bind(this));
    relayDebug("media prepare", channelId.slice(0, 8), `${urls.length} urls`);
    this.media.prepare(urls);
  }

  /** Background head reads warm request-level avatars without displacing the
   * focused channel's intent window. */
  protected prepareWarmMedia(channelId: string) {
    this.media.warm(this.mediaUrlsFor(channelId));
  }

  protected mediaUrlsFor(id: string): string[] {
    const { heads, windows, directory, transport } = this;

    const rows = heads.peek(id)?.rows ?? windows.get(id)?.snapshot.rows ?? [];
    const authors = rows.slice(-12).reverse().flatMap(rowProfileIds);
    const avatars = authors.flatMap((author) => {
      const picture = directory.queries.snapshot().get(author)?.picture;
      const url = picture && transport?.media(picture, "small");
      return url ? [url] : [];
    });
    const statuses = authors.flatMap((author) => {
      const url = transport?.statuses?.image(author);
      return url ? [url] : [];
    });
    return [...avatars, ...statuses];
  }

  protected async fetchProfiles(
    rows: readonly ChannelMessage[],
    warmChannelId?: string,
    liveDelivered = false,
  ) {
    const { directory } = this;

    try {
      const ids = rows.flatMap(rowProfileIds);
      relayDebug("profiles warm", ids.length, "ids");
      await directory.queries.ensure(ids, "background", {
        withStatuses: true,
        live: liveDelivered,
      });
      if (!this.disposed && this.intent) this.prepareMedia(this.intent);
      // Profiles are the prerequisite for resolving a channel's avatar URLs.
      if (!this.disposed && warmChannelId) this.prepareWarmMedia(warmChannelId);
    } catch {
      // Names are optional for channel rendering. Missing profiles remain retryable.
    }
  }

  protected patchFromHead(head: Head): Partial<ChannelWindow> {
    return {
      status: "ready",
      rows: head.rows,
      hasMore: head.hasMore,
      loadingOlder: false,
      error: undefined,
      freshness: head.cached ? "cached" : "verified",
      historyLimited: false,
    };
  }

  /** Show a head as the window's rows. Read while the stream is down, they
   * are what its catch-up must reach: the replay that precedes it is newer
   * than any gap, not overlap with it. The head replaces the rows, so it
   * replaces the snapshot too (a cached head adopted on revisit is re-read).
   * `noticeHead` is false when its newest notices are already being read. */
  protected adoptHead(state: WindowState, head: Head, noticeHead = true) {
    state.events = head.events;
    state.aheadFull = undefined;
    // A head read with its newest notices needs no second read of them.
    if (head.noticesRead && state.ceiling === undefined) {
      this.takeNotices(state, head.notices ?? [], null);
      state.noticeHead = false;
      noticeHead = false;
    }
    for (const event of head.notices ?? []) state.notices.set(event.id, event);
    this.attached(state);
    this.moveCursor(state, head.cursor);
    state.atHead = true;
    state.restored = head.restored === true;
    state.readAt = head.readAt;
    if (this.dropped) {
      state.kept = rowIds(state);
      state.keptLive = false;
    }
    if (state.grantKept) state.grantKept = rowIds(state);
    this.setWindow(state, this.patchFromHead(head));
    // Notices that landed before the head show with it, and so do their names.
    this.keepNotices(state);
    this.nameNotices(state);
    void this.fillNotices(state, noticeHead);
  }
}
