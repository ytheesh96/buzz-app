import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import {
  devicePairing,
  pairingFailure,
  resetDevicePairing,
  takeDevicePairing,
} from "./device-pairing";
import { resetOfferedIrohRoutes } from "./invite-iroh-route";

const ADDR = btoa(
  JSON.stringify({
    id: "9".repeat(64),
    addrs: [{ Relay: "https://r.example/" }],
  }),
)
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "");
const SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const invite = {
  community: "https://relay.example",
  code: "v2.code",
  iroh: ADDR,
  pair: SECRET,
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetDevicePairing();
  resetOfferedIrohRoutes();
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockReset();
});
afterEach(() => resetDevicePairing());

it("pairs once per link, shows the code, then saves the route", async () => {
  let approve!: () => void;
  tauri.invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === "relay_iroh_pair_code") {
      expect(args).toEqual({ endpointAddr: ADDR, secret: SECRET });
      return "532231";
    }
    if (command === "relay_iroh_pair")
      return new Promise<void>((resolve) => {
        approve = resolve;
      });
    if (command === "relay_iroh_route_set") return null;
    return undefined;
  });
  // The join goes on without the route or the secret.
  expect(takeDevicePairing(invite)).toEqual({
    community: "https://relay.example",
    code: "v2.code",
  });
  takeDevicePairing(invite); // handed on twice: still one pairing
  await flush();
  expect(devicePairing.snapshot()).toEqual({
    phase: "pairing",
    host: "relay.example",
    code: "532231",
  });
  expect(
    tauri.invoke.mock.calls.filter(([c]) => c === "relay_iroh_pair"),
  ).toHaveLength(1);
  approve();
  await flush();
  await flush();
  expect(tauri.invoke).toHaveBeenCalledWith("relay_iroh_route_set", {
    community: "https://relay.example",
    endpointAddr: ADDR,
  });
  expect(devicePairing.snapshot()?.phase).toBe("approved");
});

it("says why a pairing failed, and leaves other links alone", async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === "relay_iroh_pair_code") return "000001";
    if (command === "relay_iroh_pair") throw "used";
    return undefined;
  });
  takeDevicePairing(invite);
  await flush();
  await flush();
  expect(devicePairing.snapshot()).toEqual({
    phase: "failed",
    host: "relay.example",
    reason: "Another device already used this pairing link. Ask for a new one.",
  });
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "relay_iroh_route_set",
    expect.anything(),
  );
  const plain = { community: "https://relay.example", code: "c", iroh: ADDR };
  expect(takeDevicePairing(plain)).toBe(plain);
  expect(pairingFailure("timed out")).toMatch(/Couldn't reach/);
});
