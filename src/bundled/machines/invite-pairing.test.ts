import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ communityRequest: vi.fn() }));
vi.mock("../../features/communities/api", () => api);

import type { CommunityReader } from "../../features/communities/service";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { type Invite, mintInvite, revokeInvite } from "../moderation/api";
import { provideInviteHooks } from "../moderation/invite-hooks";
import {
  cancelQueue,
  type InvitePairingDeps,
  invitePairingHooks,
  pairInvite,
} from "./invite-pairing";
import type { MachineClient } from "./machine-services";

const OWNER = "a".repeat(64);
const SAM = "d".repeat(64);
const RELAY = "e".repeat(64);
const GATEWAY = "9".repeat(64);
const OTHER_GATEWAY = "8".repeat(64);
const SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const ADDR = btoa(JSON.stringify({ id: GATEWAY, addrs: [] })).replace(
  /=+$/,
  "",
);
const COMMUNITY = "https://relay.example";
const INVITE: Invite = {
  invite_id: "inv_7",
  code: "v2.code",
  url: "https://relay.example/invite/v2.code",
  expires_at: 1_900_000_000,
  max_uses: 1,
  uses_remaining: 1,
};

function setup({
  saved = GATEWAY,
  startFails = false,
  oldHost = false,
  down = false,
} = {}) {
  const state = { down };
  const calls: [
    string,
    Record<string, unknown> | undefined,
    string | undefined,
  ][] = [];
  const client: MachineClient = {
    call: vi.fn(async (method, params, options) => {
      calls.push([method, params, options?.machineId]);
      if (state.down && options?.machineId === "m2")
        throw new Error("unreachable");
      if (method === "gateway.devices.list")
        return {
          gateway: {
            mode: "enforce",
            nodeId: options?.machineId === "m2" ? GATEWAY : OTHER_GATEWAY,
          },
          devices: [],
        };
      if (method === "gateway.pair.start") {
        if (startFails) throw new Error("busy");
        return {
          offer: "0123456789abcdef",
          secret: SECRET,
          expiresAt: 1_900_000_000,
          gateway: { nodeId: GATEWAY, endpointAddr: ADDR },
          ...(oldHost ? {} : { invite: "inv_7" }),
        };
      }
      if (method === "gateway.pair.cancel")
        return { cancelled: ["0123456789abcdef"] };
      throw new Error(`unexpected ${method}`);
    }),
  };
  const session = {
    relayAuthor: RELAY,
    read: vi.fn(async () => [
      {
        id: "1".repeat(64),
        pubkey: RELAY,
        created_at: 1,
        kind: 13534,
        tags: [
          ["member", OWNER, "owner"],
          ["member", SAM, "member"],
        ],
        content: "",
      },
    ]),
  };
  const reader = {
    snapshot: () => ({ viewer: OWNER }),
    retained: () => ({ status: "ready", viewer: OWNER, session }),
  } as unknown as CommunityReader;
  const machine = (id: string, pairs: boolean) =>
    ({
      id,
      capabilities: { gatewayPersonPairing: pairs },
    }) as unknown as RemoteMachine;
  const deps: InvitePairingDeps = {
    client: () => client,
    communities: () => reader,
    // m3 is the right gateway but can't pair invites; m1 is another gateway.
    machines: () => [
      machine("m3", false),
      machine("m1", true),
      machine("m2", true),
    ],
    savedNodeId: async () => saved,
    sleep: async () => {},
  };
  return { deps, calls, state };
}

afterEach(() => {
  api.communityRequest.mockReset();
  cancelQueue.clear();
});

it("ties a pairing to the invite on the machine serving the community, and the link carries it", async () => {
  const { deps, calls } = setup();
  const paired = await pairInvite(COMMUNITY, INVITE, deps);
  const start = calls.find(([m]) => m === "gateway.pair.start");
  expect(start?.[2]).toBe("m2");
  expect(start?.[1]).toEqual({
    invite: { id: "inv_7", code: "v2.code", expiresAt: 1_900_000_000 },
    relay: "https://relay.example",
    relayAuthor: RELAY,
    members: [OWNER, SAM],
  });
  // m3 (no invite pairing) was never asked.
  expect(calls.some(([, , id]) => id === "m3")).toBe(false);
  const url = new URL(paired.url);
  expect(url.protocol).toBe("buzz:");
  expect(url.searchParams.get("code")).toBe("v2.code");
  expect(url.searchParams.get("pair")).toBe(SECRET);
  expect(url.searchParams.get("iroh")).toBe(ADDR);
  expect(url.searchParams.get("bind")).toBe("invite");
  expect({ ...paired, url: INVITE.url }).toEqual(INVITE);
});

