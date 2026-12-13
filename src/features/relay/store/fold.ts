import type { ChannelMessage } from "../contracts";
import { foldMessages } from "../fold";
import { hasEventProof, type RelayEvent } from "../events";
import { byteSize, listByteSize } from "../budget";
import { clientMetrics } from "../../developer/client-metrics";
import type { Listener } from "./types";
import { ChannelStoreCore } from "./core";

/** Folding events into rows, reusing an earlier fold's rows when nothing it
 * read has changed. */
export abstract class ChannelStoreFold extends ChannelStoreCore {
  // A read returns new objects for the events it read before. The same id
  // with a checked hash is the same signed content.
  protected sameEvent(
    a: import("../events").EventData | undefined,
    b: import("../events").EventData,
  ) {
    return a === b || (a?.id === b.id && hasEventProof(a) && hasEventProof(b));
  }

  protected sameEvents(
    a: readonly import("../events").EventData[],
    b: readonly import("../events").EventData[],
  ) {
    return (
      a.length === b.length &&
      b.every((event, index) => this.sameEvent(a[index], event))
    );
  }

  /** Fold a channel's events. `previous` rows, from an earlier fold, come
   * back as they are when that fold read the same events in the same order
   * and no owner answer it used has changed. */
  protected foldChannelMessages(
    channelId: string,
    author: string,
    events: readonly import("../events").EventData[],
    previous?: readonly ChannelMessage[],
  ): readonly ChannelMessage[] {
    const { foldInputs, foldOwners, transport, directory } = this;

    const input = previous && foldInputs.get(previous);
    if (
      previous &&
      input?.channelId === channelId &&
      input.author === author &&
      this.sameEvents(input.events, events) &&
      !this.ownersChanged(foldOwners.get(previous))
    )
      return previous;
    const started = performance.now();
    const owners = new Map<string, string | undefined>();
    const rows = foldMessages(channelId, author, events, {
      signingAuthority: transport?.archiveAuthority,
      agentOwner: (pubkey) => {
        const owner = directory.queries.owner?.(pubkey);
        owners.set(pubkey, owner);
        return owner;
      },
    });
    foldOwners.set(rows, owners);
    foldInputs.set(rows, { channelId, author, events });
    clientMetrics.cpu("fold", performance.now() - started, events.length);
    return rows;
  }

  protected ownersChanged(
    owners: ReadonlyMap<string, string | undefined> | undefined,
  ) {
    const { directory } = this;
    return (
      !owners ||
      [...owners].some(
        ([pubkey, owner]) => directory.queries.owner?.(pubkey) !== owner,
      )
    );
  }

  protected markHead(events: readonly RelayEvent[] | undefined) {
    const { headMarks } = this;

    if (!events) return;
    const mark = headMarks.get(events) ?? ++this.headMark;
    headMarks.set(events, mark);
    return mark;
  }

  /** `byteSize` of a tail, without serializing its retained events again. */
  protected tailBytes(tail: NonNullable<ReturnType<typeof this.tails.peek>>) {
    return byteSize({ ...tail, events: [] }) - 2 + listByteSize(tail.events);
  }

  protected notify(listeners: Iterable<Listener> | undefined) {
    const { notifyListener } = this;

    for (const listener of listeners ?? []) notifyListener(listener);
  }
}
