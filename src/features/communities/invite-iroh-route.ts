import { invoke, isTauri } from "@tauri-apps/api/core";
import { resolveCommunity } from "./destination";

/**
 * A community invite (`buzz://join?…&iroh=<endpointAddr>`) can carry the
 * private iroh route to its relay: the base64url JSON `EndpointAddr` of a
 * buzz-host iroh gateway, the encoding buzz-host's `gateway-addr.json` uses.
 * Old apps ignore the parameter. The route only changes how the relay host is
 * reached; the URL, TLS name and certificate check stay on the relay's name,
 * and iroh's handshake proves the gateway owns the node id.
 *
 * Native code routes only a community saved in Buzz, so an accepted route
 * waits here, in memory, until the community it came with is saved.
 *
 * Address refresh (out of scope here): an app that is connected could re-read
 * the gateway's current address and call {@link saveIrohRoute} again; until
 * then a stale address falls back to DNS and the owner re-sends the invite.
 */

/** The ALPN of a buzz-host iroh gateway: raw TLS to the relay's front door. */
const GATEWAY_ALPN = "buzz-gateway/tls/1";
const MAX_LENGTH = 3072;
const MAX_TRANSPORT_ADDRS = 32;
const MAX_PENDING = 8;

/**
 * The node id of a well-formed base64url `EndpointAddr` (a 64-hex node id and
 * 1–32 transport addresses); `undefined` otherwise. Native code checks the
 * addresses against the relay policy when it uses them.
 */
export function irohEndpointNodeId(
  value: string | null | undefined,
): string | undefined {
  const raw = value?.trim();
  if (!raw || raw.length > MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw))
    return undefined;
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const parsed: unknown = JSON.parse(
      atob(b64 + "===".slice((b64.length + 3) % 4)),
    );
    if (!parsed || typeof parsed !== "object") return undefined;
    const { id, addrs } = parsed as { id?: unknown; addrs?: unknown };
    return typeof id === "string" &&
      /^[0-9a-f]{64}$/.test(id) &&
      Array.isArray(addrs) &&
      addrs.length > 0 &&
      addrs.length <= MAX_TRANSPORT_ADDRS &&
      addrs.every((addr) => addr && typeof addr === "object")
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/** The trimmed endpoint address when it is well formed (see
 * {@link irohEndpointNodeId}); `undefined` otherwise. */
export function readIrohEndpointAddr(
  value: string | null | undefined,
): string | undefined {
  return irohEndpointNodeId(value) ? value?.trim() : undefined;
}

/** The relay origin and host of a community ID or URL. */
function relayOf(
  community: string,
): Readonly<{ url: string; host: string }> | undefined {
  try {
    const { url } = resolveCommunity(community);
    const host = new URL(url).hostname.toLowerCase();
    return host ? { url, host } : undefined;
  } catch {
    return undefined;
  }
}

/** Relay host → endpoint address, from invites not yet saved as routes. */
const offered = new Map<
  string,
  Readonly<{ community: string; addr: string }>
>();

/** Saves `community`'s iroh route natively; false when native code refuses
 * (the community isn't saved yet, or the address breaks the relay policy). */
export async function saveIrohRoute(
  community: string,
  endpointAddr: string,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke("relay_iroh_route_set", { community, endpointAddr });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remembers the route an invite offered for `community` and tries to save it
 * now, which works when the community is already saved (a fresh invite to a
 * community joined before). Otherwise {@link saveOfferedIrohRoutes} saves it
 * once the join has saved the community.
 */
export function offerInviteIrohRoute(community: string, endpointAddr: string) {
  const relay = relayOf(community);
  if (!relay || !isTauri()) return;
  const { host, url } = relay;
  offered.delete(host);
  offered.set(host, Object.freeze({ community: url, addr: endpointAddr }));
  while (offered.size > MAX_PENDING)
    offered.delete(offered.keys().next().value as string);
  void saveIrohRoute(url, endpointAddr).then((saved) => {
    if (saved && offered.get(host)?.addr === endpointAddr) offered.delete(host);
  });
}

/** Saves the offered routes of communities in `saved`, after native code has
 * been told they are saved. */
export async function saveOfferedIrohRoutes(saved: readonly string[]) {
  const hosts = new Set(saved.map((community) => relayOf(community)?.host));
  await Promise.all(
    [...offered].map(async ([host, { community, addr }]) => {
      if (!hosts.has(host)) return;
      if (
        (await saveIrohRoute(community, addr)) &&
        offered.get(host)?.addr === addr
      )
        offered.delete(host);
    }),
  );
}

/**
 * A `buzz://join` link that carries the gateway route this app uses for
 * `community`, or `undefined` when it has none to share (no saved route, or
 * one to a buzz-host listener rather than a gateway).
 */
export async function routedInviteLink(
  community: string,
  code: string,
): Promise<string | undefined> {
  const relay = relayOf(community);
  if (!relay || !code || !isTauri()) return undefined;
  try {
    const route = await invoke<{
      type?: unknown;
      endpointAddr?: unknown;
      alpn?: unknown;
    } | null>("relay_iroh_route", { community: relay.url });
    const addr =
      route?.type === "iroh" && typeof route.endpointAddr === "string"
        ? readIrohEndpointAddr(route.endpointAddr)
        : undefined;
    if (!addr || (route?.alpn != null && route.alpn !== GATEWAY_ALPN))
      return undefined;
    const link = new URL("buzz://join");
    link.searchParams.set("relay", `wss://${relay.host}`);
    link.searchParams.set("code", code);
    link.searchParams.set("iroh", addr);
    return link.toString();
  } catch {
    return undefined;
  }
}

/** Forget offered routes (for tests). */
export function resetOfferedIrohRoutes() {
  offered.clear();
}