it("leaves the invite as it was when no machine of yours serves the community, or the pairing fails", async () => {
  expect(
    await pairInvite(COMMUNITY, INVITE, setup({ saved: "" }).deps),
  ).toEqual(INVITE);
  expect(
    await pairInvite(COMMUNITY, INVITE, setup({ saved: "7".repeat(64) }).deps),
  ).toEqual(INVITE);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(
    await pairInvite(COMMUNITY, INVITE, setup({ startFails: true }).deps),
  ).toEqual(INVITE);
  warn.mockRestore();
});

it("withdraws a plain offer from a host that doesn't know invite offers", async () => {
  const { deps, calls } = setup({ oldHost: true });
  expect(await pairInvite(COMMUNITY, INVITE, deps)).toEqual(INVITE);
  expect(calls.find(([m]) => m === "gateway.pair.cancel")?.[1]).toEqual({
    offer: "0123456789abcdef",
  });
});

it("minting goes through the hook; revoking the invite cancels its pairing", async () => {
  const { deps, calls } = setup();
  const stop = provideInviteHooks(invitePairingHooks(deps));
  try {
    api.communityRequest.mockResolvedValueOnce(INVITE);
    const minted = await mintInvite(COMMUNITY, 600, 1);
    expect(minted.url).toContain("bind=invite");
    api.communityRequest.mockResolvedValueOnce({ id: "inv_7", revoked_at: 2 });
    expect(await revokeInvite(COMMUNITY, { id: "inv_7" })).toEqual({
      id: "inv_7",
      revoked_at: 2,
    });
    const cancel = calls.find(([m]) => m === "gateway.pair.cancel");
    expect(cancel?.[1]).toEqual({ invite: { id: "inv_7" } });
    expect(cancel?.[2]).toBe("m2");
  } finally {
    stop();
  }
  // Without the hook, invites are as before.
  api.communityRequest.mockResolvedValueOnce(INVITE);
  expect(await mintInvite(COMMUNITY, 600, 1)).toEqual(INVITE);
});

it("a cancel on revoke that can't reach the machine is retried, queued and reported", async () => {
  const { deps, calls, state } = setup({ down: true });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const stop = provideInviteHooks(invitePairingHooks(deps));
  try {
    api.communityRequest.mockResolvedValueOnce({ id: "inv_7", revoked_at: 2 });
    expect(await revokeInvite(COMMUNITY, { id: "inv_7" })).toEqual({
      id: "inv_7",
      revoked_at: 2,
      pairingLeftOpen: true,
    });
    // Tried more than once before giving up for now.
    expect(
      calls.filter(([m, , id]) => m === "gateway.devices.list" && id === "m2")
        .length,
    ).toBeGreaterThan(1);
    expect(cancelQueue.size()).toBe(1);
    // Once the machine answers again, the queued cancel goes through.
    state.down = false;
    await cancelQueue.retry();
    expect(cancelQueue.size()).toBe(0);
    const cancel = calls.find(([m]) => m === "gateway.pair.cancel");
    expect(cancel?.[1]).toEqual({ invite: { id: "inv_7" } });
  } finally {
    stop();
    warn.mockRestore();
  }
  // No machine of yours serves the community: nothing to cancel, nothing reported.
  const none = setup({ saved: "" });
  const stopNone = provideInviteHooks(invitePairingHooks(none.deps));
  try {
    api.communityRequest.mockResolvedValueOnce({ id: "inv_8", revoked_at: 3 });
    expect(await revokeInvite(COMMUNITY, { id: "inv_8" })).toEqual({
      id: "inv_8",
      revoked_at: 3,
    });
    expect(cancelQueue.size()).toBe(0);
  } finally {
    stopNone();
  }
});
