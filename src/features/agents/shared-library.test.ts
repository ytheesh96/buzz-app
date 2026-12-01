import { expect, it } from "vitest";
import type { ReadFilter, RelayEvent } from "../relay/events";
import { keypair, ownedProfile, signed, type Key } from "../relay/testing";
import { readSharedAgents } from "./shared-library";

const record = (
  owner: Key,
  agent: Key,
  content: Record<string, unknown>,
  created_at = 1_700_000_000,
) =>
  signed(owner, {
    kind: 30177,
    created_at,
    content: JSON.stringify({ parallelism: 1, ...content }),
    tags: [["d", agent.pubkey]],
  });

/** A relay that answers each filter by kind and author, as NIP-01 does. */
function relay(events: readonly RelayEvent[]) {
  const reads: ReadFilter[][] = [];
  return {
    reads,
    reader: {
      async read(filters: readonly ReadFilter[]) {
        reads.push([...filters]);
        return events.filter((event) =>
          filters.some(
            (filter) =>
              filter.kinds?.includes(event.kind) &&
              (!filter.authors || filter.authors.includes(event.pubkey)),
          ),
        );
      },
    },
  };
}

it("lists other members' agents whose owner shares them with the viewer", async () => {
  const viewer = keypair(),
    owner = keypair(),
    stranger = keypair();
  const po = keypair(),
    listed = keypair(),
    hostOnly = keypair(),
    blocked = keypair(),
    claimed = keypair(),
    mine = keypair();
  const { reader } = relay([
    record(owner, po, {
      name: "Po",
      respond_to: "anyone",
      picture: "https://example.test/po.png",
    }),
    await ownedProfile(po, owner),
    record(owner, listed, {
      name: "Listed",
      respond_to: "allowlist",
      respond_to_allowlist: [viewer.pubkey],
    }),
    await ownedProfile(listed, owner),
    // Answers only its owner.
    record(owner, hostOnly, { name: "Host", respond_to: "owner-only" }),
    await ownedProfile(hostOnly, owner),
    // The relay would refuse to add it.
    record(owner, blocked, { name: "Blocked", respond_to: "anyone" }),
    await ownedProfile(blocked, owner),
    signed(blocked, {
      kind: 10100,
      content: JSON.stringify({ channel_add_policy: "owner_only" }),
      tags: [],
    }),
    // A record by someone the agent's profile does not name as its owner.
    record(stranger, claimed, { name: "Claimed", respond_to: "anyone" }),
    await ownedProfile(claimed, owner),
    // The viewer's own agents come from their own inventory.
    record(viewer, mine, { name: "Mine", respond_to: "anyone" }),
    await ownedProfile(mine, viewer),
  ]);

  const shared = await readSharedAgents(
    reader,
    viewer.pubkey,
    new AbortController().signal,
  );

  expect(shared).toEqual([
    { pubkey: listed.pubkey, name: "Listed", owner: owner.pubkey },
    {
      pubkey: po.pubkey,
      name: "Po",
      avatar: "https://example.test/po.png",
      owner: owner.pubkey,
    },
  ]);
});

it("follows the owner's newest record when it stops sharing", async () => {
  const viewer = keypair(),
    owner = keypair(),
    po = keypair();
  const { reader } = relay([
    record(owner, po, { name: "Po", respond_to: "anyone" }, 1_700_000_000),
    record(owner, po, { name: "Po", respond_to: "owner-only" }, 1_700_000_100),
    await ownedProfile(po, owner),
  ]);

  expect(
    await readSharedAgents(reader, viewer.pubkey, new AbortController().signal),
  ).toEqual([]);
});

it("reads no profiles when nothing is shared", async () => {
  const viewer = keypair(),
    owner = keypair(),
    agent = keypair();
  const { reader, reads } = relay([
    record(owner, agent, { name: "Host", respond_to: "owner-only" }),
  ]);

  await readSharedAgents(reader, viewer.pubkey, new AbortController().signal);

  expect(reads).toEqual([[{ kinds: [30177], limit: 500 }]]);
});
