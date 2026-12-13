import { eventDto, hasTag, newer, type RelayEvent } from "../events";
import { USER_STATUS_KIND } from "../user-status-policy";
import { VERIFIED_PROFILE_KIND } from "../verified-profile";
import { parseWindow } from "../window";
import { PROFILE_CACHE_BASE } from "../budget";
import type { SavedHead } from "../persistence";
import type { RosterRemoval } from "../channel-roster-persistence";
import { clientMetrics } from "../../developer/client-metrics";
import { yieldToHost } from "../yield";
import { freezeArray } from "../../../shared/freeze-array.ts";
import type { Head } from "./types";
import { ChannelStoreReads } from "./reads";

/** Restoring saved heads, roster and profiles at startup, and saving the roster
 * and profile mirror. */
export abstract class ChannelStoreHydration extends ChannelStoreReads {
  protected async hydrate() {
    const {
      persistence,
      transport,
      options,
      accessVersions,
      heads,
      now,
      directory,
      windows,
    } = this;

    const reveal = this.revealHydration;
    if (!persistence || !transport) return;
    const generation = this.epoch;
    let records: SavedHead[];
    try {
      records = await persistence.read();
    } catch {
      return;
    }
    if (
      !records.some((record) => record.channelId === options.initialChannelId)
    )
      reveal?.();
    let full = false;
    while (records.length) {
      const priorityIndex = records.findIndex(
        (record) => record.channelId === this.intent,
      );
      // Once the cache is full, only a channel opened meanwhile still restores.
      if (full && priorityIndex < 0) break;
      const [record] = records.splice(
        priorityIndex >= 0 ? priorityIndex : 0,
        1,
      );
      if (!record) break;
      const initial = record.channelId === options.initialChannelId;
      const accessVersion = accessVersions.get(record.channelId) ?? 0;
      if (this.disposed || generation !== this.epoch) return;
      if (
        !this.allowed?.has(record.channelId) ||
        heads.peek(record.channelId) ||
        !Number.isFinite(record.savedAt) ||
        record.savedAt > now() ||
        now() - record.savedAt > 86_400_000
      ) {
        if (initial) reveal?.();
        continue;
      }
      try {
        // Verify in channel-sized batches and yield between them; cache parsing never monopolizes startup.
        // Persisted input is untrusted even if an in-memory test object carries nostr-tools'
        // cached verification symbol. Reconstruct only wire fields before verification.
        const verifySaved = (value: unknown) =>
          eventDto(JSON.parse(JSON.stringify(value)));
        const saved = [
          ...record.events,
          ...(Array.isArray(record.notices) ? record.notices : []),
        ];
        // The host still validates every event; unavailable hosts use the JS path.
        const nativeEvents = await transport
          .verifyStored?.(saved)
          .catch(() => {});
        if (
          this.disposed ||
          generation !== this.epoch ||
          accessVersion !== (accessVersions.get(record.channelId) ?? 0) ||
          !this.allowed?.has(record.channelId)
        )
          return;
        const verified: RelayEvent[] = nativeEvents ?? [];
        for (let index = 0; !nativeEvents && index < saved.length; index += 8) {
          const started = performance.now();
          const batch = saved.slice(index, index + 8).map(verifySaved);
          clientMetrics.cpu(
            "verify.restore",
            performance.now() - started,
            batch.length,
          );
          verified.push(...batch);
          await yieldToHost();
          if (
            this.disposed ||
            generation !== this.epoch ||
            accessVersion !== (accessVersions.get(record.channelId) ?? 0) ||
            !this.allowed?.has(record.channelId)
          )
            return;
        }
        if (heads.peek(record.channelId)) continue;
        const events = verified.slice(0, record.events.length);
        const notices = transport
          .visible(verified.slice(record.events.length))
          .filter(
            (event) =>
              event.kind === 40099 &&
              event.pubkey === transport?.relayAuthor &&
              hasTag(event, "h", record.channelId),
          );
        const accessibleEvents = transport.visible(events);
        const page = parseWindow(
          record.channelId,
          null,
          transport.relayAuthor,
          accessibleEvents,
        );
        const rows = freezeArray(
          this.foldChannelMessages(
            record.channelId,
            transport.relayAuthor,
            page.events,
          ),
        );
        const head: Head = {
          rows,
          events: accessibleEvents,
          ...(notices.length ? { notices } : {}),
          cursor: page.cursor,
          hasMore: page.hasMore,
          savedAt: record.savedAt,
          cached: true,
          restored: true,
        };
        const reusedProfile = (value: unknown) => {
          const candidate = value as { pubkey?: string; id?: string };
          const existing =
            candidate?.pubkey && directory.event(candidate.pubkey);
          // Reuse the verified object, never raw bytes that merely claim its ID.
          return existing && existing.id === candidate.id
            ? existing
            : undefined;
        };
        const nativeProfiles = await transport
          .verifyStored?.(
            record.profiles.map((value) => reusedProfile(value) ?? value),
          )
          .catch(() => {});
        if (
          this.disposed ||
          generation !== this.epoch ||
          accessVersion !== (accessVersions.get(record.channelId) ?? 0) ||
          !this.allowed?.has(record.channelId)
        )
          return;
        const verifiedProfiles: RelayEvent[] = nativeProfiles ?? [];
        for (
          let index = 0;
          !nativeProfiles && index < record.profiles.length;
          index += 8
        ) {
          for (const value of record.profiles.slice(index, index + 8))
            verifiedProfiles.push(reusedProfile(value) ?? verifySaved(value));
          await yieldToHost();
          if (
            this.disposed ||
            generation !== this.epoch ||
            accessVersion !== (accessVersions.get(record.channelId) ?? 0) ||
            !this.allowed?.has(record.channelId)
          )
            return;
        }
        if (heads.peek(record.channelId)) continue;
        directory.accept(verifiedProfiles);
        // Profile subscribers can synchronously revoke/regrant or clear the
        // session. That callback is a boundary just like an awaited read.
        if (this.disposed || generation !== this.epoch) return;
        transport.restored?.(accessibleEvents);
        // Evidence subscribers can synchronously revoke access or clear caches too.
        if (
          this.disposed ||
          generation !== this.epoch ||
          !this.authorized(record.channelId)
        )
          return;
        // Records arrive newest first, so each is less recent than every head
        // already held. Stopping at the first that does not fit keeps the
        // newest, and skips verifying records that would be evicted.
        if (record.channelId === this.intent) heads.set(record.channelId, head);
        else if (!heads.setOldest(record.channelId, head)) {
          full = true;
          continue;
        }
        const state = windows.get(record.channelId);
        if (
          state &&
          (state.snapshot.status === "idle" ||
            state.snapshot.status === "loading")
        )
          this.adoptHead(state, head);
      } catch {
        /* Corrupt or unsigned cache records cannot reach the read model. */
      } finally {
        if (initial) reveal?.();
      }
      await yieldToHost();
    }
  }

