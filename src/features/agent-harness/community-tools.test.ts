import { expect, it, vi } from "vitest";
import { appClient } from "../../buzz-mcp/app-client";
import { callTool } from "../../buzz-mcp/tools";
import { createAgentMemories, type MemoryReader } from "../agents/memory";
import { ownerReads } from "../agents/reads";
import type { AgentHandle } from "../agents/service";
import type { ReadFilter } from "../relay/events";
import type { RelayData } from "../relay/service";
import { createRelaySession } from "../relay/session";
import { keypair, scriptedTransport, signed } from "../relay/testing";
import { CommunityTools } from "./community-tools";

const self = "c".repeat(64);
const owner = "a".repeat(64);

/** A harness's client over the session's real serialized memory reads. */
function setup(host: Parameters<typeof createAgentMemories>[0]) {
  const agentMemories = createAgentMemories(host, owner, () => true).capability;
  const relay = {
    snapshot: () => ({ status: "ready", session: { agentMemories } }),
  } as unknown as RelayData;
  const community = new CommunityTools(() => ownerReads(relay, self));
  const remember = vi.fn<AgentHandle["remember"]>();
  const client = appClient(
    { pubkey: self, remember } as unknown as AgentHandle,
    { read: vi.fn(), ...community.options(self) },
  );
  return { client, remember };
}

it("gives a tool the partial listing a slow native read answers", async () => {
  vi.useFakeTimers();
  // AbortSignal.timeout runs on real time; put it on the fake clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  try {
    // It pages until its deadline and answers partial at 9.5 seconds.
    const { client } = setup(
      () =>
        new Promise((done) =>
          setTimeout(
            () =>
              done({
                entries: [
                  {
                    slug: "mem/a",
                    body: "a",
                    eventId: "e".repeat(64),
                    createdAt: 1,
                  },
                ],
                partial: true,
              }),
            9_500,
          ),
        ),
    );
    const reply = callTool(client, {}, "mem_get", {});
    await vi.advanceTimersByTimeAsync(9_500);
    await expect(reply).resolves.toMatch(
      /^mem\/a .*\nThis list is incomplete: some memory could not be read\.$/,
    );
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("dates a recreated memory entry after the tombstone the native read reports", async () => {
  const { client, remember } = setup(async () => ({
    entries: [],
    deleted: [{ slug: "mem/gone", createdAt: 4_000_000_001 }],
    partial: false,
  }));
  await expect(
    callTool(client, {}, "mem_set", { slug: "gone", text: "back" }),
  ).resolves.toMatch(/^saved; version /);
  expect(remember).toHaveBeenCalledWith("mem/gone", "back", 4_000_000_001);
});

it("reads a memory entry from the relay's writer before and after saving it", async () => {
  const host = vi.fn<MemoryReader>(async () => ({
    entries: [],
    partial: false,
  }));
  const { client, remember } = setup(host);
  await callTool(client, {}, "mem_set", { slug: "new", text: "note" });
  expect(remember).toHaveBeenCalled();
  expect(host.mock.calls.map(([, , slug, , strong]) => [slug, strong])).toEqual(
    [
      ["mem/new", true],
      ["mem/new", true],
    ],
  );
});

it("shares the session's conditional archive cache across harness tool calls", async () => {
  const viewerKey = keypair();
  const relayKey = keypair();
  const alice = keypair();
  const bob = keypair();
  const archiveSnapshot = signed(relayKey, {
    kind: 13535,
    created_at: 42,
    content: "",
    tags: [["-"], ["p", bob.pubkey]],
  });
  const archiveFilters: (readonly ReadFilter[])[] = [];
  const wire = scriptedTransport(viewerKey.pubkey, relayKey.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    archiveAuthority: relayKey.pubkey,
    query: async (filters) => {
      if (filters.some((f) => f.kinds?.includes(13535))) {
        archiveFilters.push(filters);
        const since = filters[0]?.since;
        return since !== undefined && archiveSnapshot.created_at < since
          ? []
          : [archiveSnapshot];
      }
      return [];
    },
  });
  try {
    const relay = {
      snapshot: () => ({ status: "ready", session: owner.session }),
    } as unknown as RelayData;
    const community = new CommunityTools(() => ownerReads(relay, self));
    const query = vi.fn(async () => []);
    const searchProfiles = vi.fn(async () => [
      {
        id: "1".repeat(64),
        pubkey: alice.pubkey,
        kind: 0,
        created_at: 1,
        tags: [],
        content: JSON.stringify({ name: "Alice" }),
        sig: "0".repeat(128),
      },
      {
        id: "2".repeat(64),
        pubkey: bob.pubkey,
        kind: 0,
        created_at: 1,
        tags: [],
        content: JSON.stringify({ name: "Alba" }),
        sig: "0".repeat(128),
      },
    ]);
    const agent = {
      pubkey: self,
      query,
      searchProfiles,
      verifiedProfileAuthority: () => Promise.resolve(null),
    } as unknown as AgentHandle;

    for (let i = 0; i < 3; i++) {
      const client = appClient(agent, {
        read: vi.fn(),
        ...community.options(self),
      });
      expect(await callTool(client, {}, "users", { q: "al" })).toBe(
        `${alice.pubkey} "Alice"`,
      );
    }

    expect(archiveFilters).toEqual([
      [{ kinds: [13535], authors: [relayKey.pubkey], limit: 1 }],
      [{ kinds: [13535], authors: [relayKey.pubkey], since: 43, limit: 1 }],
      [{ kinds: [13535], authors: [relayKey.pubkey], since: 43, limit: 1 }],
    ]);
    expect(query).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
  }
});
