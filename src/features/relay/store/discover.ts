import { isTransientFailure, ReadError, readErrorKind } from "../errors";
import { refusalOfError } from "../http-admission";
import { hasTag, tag, type RelayEvent } from "../events";
import { LARGE_READ_DEADLINE_MS } from "../reader";
import { listByteSize } from "../budget";
import { compareIds } from "../message-order";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { RosterRefresh, OmittedPreview } from "./types";
import {
  DISCOVERY_LIMIT,
  DISCOVERY_CONFIRM_LIMIT,
  describe,
  isAbort,
} from "./helpers";
import { ChannelStoreRoster } from "./roster";

/** The roster read (discovery) and its retries. */
export abstract class ChannelStoreDiscover extends ChannelStoreRoster {
  /** Apply roster authority as soon as it succeeds; names are a separate,
   * optional read and cannot delay revocation or overwrite newer live grants. */
  protected async discover(force = false, strong = false) {
    const {
      transport,
      discovery,
      options,
      controllers,
      now,
      pendingMetadata,
      checkedMetadata,
      accessVersions,
      windows,
      heads,
      tails,
      persistence,
    } = this;

    if (this.disposed || !transport || !discovery || options.cachedOnly) return;
    // Hints/establishment during a read require a later read. During a quota
    // pause they retain an obligation, not another request with a deadline.
    if (force) this.listAgain = true;
    if (strong) this.strongListAgain = true;
    if (!this.listBusy && performance.now() < this.listRetryAt) {
      // A newly mounted reader still needs a settled result for its retry.
      // Publish the existing error without bypassing the relay's cooldown.
      if (this.list.status === "error") this.setList(this.list, true);
      return;
    }
    if (
      this.listBusy ||
      (!this.listAgain &&
        this.list.status === "ready" &&
        this.rosterRefresh.state === "verified")
    )
      return;
    this.listAgain = false;
    // A post-write request queued behind an older pass must keep writer routing.
    const consistency = this.strongListAgain
      ? { consistency: "strong" as const }
      : {};
    this.strongListAgain = false;
    this.listRetryAt = 0;
    this.listBusy = true;
    this.rosterRefresh = Object.freeze({ state: "pending" });
    transport.rosterChanged?.(consistency.consistency === "strong");
    if (this.disposed) {
      this.listBusy = false;
      return;
    }
    this.coverage = "partial";
    // A retry after a failed read keeps the last complete read's stamp: the
    // channels are kept too, and nothing since has revoked by omission.
    if (this.list.status !== "ready")
      this.setList({
        status: "loading",
        channels: this.list.channels,
        coverage: this.coverage,
        ...(this.list.rosterAsOf !== undefined
          ? { rosterAsOf: this.list.rosterAsOf }
          : {}),
      });
    if (this.disposed) {
      this.listBusy = false;
      return;
    }
    let generation = this.epoch;
    let controller = new AbortController();
    controllers.add(controller);
    const started = discovery.rosterVersions();
    const scanObservations = new Set<string>();
    const scanGeneration = this.cleared;
    const observedAt = now();
    const overflowRevision = discovery.overflowRevision;
    let readingRoster = true;
    let denyAllOnFailure = true;
    let outcome: RosterRefresh = { state: "deferred" };
    /** Previews the pass's metadata reads omitted (see `denyOmitted`),
     * denied only once every batch has been read. */
    const omittedPreviews = new Map<string, OmittedPreview>();
    let metadataRead = false;
    try {
      const ids = new Set<string>();
      let scannedBytes = 0;
      const named = new Set<string | undefined>();
      let cursor: RelayEvent | undefined;
      let complete: Set<string> | undefined;
      let retainedComplete = false;
      let paged = false;
      // NIP-CL: the relay leaves system channels out of the `#p` roster read
      // below, so a NIP-CL pass also reads them through their opt-in filter.
      // Their ids join the same complete set, which proves their loss like any
      // other channel's. They apply with the first roster page, never before
      // it: applying commits the list as ready.
      let system: RelayEvent[] = [];
      if (transport.channelIdentity) {
        let systemCursor: RelayEvent | undefined;
        for (;;) {
          if (scannedBytes >= discovery.maxBytes)
            throw new ReadError(
              "invalid-response",
              "System channel discovery exceeded its read budget",
            );
          const rosters = await transport.read(
            [
              {
                kinds: [39002],
                ...consistency,
                "#p": [transport.viewer],
                "#t": ["system"],
                limit: DISCOVERY_LIMIT,
                ...(systemCursor
                  ? {
                      until: systemCursor.created_at,
                      before_id: systemCursor.id,
                    }
                  : {}),
              },
            ],
            { signal: controller.signal, deadlineMs: LARGE_READ_DEADLINE_MS },
          );
          if (this.disposed || generation !== this.epoch) return;
          scannedBytes += listByteSize(rosters);
          const members = rosters
            .filter(
              (event) =>
                event.kind === 39002 &&
                event.pubkey === transport.relayAuthor &&
                hasTag(event, "p", transport.viewer) &&
                hasTag(event, "t", "system") &&
                tag(event, "d"),
            )
            .sort(
              (a, b) => b.created_at - a.created_at || compareIds(a.id, b.id),
            );
          const last = members.at(-1);
          if (
            !members.every(
              (event) =>
                !systemCursor ||
                event.created_at < systemCursor.created_at ||
                (event.created_at === systemCursor.created_at &&
                  event.id > systemCursor.id),
            ) ||
            (rosters.length >= DISCOVERY_LIMIT && !last)
          )
            throw new ReadError(
              "invalid-response",
              "System channel discovery cursor did not advance",
            );
          for (const event of members) {
            const id = tag(event, "d");
            if (id) ids.add(id);
          }
          system.push(...members);
          if (rosters.length < DISCOVERY_LIMIT) break;
          systemCursor = last;
          // A roster can move ahead of this cursor mid-scan, as below, so a
          // paged system read needs the same omission confirmation.
          paged = true;
        }
      }
      // Bound scanned bytes as well as retained evidence, including repeated versions.
      for (;;) {
        const rosters = await transport.read(
          [
            {
              kinds: [39002],
              ...consistency,
              "#p": [transport.viewer],
              limit: DISCOVERY_LIMIT,
              ...(cursor
                ? { until: cursor.created_at, before_id: cursor.id }
                : {}),
            },
          ],
          // A page of full rosters can approach the read budget.
          { signal: controller.signal, deadlineMs: LARGE_READ_DEADLINE_MS },
        );
        if (this.disposed || generation !== this.epoch) return;
        scannedBytes += listByteSize(rosters);
        const members = rosters
          .filter(
            (event) =>
              event.kind === 39002 &&
              event.pubkey === transport.relayAuthor &&
              hasTag(event, "p", transport.viewer) &&
              tag(event, "d"),
          )
          .sort(
            (a, b) => b.created_at - a.created_at || compareIds(a.id, b.id),
          );
        for (const event of members) {
          const id = tag(event, "d");
          if (id) ids.add(id);
        }
        for (const event of rosters)
          if (event.kind === 39000 && event.pubkey === transport.relayAuthor)
            named.add(tag(event, "d"));
        const last = members.at(-1);
        const advances =
          members.every(
            (event) =>
              !cursor ||
              event.created_at < cursor.created_at ||
              (event.created_at === cursor.created_at && event.id > cursor.id),
          ) &&
          (rosters.length < DISCOVERY_LIMIT || !!last);
        const shortPage = advances && rosters.length < DISCOVERY_LIMIT;
        const pageComplete = shortPage ? ids : undefined;
        const evidence = system.length ? [...system, ...rosters] : rosters;
        system = [];
        if (
          !this.applyDiscovery(evidence, {
            complete: !paged ? pageComplete : undefined,
            started,
            observedAt,
            scanObservations,
          })
        )
          return;
        const overflowed = discovery.overflowRevision !== overflowRevision;
        if (overflowed) complete = undefined;
        if (this.disposed || (!shortPage && generation !== this.epoch)) return;
        if (!advances)
          throw new ReadError(
            "invalid-response",
            "Channel discovery cursor did not advance",
          );
        if (shortPage && !overflowed) {
          complete = ids;
          retainedComplete = !paged;
          break;
        }
        if (overflowed || scannedBytes >= discovery.maxBytes) break;
        cursor = last;
        paged = true;
      }
      if (complete && !retainedComplete) {
        denyAllOnFailure = false;
        const current = discovery.rosterVersions();
        const omitted = paged
          ? [...started].flatMap(([id, roster]) =>
              !complete?.has(id) &&
              current.get(id) === roster &&
              hasTag(roster, "p", transport.viewer) &&
              discovery.authorized(id)
                ? [id]
                : [],
            )
          : [];
        for (
          let offset = 0;
          offset < omitted.length;
          offset += DISCOVERY_CONFIRM_LIMIT
        ) {
          const confirmations = await this.readListed(
            omitted.slice(offset, offset + DISCOVERY_CONFIRM_LIMIT),
            consistency.consistency === "strong",
            controller.signal,
          );
          if (this.disposed || generation !== this.epoch) return;
          for (const event of confirmations) {
            const id = tag(event, "d");
            if (id) complete.add(id);
          }
          this.applyDiscovery(confirmations, { observedAt, scanObservations });
          if (this.disposed || generation !== this.epoch) return;
        }
        if (discovery.overflowRevision !== overflowRevision)
          complete = undefined;
        if (
          complete &&
          !this.applyDiscovery([], { complete, started, observedAt })
        )
          return;
      }
      if (complete) {
        scanObservations.clear();
        transport.rosterComplete?.();
      }
      // Saved metadata of a channel the viewer has not joined, as a public
      // preview's, is read again here too: the roster read never returns it.
      const outsideRoster = [...pendingMetadata].filter(
        (id) => !ids.has(id) && this.authorized(id),
      );
      const wanted = [
        ...[...ids].filter(
          (id) =>
            discovery.authorized(id) &&
            !named.has(id) &&
            (force || pendingMetadata.has(id) || !discovery.named(id)),
        ),
        ...outsideRoster,
      ];
      generation = this.epoch;
      readingRoster = false;
      denyAllOnFailure = false;
      // Applying our own complete roster can invalidate the original request.
      // Metadata gets a fresh cancellation owner, never another completeness set.
      controllers.delete(controller);
      controller = new AbortController();
      controllers.add(controller);
      for (let offset = 0; offset < wanted.length; offset += DISCOVERY_LIMIT) {
        const batch = wanted.slice(offset, offset + DISCOVERY_LIMIT);
        const versions = new Map(
          batch.map((id) => [id, discovery.metadataVersion(id)]),
        );
        const observedAt = now();
        const metadata = await transport.read(
          [
            {
              kinds: [39000],
              authors: [transport.relayAuthor],
              ...consistency,
              "#d": batch,
              limit: DISCOVERY_LIMIT,
            },
          ],
          { signal: controller.signal },
        );
        if (this.disposed || generation !== this.epoch) return;
        for (const id of batch) checkedMetadata.add(id);
        this.applyDiscovery(metadata);
        for (const id of batch)
          if (
            !discovery.authorized(id) &&
            this.omittedPreview(id, metadata, versions)
          )
            omittedPreviews.set(id, { version: versions.get(id), observedAt });
        if (this.disposed || generation !== this.epoch) return;
      }
      metadataRead = true;
      if (!this.disposed && generation === this.epoch) {
        outcome = { state: "verified" };
        this.metadataOwed = false;
      }
    } catch (error) {
      if (this.disposed || generation !== this.epoch) return;
      outcome = isAbort(error)
        ? { state: "deferred" }
        : {
            state: "error",
            error: describe(error),
            ...(isTransientFailure(error) ? { transient: true as const } : {}),
          };
      if (error instanceof ReadError && error.retryAfterMs !== undefined)
        this.listRetryAt = performance.now() + error.retryAfterMs;
      if (
        denyAllOnFailure &&
        readErrorKind(error) === "denied" &&
        // A community-wide refusal belongs to the relay service (see denyChannel).
        !refusalOfError(error)
      ) {
        discovery.denyAll();
        transport.revokeAccess(() => {
          for (const id of this.allowed ?? [])
            accessVersions.set(id, (accessVersions.get(id) ?? 0) + 1);
          this.allowed = new Set();
          for (const state of [...windows.values()]) this.evict(state);
          heads.clear();
          tails.clear();
          clearTimeout(this.discoverySave);
          this.discoverySave = undefined;
          this.pendingCompleteRoster = undefined;
          this.pendingRosterRemovals.clear();
          this.cleared++;
          // The kept directory is saved again after the clear.
          this.mirrored = undefined;
          this.savedAuthority = undefined;
          this.profileSave ??= setTimeout(this.saveProfiles.bind(this), 1000);
          void persistence?.clear().catch(() => {});
          void options.channelMedia?.retain([]).catch(() => {});
          this.setList({
            status: "error",
            channels: freezeArray([]),
            coverage: "partial",
            error: describe(error),
          });
        });
      } else {
        // Failed names do not discard successful membership authority.
        if (!readingRoster) this.applyDiscovery([]);
        this.setList({ ...this.list, status: "error", error: describe(error) });
      }
    } finally {
      // Failure or interruption has not fulfilled the writer requirement, even
      // after roster authority landed. Restore it before a queued pass starts.
      if (
        !this.disposed &&
        consistency.consistency === "strong" &&
        outcome.state !== "verified"
      )
        this.strongListAgain = true;
      controllers.delete(controller);
      if (!this.disposed && readingRoster) {
        // A partial pass can refresh only the channels it actually observed.
        if (
          scanGeneration === this.cleared &&
          scanObservations.size &&
          persistence?.roster
        ) {
          discovery.retrySavedChannels(scanObservations);
          this.discoverySave ??= setTimeout(this.saveDiscovery.bind(this), 500);
        }
        this.coverage = "partial";
        this.setList({ ...this.list, coverage: this.coverage });
      }
      this.listBusy = false;
      if (!this.disposed) {
        this.rosterRefresh = Object.freeze(outcome);
        // Stale work cannot consume a newer hint or certify freshness. A failed
        // read waits for deliberate retry/a later hint instead of draining work.
        const again =
          (this.listAgain ||
            (generation !== this.epoch && this.revokedEpoch === this.epoch)) &&
          outcome.state !== "error";
        // Before a queued pass starts: a denial retires the reads in flight.
        if (metadataRead) this.denyOmitted(omittedPreviews);
        if (again) void this.discover(true);
        else transport.rosterChanged?.();
        if (outcome.state === "verified")
          for (const id of windows.keys()) this.revalidateCached(id);
      }
    }
  }
}
