// @vitest-environment node
import { expect, it, vi } from "vitest";
import { purgeUsageCache, usageCache } from "./session-usage";

/** A database that orders transactions as IndexedDB does: reads run beside
 * each other, and a write runs alone, after all made before it. */
const db = vi.hoisted(() => ({
  made: [] as { mode: string; ended: Promise<unknown> }[],
  /** Set to hold the next transaction open until `release`. */
  hold: false,
  release: () => {},
  rows: [] as { key: string; savedAt: number }[],
  deleted: [] as string[],
  /** How long the database is given to open, or to run a transaction. */
  limitMs: undefined as unknown,
}));
vi.mock("../relay/cache-idb", () => ({
  createCacheDatabase: (...[, , , limitMs]: unknown[]) => {
    db.limitMs = limitMs;
    return {
      transact: (
        mode: string,
        _store: string,
        body: (
          tx: unknown,
          done: (value: unknown) => void,
          then: (request: unknown, next: (result: unknown) => void) => void,
        ) => void,
      ) => {
        const before = db.made
          .filter((one) => mode === "readwrite" || one.mode === "readwrite")
          .map((one) => one.ended);
        const held = db.hold
          ? new Promise<void>((resolve) => {
              db.release = resolve;
            })
          : undefined;
        db.hold = false;
        let found: unknown;
        const store = {
          put: (row: { key: string; savedAt: number }) => db.rows.push(row),
          delete: (key: string) => db.deleted.push(key),
          get: (key: string) => ({ get: key }),
          openCursor: () => ({}),
        };
        const ended = Promise.all(before)
          .then(() => held)
          .then(() => {
            body(
              { objectStore: () => store },
              (value) => {
                found = value;
              },
              (request, next) => {
                const { get } = request as { get?: string };
                if (get !== undefined)
                  return next(db.rows.find((row) => row.key === get));
                let at = 0;
                const step = () => {
                  const row = db.rows[at++];
                  next(
                    row
                      ? { value: row, primaryKey: row.key, continue: step }
                      : null,
                  );
                };
                step();
              },
            );
            return found;
          });
        db.made.push({ mode, ended });
        return ended;
      },
    };
  },
}));
vi.stubGlobal("indexedDB", {});
vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });

const settle = () => new Promise((resolve) => setTimeout(resolve));
const cacheOf = (name: string) =>
  usageCache({ relay: `wss://${name}.example`, owner: "f".repeat(64) });

it.each([
  ["its own", "busy"],
  ["another", "other"],
])(
  "loads a small entry while large ones load, with a save of %s community waiting",
  async (_whose, name) => {
    db.rows = [];
    const cache = cacheOf(`${name}-reader`);
    const saving = name === "busy" ? cache : cacheOf("saver");
    db.hold = true;
    const large = vi.fn();
    void cache.load("claude-code", "").then(large);
    await settle();
    const releaseFirst = db.release;
    const written = vi.fn();
    saving.save("codex", "a", "1", {}, written);
    await settle();
    // One begun while the save waits holds that save back too.
    db.hold = true;
    const later = vi.fn();
    void cache.load("goose", "").then(later);
    await settle();
    releaseFirst();
    await settle();
    const small = vi.fn();
    const own = vi.fn();
    void cache.load("usage-page", "").then(small);
    // A load of what was just saved still waits to find it.
    void saving.load("codex", "").then(own);
    await settle();
    expect(large).toHaveBeenCalledOnce();
    expect(small).toHaveBeenCalledOnce();
    expect(later).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
    db.release();
    await settle();
    expect(later).toHaveBeenCalledOnce();
    expect(written).toHaveBeenCalledOnce();
    expect(own).toHaveBeenCalledWith(
      new Map([["a", { stamp: "1", value: {} }]]),
    );
  },
);

it("deletes an entry kept too long, unless it was saved again meanwhile", async () => {
  const cache = cacheOf("old");
  const renewed = { key: "renewed", savedAt: 0 };
  db.rows = [
    { key: "gone", savedAt: 0 },
    renewed,
    { key: "live", savedAt: Date.now() },
  ];
  // Picking the live entry renews one the load has already passed over.
  const found = await cache.load("goose", "", () => {
    renewed.savedAt = Date.now();
  });
  expect([...found.keys()]).toEqual(["live"]);
  await settle();
  expect(db.deleted).toEqual(["gone"]);
});

it("purges once the loads under way end, not waiting for one made later", async () => {
  const leaving = cacheOf("leaving");
  const staying = cacheOf("staying");
  db.hold = true;
  void staying.load("goose", "");
  await settle();
  const releaseFirst = db.release;
  // A save the purge drops, waiting for that load.
  leaving.save("goose", "a", "1", {});
  await settle();
  const purged = vi.fn();
  const scope = `https://leaving.example:${"f".repeat(64)}`;
  void purgeUsageCache(scope).then(purged);
  await settle();
  db.hold = true;
  void staying.load("claude-code", "");
  await settle();
  releaseFirst();
  await settle();
  expect(purged).toHaveBeenCalled();
  db.release();
});

it("gives the usage cache a minute, so a large one is not given up on", async () => {
  await cacheOf("large").load("goose", "");
  expect(db.limitMs).toBe(60_000);
});
