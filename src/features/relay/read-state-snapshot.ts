import type { RelayEvent } from "./events.ts";
import { readBoundedText } from "./read-bounded-text.ts";
import {
  READ_SNAPSHOT_BYTES,
  READ_SNAPSHOT_EVENTS,
} from "./read-state-host.ts";
import { record } from "./read-state-model.ts";

export function readSnapshotCommunity(value: unknown): string | undefined {
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.community_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value.community_id,
    )
  )
    return;
  return value.community_id;
}
export const readSnapshotFilter = (viewer: string) => [
  { kinds: [30078], authors: [viewer], read_state_snapshot: 1 },
];
export function isReadSnapshotFilter(raw: unknown, viewer: string): boolean {
  if (!Array.isArray(raw) || raw.length !== 1 || !record(raw[0])) return false;
  const filter = raw[0];
  return (
    Object.keys(filter).sort().join(",") ===
      "authors,kinds,read_state_snapshot" &&
    filter.read_state_snapshot === 1 &&
    Array.isArray(filter.kinds) &&
    filter.kinds.length === 1 &&
    filter.kinds[0] === 30078 &&
    Array.isArray(filter.authors) &&
    filter.authors.length === 1 &&
    filter.authors[0] === viewer
  );
}
/** Use the transport's existing proof verifier and numeric work accounting. */
type VerifySnapshotEvents = (
  events: readonly unknown[],
  signal?: AbortSignal,
) => Promise<RelayEvent[]>;

/** Complete at the writer's cut only; not a CAS revision, message total or live cursor. */
export async function parseReadSnapshot(
  raw: unknown,
  viewer: string,
  communityId: string,
  verifyEvents: VerifySnapshotEvents,
  signal?: AbortSignal,
): Promise<RelayEvent[]> {
  if (
    !record(raw) ||
    raw.read_state_snapshot !== 1 ||
    raw.complete !== true ||
    raw.pubkey !== viewer ||
    raw.community_id !== communityId ||
    typeof raw.snapshot_id !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.snapshot_id) ||
    !Array.isArray(raw.events) ||
    raw.events.length > READ_SNAPSHOT_EVENTS ||
    new TextEncoder().encode(JSON.stringify(raw.events)).byteLength >
      READ_SNAPSHOT_BYTES
  )
    throw new Error("Complete read-state snapshot unavailable or mismatched");
  signal?.throwIfAborted();
  let events: RelayEvent[];
  try {
    events = await verifyEvents(raw.events, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  if (events.length !== raw.events.length)
    throw new Error("Snapshot event verification was incomplete");
  const coordinates = new Set<string>();
  for (const event of events) {
    signal?.throwIfAborted();
    if (event.pubkey !== viewer || event.kind !== 30078)
      throw new Error("Snapshot contains another principal or kind");
    // The envelope promises current events, never two versions of one address.
    const coordinate = event.tags.find(([name]) => name === "d")?.[1] ?? "";
    if (coordinates.has(coordinate))
      throw new Error("Snapshot contains duplicate coordinates");
    coordinates.add(coordinate);
  }
  signal?.throwIfAborted();
  return events;
}

/** Bound the encoded envelope before JSON parsing, in both browser and broker.
 * Event-array semantics retain their stricter independent 8 MiB budget. */
export function readSnapshotText(response: Response): Promise<string> {
  return readBoundedText(response, READ_SNAPSHOT_BYTES + 4096, {
    missing: "Read-state snapshot body missing",
    tooLarge: "Read-state snapshot response exceeds capacity",
  });
}
