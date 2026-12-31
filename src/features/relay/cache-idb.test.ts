// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createCacheDatabase } from "./cache-idb";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** An IndexedDB that opens at once and whose transactions never finish. */
function stalled() {
  const db = {
    transaction: () => {
      const tx = { onabort: () => {}, abort: () => tx.onabort() };
      return tx;
    },
    close: () => {},
  };
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
}

it.each([
  ["by default", undefined, 2000],
  ["as long as its database allows", 60_000, 60_000],
])("gives up on a transaction %s", async (_name, limit, ms) => {
  vi.useFakeTimers();
  stalled();
  const database = createCacheDatabase("cache", 1, () => {}, limit);
  const ended = vi.fn();
  database.transact("readonly", "store", () => {}).catch(ended);
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).toHaveBeenCalledOnce();
});
