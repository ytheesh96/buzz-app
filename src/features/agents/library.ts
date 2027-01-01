import { isTransientFailure } from "../relay/errors.ts";

/** A display-only projection of the local and owner-authored relay inventory, not proof of
 * ownership, membership, custody or running state. No prompts/configuration. */
export type AgentLibrary = Readonly<{
  definitions: readonly Readonly<{
    id: string;
    name: string;
    avatar?: string;
  }>[];
  identities: readonly Readonly<{
    pubkey: string;
    name: string;
    avatar?: string;
    definitionId?: string;
  }>[];
}>;
export type AgentLibraryRead = AgentLibrary &
  Readonly<{
    error?: string;
    transient?: true;
  }>;
export type AgentLibraryReadOptions = Readonly<{
  /** True during a scheduled recovery tick: one background read, no nested retryRead. */
  recovery?: boolean;
}>;
export type AgentLibraryReader = (
  signal: AbortSignal,
  options?: AgentLibraryReadOptions,
) => Promise<AgentLibraryRead>;
export type AgentLibrarySnapshot = AgentLibrary &
  Readonly<{
    status: "unavailable" | "idle" | "loading" | "ready" | "error";
    /** Kept while a retry runs until a read settles it, so callers do not
     * unmount Retry and shift focus mid-attempt. */
    error?: string;
    /** Set by a failure that a later retry can fix (see isTransientFailure),
     * and kept with its error while one runs, until a read settles it. */
    transient?: true;
    /** A ready snapshot (including a partial read) is revalidating in the
     * background so shown rows stay selectable while recovery sees `busy`. */
    revalidating?: true;
  }>;
const empty = { definitions: Object.freeze([]), identities: Object.freeze([]) };

/** One artwork rule for every agent surface: an identity without its own art
 * shows its linked definition's art. Applied once where the snapshot is made. */