  protected queueRosterRemoval(id: string, removal: RosterRemoval) {
    const prior = this.pendingRosterRemovals.get(id);
    if (!prior) {
      this.pendingRosterRemovals.set(id, removal);
      return;
    }
    const signed =
      removal.version &&
      newer(prior.version, removal.version) === removal.version
        ? removal
        : prior.version
          ? prior
          : undefined;
    const through = Math.max(
      prior.through ?? (prior.version ? 0 : prior.observedAt),
      removal.through ?? (removal.version ? 0 : removal.observedAt),
    );
    this.pendingRosterRemovals.set(
      id,
      signed
        ? { ...signed, ...(through ? { through } : {}) }
        : { observedAt: through },
    );
  }

  protected saveDiscovery(removed?: ReadonlyMap<string, RosterRemoval>) {
    const { persistence, discovery, transport, now } = this;

    clearTimeout(this.discoverySave);
    this.discoverySave = undefined;
    if (!persistence?.roster || !discovery || !transport || this.disposed)
      return;
    for (const [id, removal] of removed ?? [])
      this.queueRosterRemoval(id, removal);
    const removals = this.pendingRosterRemovals;
    this.pendingRosterRemovals = new Map();
    const complete = this.pendingCompleteRoster;
    this.pendingCompleteRoster = undefined;
    const changes = discovery.takeSavedChannelChanges();
    if (!changes.size && !removals.size && !complete) return;
    const generation = this.cleared;
    const completeRevision = this.completeRosterRevision;
    void persistence.roster
      .write(
        { relayAuthor: transport.relayAuthor, savedAt: now() },
        changes,
        removals,
        complete,
        (ids) => discovery.savedChannels(ids),
      )
      .catch(() => {
        if (this.disposed || generation !== this.cleared) return;
        discovery.retrySavedChannels(changes.keys());
        // A newer scan supersedes this proof even if its own write is in flight.
        if (complete && completeRevision === this.completeRosterRevision)
          this.pendingCompleteRoster = complete;
      });
  }

