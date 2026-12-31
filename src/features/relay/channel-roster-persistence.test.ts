import { afterEach, expect, it, vi } from "vitest";
import { byteSize } from "./budget";
import { createCacheDatabase } from "./cache-idb";
import {
  createChannelRosterPersistence,
  type LegacyRoster,
} from "./channel-roster-persistence";
import type { RelayEvent } from "./events";
import { installFakeIndexedDb } from "./fake-idb";
import { keypair, metadata, signed } from "./testing";

afterEach(() => vi.unstubAllGlobals());

const relay = keypair(),
  viewer = keypair(),
  authority = keypair(),
  next = keypair(),
  third = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const roster = (
  signer: ReturnType<typeof keypair>,
  created_at: number,
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["p", authority.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
const naming = (key: ReturnType<typeof keypair>, created_at: number) =>
  metadata(relay, channel, "decided", created_at, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", key.pubkey],
  ]);

/** Two windows of one device share the stores and the startup row. */
function windows() {
  installFakeIndexedDb((name, value) => vi.stubGlobal(name, value));
  let startup: LegacyRoster | undefined;
  const legacy = {
    read: async () => startup,
    mark: async (_previous: LegacyRoster | undefined, rosterEpoch: string) => {
      startup = { ...startup, rosterEpoch };
      return true;
    },
  };
  return () => createChannelRosterPersistence("viewer:relay", legacy);
}

it("keeps a newer saved roster when an older window saves, though the saved metadata is ahead of the chain", async () => {
  const open = windows();
  const savedAt = Date.now();
  const first = open();
  const second = open();
  const source = { relayAuthor: relay.pubkey, savedAt };
  // The first window had A's list, which both windows trusted.
  await first.write(
    source,
    new Map([
      [
        channel,
        {
          events: [
            roster(authority, 1_700_000_100),
            naming(authority, 1_700_000_050),
          ],
          observedAt: savedAt - 3000,
        },
      ],
    ]),
  );
  // The second window read it, and still trusts A.
  await second.read(relay.pubkey, savedAt);
  // The first window followed A's handoff to B and saved B's confirmed list,
  // with newer metadata that already names C: it awaits B's signed handoff.
  await first.write(
    { relayAuthor: relay.pubkey, savedAt: savedAt + 1000 },
    new Map([
      [
        channel,
        {
          events: [roster(next, 1_700_000_400), naming(third, 1_700_000_300)],
          observedAt: savedAt - 1000,
        },
      ],
    ]),
  );
  // The older window then saves its own, older A roster.
  await second.write(
    { relayAuthor: relay.pubkey, savedAt: savedAt + 2000 },
    new Map([
      [
        channel,
        {
          events: [
            roster(authority, 1_700_000_150),
            naming(authority, 1_700_000_050),
          ],
          observedAt: savedAt - 500,
        },
      ],
    ]),
  );
  // A restart reads B's list, not A's, beside the newer metadata.
  const saved = (await open().read(relay.pubkey, savedAt + 3000)) as
    | RelayEvent[]
    | undefined;
  expect(saved?.map((event) => [event.kind, event.pubkey])).toEqual([
    [39002, next.pubkey],
    [39000, relay.pubkey],
  ]);
});

const MAX_BYTES = 8 * 1024 * 1024;
const uuid = (n: number) =>
  `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
/** A relay-signed channel: its member list, then its metadata. */
function entry(
  id: string,
  created_at: number,
  observedAt: number,
  { members = 1, archived = false, padding = 0, signer = relay } = {},
) {
  return {
    events: [
      signed(signer, {
        kind: 39002,
        content: "",
        created_at,
        tags: [
          ["d", id],
          ["padding", "x".repeat(padding)],
          ...Array.from({ length: members }, (_, index) => [
            "p",
            index.toString(16).padStart(64, "0"),
            "",
            "member",
          ]),
        ],
      }),
      metadata(
        relay,
        id,
        "name",
        created_at,
        archived ? [["archived", "true"]] : [],
      ),
    ],
    observedAt,
  };
}

type Entry = ReturnType<typeof entry>;

/** The saved size and count decide when the list is full, so they must match
 * the rows on disk. */
async function expectTotalsToMatchRows() {
  type Stored = { bytes: number; events?: unknown };
  const database = createCacheDatabase("buzz-channel-roster-v1", 3, () => {});
  const { manifest, rows } = await database.transact<{
    manifest: { bytes: number; count: number };
    rows: Stored[];
  }>("readonly", ["manifest", "channels"], (tx, done, then) =>
    then(tx.objectStore("manifest").getAll(), ([manifest]) =>
      then(tx.objectStore("channels").getAll(), (rows: Stored[]) =>
        done({ manifest, rows }),
      ),
    ),
  );
  database.close();
  expect({ bytes: manifest.bytes, count: manifest.count }).toEqual({
    bytes: rows.reduce((sum, { bytes, ...row }) => sum + byteSize(row), 0),
    count: rows.filter((row) => row.events).length,
  });
}

/** A device whose saved channel list huge member lists have filled exactly. */
async function full() {
  const open = windows();
  const savedAt = Date.now();
  const store = open();
  const source = { relayAuthor: relay.pubkey, savedAt };
  const small = uuid(100);
  // Largest first, with IDs in reverse so row order cannot stand in for size.
  const huge = Array.from({ length: 13 }, (_, index) => uuid(12 - index));
  const channels = new Map(
    huge.map((id, index) => [
      id,
      entry(id, 1_700_000_300, savedAt, { members: 8000 - index * 100 }),
    ]),
  );
  channels.set(small, entry(small, 1_700_000_300, savedAt));
  const filler = uuid(101);
  channels.set(filler, entry(filler, 1_700_000_300, savedAt));
  await store.write(source, channels);
  let created = 1_700_000_300;
  let padding = 0;
  /** Resizes the filler channel until only `free` bytes are left. */
  const fill = async (free = 0) => {
    padding += MAX_BYTES - free - (await store.usage());
    channels.set(filler, entry(filler, ++created, savedAt, { padding }));
    await store.write(source, channels);
    expect(await store.usage()).toBe(MAX_BYTES - free);
  };
  await fill();
  /** What a restart would read: each saved channel's events. */
  const saved = async (now = savedAt) => {
    await expectTotalsToMatchRows();
    const events = (await open().read(
      relay.pubkey,
      now,
    )) as readonly RelayEvent[];
    const byChannel = new Map<string, RelayEvent[]>();
    for (const event of events) {
      const id = event.tags.find(([name]) => name === "d")?.[1] as string;
      byChannel.set(id, [...(byChannel.get(id) ?? []), event]);
    }
    return byChannel;
  };
  return { store, source, savedAt, channels, huge, small, fill, saved };
}

const archived = (events: readonly RelayEvent[] | undefined) =>
  !!events?.some(
    (event) =>
      event.kind === 39000 && event.tags.some(([name]) => name === "archived"),
  );

it("saves a new channel and an archive when huge member lists fill the cache", async () => {
  const { store, source, savedAt, channels, huge, small, saved } = await full();
  const added = uuid(200);
  channels.set(added, entry(added, 1_700_000_300, savedAt));
  channels.set(small, entry(small, 1_700_000_400, savedAt, { archived: true }));
  // The channel that has to make room changed in the same save.
  channels.set(
    huge[0] as string,
    entry(huge[0] as string, 1_700_000_400, savedAt, { members: 8001 }),
  );
  await store.write(source, channels);
  const after = await saved();
  expect({
    added: after.has(added),
    archived: archived(after.get(small)),
    // Only the largest channel made room.
    left: [...channels.keys()].filter((id) => !after.has(id)),
  }).toEqual({ added: true, archived: true, left: [huge[0]] });
});

it("adds missing channels from a complete scan, then changes nothing", async () => {
  const { store, source, savedAt, channels, saved } = await full();
  const added = [uuid(200), uuid(201)];
  // The second is large enough that no other large channel now fits beside it.
  for (const [index, id] of added.entries())
    channels.set(
      id,
      entry(id, 1_700_000_300, savedAt, { members: index ? 300 : 1 }),
    );
  // The same size as a saved channel, so neither may push out the other.
  const twin = uuid(202);
  channels.set(twin, entry(twin, 1_700_000_300, savedAt, { members: 7900 }));
  const scan = () =>
    store.write(
      source,
      new Map(),
      new Map(),
      { ids: new Set(channels.keys()), startedAt: savedAt },
      (ids = channels.keys()) =>
        new Map([...ids].map((id) => [id, channels.get(id) as Entry] as const)),
    );
  await scan();
  const first = await saved();
  expect(added.filter((id) => first.has(id))).toEqual(added);
  const bytes = await store.usage();
  await scan();
  expect(await saved()).toEqual(first);
  expect(await store.usage()).toBe(bytes);
});

it("leaves out the largest channel rather than keep its outdated copy", async () => {
  const { store, source, savedAt, channels, huge, saved } = await full();
  const largest = huge[0] as string;
  const update = entry(largest, 1_700_000_400, savedAt, {
    members: 8000,
    archived: true,
  });
  channels.set(largest, update);
  await store.write(source, channels);
  const after = await saved();
  expect([...channels.keys()].filter((id) => !after.has(id))).toEqual([
    largest,
  ]);
  // A window that is behind cannot save its older copy in the freed room.
  channels.set(largest, entry(largest, 1_700_000_350, savedAt));
  await store.write(source, channels);
  expect((await saved()).has(largest)).toBe(false);
  // The update itself is saved once removing another channel makes room.
  const other = huge[1] as string;
  channels.delete(other);
  channels.set(largest, update);
  await store.write(
    source,
    channels,
    new Map([[other, { observedAt: savedAt + 1 }]]),
  );
  expect((await saved()).has(largest)).toBe(true);
});

it("keeps a signed removal when it drops the channel for room", async () => {
  const { store, source, savedAt, channels, huge, fill, saved } = await full();
  const largest = huge[0] as string;
  // Removed at 200, then back under a list signed at 301.
  const removal = { id: "f".repeat(64), created_at: 1_700_000_200 };
  channels.delete(largest);
  await store.write(
    source,
    channels,
    new Map([[largest, { observedAt: savedAt - 1000, version: removal }]]),
  );
  // The kept removal takes room, so the channel returns a little smaller.
  channels.set(
    largest,
    entry(largest, 1_700_000_301, savedAt, { members: 7995 }),
  );
  await store.write(source, channels);
  await fill();
  // Dropping the largest would not quite make room: it leaves a record behind.
  const close = uuid(201);
  channels.set(close, entry(close, 1_700_000_300, savedAt, { members: 7995 }));
  await store.write(source, channels);
  const kept = await saved();
  expect([kept.has(largest), kept.has(close)]).toEqual([true, false]);
  channels.delete(close);
  // A later save drops it for a small channel.
  const later = { ...source, savedAt: savedAt + 1000 };
  const added = uuid(200);
  channels.set(added, entry(added, 1_700_000_300, savedAt));
  await store.write(later, channels);
  expect((await saved(later.savedAt)).has(largest)).toBe(false);
  // The removal is still kept a day after it was observed: a list older than it
  // is refused, though it is small enough to fit.
  const nextDay = { ...source, savedAt: savedAt + 24 * 60 * 60 * 1000 };
  channels.set(largest, entry(largest, 1_700_000_100, savedAt));
  await store.write(nextDay, channels);
  expect((await saved(nextDay.savedAt)).has(largest)).toBe(false);
  channels.set(largest, entry(largest, 1_700_000_400, savedAt));
  await store.write(nextDay, channels);
  expect((await saved(nextDay.savedAt)).has(largest)).toBe(true);
});

it("keeps a membership authority's list when room has to be made", async () => {
  const { store, source, savedAt, channels, huge, saved } = await full();
  const largest = huge[0] as string;
  const signer = async () => (await saved()).get(largest)?.[0]?.pubkey;
  const list = (created_at: number, members: number) =>
    entry(largest, created_at, savedAt, { members, signer: authority });
  channels.set(largest, list(1_700_000_301, 8000));
  await store.write(source, channels);
  // A newer list that cannot fit: the saved one still names the authority.
  channels.set(largest, list(1_700_000_302, 9000));
  await store.write(source, channels);
  expect(await signer()).toBe(authority.pubkey);
  // A removal that has to be held drops the largest relay-signed list.
  await store.write(
    source,
    new Map(),
    new Map([[uuid(300), { observedAt: savedAt }]]),
  );
  const after = await saved();
  expect([...channels.keys()].filter((id) => !after.has(id))).toEqual([
    huge[1],
  ]);
  // A channel that only dropping the authority's list would fit is left out.
  channels.delete(huge[1] as string);
  const added = uuid(200);
  channels.set(added, entry(added, 1_700_000_300, savedAt, { members: 7950 }));
  await store.write(source, channels);
  expect((await saved()).has(added)).toBe(false);
  expect(await signer()).toBe(authority.pubkey);
});

it("saves a membership authority's first list ahead of a new channel", async () => {
  const { store, source, savedAt, channels, huge, fill, saved } = await full();
  await fill(2000);
  const largest = huge[0] as string;
  const added = uuid(200);
  // Either change fits in the free room, but not both.
  channels.set(
    largest,
    entry(largest, 1_700_000_301, savedAt, {
      members: 8000,
      padding: 1500,
      signer: authority,
    }),
  );
  channels.set(added, entry(added, 1_700_000_300, savedAt));
  await store.write(source, channels);
  const after = await saved();
  expect([after.get(largest)?.[0]?.pubkey, after.has(added)]).toEqual([
    authority.pubkey,
    true,
  ]);
});
