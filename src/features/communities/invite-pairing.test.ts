import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
  Channel: class<T> {
    onmessage: (message: T) => void = () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import {
  devicePairing,
  resetDevicePairing,
  takeDevicePairing,
} from "./device-pairing";
import {
  type InvitePairingDeps,
  invitePairing,
  MEMBER_LIST_TRIES,
  resetInvitePairing,
  runInvitePairing,
} from "./invite-pairing";
import { parseInviteLink } from "./invite-link";
import type { RosterReader } from "./roster";

const encode = (value: unknown) =>
  btoa(JSON.stringify(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const ADDR = encode({
  id: "9".repeat(64),
  addrs: [{ Relay: "https://r.example/" }],
});
const SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const ALEX = "b".repeat(64);
const RELAY = "e".repeat(64);
const COMMUNITY = "https://relay.example";
const link = (extra = "&bind=invite") =>
  `buzz://join?relay=wss://relay.example&code=v2.code&iroh=${ADDR}&pair=${SECRET}${extra}`;

function roster(members: string[], extra: Record<string, unknown> = {}) {
  return {
    id: "1".repeat(64),
    pubkey: RELAY,
    created_at: 1_900_000_000,
    kind: 13534,
    tags: members.map((pk) => ["member", pk, "member"]),
    content: "",
    sig: "2".repeat(128),
    seenOn: "not sent",
    ...extra,
  };
}

function session(lists: unknown[][]) {
  const read = vi.fn(async () => lists.shift() ?? lists.at(-1) ?? []);
  return {
    session: { relayAuthor: RELAY, read } as unknown as RosterReader,
    read,
  };
}

function deps(): InvitePairingDeps & {
  pair: ReturnType<typeof vi.fn>;
  saveRoute: ReturnType<typeof vi.fn>;
} {
  return {
    pair: vi.fn(async () => {}),
    saveRoute: vi.fn(async () => "saved"),
    sleep: async () => {},
  };
}

beforeEach(() => {
  resetInvitePairing();
  resetDevicePairing();
  tauri.invoke.mockReset();
});
afterEach(() => {
  resetInvitePairing();
  resetDevicePairing();
});

it("reads bind=invite only with a pairing secret", () => {
  expect(parseInviteLink(link())?.bind).toBe("invite");
  expect(parseInviteLink(link(""))?.bind).toBeUndefined();
  expect(parseInviteLink(link("&bind=other"))?.bind).toBeUndefined();
  expect(
    parseInviteLink(link("&bind=invite&bind=invite"))?.bind,
  ).toBeUndefined();
  const noSecret = `buzz://join?relay=wss://relay.example&code=v2.code&iroh=${ADDR}&bind=invite`;
  expect(parseInviteLink(noSecret)?.bind).toBeUndefined();
});

it("an invite's own pairing asks nothing and is held for after the join", () => {
  const invite = parseInviteLink(link());
  if (!invite) throw new Error("unreadable");
  const joined = takeDevicePairing(invite);
  // The join goes on without the route, secret or binding, and no question.
  expect(joined).toEqual({ community: invite.community, code: "v2.code" });
  expect(devicePairing.snapshot()).toBeUndefined();
  expect(tauri.invoke).not.toHaveBeenCalled();
  expect(invitePairing.holds(COMMUNITY)).toBe(true);
  // A link without the binding still asks, as before.
  const plain = parseInviteLink(link(""));
  if (!plain) throw new Error("unreadable");
  takeDevicePairing({ ...plain, pair: "A".repeat(43) });
  expect(devicePairing.snapshot()?.phase).toBe("ask");
});

it("once joined, pairs with the key that joined and the relay's member list, then saves the route", async () => {
  const invite = parseInviteLink(link());
  if (!invite) throw new Error("unreadable");
  takeDevicePairing(invite);
  const d = deps();
  // The relay lists the new member a moment after the join.
  const { session: s, read } = session([
    [roster(["a".repeat(64)])],
    [roster(["a".repeat(64), ALEX])],
  ]);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, " Alex ", d)).toBe(
    "paired",
  );
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]).toEqual([
    [{ kinds: [13534], authors: [RELAY], limit: 1 }],
    { fresh: true },
  ]);
  const args = d.pair.mock.calls[0]?.[0];
  expect(args.endpointAddr).toBe(ADDR);
  expect(args.secret).toBe(SECRET);
  expect(args.name).toBe("Alex");
  // The whole signed event, and nothing else.
  expect(JSON.parse(args.membership)).toEqual({
    id: "1".repeat(64),
    pubkey: RELAY,
    created_at: 1_900_000_000,
    kind: 13534,
    tags: [
      ["member", "a".repeat(64), "member"],
      ["member", ALEX, "member"],
    ],
    content: "",
    sig: "2".repeat(128),
  });
  expect(d.saveRoute).toHaveBeenCalledWith(COMMUNITY, ADDR);
  // Once.
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("none");
  // Opening the same link again doesn't hold it again.
  takeDevicePairing(invite);
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
});

it("doesn't pair if this account never shows up in the member list, or a list signed by another key", async () => {
  const invite = parseInviteLink(link());
  if (!invite) throw new Error("unreadable");
  takeDevicePairing(invite);
  const d = deps();
  const { session: s, read } = session([
    [roster(["a".repeat(64)]), roster([ALEX], { pubkey: "f".repeat(64) })],
  ]);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe(
    "not-a-member",
  );
  expect(read).toHaveBeenCalledTimes(MEMBER_LIST_TRIES);
  expect(d.pair).not.toHaveBeenCalled();
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
});

it("a failed pairing is only logged; another community's session does nothing", async () => {
  const invite = parseInviteLink(link());
  if (!invite) throw new Error("unreadable");
  takeDevicePairing(invite);
  const d = deps();
  const { session: s } = session([[roster([ALEX])]]);
  expect(
    await runInvitePairing(s, ALEX, "https://other.example", "Alex", d),
  ).toBe("none");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  d.pair.mockRejectedValueOnce(new Error("expired"));
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("failed");
  expect(d.saveRoute).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});
