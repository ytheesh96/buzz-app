// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import { parseInviteLink } from "../../features/communities/invite-link";
import { AddDevice, pairingName } from "./MachinePairing";
import {
  pairingLink,
  parsePairingOffer,
  parsePairingStatus,
} from "./machine-pairing";
import type { MachineClient } from "./machine-services";

const GATEWAY = `9a8b7c6d${"3".repeat(56)}`;
const PHONE = `cc33dd44${"1".repeat(56)}`;
const ADDR = btoa(
  JSON.stringify({ id: GATEWAY, addrs: [{ Relay: "https://relay.example/" }] }),
)
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "");
const SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const OFFER = "38de6d2888e4df6b";

function fakeHost() {
  let status: Record<string, unknown> = { state: "waiting" };
  const call = vi.fn(
    async (method: string, params?: Record<string, unknown>) => {
      if (method === "gateway.pair.start")
        return {
          offer: OFFER,
          secret: SECRET,
          expiresAt: 2_000_000_000,
          gateway: { nodeId: GATEWAY, endpointAddr: ADDR },
        };
      if (method === "gateway.pair.status") {
        expect(params).toEqual({ offer: OFFER });
        return status;
      }
      if (method === "gateway.pair.confirm") return { nodeId: params?.device };
      if (method === "gateway.pair.cancel") return { cancelled: true };
      throw new Error(`Unknown method ${method}`);
    },
  );
  return {
    call,
    client: { call } as MachineClient,
    claim(description?: string) {
      status = {
        state: "claimed",
        device: { nodeId: PHONE, ...(description ? { description } : {}) },
        verificationCode: "532231",
      };
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(async (command: string) =>
    command === "qr_code" ? "<svg/>" : undefined,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("makes one link that carries the invite, the route and the secret", () => {
  const offer = parsePairingOffer({
    offer: OFFER,
    secret: SECRET,
    expiresAt: 1,
    gateway: { nodeId: GATEWAY, endpointAddr: ADDR },
  });
  if (!offer) throw new Error("offer didn't parse");
  const link = pairingLink("https://relay.example", "v2.code", offer);
  expect(parseInviteLink(link)).toEqual({
    community: "https://relay.example",
    code: "v2.code",
    iroh: ADDR,
    pair: SECRET,
  });
  // A secret without a route, or a malformed one, is dropped.
  expect(parseInviteLink(link.replace(`iroh=${ADDR}`, "iroh=bad"))).toEqual({
    community: "https://relay.example",
    code: "v2.code",
  });
  expect(parseInviteLink(link.replace(SECRET, "short"))?.pair).toBeUndefined();
  expect(parsePairingOffer({ offer: OFFER, secret: "x" })).toBeUndefined();
});

it("reads a claim and keeps what the device says display-only", () => {
  expect(parsePairingStatus({ state: "waiting" })).toEqual({
    state: "waiting",
  });
  const claimed = parsePairingStatus({
    state: "claimed",
    device: { nodeId: PHONE, description: "Phone‮ — iOS" },
    verificationCode: "012345",
  });
  expect(claimed).toEqual({
    state: "claimed",
    code: "012345",
    device: {
      nodeId: PHONE,
      code: "cc33-dd44-1111",
      description: "Phone — iOS",
    },
  });
  expect(
    parsePairingStatus({
      state: "claimed",
      device: { nodeId: PHONE },
      verificationCode: "12",
    }),
  ).toBeUndefined();
  expect(
    pairingName({
      nodeId: PHONE,
      code: "",
      description: "Mac (Apple silicon) — macOS",
    }),
  ).toBe("Mac (Apple silicon) — macOS");
});

it("pairs a device: QR and link, the same code, a name, Codes match", async () => {
  const host = fakeHost();
  const mintInvite = vi.fn(async () => "v2.code");
  const onPaired = vi.fn();
  render(
    <AddDevice
      machineId="m1"
      client={host.client}
      communities={[{ id: "https://relay.example", name: "Team" }]}
      onPaired={onPaired}
      onClose={() => {}}
      deps={{ mintInvite }}
    />,
  );
  expect(await screen.findByAltText(/Scan this QR code/)).toBeTruthy();
  expect(mintInvite).toHaveBeenCalledWith("https://relay.example");
  const qr = tauri.invoke.mock.calls.find(([c]) => c === "qr_code");
  const link = String((qr?.[1] as { value?: string } | undefined)?.value);
  expect(parseInviteLink(link)?.pair).toBe(SECRET);
  expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
  expect(screen.getByText(/works once, for 10 minutes/)).toBeTruthy();

  host.claim("Mac (Apple silicon) — macOS");
  expect(
    (await screen.findByTestId("pairing-digits", {}, { timeout: 4000 }))
      .textContent,
  ).toBe("532 231");
  const name = screen.getByLabelText(
    "Name for this device",
  ) as HTMLInputElement;
  expect(name.value).toBe("Mac (Apple silicon) — macOS");
  fireEvent.change(name, { target: { value: " Sam's laptop " } });
  fireEvent.click(screen.getByRole("button", { name: "Codes match" }));
  await waitFor(() =>
    expect(host.call).toHaveBeenCalledWith(
      "gateway.pair.confirm",
      { offer: OFFER, device: PHONE, label: "Sam's laptop" },
      { machineId: "m1" },
    ),
  );
  expect(
    (await screen.findByText(/Sam's laptop was added/)).textContent,
  ).toContain("private link now");
  expect(onPaired).toHaveBeenCalled();
  cleanup();
  // A confirmed offer isn't cancelled on close.
  expect(host.call).not.toHaveBeenCalledWith(
    "gateway.pair.cancel",
    expect.anything(),
    expect.anything(),
  );
});

it("cancels the link on close, and asks which community when there are several", async () => {
  const host = fakeHost();
  const onClose = vi.fn();
  render(
    <AddDevice
      machineId="m1"
      client={host.client}
      communities={[
        { id: "https://a.example", name: "A" },
        { id: "https://b.example", name: "B" },
      ]}
      onPaired={() => {}}
      onClose={onClose}
      deps={{ mintInvite: async () => "v2.code" }}
    />,
  );
  expect(host.call).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Make a link" }));
  await screen.findByAltText(/Scan this QR code/);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalled();
  await waitFor(() =>
    expect(host.call).toHaveBeenCalledWith(
      "gateway.pair.cancel",
      { offer: OFFER },
      { machineId: "m1" },
    ),
  );
});

it("withdraws the offer when the community won't make an invite", async () => {
  const host = fakeHost();
  render(
    <AddDevice
      machineId="m1"
      client={host.client}
      communities={[{ id: "https://relay.example", name: "Team" }]}
      onPaired={() => {}}
      onClose={() => {}}
      deps={{
        mintInvite: async () => {
          throw new Error("Not an admin.");
        },
      }}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toMatch(
    /Couldn't make an invite to the community: Not an admin\./,
  );
  expect(host.call).toHaveBeenCalledWith(
    "gateway.pair.cancel",
    { offer: OFFER },
    { machineId: "m1" },
  );
});
