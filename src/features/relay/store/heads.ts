import { rowProfileIds } from "../membership";
import { refusalOfError } from "../http-admission";
import { tag, type RelayEvent } from "../events";
import type { SavedHead } from "../persistence";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { WindowState, Head, OmittedPreview } from "./types";
import { EMPTY_ROWS, describe } from "./helpers";
import { ChannelStoreNotices } from "./notices";

/** Saving heads, and closing what a channel the viewer lost access to left
 * behind. */
export abstract class ChannelStoreHeads extends ChannelStoreNotices {
  /** The known profiles of a head's row and notice authors. */
  protected headProfiles(channelId: string, head: Head) {
    const { transport, directory } = this;

    const notices =
      head.notices && transport
        ? this.foldChannelMessages(
            channelId,
            transport.relayAuthor,
            head.notices,
          )
        : [];
    const authors = new Set([...head.rows, ...notices].flatMap(rowProfileIds));
    return [...authors].flatMap((id) => {
      const event = directory.event(id);
      return event ? [event] : [];
    });
  }

  protected profileSignature(channelId: string, head: Head) {
    return this.headProfiles(channelId, head)
      .map((event) => event.id)
      .join(":");
  }

  protected save(channelId: string, head: Head, previousProfiles?: string) {
    const { persistence, discovery, heads } = this;

    if (
      !persistence ||
      !discovery?.authorized(channelId) ||
      this.disposed ||
      heads.peek(channelId) !== head
    )
      return;
    const profiles = this.headProfiles(channelId, head);
    const signature = profiles.map((event) => event.id).join(":");
    if (signature === previousProfiles) return signature;
    const record: SavedHead = {
      channelId,
      savedAt: head.savedAt,
      events: [...head.events],
      ...(head.notices ? { notices: [...head.notices] } : {}),
      profiles,
    };
    void persistence.write(record).catch(() => {});
    return signature;
  }

  /** Missing evidence cannot keep an earlier public preview readable: an
   * exact metadata read that omits a preview's metadata, with no newer
   * version arriving since `started`, denies it until a lookup finds it
   * public again (attendance's retry, a link or a search). */
  protected omittedPreview(
    id: string,
    events: readonly RelayEvent[],
    started: ReadonlyMap<string, RelayEvent | undefined>,
  ) {
    const { transport } = this;

    return (
      !!transport &&
      !events.some(
        (event) =>
          event.kind === 39000 &&
          event.pubkey === transport.relayAuthor &&
          tag(event, "d") === id,
      ) &&
      this.unchangedPreview(id, started.get(id))
    );
  }

  protected unchangedPreview(id: string, version: RelayEvent | undefined) {
    const { discovery } = this;

    return (
      !!discovery &&
      (!!discovery.get(id)?.readOnly ||
        discovery.suspendedChannels().includes(id)) &&
      version === discovery.metadataVersion(id)
    );
  }

  protected denyOmitted(omitted: ReadonlyMap<string, OmittedPreview>) {
    const { discovery } = this;

    for (const [id, { version, observedAt }] of omitted)
      if (!discovery?.authorized(id) && this.unchangedPreview(id, version))
        this.denyChannel(
          id,
          new Error("Conversation is unavailable"),
          observedAt,
        );
  }

  /** Ends a window's reads and leaves it showing only the refusal. */
  protected closeWindow(state: WindowState, error: unknown) {
    state.generation++;
    state.controller?.abort();
    state.noticeRead?.controller.abort();
    this.dropAux(state);
    state.events = [];
    state.notices.clear();
    state.noticeCursor = undefined;
    state.floor = undefined;
    state.traffic.clear();
    this.setWindow(state, {
      status: "error",
      rows: EMPTY_ROWS,
      error: describe(error),
      loadingOlder: false,
      refreshing: undefined,
    });
  }

  protected denyChannel(
    channelId: string,
    error: unknown,
    observedAt = this.now(),
  ) {
    const {
      discovery,
      heads,
      tails,
      windows,
      accessVersions,
      transport,
      persistence,
      options,
    } = this;

    // A chat still starting is not there to deny yet; only a refused or
    // missing create ends it (see channelWrites.start).
    if (discovery?.isPending(channelId)) return;
    // The community refused the account, not this channel. Its owner (the
    // relay service's deny) ends the session and decides what saved data
    // survives: it keeps it for an ended sign-in. Until then, stop showing
    // this channel's rows and preview, but keep its access and saved copy.
    if (refusalOfError(error)) {
      heads.delete(channelId);
      tails.delete(channelId);
      const state = windows.get(channelId);
      if (state) this.closeWindow(state, error);
      this.setList(this.list);
      return;
    }
    accessVersions.set(channelId, (accessVersions.get(channelId) ?? 0) + 1);
    discovery?.revoke(channelId);
    this.allowed?.delete(channelId);
    transport?.revokeAccess(() => {
      heads.delete(channelId);
      tails.delete(channelId);
      const state = windows.get(channelId);
      if (state) this.closeWindow(state, error);
      this.setList(
        {
          ...this.list,
          channels: freezeArray(
            this.list.channels.filter((channel) => channel.id !== channelId),
          ),
        },
        true,
      );
      void persistence?.remove(channelId).catch(() => {});
      void options.channelMedia?.forget([channelId]).catch(() => {});
      this.saveDiscovery(new Map([[channelId, { observedAt }]]));
    }, [channelId]);
  }
}
