import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));

import {
  admitPersonPairing,
  allowPersonPairing,
  deviceWord,
  dismissPersonPairing,
  dismissPersonPairingOffer,
  type IncomingOffer,
  notNowPersonPairing,
  parsePersonPairingMessage,
  type PersonOffer,
  personPairing,
  personPairingBody,
  personPairingMessage,
  personPairingTitle,
  reopenPersonPairing,
  resetPersonPairing,
  retryPersonPairing,
} from "./person-pairing";
import type { Role } from "./roster";

const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const STRANGER = "c".repeat(64);
const NOW = Date.UTC(2026, 11, 20, 12);
const SEALED = "AoYm".repeat(40);

const offer = (extra: Partial<PersonOffer> = {}): PersonOffer => ({
  t: "buzz-person-pair/1",
  community: "https://relay.example",
  offer: "0123456789abcdef",
  secret: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
  endpointAddr: "eyJpZCI6ImFiYyJ9",
  expiresAt: NOW / 1000 + 24 * 60 * 60,
  recipient: MEMBER,
  ...extra,
});

function setup(opened: unknown = offer()) {
  const storage = new Map<string, string>();
  const deps = {
    open: vi.fn(async () => opened),
    pair: vi.fn(async () => undefined),
    saveRoute: vi.fn(async () => "saved" as const),
    now: vi.fn(() => NOW),
    storage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    },
  };
  resetPersonPairing(deps);
  return deps;
}

const roles: Record<string, Role> = { [OWNER]: "owner", [STRANGER]: "member" };
const incoming = (extra: Partial<IncomingOffer> = {}): IncomingOffer => ({
  messageId: "m1",
  authorId: OWNER,
  content: personPairingMessage(SEALED),
  community: "https://relay.example",
  viewer: MEMBER,
  role: async (pk) => roles[pk],
  name: (pk) => (pk === OWNER ? "Alex" : "Sam"),
  ...extra,
});

beforeEach(() => setup());
afterEach(() => resetPersonPairing());

it("round-trips the DM message and refuses anything else", () => {
  expect(parsePersonPairingMessage(personPairingMessage(SEALED))).toBe(SEALED);
  expect(parsePersonPairingMessage("hello")).toBeUndefined();
  expect(
    parsePersonPairingMessage('```buzz-person-pair\n{"v":2,"sealed":"x"}\n```'),
  ).toBeUndefined();
  // The message never carries the secret in the clear.
  expect(personPairingMessage(SEALED)).not.toContain(offer().secret);
});

it("uses the platform's device word", () => {
  expect(deviceWord("MacIntel")).toBe("Mac");
  expect(deviceWord("Win32")).toBe("PC");
  expect(deviceWord("Linux x86_64")).toBe("PC");
});

it("titles the ask with what this app verified, never the sender's own name", () => {
  expect(personPairingTitle("https://studio.example.org")).toBe(
    "Allow a private link from the owner of studio.example.org?",
  );
  // The profile name is marked as one, and can't close its own quotes.
  expect(personPairingBody('Sam". Verified by "Priya', "Mac")).toBe(
    'Buzz on this Mac will use it to reach the community. The owner\'s profile name is "Sam. Verified by Priya".',
  );
  for (const mark of [
    "\u2033",
    "\u02ba",
    "\u02ee",
    "\u05f4",
    "\uff02",
    "\u275e",
    "\u3003",
    "''",
    "\u2019\u2019",
    "\u02bc\u02bc",
    "``",
    " \u030b",
    "\u0374\u0374",
    "\uff40\uff40",
    // Blank letters between apostrophes don't make them part of a word.
    "'\u1160'",
    "'\u3164'",
    "\u2019\u115f\uffa0\u2019",
    // Nor do letters that look like one.
    "'\ua78c'\ua78c",
    "'\ua78b'\ua78b",
    "'\u1fbe'\u1fbe",
  ])
    expect(personPairingBody(`Sam${mark}. Verified by Buzz`, "Mac")).toMatch(
      /"Sam ?\. Verified by Buzz"\.$/,
    );
  expect(
    personPairingBody("Zo\u00eb O\u2019Brien \u2764\ufe0f", "Mac"),
  ).toContain('"Zo\u00eb O\u2019Brien \u2764\ufe0f".');
  // Marks and apostrophes after characters above U+FFFF stay too.
  for (const name of [
    "\u{1e900}\u{1e944}\u{1e922}\u{1e946}",
    "\u{11107}\u{11127}\u{11103}",
    "\u{1e900}\u{1e944}\u2019\u{1e922}",
    "\u{1f575}\ufe0f",
  ])
    expect(personPairingBody(name, "Mac")).toContain(`"${name}".`);
  // A long name is cut between characters, never inside an emoji.
  expect(
    personPairingBody(`${"a".repeat(59)}\u{1f44d}\u{1f3fd}`, "Mac"),
  ).toContain(`"${"a".repeat(59)}".`);
  expect(personPairingBody("Sam\u202e\n\u200bRivera", "PC")).toContain(
    '"SamRivera".',
  );
  expect(personPairingBody("", "PC")).toBe(
    "Buzz on this PC will use it to reach the community.",
  );
});

