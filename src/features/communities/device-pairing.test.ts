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
  declineDevicePairing,
  devicePairing,
  dismissDevicePairing,
  pairingFailure,
  resetDevicePairing,
  takeDevicePairing,
} from "./device-pairing";
import { irohRouteChanges, resetOfferedIrohRoutes } from "./invite-iroh-route";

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
const invite = {
  community: "https://relay.example",
  code: "v2.code",
  iroh: ADDR,
  pair: SECRET,
};

type PairArgs = {
  endpointAddr: string;
  secret: string;
  onCode: { onmessage(code: string): void };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const pairCalls = () =>
  tauri.invoke.mock.calls.filter(([c]) => c === "relay_iroh_pair");

beforeEach(() => {
  resetDevicePairing();
  resetOfferedIrohRoutes();
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockReset();
});
afterEach(() => resetDevicePairing());

it("asks first, pairs once per link, shows the code, then saves the route", async () => {
  let approve!: () => void;
  tauri.invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === "relay_iroh_pair") {
      const { onCode, ...rest } = args as PairArgs;
      expect(rest).toEqual({ endpointAddr: ADDR, secret: SECRET });
      onCode.onmessage("917783");
      return new Promise<void>((resolve) => {
        approve = resolve;
      });
    }
    if (command === "relay_iroh_route") return null;
    if (command === "relay_iroh_route_set") return null;
    return undefined;
  });
  // The join goes on without the route or the secret.
  expect(takeDevicePairing(invite)).toEqual({
    community: "https://relay.example",
    code: "v2.code",
  });
  takeDevicePairing(invite); // handed on twice: still one question
  await flush();
  // Nothing is dialed before the person agrees.
  expect(devicePairing.snapshot()).toEqual({
    phase: "ask",
    host: "relay.example",
  });
  expect(tauri.invoke).not.toHaveBeenCalled();
  acceptDevicePairing();
  await flush();
  expect(devicePairing.snapshot()).toEqual({
    phase: "pairing",
    host: "relay.example",
    code: "917783",
  });
  expect(pairCalls()).toHaveLength(1);
  approve();
  await flush();
  await flush();
  expect(tauri.invoke).toHaveBeenCalledWith("relay_iroh_route_set", {
    community: "https://relay.example",
    endpointAddr: ADDR,
  });
  expect(devicePairing.snapshot()?.phase).toBe("approved");
});

it("declining dials nothing, and opening the link again asks again", async () => {
  takeDevicePairing(invite);
  declineDevicePairing();
  expect(devicePairing.snapshot()).toBeUndefined();
  takeDevicePairing(invite);
  expect(devicePairing.snapshot()?.phase).toBe("ask");
  expect(tauri.invoke).not.toHaveBeenCalled();
});

it("says why a pairing failed, and opening the link again retries", async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === "relay_iroh_pair") throw "busy";
    return undefined;
  });
  takeDevicePairing(invite);
  acceptDevicePairing();
  await flush();
  await flush();
  expect(devicePairing.snapshot()).toEqual({
    phase: "failed",
    host: "relay.example",
    reason: "The machine is busy. Open the link again in a minute.",
  });
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "relay_iroh_route_set",
    expect.anything(),
  );
  // Reopening the same link tries again.
  takeDevicePairing(invite);
  expect(devicePairing.snapshot()?.phase).toBe("ask");
  acceptDevicePairing();
  await flush();
  expect(pairCalls()).toHaveLength(2);
  const plain = { community: "https://relay.example", code: "c", iroh: ADDR };
  expect(takeDevicePairing(plain)).toBe(plain);
});

it("shows only known reasons, never text the other side chose", () => {
  expect(pairingFailure("used")).toMatch(/already used/);
  expect(pairingFailure("refused")).toMatch(/turned down/);
  for (const text of ["unreachable", "Send 1 BTC to …", "toString"])
    expect(pairingFailure(text)).toBe(
      "Couldn't reach the machine's private link. Check your connection and open the link again.",
    );
});

it("asks before replacing a saved community's route to another node", async () => {
  const saved = "8".repeat(64);
  tauri.invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === "relay_iroh_pair") {
      (args as PairArgs).onCode.onmessage("917783");
      return undefined;
    }
    if (command === "relay_iroh_route") return { type: "iroh", nodeId: saved };
    return undefined;
  });
  takeDevicePairing(invite);
  acceptDevicePairing();
  for (let i = 0; i < 5; i++) await flush();
  // Not replaced silently: the "change the private address" question instead.
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "relay_iroh_route_set",
    expect.anything(),
  );
  expect(irohRouteChanges.snapshot()).toMatchObject({
    host: "relay.example",
    endpointAddr: ADDR,
    change: "replace",
  });
  expect(devicePairing.snapshot()).toBeUndefined();
});

it("hiding a running pairing keeps it, and reopening its link shows it again", async () => {
  tauri.invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === "relay_iroh_pair") {
      (args as PairArgs).onCode.onmessage("917783");
      return new Promise(() => {});
    }
    return undefined;
  });
  takeDevicePairing(invite);
  acceptDevicePairing();
  await flush();
  dismissDevicePairing();
  expect(devicePairing.snapshot()).toBeUndefined();
  takeDevicePairing(invite);
  expect(devicePairing.snapshot()).toEqual({
    phase: "pairing",
    host: "relay.example",
    code: "917783",
  });
  // Another link meanwhile doesn't replace the code being compared.
  takeDevicePairing({ ...invite, pair: "A".repeat(43) });
  expect(devicePairing.snapshot()?.phase).toBe("pairing");
  expect(pairCalls()).toHaveLength(1);
});
