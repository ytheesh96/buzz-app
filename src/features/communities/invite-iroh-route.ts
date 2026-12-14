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
 * Reading a link saves nothing, and neither does joining by itself: the
 * person is asked first, both on a first join ({@link offerInviteIrohRoute})
 * and for a community already saved ({@link askIrohRouteChange}). A route
 * confirmed on a first join waits here, in memory, until native code knows
 * the community is saved.
 *
 * Address refresh (out of scope here): an app that is connected could re-read
 * the gateway's current address and call {@link saveIrohRoute} again; until
 * then a stale address falls back to DNS and the owner re-sends the invite.
 */

const MAX_LENGTH = 3072;
const MAX_TRANSPORT_ADDRS = 32;
const MAX_PENDING = 8;

/**
 * The node id of a well-formed base64url `EndpointAddr` (a 64-hex node id and
 * 1–32 transport addresses: a home relay URL alone is enough, iroh
 * hole-punches from there); `undefined` otherwise. Native code checks the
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
 * Asks the person, who just joined `community` with an invite carrying a
 * private route, whether to use that route. Nothing is saved until
 * {@link confirmIrohRouteChange}; a later ask replaces this one. Call only
 * on an accepted join.
 */
export function offerInviteIrohRoute(community: string, endpointAddr: string) {
  const relay = relayOf(community);
  const addr = readIrohEndpointAddr(endpointAddr);
  if (!relay || !isTauri() || !addr) return;
  asking++;
  emitAsked(
    Object.freeze({
      community: relay.url,
      host: relay.host,
      endpointAddr: addr,
      change: "join",
    }),
  );
}

/**
 * Remembers a first-join route the person confirmed and tries to save it now.
 * Native code routes only a saved community, so until it knows the join saved
 * it, the route waits for {@link saveOfferedIrohRoutes}.
 */
async function acceptJoinIrohRoute(
  community: string,
  host: string,
  endpointAddr: string,
): Promise<boolean> {
  offered.delete(host);
  offered.set(host, Object.freeze({ community, addr: endpointAddr }));
  while (offered.size > MAX_PENDING)
    offered.delete(offered.keys().next().value as string);
  const saved = await saveIrohRoute(community, endpointAddr);
  if (saved && offered.get(host)?.addr === endpointAddr) offered.delete(host);
  return saved;
}

/** Whether two community IDs or URLs name the same relay. */
export function sameRelay(a: string, b: string) {
  const host = relayOf(a)?.host;
  return !!host && host === relayOf(b)?.host;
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
 * A route an invite offers, waiting for the person's answer. `change` says
 * what saving it does: use the route of a community just joined, or, for a
 * community already saved here, add a route, give the saved node a fresh
 * address, or replace the saved node with another (the private address
 * changes).
 */
export type IrohRouteChange = Readonly<{
  community: string;
  host: string;
  endpointAddr: string;
  change: "join" | "add" | "refresh" | "replace";
}>;

let asked: IrohRouteChange | undefined;
let asking = 0;
const askListeners = new Set<() => void>();
const emitAsked = (next: IrohRouteChange | undefined) => {
  asked = next;
  for (const listener of askListeners) listener();
};

export const irohRouteChanges = {
  subscribe(listener: () => void) {
    askListeners.add(listener);
    return () => askListeners.delete(listener);
  },
  snapshot: () => asked,
};

/**
 * Asks the person whether to save the route a fresh invite offers for
 * `community`, which is already saved here. Nothing is saved until
 * {@link confirmIrohRouteChange}; a later ask replaces this one.
 */
export async function askIrohRouteChange(
  community: string,
  endpointAddr: string,
) {
  const relay = relayOf(community);
  const nodeId = irohEndpointNodeId(endpointAddr);
  if (!relay || !nodeId || !isTauri()) return;
  const ask = ++asking;
  let saved: string | undefined;
  try {
    const route = await invoke<{ type?: unknown; nodeId?: unknown } | null>(
      "relay_iroh_route",
      { community: relay.url },
    );
    if (route?.type === "iroh" && typeof route.nodeId === "string")
      saved = route.nodeId.toLowerCase();
  } catch {
    // Unknown: ask as for a new route.
  }
  if (ask !== asking) return;
  emitAsked(
    Object.freeze({
      community: relay.url,
      host: relay.host,
      endpointAddr: endpointAddr.trim(),
      change: !saved ? "add" : saved === nodeId ? "refresh" : "replace",
    }),
  );
}

/** Saves the asked route (the person confirmed); false when native refused
 * (a first join's route then waits until its community is saved). */
export async function confirmIrohRouteChange(): Promise<boolean> {
  const change = asked;
  dismissIrohRouteChange();
  if (!change) return false;
  return change.change === "join"
    ? acceptJoinIrohRoute(change.community, change.host, change.endpointAddr)
    : saveIrohRoute(change.community, change.endpointAddr);
}

/** The person declined (or closed the dialog): nothing is saved. */
export function dismissIrohRouteChange() {
  asking++;
  if (asked) emitAsked(undefined);
}

/** Forget offered routes (for tests). */
export function resetOfferedIrohRoutes() {
  offered.clear();
  dismissIrohRouteChange();
}
