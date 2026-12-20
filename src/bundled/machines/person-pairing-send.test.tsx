// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(async () => "<svg></svg>"),
}));

import { parsePersonPairingMessage } from "../../features/communities/person-pairing";
import type { RelaySession } from "../../features/relay/session";
import type { MachineClient } from "./machine-services";
import { AddDevice, SendPairing, SendToPerson } from "./MachinePairing";
import {
  parsePersonPairings,
  personPairingLine,
  sendPairingToPerson,
} from "./person-pairing-send";

const OWNER = "a".repeat(64);
const ALEX = "b".repeat(64);
const SAM = "d".repeat(64);
const RELAY_AUTHOR = "e".repeat(64);
const GATEWAY = "9".repeat(64);
const SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const ADDR = btoa(JSON.stringify({ id: GATEWAY, addrs: [] })).replace(
  /=+$/,
  "",
);
const START = {
  offer: "0123456789abcdef",
  secret: SECRET,
  expiresAt: 1_900_000_000,
  gateway: { nodeId: GATEWAY, endpointAddr: ADDR },
  person: ALEX,
  personName: "Alex",
};

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fakeClient(fail?: string) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const client: MachineClient = {
    call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === fail) throw new Error(`${method} failed`);
      if (method === "gateway.pair.start") return START;
      return {};
    }),
  };
  return { client, calls };
}

function fakeSession({ dmFails = false } = {}) {
  const sent: [string, string][] = [];
  const names = new Map([
    [ALEX, { name: "Alex" }],
    [SAM, { name: "Sam" }],
    [OWNER, { name: "Robin" }],
  ]);
  const session = {
    relayAuthor: RELAY_AUTHOR,
    read: vi.fn(async () => [
      {
        id: "r",
        pubkey: RELAY_AUTHOR,
        kind: 13534,
        created_at: 1,
        content: "",
        sig: "",
        tags: [
          ["member", OWNER, "owner"],
          ["member", ALEX, "member"],
          ["member", SAM, "member"],
        ],
      },
    ]),
    profiles: {
      snapshot: () => names,
      subscribe: () => () => {},
      ensure: vi.fn(async () => {}),
    },
    directMessages: {
      open: vi.fn(async () => {
        if (dmFails) throw new Error("DM refused");
        return "dm1";
      }),
      delivered: vi.fn(async () => {}),
    },
    messages: {
      send: vi.fn((channel: string, text: string) => {
        sent.push([channel, text]);
        return "ev1";
      }),
    },
  } as unknown as RelaySession;
  return { session, sent };
}

it("starts an offer for the person, seals it to them and DMs only the ciphertext", async () => {
  const { client, calls } = fakeClient();
  const { session, sent } = fakeSession();
  const seal = vi.fn(async () => "AoYm".repeat(40));
  await sendPairingToPerson(
    {
      machineId: "m1",
      client,
      session,
      community: "https://relay.example",
      person: { pubkey: ALEX.toUpperCase(), name: "Alex" },
    },
    { seal },
  );
  expect(calls[0]).toEqual([
    "gateway.pair.start",
    { person: ALEX, name: "Alex" },
  ]);
  expect(seal).toHaveBeenCalledWith(ALEX, {
    t: "buzz-person-pair/1",
    community: "https://relay.example",
    offer: START.offer,
    secret: SECRET,
    endpointAddr: ADDR,
    expiresAt: START.expiresAt,
    recipient: ALEX,
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.[0]).toBe("dm1");
  expect(parsePersonPairingMessage(sent[0]?.[1])).toBe("AoYm".repeat(40));
  expect(sent[0]?.[1]).not.toContain(SECRET);
});

it("a send that fails cancels the offer", async () => {
  const { client, calls } = fakeClient();
  const { session } = fakeSession({ dmFails: true });
  await expect(
    sendPairingToPerson(
      {
        machineId: "m1",
        client,
        session,
        community: "https://relay.example",
        person: { pubkey: ALEX, name: "Alex" },
      },
      { seal: async () => "AoYm".repeat(40) },
    ),
  ).rejects.toThrow("DM refused");
  expect(calls.map(([m]) => m)).toEqual([
    "gateway.pair.start",
    "gateway.pair.cancel",
  ]);
  expect(calls[1]?.[1]).toEqual({ offer: START.offer });
});

it("withdraws a plain offer from a host that doesn't know person offers", async () => {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const client: MachineClient = {
    call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "gateway.pair.start") {
        const { person: _p, personName: _n, ...plain } = START;
        return plain;
      }
      return {};
    }),
  };
  const { session } = fakeSession();
  const seal = vi.fn(async () => "AoYm".repeat(40));
  await expect(
    sendPairingToPerson(
      {
        machineId: "m1",
        client,
        session,
        community: "https://relay.example",
        person: { pubkey: ALEX, name: "Alex" },
      },
      { seal },
    ),
  ).rejects.toThrow("can't send a pairing to a person yet");
  expect(seal).not.toHaveBeenCalled();
  expect(calls.map(([m]) => m)).toEqual([
    "gateway.pair.start",
    "gateway.pair.cancel",
  ]);
});

