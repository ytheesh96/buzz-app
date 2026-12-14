import { beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import {
  offerInviteIrohRoute,
  readIrohEndpointAddr,
  resetOfferedIrohRoutes,
  routedInviteLink,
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
  tauri.invoke.mockRejectedValue(new Error("not saved"));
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

it("saves an offered route only once its community is saved", async () => {
  // Native code refuses a community that isn't saved yet.
  const saved = new Set<string>();
  tauri.invoke.mockImplementation(async (command, args) => {
    if (command !== "relay_iroh_route_set") throw new Error(command);
    if (!saved.has(args.community)) throw new Error("not saved");
  });
  offerInviteIrohRoute("https://relay.example", ADDR);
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

it("shares the app link with a saved gateway route, and nothing else", async () => {
  tauri.invoke.mockResolvedValueOnce({
    type: "iroh",
    nodeId: "ab".repeat(32),
    endpointAddr: ADDR,
  });
  const link = await routedInviteLink("https://relay.example", "v2.invite");
  tauri.invoke.mockRejectedValue(new Error("not saved"));
  expect(link && parseInviteLink(link)).toEqual({
    community: "https://relay.example",
    code: "v2.invite",
    iroh: ADDR,
  });

  tauri.invoke.mockResolvedValueOnce(null);
  expect(
    await routedInviteLink("https://relay.example", "v2.invite"),
  ).toBeUndefined();
  // A route to a buzz-host listener isn't a gateway a friend can use.
  tauri.invoke.mockResolvedValueOnce({
    type: "iroh",
    endpointAddr: ADDR,
    alpn: "buzz-host/ws/1",
  });
  expect(
    await routedInviteLink("https://relay.example", "v2.invite"),
  ).toBeUndefined();
});
