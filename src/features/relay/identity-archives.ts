import { isRetryableRead, retryRead } from "./read-retry";
import { ReadError } from "./errors";
import { getEventHash } from "nostr-tools";
import { authTagOwner, withinTimeBounds } from "../agents/owner-attestation";
import { byteSize } from "./budget";
import { newer, signedAsRequested, type RelayEvent } from "./events";
import {
  archiveRequestTemplate,
  type IdentityArchiveAction,
} from "./identity-archive-protocol";
import { PublishRejected } from "./outbox";
import type { RelayReader } from "./reader";
import type { RelayWriter } from "./transport";
import { isStableArray, publishStable } from "../../shared/freeze-array.ts";

export type IdentityArchiveSnapshot = Readonly<{
  status: "unavailable" | "idle" | "loading" | "ready" | "error";
  archived: readonly string[];
  /** The replacement key each archived key's snapshot entry names, if any. */
  replacements?: Readonly<Record<string, string>>;
  eventId?: string;
  createdAt?: number;
  readAt?: number;
  error?: string;
  transient?: true;
  /** Earliest automatic retry after the relay's admission delay. */
  retryAt?: number;
}>;
export type IdentityArchives = ReturnType<
  typeof createIdentityArchives
>["queries"];

/** Base Buzz discovery rule: known-archived identities leave forward-looking
 * choices, fail open while archive state is unknown, and never hide the viewer
 * from themself (NIP-IA archival stays visible to its subject). Visibility
 * uses the last known archives; `state()` answers only from a fresh read. */
/** The relay archives an owned identity only when its latest profile names
 * its owner, and the caller can't publish that profile. */
export class UnattestedProfile extends Error {
  /** The relay has no profile of it at all, not just one without its owner. */
  constructor(readonly missingProfile = false) {
    super("Its profile doesn't name you as its owner");
  }
}

/** Publishes an identity's profile as that identity. */
/** Republishes an identity's own profile, naming its saved owner. */
export type IdentityAttest = (signal: AbortSignal) => Promise<unknown>;

export function archivedSet(archived: readonly string[]): ReadonlySet<string> {
  let lookup = archivedSets.get(archived);
  if (!lookup) {
    lookup = new Set(archived);
    if (isStableArray(archived)) archivedSets.set(archived, lookup);
  }
  return lookup;
}

export function archiveHides(
  archives: Pick<IdentityArchives, "snapshot"> | undefined,
  pubkey: string,
  viewer: string | undefined,
) {
  if (pubkey === viewer || !archives) return false;
  const archived = archives.snapshot().archived;
  return isStableArray(archived)
    ? archivedSet(archived).has(pubkey)
    : archived.includes(pubkey);
}
// Search and choosers ask once per candidate; snapshots publish a stable list.
const archivedSets = new WeakMap<readonly string[], ReadonlySet<string>>();
const empty: readonly string[] = Object.freeze([]);
const HEX = /^[0-9a-f]{64}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const ARCHIVE_ERROR =
  "Archive visibility is unknown. Retry to obtain a valid current relay snapshot (2 MiB limit).";
const noReplacements: Readonly<Record<string, string>> = Object.freeze({});

/** NIP-IA: an archived key's snapshot entry may name its replacement as a
 * third element. One that is not another valid key names none, and so does a
 * key whose entries disagree. */
function replacements(event: RelayEvent): Readonly<Record<string, string>> {
  const named = new Map<string, string | undefined>();
  for (const [name, key, next] of event.tags) {
    if (name !== "p" || !key || !HEX.test(key)) continue;
    const replacement =
      next && HEX.test(next) && next !== key ? next : undefined;
    named.set(
      key,
      named.has(key) && named.get(key) !== replacement
        ? undefined
        : replacement,
    );
  }
  const found = [...named].filter(
    (entry): entry is [string, string] => !!entry[1],
  );
  return found.length
    ? Object.freeze(Object.fromEntries(found))
    : noReplacements;
}