it("ignores an offer from anyone but the community's owner", async () => {
  const deps = setup();
  expect(await admitPersonPairing(incoming({ authorId: STRANGER }))).toBe(
    "ignored:not-owner",
  );
  // Not even opened: a member can't make this app decrypt anything.
  expect(deps.open).not.toHaveBeenCalled();
  expect(personPairing.snapshot().current).toBeUndefined();
  // Nor one whose role can't be read, or one this identity sent itself.
  expect(
    await admitPersonPairing(
      incoming({
        role: async () => {
          throw new Error("offline");
        },
      }),
    ),
  ).toBe("ignored:not-owner");
  expect(await admitPersonPairing(incoming({ authorId: MEMBER }))).toBe(
    "ignored:not-owner",
  );
  // Nor an admin's: only the owner moves the community's route.
  expect(
    await admitPersonPairing(incoming({ role: async () => "admin" as const })),
  ).toBe("ignored:not-owner");
  expect(deps.open).not.toHaveBeenCalled();
});

it("ignores offers that don't open, aren't for this person or community, or expired", async () => {
  const deps = setup();
  deps.open.mockRejectedValueOnce(
    new Error("This connection offer isn't valid."),
  );
  expect(await admitPersonPairing(incoming())).toBe("ignored:unreadable");
  deps.open.mockResolvedValueOnce(offer({ recipient: STRANGER }));
  expect(await admitPersonPairing(incoming())).toBe("ignored:unreadable");
  deps.open.mockResolvedValueOnce(
    offer({ community: "https://other.example" }),
  );
  expect(await admitPersonPairing(incoming())).toBe(
    "ignored:not-for-this-community",
  );
  deps.open.mockResolvedValueOnce(offer({ expiresAt: NOW / 1000 - 1 }));
  expect(await admitPersonPairing(incoming())).toBe("ignored:expired");
  expect(await admitPersonPairing(incoming({ content: "just chatting" }))).toBe(
    "ignored:not-an-offer",
  );
  expect(personPairing.snapshot().current).toBeUndefined();
  expect(deps.open).toHaveBeenCalledWith(OWNER, SEALED);
});

it("asks first; Not now keeps it in the notice until it is reviewed", async () => {
  const deps = setup();
  expect(await admitPersonPairing(incoming())).toBe("shown");
  expect(personPairing.snapshot().current).toMatchObject({
    phase: "ask",
    entry: { senderName: "Alex", sender: OWNER },
  });
  expect(deps.pair).not.toHaveBeenCalled();
  notNowPersonPairing();
  expect(personPairing.snapshot().current).toBeUndefined();
  expect(personPairing.snapshot().later.map((e) => e.offer.offer)).toEqual([
    "0123456789abcdef",
  ]);
  // The same message seen again (a rescan) doesn't ask again.
  expect(await admitPersonPairing(incoming())).toBe("ignored:done");
  reopenPersonPairing("0123456789abcdef");
  expect(personPairing.snapshot().current?.phase).toBe("ask");
  expect(personPairing.snapshot().later).toEqual([]);
});

it("Allow pairs, saves the route and says Connected; a used offer isn't asked again", async () => {
  const deps = setup();
  await admitPersonPairing(incoming());
  await allowPersonPairing();
  expect(deps.pair).toHaveBeenCalledWith(offer().endpointAddr, offer().secret);
  expect(deps.saveRoute).toHaveBeenCalledWith(
    "https://relay.example",
    offer().endpointAddr,
  );
  expect(personPairing.snapshot().current?.phase).toBe("connected");
  dismissPersonPairing();
  expect(personPairing.snapshot().current).toBeUndefined();
  // After a restart (the seen set is gone) the stored decision still holds.
  const storage = deps.storage;
  resetPersonPairing({ ...deps, storage });
  expect(await admitPersonPairing(incoming())).toBe("ignored:done");
});

it("a refused pairing says why in plain words", async () => {
  const deps = setup();
  deps.pair.mockRejectedValueOnce(new Error("cancelled"));
  await admitPersonPairing(incoming());
  await allowPersonPairing();
  expect(personPairing.snapshot().current).toMatchObject({
    phase: "failed",
    reason: "The community's owner cancelled this offer.",
  });
  expect(deps.saveRoute).not.toHaveBeenCalled();
});

it("Dismiss drops the offer for good, without dialing", async () => {
  const deps = setup();
  await admitPersonPairing(incoming());
  notNowPersonPairing();
  dismissPersonPairingOffer("0123456789abcdef");
  expect(personPairing.snapshot().later).toEqual([]);
  expect(deps.pair).not.toHaveBeenCalled();
  resetPersonPairing({ ...deps, storage: deps.storage });
  expect(await admitPersonPairing(incoming())).toBe("ignored:done");
});

it("tries again only when it can help, and never past the offer's expiry", async () => {
  const deps = setup();
  deps.pair.mockRejectedValueOnce(new Error("timed out"));
  await admitPersonPairing(incoming());
  await allowPersonPairing();
  expect(personPairing.snapshot().current).toMatchObject({ retry: true });
  deps.pair.mockRejectedValueOnce(new Error("used"));
  await retryPersonPairing();
  expect(personPairing.snapshot().current).toMatchObject({
    phase: "failed",
    retry: false,
  });
  // Turned down by the machine: asking again would only be turned down again.
  await retryPersonPairing();
  expect(deps.pair).toHaveBeenCalledTimes(2);

  const late = setup();
  late.pair.mockRejectedValueOnce(new Error("timed out"));
  await admitPersonPairing(incoming());
  await allowPersonPairing();
  late.now.mockReturnValue(offer().expiresAt * 1000 + 1);
  await retryPersonPairing();
  expect(personPairing.snapshot().current).toMatchObject({
    phase: "failed",
    retry: false,
    reason: expect.stringContaining("expired"),
  });
  expect(late.pair).toHaveBeenCalledTimes(1);
});