it("parses the owner's list and words each state", () => {
  const rows = parsePersonPairings({
    pairings: [
      {
        offer: START.offer,
        person: ALEX,
        personName: "Alex‮",
        state: "waiting",
        expiresAt: 1,
      },
      {
        offer: "1111111111111111",
        person: SAM,
        state: "confirmed",
        expiresAt: 1,
      },
      { offer: "bad", person: SAM, state: "waiting", expiresAt: 1 },
      { offer: "2222222222222222", person: SAM, state: "odd", expiresAt: 1 },
    ],
  });
  expect(rows.map((r) => [r.offer, r.personName, r.state])).toEqual([
    [START.offer, "Alex", "waiting"],
    ["1111111111111111", "", "confirmed"],
  ]);
  const [first, second] = rows;
  if (!first || !second) throw new Error("two rows");
  expect(personPairingLine(first, "Alex")).toBe("Waiting for Alex…");
  expect(personPairingLine({ ...first, state: "claimed" }, "Alex")).toBe(
    "Waiting for Alex…",
  );
  expect(personPairingLine(second, "Sam")).toBe("Sam's device is paired");
  expect(parsePersonPairings(null)).toEqual([]);
});

it("the picker lists other members and sends to the one picked", async () => {
  const { client, calls } = fakeClient();
  const { session, sent } = fakeSession();
  const onSent = vi.fn();
  render(
    <SendToPerson
      machineId="m1"
      client={client}
      target={{ session, community: "https://relay.example", viewer: OWNER }}
      deps={{ seal: async () => "AoYm".repeat(40) }}
      onSent={onSent}
    />,
  );
  const list = await screen.findByRole("list", { name: "Community members" });
  // The owner isn't offered to themselves.
  expect(list.textContent).toContain("Alex");
  expect(list.textContent).toContain("Sam");
  expect(list.textContent).not.toContain("Robin");
  fireEvent.change(screen.getByPlaceholderText("Search members"), {
    target: { value: "al" },
  });
  expect(list.textContent).not.toContain("Sam");
  fireEvent.click(screen.getByRole("button", { name: "Send to Alex" }));
  await waitFor(() =>
    expect(onSent).toHaveBeenCalledWith({ pubkey: ALEX, name: "Alex" }),
  );
  expect(calls[0]?.[0]).toBe("gateway.pair.start");
  expect(sent).toHaveLength(1);
});

it("only the community's owner is offered the picker: other members' apps ignore the offer", async () => {
  const { client, calls } = fakeClient();
  const { session } = fakeSession();
  render(
    <SendToPerson
      machineId="m1"
      client={client}
      target={{ session, community: "https://relay.example", viewer: ALEX }}
      deps={{ seal: async () => "AoYm".repeat(40) }}
      onSent={vi.fn()}
    />,
  );
  expect(
    await screen.findByText(
      "Only the community's owner can send a private connection offer.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Community members" })).toBeNull();
  expect(calls).toHaveLength(0);
});

it("Send to a person is its own panel; Add a device stays link or QR only", async () => {
  const { client, calls } = fakeClient();
  const { session } = fakeSession();
  const deps = {
    mintInvite: vi.fn(async () => "v2.code"),
    revokeInvite: vi.fn(async () => {}),
  };
  render(
    <AddDevice
      machineId="m1"
      client={client}
      communities={[{ id: "https://relay.example", name: "Relay" }]}
      onPaired={() => {}}
      onClose={() => {}}
      deps={deps}
    />,
  );
  await waitFor(() =>
    expect(calls.some(([m]) => m === "gateway.pair.start")).toBe(true),
  );
  expect(screen.queryByRole("button", { name: "Send to a person" })).toBe(null);
  cleanup();
  const onSent = vi.fn();
  const onClose = vi.fn();
  render(
    <SendPairing
      machineId="m1"
      client={client}
      communities={[{ id: "https://relay.example", name: "Relay" }]}
      person={() => ({
        session,
        community: "https://relay.example",
        viewer: OWNER,
      })}
      onSent={onSent}
      onClose={onClose}
    />,
  );
  expect(await screen.findByTestId("send-to-person")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalled();
});