/** Relay-scoped NIP-IA visibility, never access, membership or liveness evidence.
 * The caller supplies only explicit NIP-11 self, never the contact-key fallback.
 * Reads are lazy finite snapshots, not a live archive subscription.
 * Requests are optional NIP-IA 9035/9036 writes; the relay re-verifies consent. */
export function createIdentityArchives(
  reader: RelayReader,
  authority: string | undefined,
  notify = (listener: () => void) => listener(),
  write?: { writer: RelayWriter | undefined; viewer: string | undefined },
) {
  const author = authority && HEX.test(authority) ? authority : undefined;
  const available = !!author;
  const writer = available ? write?.writer : undefined;
  const viewer = write?.viewer;
  const requests = new Set<AbortController>();
  const reads = new Set<AbortController>();
  const listeners = new Set<() => void>();
  let closed = false;
  let clearEpoch = 0;
  let staleEpoch = 0;
  let errorEpoch = 0;
  // Recovery may defer sidebar work; active consumers can claim the same read.
  let backgroundRead = false;
  // A read in flight across a reconnect may predate a change; retire its result.
  let retire = false;
  // The current read's own result, kept even when retired; only confirmation
  // uses it. Each read has its own, so a later read can't erase an earlier one.
  let currentRead:
    | { archived?: readonly string[]; usedSince?: boolean }
    | undefined;
  let controller: AbortController | undefined;
  let pending: Promise<void> | undefined;
  // One shared read after the pending one, for callers that need a read
  // started after their call (see `refresh({ fresh: true })`).
  let followUp: Promise<void> | undefined;
  // Keep only the ordering fence across cache clears; never revive old contents.
  // This is session-local rollback resistance, not a cross-device durable fence.
  let head: Pick<RelayEvent, "id" | "created_at"> | undefined;
  let snapshot: IdentityArchiveSnapshot = Object.freeze({
    status: available ? "idle" : "unavailable",
    archived: empty,
  });
  const isOlder = (
    a: Pick<RelayEvent, "id" | "created_at">,
    b: Pick<RelayEvent, "id" | "created_at">,
  ) =>
    a.created_at < b.created_at ||
    (a.created_at === b.created_at && a.id > b.id);
  const knownFields = (from: IdentityArchiveSnapshot) => {
    const { error: _, transient: __, retryAt: ___, ...known } = from;
    return known;
  };
  const errorFields = (from: IdentityArchiveSnapshot) => ({
    ...(from.error !== undefined ? { error: from.error } : {}),
    ...(from.transient ? { transient: true as const } : {}),
    ...(from.retryAt !== undefined ? { retryAt: from.retryAt } : {}),
  });
  const sinceFor = (from: IdentityArchiveSnapshot) =>
    from.createdAt !== undefined && from.createdAt < Number.MAX_SAFE_INTEGER
      ? from.createdAt + 1
      : undefined;
  const errorSnapshot = (error?: unknown): IdentityArchiveSnapshot => ({
    ...snapshot,
    status: "error",
    error: ARCHIVE_ERROR,
    ...(error === undefined || isRetryableRead(error)
      ? {
          transient: true as const,
          ...(error instanceof ReadError && error.retryAfterMs !== undefined
            ? { retryAt: Date.now() + error.retryAfterMs }
            : {}),
        }
      : {}),
  });
  function publish(next: IdentityArchiveSnapshot) {
    snapshot = Object.freeze(next);
    for (const listener of listeners) notify(listener);
  }
  /** Settled evidence the next demand rereads; visibility is retained. */
  function retired(from: IdentityArchiveSnapshot): IdentityArchiveSnapshot {
    return {
      ...knownFields(from),
      status: closed || !available ? "unavailable" : "idle",
    };
  }
  /** A transient failure keeps its recovery deadline even when retired. */
  function settle(next: IdentityArchiveSnapshot) {
    const stale = retire && !next.transient;
    retire = false;
    if (next.status === "ready" && currentRead)
      currentRead.archived = next.archived;
    publish(stale ? retired(next) : next);
  }
  const archiveFilter = (archiveAuthor: string, since: number | undefined) => [
    {
      kinds: [13535],
      authors: [archiveAuthor],
      ...(since !== undefined ? { since } : {}),
      limit: 1,
    },
  ];
  /** Validates a `kind: 13535` response and reconciles it monotonically
   * against `head` so an older concurrent response never replaces a newer
   * verified snapshot. */
  function resolveEvents(
    events: readonly RelayEvent[],
    since: number | undefined,
    base: ReturnType<typeof knownFields>,
    baseHead: Pick<RelayEvent, "id" | "created_at"> | undefined,
  ): IdentityArchiveSnapshot {
    const newerVerified = () =>
      head &&
      (!baseHead || isOlder(baseHead, head)) &&
      snapshot.createdAt !== undefined
        ? {
            ...knownFields(snapshot),
            status: "ready" as const,
            readAt: Date.now(),
          }
        : undefined;
    // When a verified snapshot is held, an empty conditional answer means
    // nothing newer exists. Before any list was held, a late empty full answer
    // preserves a concurrent first snapshot; after cache clear it still errors.
    if (!events.length) {
      if (since !== undefined)
        return (
          newerVerified() ?? { ...base, status: "ready", readAt: Date.now() }
        );
      if (!baseHead) {
        const current = newerVerified();
        if (current) return current;
      }
      if (!head)
        return { status: "ready", archived: empty, readAt: Date.now() };
    }
    const event = events[0];
    const markers = event?.tags.filter(([name]) => name === "-");
    if (
      events.length !== 1 ||
      !event ||
      event.kind !== 13535 ||
      event.pubkey !== author ||
      event.content !== "" ||
      markers?.length !== 1 ||
      markers[0]?.length !== 1 ||
      byteSize(event) > MAX_BYTES
    )
      throw new Error("Invalid archive snapshot");
    // NIP-01 ordering also applies when the relay replays an older snapshot.
    // Re-reading the identical head is valid; a losing equal-time id is not.
    if (baseHead && isOlder(event, baseHead))
      throw new Error("Stale archive snapshot");
    // A concurrent read already landed a strictly newer verified snapshot.
    if (head && isOlder(event, head)) {
      const current = newerVerified();
      if (current) return current;
      throw new Error("Stale archive snapshot");
    }
    const archived = [
      ...new Set(
        event.tags.flatMap(([name, key]) =>
          name === "p" && key && HEX.test(key) ? [key] : [],
        ),
      ),
    ].sort();
    head = { id: event.id, created_at: event.created_at };
    // An unchanged list keeps its reference, so readers skip a render.
    const previous = snapshot.archived;
    const same =
      previous.length === archived.length &&
      previous.every((key, index) => key === archived[index]);
    return {
      status: "ready",
      archived: same ? previous : publishStable(archived),
      replacements: replacements(event),
      eventId: event.id,
      createdAt: event.created_at,
      readAt: Date.now(),
    };
  }
  function refresh(background = false, full = false): Promise<void> {
    if (closed || !author) return Promise.resolve();
    // An active consumer also claims recovery of an already failed read.
    if (!background) backgroundRead = false;
    if (pending) return pending;
    retire = false;
    backgroundRead = background;
    const owned = new AbortController();
    controller = owned;
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending = completion;
    // Rereads keep the last known archives until the new snapshot replaces
    // them, so a known-archived identity never briefly looks live.
    const known = knownFields(snapshot);
    const baseHead = head;
    const since = full ? undefined : sinceFor(known);
    currentRead = { usedSince: since !== undefined };
    publish({ ...known, status: "loading" });
    void (async () => {
      try {
        if (closed || owned.signal.aborted) return;
        const events = await retryRead(
          (signal) =>
            reader.read(archiveFilter(author, since), {
              signal,
              priority: "background",
              fresh: true,
            }),
          owned.signal,
        );
        if (closed || owned.signal.aborted) return;
        settle(resolveEvents(events, since, known, baseHead));
      } catch (error) {
        if (!closed && !owned.signal.aborted) {
          errorEpoch++;
          settle(errorSnapshot(error));
        }
      } finally {
        if (controller === owned) {
          controller = undefined;
          pending = undefined;
        }
        finish();
      }
    })();
    return completion;
  }
  /** A read that starts after this call. One already in flight may predate a
   * change, so callers share one more read after it. */
  function refreshFresh(): Promise<void> {
    if (!pending) return refresh();
    backgroundRead = false;
    const clearedAt = clearEpoch;
    followUp ??= pending.then(() => {
      followUp = undefined;
      if (closed || clearedAt !== clearEpoch) return;
      return refresh();
    });
    return followUp;
  }
  /** Runs an independent foreground conditional read started now, bounded by
   * `deadline` and sharing the verified cache monotonically without waiting on
   * or altering app reads. Retries across cache clears until `deadline`. */
  async function read({
    deadline,
  }: {
    deadline?: number;
  } = {}): Promise<IdentityArchiveSnapshot> {
    for (let attempt = 0; deadline !== undefined || attempt < 2; attempt++) {
      if (closed || !author) return snapshot;
      if (deadline !== undefined && deadline <= Date.now())
        return Object.freeze(errorSnapshot());
      const owned = new AbortController();
      const timeout =
        deadline !== undefined ? new AbortController() : undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeout && deadline !== undefined) {
        timer = setTimeout(
          () =>
            timeout.abort(new ReadError("unavailable", "Relay read timed out")),
          deadline - Date.now(),
        );
      }
      reads.add(owned);
      const readSignal = timeout
        ? AbortSignal.any([owned.signal, timeout.signal])
        : owned.signal;
      const clearedAt = clearEpoch;
      const staleAt = staleEpoch;
      const errorAt = errorEpoch;
      const base = knownFields(snapshot);
      const baseHead = head;
      const since = sinceFor(base);
      try {
        const events = await retryRead((signal) => {
          const deadlineMs =
            deadline !== undefined
              ? Math.max(1, deadline - Date.now())
              : undefined;
          return reader.read(archiveFilter(author, since), {
            signal,
            priority: "foreground",
            fresh: true,
            ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          });
        }, readSignal);
        if (closed) return snapshot;
        if (owned.signal.aborted || clearedAt !== clearEpoch) continue;
        const settled = Object.freeze(
          resolveEvents(events, since, base, baseHead),
        );
        // Share verified evidence with later reads without clobbering an
        // in-flight app refresh, a reconnect's idle status, or an app refresh
        // failure that landed after this read started.
        const updatedList =
          settled.createdAt !== undefined &&
          (settled.createdAt !== snapshot.createdAt ||
            settled.eventId !== snapshot.eventId);
        const canReady =
          !pending &&
          staleAt === staleEpoch &&
          errorAt === errorEpoch &&
          snapshot.status !== "ready";
        if (updatedList || canReady) {
          publish({
            ...knownFields(settled),
            ...(canReady
              ? { status: "ready" as const }
              : {
                  ...errorFields(snapshot),
                  status: pending ? ("loading" as const) : snapshot.status,
                }),
          });
        }
        return settled;
      } catch (error) {
        if (closed) return snapshot;
        if (owned.signal.aborted || clearedAt !== clearEpoch) continue;
        return Object.freeze(errorSnapshot(error));
      } finally {
        clearTimeout(timer);
        reads.delete(owned);
      }
    }
    return snapshot;
  }
  /** Render and submit guard: self, relay owner/admin from the relay-signed
   * 13534 roster, or verified NIP-OA owner. `auth` is ownership evidence even
   * when `admin` is the path used to sign. Null means no path. */
  async function consent(target: string, signal: AbortSignal) {
    return (await inspect(target, signal)).path;
  }
  /** `consent()`'s path, and whether the read found a profile at all. */
  async function inspect(
    target: string,
    signal: AbortSignal,
  ): Promise<{
    path: { auth?: readonly string[]; admin?: true } | null;
    hasProfile: boolean;
  }> {
    if (closed || !writer || !viewer || !authority || !HEX.test(target))
      return { path: null, hasProfile: true };
    if (target === viewer) return { path: {}, hasProfile: true };
    const events = await reader.read(
      [
        { kinds: [0], authors: [target], limit: 1 },
        { kinds: [13534], authors: [authority], limit: 1 },
      ],
      { signal, priority: "foreground", fresh: true },
    );
    signal.throwIfAborted();
    const profile = events
      .filter((event) => event.kind === 0 && event.pubkey === target)
      .reduce<RelayEvent | undefined>(newer, undefined);
    // NIP-IA ownership ignores kind clauses; request time bounds apply at signing.
    const [tag, ...extra] =
      profile?.tags.filter(([name]) => name === "auth") ?? [];
    const auth =
      tag && !extra.length && (await authTagOwner(target, tag)) === viewer
        ? tag
        : undefined;
    signal.throwIfAborted();
    const roster = events
      .filter((event) => event.kind === 13534 && event.pubkey === authority)
      .reduce<RelayEvent | undefined>(newer, undefined);
    const role = roster?.tags.find(
      ([name, key]) => name === "member" && key === viewer,
    )?.[2];
    const admin = role === "owner" || role === "admin";
    const hasProfile = !!profile;
    if (!auth && !admin) return { path: null, hasProfile };
    return {
      path: { ...(auth && { auth }), ...(admin && { admin: true as const }) },
      hasProfile,
    };
  }
  async function request(
    action: IdentityArchiveAction,
    target: string,
    caller?: AbortSignal,
    /** For an identity the caller owns: a fresh owner proof (NIP-OA), used
     * when no consent path is usable now, as when its profile has none. */
    issue?: (target: string, signal: AbortSignal) => Promise<readonly string[]>,
    /** For an identity whose key the caller holds: republishes its own
     * profile with its saved owner proof. The relay also needs a proof naming
     * the owner on the latest profile, so a missing one is restored first. */
    attest?: IdentityAttest,
  ): Promise<void> {
    if (!writer) throw new Error("Archive is unavailable on this connection");
    const owned = new AbortController();
    let uncertain: unknown;
    requests.add(owned);
    const signal = AbortSignal.any([
      owned.signal,
      AbortSignal.timeout(20_000),
      ...(caller ? [caller] : []),
    ]);
    try {
      const { path, hasProfile } = await inspect(target, signal);
      // Relay order: role authority stands alone, so never attach a credential
      // whose time bounds could fail it.
      let auth = path?.admin ? undefined : path?.auth;
      let template = path && archiveRequestTemplate(action, target, auth);
      if (
        !template ||
        (auth && !withinTimeBounds(auth[2] ?? "", template.created_at))
      ) {
        if (!issue) throw new Error("You can no longer archive this identity");
        // The relay ignores a profile proof's time bounds, not its absence.
        if (!path && !attest) throw new UnattestedProfile(!hasProfile);
        auth = await issue(target, signal);
        signal.throwIfAborted();
        template = archiveRequestTemplate(action, target, auth);
        if (
          (await authTagOwner(target, auth)) !== viewer ||
          !withinTimeBounds(auth[2] ?? "", template.created_at)
        )
          throw new Error(
            "The owner proof issued for this identity is invalid",
          );
        if (!path && attest) {
          // The app's own profile, carrying the saved owner proof; it replaces
          // whatever else the relay's latest profile had.
          await attest(signal);
          signal.throwIfAborted();
          // Only the relay's latest profile counts: read it back.
          if (!(await consent(target, signal))?.auth)
            throw new Error(
              "The relay didn't accept its profile with your owner proof",
            );
          template = archiveRequestTemplate(action, target, auth);
        }
      }
      const signed = await writer.sign(structuredClone(template), signal);
      signal.throwIfAborted();
      if (
        !signedAsRequested(signed, template, viewer) ||
        getEventHash(signed) !== signed.id
      )
        throw new Error("Signer changed the archive request");
      try {
        await writer.publish(signed, signal);
      } catch (error) {
        // A definitive rejection changed nothing; an unknown outcome may have applied.
        if (error instanceof PublishRejected) throw error;
        uncertain = error;
      }
    } finally {
      requests.delete(owned);
    }
    // A read started before acceptance cannot confirm it; a failed re-read stays unknown.
    const confirm = async (full = false) => {
      while (pending) await pending;
      if (closed) throw new Error("Archive request was interrupted");
      const confirming = refresh(false, full);
      const confirmed = currentRead;
      await confirming;
      if (closed) throw new Error("Archive request was interrupted");
      return confirmed;
    };
    const expected = action === "archive";
    let confirmed = await confirm();
    // On a relay without monotonic kind 13535 timestamps, a second change in
    // the same second won't match `since: createdAt + 1`. Try one full read
    // before concluding the change did not apply.
    if (
      confirmed?.usedSince &&
      confirmed.archived !== undefined &&
      confirmed.archived.includes(target) !== expected
    )
      confirmed = await confirm(true);
    // This read's result, even if a reconnect retired it for other consumers
    // or another read started after it.
    if (confirmed?.archived?.includes(target) !== expected)
      throw (
        uncertain ?? new Error("The relay did not confirm the change. Retry.")
      );
  }
  /** From the latest successful read only, so deletion and confirmation never
   * act on retained evidence. */
  function state(pubkey: string): "unknown" | "archived" | "not-archived" {
    if (snapshot.status !== "ready" || !HEX.test(pubkey)) return "unknown";
    return snapshot.archived.includes(pubkey) ? "archived" : "not-archived";
  }
  function stop() {
    for (const owned of requests) owned.abort();
    for (const owned of reads) owned.abort();
    stopRead();
    return closed || !available ? "unavailable" : "idle";
  }
  function stopRead() {
    clearEpoch++;
    retire = false;
    currentRead = undefined;
    followUp = undefined;
    controller?.abort();
    controller = undefined;
    pending = undefined;
  }
  /** Forgets known visibility on full cache clear or session retirement. */
  function clear() {
    publish({ status: stop(), archived: empty });
  }
  /** Reconnect retires settled evidence, retaining visibility. A finite HTTP
   * read already in flight may finish and is retired when it settles.
   * Failures retain their recovery deadline. */
  function stale() {
    staleEpoch++;
    if (pending) {
      retire = true;
      return;
    }
    if (!snapshot.transient) publish(retired(snapshot));
  }
  return {
    queries: Object.freeze({
      snapshot: () => snapshot,
      subscribe(listener: () => void) {
        if (closed) return () => {};
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      state,
      ensure: ({ background = false }: { background?: boolean } = {}) => {
        if (!background) backgroundRead = false;
        if (pending) return pending;
        if (snapshot.status !== "idle") return Promise.resolve();
        return refresh(background);
      },
      /** With `fresh`, the read starts after this call: one already in flight
       * is followed by one more, shared. */
      refresh: ({ fresh = false }: { fresh?: boolean } = {}) =>
        fresh ? refreshFresh() : refresh(),
      read,
      /** Whether this community advertises an archive authority; fixed per session. */
      supported: available,
      writable: !!writer,
      consent,
      request,
    }),
    clear,
    stale,
    // The session owns socket readiness and admission timing for new retries.
    retry: (connected: boolean) =>
      !backgroundRead || connected
        ? refresh(backgroundRead)
        : Promise.resolve(),
    dispose() {
      closed = true;
      clear();
      listeners.clear();
    },
  };
}