  /** Mirror the most recently used profiles so the next session starts with
   * their names. Like the directory, only a full cache clear empties it. */
  protected saveProfiles() {
    const { persistence, directory, transport } = this;

    clearTimeout(this.profileSave);
    this.profileSave = undefined;
    if (!persistence || this.disposed) return;
    // Saved even when the mirror could not be read, so a disable still lands.
    const authority = directory.queries.verifiedAuthority?.();
    const observed = JSON.stringify(authority ?? null);
    if (observed !== this.savedAuthority && persistence.writeStartup) {
      this.savedAuthority = observed;
      void persistence
        .writeStartup({ verifiedProfiles: authority ?? null })
        .catch(() => {
          this.savedAuthority = undefined;
        });
    }
    if (!persistence.writeProfiles || !this.profilesRestored) return;
    const held = directory.verifiedHeads(PROFILE_CACHE_BASE);
    if (authority) this.savedVerified = held;
    else if (held.length) {
      // Heads kept after a disable are newer than the saved copy of theirs.
      const address = (event: RelayEvent) =>
        `${event.pubkey}:${event.tags.find(([name]) => name === "d")?.[1]}`;
      const kept = new Set(held.map(address));
      this.savedVerified = [
        ...this.savedVerified.filter((event) => !kept.has(address(event))),
        ...held,
      ].slice(-PROFILE_CACHE_BASE);
    }
    const events = [
      ...directory.recent(PROFILE_CACHE_BASE),
      ...this.savedVerified,
    ];
    // Statuses are optional: they take the room the store leaves, least
    // recently changed giving way first.
    const statuses = transport?.statuses?.saved() ?? [];
    // Sorted, so reads that only reorder the LRU never rewrite the mirror.
    const signature = [...events, ...statuses]
      .map((event) => event.id)
      .sort()
      .join(":");
    if (signature === this.mirrored) return;
    this.mirrored = signature;
    void persistence.writeProfiles(events, statuses).catch(() => {
      this.mirrored = undefined;
    });
  }

  /** Show the saved names at once, then reread them in the background: the
   * newer kind 0 wins, and the directory change saves it back. */
  protected async restoreProfiles() {
    const { persistence, transport, directory, options } = this;

    const generation = this.cleared;
    let saved: unknown[] | undefined;
    try {
      saved = await persistence?.readProfiles?.();
    } catch {
      // An unreadable copy may still be good: never overwrite it this session.
      return;
    }
    try {
      // Names, verified names and statuses each hold up to the base count.
      if (!Array.isArray(saved) || saved.length > 3 * PROFILE_CACHE_BASE)
        return;
      const profiles: RelayEvent[] = [];
      // Any host failure or bad record falls back to checking one by one.
      const verified = await transport?.verifyStored?.(saved).catch(() => {});
      if (this.disposed || generation !== this.cleared) return;
      if (verified) profiles.push(...verified);
      else
        for (let index = 0; index < saved.length; index += 12) {
          for (const value of saved.slice(index, index + 12)) {
            try {
              profiles.push(eventDto(JSON.parse(JSON.stringify(value))));
            } catch {
              /* One bad record cannot discard the other names. */
            }
          }
          await yieldToHost();
          if (this.disposed || generation !== this.cleared) return;
        }
      // Verified names first, so restored kind 0 names publish with them.
      this.savedVerified = profiles
        .filter((event) => event.kind === VERIFIED_PROFILE_KIND)
        .slice(-PROFILE_CACHE_BASE);
      directory.restoreVerified(this.savedVerified);
      const names = profiles.filter((event) => event.kind === 0);
      directory.accept(names);
      transport?.statuses?.restore(
        profiles.filter((event) => event.kind === USER_STATUS_KIND),
      );
      if (!options.cachedOnly && names.length)
        void directory
          .ensure(
            names.map((event) => event.pubkey),
            "background",
            true,
          )
          .catch(() => {});
    } catch {
      // A corrupt copy never blocks fresh reads; the next save replaces it.
    } finally {
      // After a clear the disk copy is gone, so saving the directory is right.
      if (!this.disposed) {
        this.profilesRestored = true;
        this.saveProfiles();
      }
    }
  }

  protected async restoreStartup() {
    const { persistence, transport, discovery, now, options } = this;

    if (!persistence || !transport || !discovery) return;
    const generation = this.epoch;
    // Names do not depend on the saved roster: restore them alongside it.
    const profiles = this.restoreProfiles();
    try {
      const stored = await persistence.roster?.read(
        transport.relayAuthor,
        now(),
      );
      if (!stored) return;
      const nativeEvents = await transport
        .verifyStored?.(stored)
        .catch(() => {});
      if (this.disposed || generation !== this.epoch || this.discoveryObserved)
        return;
      const events: RelayEvent[] = nativeEvents ?? [];
      for (let index = 0; !nativeEvents && index < stored.length; index += 12) {
        events.push(
          ...stored
            .slice(index, index + 12)
            .map((value) => eventDto(JSON.parse(JSON.stringify(value)))),
        );
        await yieldToHost();
        if (
          this.disposed ||
          generation !== this.epoch ||
          this.discoveryObserved
        )
          return;
      }
      if (this.disposed || generation !== this.epoch || this.discoveryObserved)
        return;
      this.applyDiscovery(events, { cached: true });
      await (options.initialChannelId ? this.initialHydration : this.hydration);
    } catch {
      // Live evidence must be able to replace a corrupt copy with the same IDs.
      persistence.roster?.forgetBaseline();
      // Missing, corrupt or unavailable device storage never blocks fresh reads.
    } finally {
      await profiles;
    }
  }
}
