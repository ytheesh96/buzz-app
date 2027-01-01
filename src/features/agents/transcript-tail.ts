// Incremental JSONL reads for harness usage. The host verifies the entire
// consumed prefix before returning new bytes, including changes in the middle.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { HostFilePage } from "../host/service";

/** Bytes read at once: a file's text and what is parsed from it are many times
 * what is kept of it, so little of either is held at a time. */
const PAGE = 2 << 20;
/** The most the host reads at once, for a line longer than a page. */
const MAX_PAGE = 32 << 20;
/** Most new bytes read through verified pages on a file past `coldLimit`
 * before handing off to one linear `readLarge` pass: a handful of 2 MiB pages
 * beats re-reading and JS-hashing the whole file, while huge bursts bail out
 * on the first page. */
const WARM_APPEND_LIMIT = 16 << 20;
/** Cap verified page reads per warm catch-up past `coldLimit` so lines near
 * the page boundary or continuous writes cannot loop indefinitely. */
const MAX_WARM_PAGES = 9;
/** The SHA-256 of nothing, which is what comes before a file's first page. */
const EMPTY =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/** The largest file the host's verified page reads cover (256 MiB). */
export const VERIFIED_READ_LIMIT = 256 * 1024 * 1024;

export type Tail<S> = Readonly<{ end: number; hash: string; state: S }>;

export type TranscriptTails<S> = Map<string, { tail?: Tail<S> }>;

type GrowingFile<S> = Readonly<{
  readPage?: (
    start: number,
    end: number,
    hash: string,
  ) => Promise<HostFilePage>;
  readWhole: () => Promise<Uint8Array>;
  /** Fallback when `readWhole` throws (e.g. over the 50 MiB whole-file cap):
   * reads the file in one pass and may return a verified checkpoint. */
  readLarge?: (
    error: unknown,
  ) => Promise<Readonly<{ result: S; tail?: Tail<S> }>>;
  /** Largest file size for incremental verified reads from a saved tail. */
  limit: number;
  /** Largest file size for cold verified paging from byte 0 (defaults to
   * `limit`). Kept at the whole-file cap when `readLarge` handles large cold
   * reads in one streaming pass instead of re-hashing the prefix per page. */
  coldLimit?: number;
  unread: () => S;
  /** The reader owns the complete prefix state. A preview of the unfinished
   * line must leave that state intact. */
  readOn: (state: S, text: string, complete: boolean) => S;
  /** Stops the read between pages. */
  signal?: AbortSignal;
}>;

// Only a BOM at the very beginning of the file is ignored.
export const decode = (bytes: Uint8Array, at: number) =>
  new TextDecoder("utf-8", { ignoreBOM: at > 0 }).decode(bytes);

async function hashPrefix(bytes: Uint8Array, end: number) {
  const prefix =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, end)
      : bytes.slice(0, end);
  const hash = await crypto.subtle.digest("SHA-256", prefix);
  return bytesToHex(new Uint8Array(hash));
}

async function readWhole<S>(file: GrowingFile<S>) {
  file.signal?.throwIfAborted();
  const bytes = await file.readWhole();
  const end = bytes.lastIndexOf(10) + 1;
  const state = end
    ? file.readOn(file.unread(), decode(bytes.subarray(0, end), 0), true)
    : file.unread();
  return {
    tail: { end, hash: await hashPrefix(bytes, end), state },
    rest: decode(bytes.subarray(end), end),
  };
}

/** The file's state once read to its end, on from `tail` a page at a time;
 * undefined when it is no longer the file `tail` was read from, a line is too
 * long for a page, or an append past `coldLimit` exceeds the warm budget
 * (where one linear `readLarge` pass avoids re-hashing the prefix per page). */
async function readPages<S>(
  file: GrowingFile<S>,
  tail: Tail<S>,
  limit = file.limit,
) {
  const coldLimit = file.coldLimit ?? file.limit;
  let { end, hash, state } = tail;
  let pages = 0;
  for (let size = PAGE; size <= MAX_PAGE; ) {
    file.signal?.throwIfAborted();
    const read = () => file.readPage?.(end, end + size, hash);
    // A file written to while the host checked it is most often still the
    // same up to here, so that page is read once more.
    const page = await read()
      ?.catch((error: unknown) =>
        /changed during its read/.test(
          error instanceof Error ? error.message : String(error),
        )
          ? read()
          : undefined,
      )
      .catch(() => undefined);
    if (!page?.prefixSha256 || page.size > limit) return undefined;
    pages++;
    const last = end + page.bytes.length >= page.size;
    if (
      !last &&
      page.size > coldLimit &&
      (page.size - tail.end > WARM_APPEND_LIMIT || pages >= MAX_WARM_PAGES)
    )
      return undefined;
    const lines = page.bytes.lastIndexOf(10) + 1;
    if (lines)
      state = file.readOn(
        state,
        decode(page.bytes.subarray(0, lines), end),
        true,
      );
    end += lines;
    hash = page.prefixSha256;
    if (last)
      return {
        tail: { end, hash, state },
        rest: decode(page.bytes.subarray(lines), end),
      };
    size = lines ? PAGE : size * 2;
  }
  return undefined;
}

export async function readGrowing<S>(
  stops: TranscriptTails<S>,
  key: string,
  file: GrowingFile<S>,
) {
  const kept = stops.get(key)?.tail;
  const entry: { tail?: Tail<S> } = {};
  stops.set(key, entry);
  const start = () => ({ end: 0, hash: EMPTY, state: file.unread() });
  try {
    let read =
      (kept && (await readPages(file, kept, file.limit))) ??
      (await readPages(file, start(), file.coldLimit ?? file.limit));
    if (!read) {
      try {
        read = await readWhole(file);
      } catch (error) {
        if (!file.readLarge) throw error;
        const large = await file.readLarge(error);
        if (large.tail && stops.get(key) === entry) entry.tail = large.tail;
        return large.result;
      }
    }
    if (file.readPage && stops.get(key) === entry) entry.tail = read.tail;
    const { state } = read.tail;
    return read.rest.trim() ? file.readOn(state, read.rest, false) : state;
  } finally {
    if (!entry.tail && stops.get(key) === entry) stops.delete(key);
  }
}