export function inheritDefinitionAvatars<T extends AgentLibrary>(
  library: T,
): T {
  const art = new Map(
    library.definitions.flatMap((row) =>
      row.avatar ? [[row.id, row.avatar] as const] : [],
    ),
  );
  // Keep reader extras such as a partial-source error.
  return {
    ...library,
    identities: library.identities.map((row) => {
      const avatar = row.avatar ?? art.get(row.definitionId ?? "");
      return avatar && avatar !== row.avatar ? { ...row, avatar } : row;
    }),
  };
}
export function createAgentLibrary(
  read: AgentLibraryReader | undefined,
  notify = (listener: () => void) => listener(),
) {
  let closed = false;
  const demands = new Set<object>();
  /** Open choosers that actively need session recovery retries. */
  const recoveryDemands = new Set<object>();
  let controller: AbortController | undefined;
  let pending: Promise<void> | undefined;
  /** True while `pending` is a single-attempt background recovery read. */
  let pendingRecovery = false;
  /** Counts clears, so a read joined before a disconnect stays its own. */
  let generation = 0;
  let snapshot: AgentLibrarySnapshot = {
    ...empty,
    status: read ? "idle" : "unavailable",
  };
  const listeners = new Set<() => void>();
  const demandListeners = new Set<() => void>();
  function publish(next: AgentLibrarySnapshot) {
    snapshot = Object.freeze(next);
    for (const listener of listeners) notify(listener);
  }
  function notifyDemand() {
    for (const listener of demandListeners) notify(listener);
  }
  /** Joins a read in flight, unless `fresh`, or a non-recovery read arrives
   * while only a single-attempt background recovery read is running; superseded
   * waiters follow the new read. `recovery` marks a scheduled recovery tick. */
  function refresh({ fresh = false, recovery = false } = {}): Promise<void> {
    if (closed || !read) return Promise.resolve();
    if (pending && !fresh && (recovery || !pendingRecovery)) return pending;
    controller?.abort();
    const owned = new AbortController();
    controller = owned;
    pendingRecovery = recovery;
    if (snapshot.status === "ready") {
      // Keep loaded/partial rows selectable while revalidating in the background.
      publish({ ...snapshot, revalidating: true });
    } else if (snapshot.error) {
      // Keep the prior failure visible until the retry settles so callers do
      // not unmount Retry and shift focus mid-attempt.
      publish({ ...snapshot, status: "loading" });
    } else {
      const { error: _, transient: __, revalidating: ___, ...kept } = snapshot;
      publish({ ...kept, status: "loading" });
    }
    pending = Promise.resolve()
      .then(() => {
        if (closed || owned.signal.aborted)
          throw new Error("Library read cancelled");
        return read(owned.signal, recovery ? { recovery: true } : undefined);
      })
      .then((library) => {
        if (!closed && !owned.signal.aborted) {
          if (controller === owned) {
            controller = undefined;
            pending = undefined;
            pendingRecovery = false;
          }
          publish({ ...inheritDefinitionAvatars(library), status: "ready" });
        }
      })
      .catch((error) => {
        if (!closed && !owned.signal.aborted) {
          if (controller === owned) {
            controller = undefined;
            pending = undefined;
            pendingRecovery = false;
          }
          const transient = isTransientFailure(error) || undefined;
          const {
            error: _,
            transient: __,
            revalidating: ___,
            ...kept
          } = snapshot;
          publish({
            ...kept,
            status: "error",
            error:
              "Could not read agent inventory. Check the community connection and local library, then retry; saved data is unchanged.",
            ...(transient ? { transient } : {}),
          });
        }
      })
      .finally(() => {
        if (controller === owned) {
          controller = undefined;
          pending = undefined;
          pendingRecovery = false;
        }
      })
      // A superseded read's waiters follow the read that replaced it, so a
      // finished refresh always means current inventory.
      .then(() => (controller !== owned && pending ? pending : undefined));
    return pending;
  }
  function clear() {
    generation++;
    controller?.abort();
    controller = undefined;
    pending = undefined;
    pendingRecovery = false;
    publish({ ...empty, status: closed || !read ? "unavailable" : "idle" });
  }
  return {
    queries: Object.freeze({
      snapshot: () => snapshot,
      refresh,
      retain({ refresh: refreshOnRetain = true, recovery = false } = {}) {
        const demand = {};
        const hadRecovery = recoveryDemands.size > 0;
        demands.add(demand);
        if (recovery) recoveryDemands.add(demand);
        if (refreshOnRetain) void refresh();
        if (recovery && !hadRecovery) notifyDemand();
        return () => {
          if (!demands.delete(demand)) return;
          if (recoveryDemands.delete(demand))
            // Defer zero-demand notification to a microtask so a chooser that
            // remounts on the same turn (such as inline @ completion per key)
            // hands off demand without resetting recovery backoff or the notice.
            queueMicrotask(() => {
              if (!closed && !recoveryDemands.size) notifyDemand();
            });
        };
      },
      subscribe(listener: () => void) {
        if (closed) return () => {};
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    }),
    retained: () => demands.size > 0,
    recoveryRetained: () => recoveryDemands.size > 0,
    subscribeRecovery(listener: () => void) {
      if (closed) return () => {};
      listeners.add(listener);
      demandListeners.add(listener);
      return () => {
        listeners.delete(listener);
        demandListeners.delete(listener);
      };
    },
    clear,
    reconnect() {
      // Initial establishment can follow a completed activation read. A real
      // disconnect clears this snapshot; only then is fresh inventory needed,
      // unless a source failed: a partial result is ready but not current.
      if (!demands.size) return;
      const failed = () =>
        snapshot.status === "error" ||
        (snapshot.status === "ready" && !!snapshot.error);
      // A read in flight began before this connection: reuse it, and reread
      // once if it fails.
      const joined = generation;
      if (pending)
        void pending.then(() => {
          if (joined === generation && demands.size && failed()) void refresh();
        });
      else if (snapshot.status !== "ready" || snapshot.error) void refresh();
    },
    dispose() {
      closed = true;
      demands.clear();
      recoveryDemands.clear();
      demandListeners.clear();
      clear();
      listeners.clear();
    },
  };
}
