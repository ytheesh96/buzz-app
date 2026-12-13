import {
  SIDEBAR_COORDINATES,
  WORKSPACE_PREFERENCE_COORDINATES,
} from "../sidebar-preferences";
import type { LiveGlobal } from "../live";
import type { RelayEvent } from "../events";
import type { RelaySessionCore } from "./core";
import { RelaySessionRoster } from "./roster";

/** Interests, warm roster and sidebar heads, unread repair, and global reads. */
export abstract class RelaySessionInterests extends RelaySessionRoster {
  protected updateInterests() {
    if (this.closed) return;
    // A chat still starting has no membership on the relay yet, which would
    // refuse its live tail; it subscribes once the relay confirms it.
    const joined = [
      ...this.channels.queries
        .list()
        .channels.filter((channel) => !channel.cached && !channel.pending)
        .map((channel) => channel.id),
      // A followed system channel never lists, but `get` serves it.
      ...[...this.followed].flat().filter((id) => {
        const channel = this.channels.queries.get?.(id);
        return !!channel && !channel.cached && !channel.pending;
      }),
    ];
    const ids = [
      ...new Set([
        ...joined,
        ...this.channels.demandedChannels().filter((id) => {
          const channel = this.channels.queries.get?.(id);
          return (
            this.channels.canAccess(id) && !channel?.cached && !channel?.pending
          );
        }),
      ]),
    ];
    // Channels agents' watches listen to. The live owner counts its wires
    // and admits them: joined channels share batched wires, and opened ones,
    // ranked first by `prioritize`, keep theirs; the rest get finite reads.
    const listened = new Set(ids);
    this.viewerLive = listened;
    for (const id of listened) this.knownToViewer(id);
    ids.push(
      ...[...new Set([...this.attended].flat())].filter((id) => {
        const channel = this.channels.queries.get?.(id);
        return (
          !listened.has(id) &&
          !!channel &&
          this.channels.canAccess(id) &&
          !channel.cached &&
          !channel.pending
        );
      }),
    );
    this.resolveAttended();
    const wanted = new Set(ids);
    for (const id of this.catchups.keys())
      if (!wanted.has(id)) this.catchups.delete(id);
    try {
      this.traffic?.prioritize?.(this.channels.demandedChannels());
      this.traffic?.update(ids, joined);
    } catch (error) {
      this.liveSnapshot = {
        ...this.liveSnapshot,
        status: "error",
        error: String(error),
      };
    }
    this.publishLive();
    this.warmRoster();
  }

  /** Warm every channel's head before it is opened: starred first, then the
   * rest by recency. The account preferences own the starred set, so warming
   * waits for them to settle; a slow read delays warmth, never demand loading. */
  protected warmRoster() {
    const { options } = this;

    if (this.closed || !options.warm) return;
    const prefs = this.sidebarPreferences.queries.snapshot();
    if (prefs.status === "idle" || prefs.status === "loading") return;
    this.channels.queries.warm?.(prefs.data?.starred ?? []);
  }

  protected receiveSidebar(events: readonly RelayEvent[]) {
    const {
      transport,
      legacyWorkspaceCoordinates,
      sidebarHeads,
      sidebarPreferences,
    } = this;

    if (!transport?.decodeSidebarPreferences || this.cacheClearing) return;
    for (const event of events) {
      if (event.kind !== 30078 || event.pubkey !== transport.viewer) continue;
      const coordinates = event.tags.filter(([name]) => name === "d");
      const coordinate = coordinates[0]?.[1];
      const legacy =
        !!coordinate && legacyWorkspaceCoordinates.includes(coordinate);
      if (
        coordinates.length !== 1 ||
        !coordinate ||
        (!legacy &&
          !WORKSPACE_PREFERENCE_COORDINATES.some(
            (value) => value === coordinate,
          ) &&
          !SIDEBAR_COORDINATES.some((value) => value === coordinate))
      )
        continue;
      const head = sidebarHeads.get(coordinate);
      if (
        head &&
        (head.created_at > event.created_at ||
          (head.created_at === event.created_at && head.id <= event.id))
      )
        continue;
      sidebarHeads.set(coordinate, {
        id: event.id,
        created_at: event.created_at,
      });
      if (legacy) this.invalidateLegacyWorkspaces();
      sidebarPreferences.invalidate();
    }
  }

  protected repairUnread(covered = false) {
    const { unread } = this;

    // A covered resume reads no snapshot, so it cannot replace the backstop.
    if (!covered) this.unreadRepairedAt = Date.now();
    unread.reconnect(covered);
  }

  /** Builds `globalReads`; the constructor calls it in its original place. */
  protected createGlobalReads() {
    const { timers, profiles, channels } = this;
    const store = this;
    return {
      profiles: {
        generation: -1,
        owed: () => this.profilesOwed,
        read() {
          store.profilesOwed = true;
          const read = ++store.profilesRead;
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!store.closed)
              void profiles.reconnect().then(
                () => {
                  if (read === store.profilesRead) store.profilesOwed = false;
                },
                () => {},
              );
          }, 0);
          timers.add(timer);
        },
      },
      membership: {
        generation: -1,
        // Recovery retries a failed or deferred roster read on its own.
        owed: () => channels.rosterOwed(),
        read: () => this.refreshRoster(),
        // The skipped roster read would also have read again the metadata the
        // drop left unconfirmed; that read stays owed.
        resumed: () => void channels.confirmMetadata(),
      },
    };
  }

  /** `continuous` is undefined when the route failed or went unreported. */
  protected settleGlobal(
    route: keyof RelaySessionCore["globalReads"],
    continuous?: boolean,
  ) {
    const { globalReads } = this;

    const global = globalReads[route];
    if (continuous !== false && global.generation === this.liveGeneration)
      return;
    global.generation = this.liveGeneration;
    if (!continuous || global.owed()) global.read();
    else if ("resumed" in global) global.resumed();
  }

  /** The reads a global route's replay covers (statuses and emoji for
   * `profiles`; read state and reminders for `membership`), once per
   * connection. A continuous replay already delivered every change since the
   * last connection heard the relay, so each owner resumes the state the
   * drop interrupted; otherwise it reads again. Like `settleGlobal`, a cut
   * replay reads again even after an earlier report on this connection, and
   * `continuous` is undefined when the route failed or went unreported. */
  protected settleCovered(route: LiveGlobal["route"], continuous?: boolean) {
    const {
      coveredGeneration,
      timers,
      emoji,
      statuses,
      sidebarPreferences,
      scheduledSends,
      reminders,
    } = this;

    if (
      continuous !== false &&
      coveredGeneration[route] === this.liveGeneration
    )
      return;
    coveredGeneration[route] = this.liveGeneration;
    const generation = this.liveGeneration;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (this.closed) return;
      if (route === "profiles") {
        if (continuous) {
          emoji.resume();
          statuses.resume();
        } else {
          emoji.reconnect();
          statuses.reconnect();
        }
        return;
      }
      if (!continuous) this.invalidateLegacyWorkspaces();
      sidebarPreferences.reconnect(continuous);
      scheduledSends?.reconnected();
      this.repairUnread(continuous);
      // Only while this same connection is still up.
      if (generation === this.liveGeneration && this.memoryConnected)
        void (continuous ? reminders?.resume() : reminders?.recover());
    }, 0);
    timers.add(timer);
  }
}
