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
  acceptDevicePairing,
  askInvitePairing,
  declineDevicePairing,
  devicePairing,
  resetDevicePairing,
  takeDevicePairing,
} from "./device-pairing";
import {
  dropInvitePairing,
  type InvitePairingDeps,
  inviteClaimed,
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

function deps({
  saved,
  answer = true,
}: {
  saved?: string;
  answer?: boolean;
} = {}) {
  const progress = { done: vi.fn(), failed: vi.fn() };
  return {
    pair: vi.fn(async (_args: unknown) => {}),
    saveRoute: vi.fn(async () => "saved" as const),
    savedNodeId: vi.fn(async () => saved),
    ask: vi.fn(async () => (answer ? progress : undefined)),
    sleep: async () => {},
    progress,
  } satisfies InvitePairingDeps & Record<string, unknown>;
}

/** Opens the link and, with `status`, claims its code as the join dialog does. */
function open(status?: string, code = "v2.code") {
  const invite = parseInviteLink(link());
  if (!invite) throw new Error("unreadable");
  const joined = takeDevicePairing(invite);
  if (status) inviteClaimed(COMMUNITY, code, status);
  return { invite, joined };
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

it("opening an invite that pairs asks nothing, dials nothing and arms nothing until the join", () => {
  const { invite, joined } = open();
  // The join goes on without the route, secret or binding, and no question.
  expect(joined).toEqual({ community: invite.community, code: "v2.code" });
  expect(devicePairing.snapshot()).toBeUndefined();
  expect(tauri.invoke).not.toHaveBeenCalled();
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  // A link without the binding still asks, as before.
  const plain = parseInviteLink(link(""));
  if (!plain) throw new Error("unreadable");
  takeDevicePairing({ ...plain, pair: "A".repeat(43) });
  expect(devicePairing.snapshot()?.phase).toBe("ask");
});

it("a crafted link for a community this account already belongs to pairs nothing", async () => {
  open("already_member");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  const d = deps();
  const { session: s, read } = session([[roster([ALEX])]]);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("none");
  expect(read).not.toHaveBeenCalled();
  expect(d.ask).not.toHaveBeenCalled();
  expect(d.pair).not.toHaveBeenCalled();
  expect(d.saveRoute).not.toHaveBeenCalled();
  expect(tauri.invoke).not.toHaveBeenCalled();
  // Even a later fresh join (another code, another session's claim) doesn't arm it.
  inviteClaimed(COMMUNITY, "v2.code", "joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
});

it("a declined or failed join pairs nothing", async () => {
  // Declined: the dialog never claims the code.
  open();
  const d = deps();
  const { session: s } = session([[roster([ALEX])]]);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("none");
  // Failed: the claim was refused.
  inviteClaimed(COMMUNITY, "v2.code", "failed");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  // Another code claimed for that community doesn't arm this link.
  open("joined", "v2.other");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("none");
  expect(d.pair).not.toHaveBeenCalled();
});

it("a real redeem pairs: asks first, signs with the key that joined (no member list), then saves the route", async () => {
  const { invite } = open("joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(true);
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
  // No route saved yet: asked before dialing.
  expect(d.ask).toHaveBeenCalledWith(COMMUNITY);
  expect(d.ask.mock.invocationCallOrder[0]).toBeLessThan(
    d.pair.mock.invocationCallOrder[0] ?? 0,
  );
  expect(d.pair.mock.calls[0]?.[0]).toEqual({
    endpointAddr: ADDR,
    secret: SECRET,
    invite: true,
    name: "Alex",
  });
  expect(d.saveRoute).toHaveBeenCalledWith(COMMUNITY, ADDR);
  expect(d.progress.done).toHaveBeenCalledWith(false);
  // Once.
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("none");
  // Opening the same link again doesn't arm it again.
  takeDevicePairing(invite);
  inviteClaimed(COMMUNITY, "v2.code", "joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
});

it("declining the question dials nothing; a route to the same gateway needs no question", async () => {
  open("joined");
  const no = deps({ answer: false });
  const { session: s } = session([[roster([ALEX])]]);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", no)).toBe(
    "declined",
  );
  expect(no.pair).not.toHaveBeenCalled();
  expect(no.saveRoute).not.toHaveBeenCalled();
  resetInvitePairing();
  open("joined");
  const same = deps({ saved: "9".repeat(64) });
  const s2 = session([[roster([ALEX])]]).session;
  expect(await runInvitePairing(s2, ALEX, COMMUNITY, "Alex", same)).toBe(
    "paired",
  );
  expect(same.ask).not.toHaveBeenCalled();
  resetInvitePairing();
  // A route to another gateway is asked about first.
  open("joined");
  const other = deps({ saved: "7".repeat(64) });
  const s3 = session([[roster([ALEX])]]).session;
  expect(await runInvitePairing(s3, ALEX, COMMUNITY, "Alex", other)).toBe(
    "paired",
  );
  expect(other.ask).toHaveBeenCalled();
});

it("the question comes from the pairing prompt and resolves on Pair or Not now", async () => {
  const asked = askInvitePairing(COMMUNITY);
  expect(devicePairing.snapshot()).toEqual({
    phase: "ask",
    host: "relay.example",
    invite: true,
  });
  acceptDevicePairing();
  const progress = await asked;
  expect(devicePairing.snapshot()?.phase).toBe("pairing");
  progress?.done();
  expect(devicePairing.snapshot()?.phase).toBe("approved");
  resetDevicePairing();
  const declined = askInvitePairing(COMMUNITY);
  declineDevicePairing();
  expect(await declined).toBeUndefined();
  expect(devicePairing.snapshot()).toBeUndefined();
  // Not over another question.
  const plain = parseInviteLink(link(""));
  if (!plain) throw new Error("unreadable");
  takeDevicePairing({ ...plain, pair: "A".repeat(43) });
  expect(await askInvitePairing(COMMUNITY)).toBeUndefined();
});

it("another pairing link opened during the invite question doesn't take it over", async () => {
  const asked = askInvitePairing(COMMUNITY);
  const other = parseInviteLink(
    `buzz://join?relay=wss://other.example&code=v2.x&iroh=${ADDR}&pair=${"A".repeat(43)}`,
  );
  if (!other) throw new Error("unreadable");
  takeDevicePairing(other);
  // Still the invite's question, about the invite's community.
  expect(devicePairing.snapshot()).toEqual({
    phase: "ask",
    host: "relay.example",
    invite: true,
  });
  declineDevicePairing();
  expect(await asked).toBeUndefined();
  expect(tauri.invoke).not.toHaveBeenCalled();
  // That link wasn't used up: opening it again asks about it.
  takeDevicePairing(other);
  expect(devicePairing.snapshot()).toEqual({
    phase: "ask",
    host: "other.example",
  });
});

it("a held invite pairing ends when another link for the community is opened or the join dialog closes", () => {
  // A plain link for the same invite, then the join: nothing is armed.
  open();
  const plain = parseInviteLink(
    "buzz://join?relay=wss://relay.example&code=v2.code",
  );
  if (!plain) throw new Error("unreadable");
  takeDevicePairing(plain);
  inviteClaimed(COMMUNITY, "v2.code", "joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  // The join dialog closed without joining, then the same code is claimed.
  open();
  dropInvitePairing(COMMUNITY);
  inviteClaimed(COMMUNITY, "v2.code", "joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(false);
  // Another community's link or dialog leaves it alone.
  open();
  const elsewhere = parseInviteLink(
    "buzz://join?relay=wss://other.example&code=v2.code",
  );
  if (!elsewhere) throw new Error("unreadable");
  takeDevicePairing(elsewhere);
  dropInvitePairing("https://other.example");
  dropInvitePairing(undefined);
  inviteClaimed(COMMUNITY, "v2.code", "joined");
  expect(invitePairing.holds(COMMUNITY)).toBe(true);
});

it("doesn't pair if this account never shows up in the member list, or a list signed by another key", async () => {
  open("joined");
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

it("a failed pairing is logged and shown; another community's session does nothing", async () => {
  open("joined");
  const d = deps();
  const { session: s } = session([[roster([ALEX])]]);
  expect(
    await runInvitePairing(s, ALEX, "https://other.example", "Alex", d),
  ).toBe("none");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = new Error("expired");
  d.pair.mockRejectedValueOnce(error);
  expect(await runInvitePairing(s, ALEX, COMMUNITY, "Alex", d)).toBe("failed");
  expect(d.saveRoute).not.toHaveBeenCalled();
  expect(d.progress.failed).toHaveBeenCalledWith(error);
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});
