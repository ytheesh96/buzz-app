import { beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import {
  askIrohRouteChange,
  confirmIrohRouteChange,
  dismissIrohRouteChange,
  irohRouteChanges,
  offerInviteIrohRoute,
  readIrohEndpointAddr,
  resetOfferedIrohRoutes,
  saveOfferedIrohRoutes,
} from "./invite-iroh-route";
import { parseInviteLink } from "./invite-link";

const encode = (value: unknown) =>
  btoa(JSON.stringify(value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const ADDR = encode({
  id: "ab".repeat(32),
  addrs: [{ Relay: "https://iroh-relay.example./" }, { Ip: "192.0.2.1:4433" }],
});
const LINK = `buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.invite&iroh=${ADDR}`;

beforeEach(() => {
  resetOfferedIrohRoutes();
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockReset();
});

it.each([
  ["not base64url", "not+base64/"],
  ["not JSON", encode("x").slice(2)],
  ["a short node id", encode({ id: "ab", addrs: [{ Ip: "192.0.2.1:1" }] })],
  ["no addresses", encode({ id: "ab".repeat(32), addrs: [] })],
  ["too long", "A".repeat(4000)],
])("rejects an endpoint address that is %s", (_, value) => {
  expect(readIrohEndpointAddr(value)).toBeUndefined();
});

it("reads the route from a join link, and a malformed one keeps the invite", () => {
  expect(parseInviteLink(LINK)).toEqual({
    community: "https://relay.example",
    code: "v2.invite",
    iroh: ADDR,
  });
  for (const iroh of ["garbage", `${ADDR}&iroh=${ADDR}`])
    expect(
      parseInviteLink(
        `buzz://join?relay=wss%3A%2F%2Frelay.example&code=v2.invite&iroh=${iroh}`,
      ),
    ).toEqual({ community: "https://relay.example", code: "v2.invite" });
});

it("parsing a link saves nothing and offers nothing", async () => {
  tauri.invoke.mockResolvedValue(null);
  // Deep links, pasted text and the moderation revoke box all parse.
  for (let i = 0; i < 3; i++) parseInviteLink(LINK);
  await saveOfferedIrohRoutes(["https://relay.example"]);
  expect(tauri.invoke).not.toHaveBeenCalled();
  expect(irohRouteChanges.snapshot()).toBeUndefined();
});

it("accepts a route with only a home relay address", () => {
  const relayOnly = encode({
    id: "ab".repeat(32),
    addrs: [{ Relay: "https://iroh-relay.example./" }],
  });
  expect(readIrohEndpointAddr(relayOnly)).toBe(relayOnly);
});

it("saves an offered route only once its community is saved", async () => {
  // Native code refuses a community that isn't saved yet.
  const saved = new Set<string>();
  tauri.invoke.mockImplementation(async (command, args) => {
    if (command !== "relay_iroh_route_set") throw new Error(command);
    if (!saved.has(args.community)) throw new Error("not saved");
  });
  offerInviteIrohRoute("https://relay.example", ADDR);
  expect(await confirmIrohRouteChange()).toBe(false);
  await saveOfferedIrohRoutes(["https://other.example"]);
  saved.add("https://relay.example");
  await saveOfferedIrohRoutes(["https://relay.example"]);
  expect(tauri.invoke).toHaveBeenLastCalledWith("relay_iroh_route_set", {
    community: "https://relay.example",
    endpointAddr: ADDR,
  });
  // Saved once: a later list change doesn't save it again.
  const calls = tauri.invoke.mock.calls.length;
  await saveOfferedIrohRoutes(["https://relay.example"]);
  expect(tauri.invoke.mock.calls.length).toBe(calls);
});

it("a first join asks before saving its route, and a declined one saves nothing", async () => {
  tauri.invoke.mockResolvedValue(null);
  offerInviteIrohRoute("https://relay.example", ADDR);
  expect(irohRouteChanges.snapshot()).toEqual({
    community: "https://relay.example",
    host: "relay.example",
    endpointAddr: ADDR,
    change: "join",
  });
  expect(tauri.invoke).not.toHaveBeenCalled();
  dismissIrohRouteChange();
  expect(irohRouteChanges.snapshot()).toBeUndefined();
  // Declined: nothing waits for the community to be saved either.
  await saveOfferedIrohRoutes(["https://relay.example"]);
  expect(tauri.invoke).not.toHaveBeenCalled();

  offerInviteIrohRoute("https://relay.example", ADDR);
  expect(await confirmIrohRouteChange()).toBe(true);
  expect(tauri.invoke).toHaveBeenCalledWith("relay_iroh_route_set", {
    community: "https://relay.example",
    endpointAddr: ADDR,
  });
});

const NEW_NODE = encode({
  id: "cd".repeat(32),
  addrs: [{ Relay: "https://iroh-relay.example./" }],
});

it.each([
  ["add", null],
  ["refresh", { type: "iroh", nodeId: "ab".repeat(32), endpointAddr: ADDR }],
  [
    "replace",
    { type: "iroh", nodeId: "cd".repeat(32), endpointAddr: NEW_NODE },
  ],
])(
  "asks before saving a route for a saved community (%s), and saves only on confirm",
  async (change, saved) => {
    tauri.invoke.mockImplementation(async (command) =>
      command === "relay_iroh_route" ? saved : null,
    );
    await askIrohRouteChange("https://relay.example", ADDR);
    expect(irohRouteChanges.snapshot()).toMatchObject({
      community: "https://relay.example",
      host: "relay.example",
      endpointAddr: ADDR,
      change,
    });
    expect(tauri.invoke).not.toHaveBeenCalledWith(
      "relay_iroh_route_set",
      expect.anything(),
    );
    await confirmIrohRouteChange();
    expect(tauri.invoke).toHaveBeenLastCalledWith("relay_iroh_route_set", {
      community: "https://relay.example",
      endpointAddr: ADDR,
    });
    expect(irohRouteChanges.snapshot()).toBeUndefined();
  },
);

it("a declined change saves nothing", async () => {
  tauri.invoke.mockResolvedValue({
    type: "iroh",
    nodeId: "cd".repeat(32),
    endpointAddr: NEW_NODE,
  });
  await askIrohRouteChange("https://relay.example", ADDR);
  expect(irohRouteChanges.snapshot()?.change).toBe("replace");
  dismissIrohRouteChange();
  expect(irohRouteChanges.snapshot()).toBeUndefined();
  expect(await confirmIrohRouteChange()).toBe(false);
  expect(tauri.invoke).not.toHaveBeenCalledWith(
    "relay_iroh_route_set",
    expect.anything(),
  );
});
