import { isWorkflowOperation } from "../../workflows/protocol";
import { isOwnerInventoryFilter } from "../../agents/relay-library";
import { attemptEnded } from "../withdraw";
import type { ReadFilter, EventData } from "../events";
import { readErrorKind } from "../errors";
import type { OutgoingEvent } from "../outbox";
import { isProfileFilter, isOwnReadStateFilter } from "./helpers";
import { RelaySessionLocal } from "./local";

/** Access changes: revocation, abandoned chats, stranded sends. */
export abstract class RelaySessionAccess extends RelaySessionLocal {
  protected deferAccessNotifications(update: () => void) {
    const { notifications, quiet } = this;

    this.revoking++;
    try {
      update();
    } finally {
      if (--this.revoking === 0) {
        // An access change also settles what background batches still owe.
        const pending = new Set([...notifications, ...quiet.take()]);
        notifications.clear();
        quiet.immediately(() => {
          for (const listener of pending) this.notify(listener);
        });
        for (const revoked of [...this.followRevocations]) revoked();
      }
    }
  }

  protected purgeRecent(visible: (event: EventData) => boolean) {
    const { recent } = this;

    // Resolve all references before removing their evidence.
    const revoked = recent
      .entries()
      .flatMap(([id, { event }]) => (!visible(event) ? [id] : []));
    for (const id of revoked) recent.delete(id);
  }

  protected revokeAccess(commit: () => void, ids?: readonly string[]) {
    const {
      typing,
      transport,
      requests,
      resumes,
      writes,
      emoji,
      statuses,
      activity,
      memories,
      presence,
      channelActivity,
      views,
    } = this;

    this.deferAccessNotifications(() => {
      this.accessEpoch++;
      this.cancelPendingRosterReads?.();
      this.cancelUploads();
      // Lifecycle work is keyed by channel and rechecks access after every
      // read; with known ids, other channels' permission reads need not die.
      this.lifecycle.cancel(ids);
      this.details.cancel();
      this.memberAdministration.clear();
      typing.clear();
      // Saved owner inventory, read-state and profiles do not depend on channel access.
      // Preserve only those narrow reads; broad, mixed, ID and channel reads
      // must still retire.
      const retired = (filters: readonly ReadFilter[]) =>
        !filters.length ||
        filters.some(
          (filter) =>
            !isOwnerInventoryFilter(filter, transport?.viewer) &&
            !isOwnReadStateFilter(filter, transport?.viewer) &&
            !isProfileFilter(filter) &&
            !this.isArchiveFilter(filter),
        );
      requests.invalidate(retired);
      this.retireBackoffs(retired);
      const visible = this.visibility();
      // Profiles (kind 0) are global: any community member can read any of
      // them, so losing a channel does not make a name private. They stay.
      // Purge before notifying: callbacks must not be able to reseed denied data.
      this.purgeRecent(visible);
      resumes.clear();
      this.channels.purgeAccess((events) =>
        events.filter(this.visibility(events)),
      );
      writes?.purgeConfirmed(visible);
      emoji.clear();
      // Statuses are per person, not per channel, so they stay shown; reads
      // the access change retired start again.
      statuses.reconnect();
      activity.accessChanged();
      memories.clear();
      presence.clear();
      channelActivity.retain(this.canReadRemote.bind(this));
      this.activityRosterKey = undefined;
      this.workflows.clear();
      for (const purge of views.values()) purge();
      // The relay reapplies access to a new sync; nothing held survives.
      for (const view of this.artifactSyncs) view.restart();
      commit();
      this.unread.purge();
      this.inboxFeed.purge();
    });
  }

  protected abandonAccess(commit: () => void) {
    const { observedRechecks } = this;

    this.deferAccessNotifications(() => {
      this.batchLocal = undefined;
      // Keep a later grant from reusing the abandoned chat's recent events.
      this.purgeRecent(this.visibility());
      // Losing a pending chat's provisional access does not retire other reads
      // or writes. Only the observed projections need to recheck what they hold.
      for (const recheck of observedRechecks) recheck();
      commit();
    });
  }

  /** The channel of a failed or running timeline write: a message, reaction,
   * edit or deletion. Only membership decides whether these can be sent. Other
   * kinds, and workflow deletions, have their own owners or may target a
   * channel the viewer is not on (a create, an owner removing their agent), so
   * they are never stranded. */
  protected contribution(item: OutgoingEvent) {
    return (item.delivery === "failed" || item.delivery === "sending") &&
      [5, 7, 9, 40003].includes(item.event.kind) &&
      !isWorkflowOperation(item.event)
      ? item.event.tags.find(([name]) => name === "h")?.[1]
      : undefined;
  }

  /** Leaving or removal strands a channel's failed writes: nothing can retry
   * or reach them, including ones an earlier session left. After a complete
   * roster read or a confirmed Leave or Delete, the writer confirms which
   * channels the viewer cannot participate in no longer list them: a
   * replica's omission can be lag, and a local denial (a 401 or a ban) is not
   * removal. Writes that had already failed go, unless retried since. One
   * running or retried after the writer was asked is swept again once its
   * attempt ends, even if it fails before the answer arrives, since the
   * viewer may have rejoined meanwhile.
   * Unconfirmed intent stays for a regrant. One writer read runs at a time;
   * a request or a cancelled read sweeps again after it. */
  protected dropStrandedSends() {
    const { writes, lifetime } = this;

    const outbox = writes?.outbox;
    if (!outbox) return;
    if (this.sweeping) {
      this.sweepAgain = true;
      return;
    }
    this.sweeping = true;
    // Restored sends can still be loading when the first roster read lands.
    void outbox
      .ready()
      .then(async () => {
        const items = outbox.snapshot();
        const ids = [
          ...new Set(
            items.flatMap((item) => {
              const id = this.contribution(item);
              return id && !this.channels.canParticipate(id) ? [id] : [];
            }),
          ),
        ];
        if (!ids.length) return;
        // The writer's answer covers only writes that had failed when asked.
        // A retry keeps the ID but replaces the record, so keep the records.
        const settled = new Set(
          items.filter((item) => item.delivery === "failed"),
        );
        const gone = await this.channels
          .unlisted(ids, lifetime.signal)
          .catch((error: unknown) => {
            // Access changes cancel this read and may strand more sends. Only
            // another change can cancel the rerun's read, so this cannot loop.
            if (
              readErrorKind(error) === "cancelled" &&
              !lifetime.signal.aborted
            )
              this.sweepAgain = true;
            throw error;
          });
        for (const item of outbox.snapshot()) {
          const channelId = this.contribution(item);
          if (
            !channelId ||
            !gone.includes(channelId) ||
            this.channels.canParticipate(channelId)
          )
            continue;
          const { id } = item.event;
          if (settled.has(item)) void outbox.dismiss(id).catch(() => {});
          else
            void attemptEnded(outbox, id).then(
              this.dropStrandedSends.bind(this),
            );
        }
      })
      .catch(() => {})
      .finally(() => {
        this.sweeping = false;
        if (!this.sweepAgain) return;
        this.sweepAgain = false;
        this.dropStrandedSends();
      });
  }
}
