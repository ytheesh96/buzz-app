import { invoke, isTauri } from "@tauri-apps/api/core";
import { resolveCommunity } from "./destination";
import { openQuestion } from "./open-question";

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

/** Native code's refusal for a community it doesn't know is saved yet
 * (`saved_community` in relay_route.rs): a first join's route waits then. */
const NOT_SAVED_YET = "A relay route needs a community saved in Buzz.";

/** Saves `community`'s iroh route natively: `waiting` when native code
 * doesn't know the community is saved yet, `refused` for any other refusal
 * (such as an address that breaks the relay policy). */
async function storeIrohRoute(
  community: string,
  endpointAddr: string,
): Promise<"saved" | "waiting" | "refused"> {
  if (!isTauri()) return "refused";
  try {
    await invoke("relay_iroh_route_set", { community, endpointAddr });
    return "saved";
  } catch (error) {
    return String(error) === NOT_SAVED_YET ||
      (error instanceof Error && error.message === NOT_SAVED_YET)
      ? "waiting"
      : "refused";
  }
}

/** Saves `community`'s iroh route natively; false when native code refuses
 * (the community isn't saved yet, or the address breaks the relay policy). */
export async function saveIrohRoute(
  community: string,
  endpointAddr: string,
): Promise<boolean> {
  return (await storeIrohRoute(community, endpointAddr)) === "saved";
}

/** The node id of the iroh route saved for `community`, lowercase;
 * `undefined` when there is none or it can't be read. */
export async function savedIrohNodeId(community: string) {
  try {
    const route = await invoke<{ type?: unknown; nodeId?: unknown } | null>(
      "relay_iroh_route",
      { community },
    );
    if (route?.type === "iroh" && typeof route.nodeId === "string")
      return route.nodeId.toLowerCase();
  } catch {
    // Unknown: ask as for a new route.
  }
  return undefined;
}

/**
 * Asks the person, who just joined `community` with an invite carrying a
 * private route, whether to use that route. Nothing is saved until
 * {@link confirmIrohRouteChange}; a later ask replaces this one. Call only
 * once the join finished. Native routes outlive leaving a community, so a
 * re-join can find one saved: the same node needs no question, another node
 * gets the "change the private address" warning.
 */
export async function offerInviteIrohRoute(
  community: string,
  endpointAddr: string,
) {
  const relay = relayOf(community);
  const addr = readIrohEndpointAddr(endpointAddr);
  const nodeId = irohEndpointNodeId(addr);
  if (!relay || !isTauri() || !addr || !nodeId) return;
  const ask = ++asking;
  const saved = await savedIrohNodeId(relay.url);
  if (ask !== asking || saved === nodeId) return;
  emitAsked(
    Object.freeze({
      community: relay.url,
      host: relay.host,
      endpointAddr: addr,
      change: saved ? "replace" : "join",
      joined: true,
    }),
  );
}

/**
 * Remembers a first-join route the person confirmed and tries to save it now.
 * Native code routes only a saved community, so until it knows the join saved
 * it, the route waits for {@link saveOfferedIrohRoutes}. False when native
 * code refused the route itself: then nothing waits.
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
  const result = await storeIrohRoute(community, endpointAddr);
  if (result !== "waiting" && offered.get(host)?.addr === endpointAddr)
    offered.delete(host);
  return result !== "refused";
}

/**
 * Saves the route of a pairing link once the gateway's owner confirmed this
 * device and the gateway proved it knows the link's secret
 * (device-pairing.ts): the person agreed to pair before anything was dialed
 * and both screens showed the same code. A community that already has a
 * route to another node still gets the "change the private address" warning
 * ({@link askIrohRouteChange}) instead of a silent replace. Like a confirmed
 * first-join route, a new one waits until native code knows the community is
 * saved.
 */
export async function acceptPairedIrohRoute(
  community: string,
  endpointAddr: string,
): Promise<"saved" | "asked" | "refused"> {
  const relay = relayOf(community);
  const addr = readIrohEndpointAddr(endpointAddr);
  const nodeId = irohEndpointNodeId(addr);
  if (!relay || !isTauri() || !addr || !nodeId) return "refused";
  const saved = await savedIrohNodeId(relay.url);
  if (saved && saved !== nodeId) {
    await askIrohRouteChange(relay.url, addr);
    return "asked";
  }
  return (await acceptJoinIrohRoute(relay.url, relay.host, addr))
    ? "saved"
    : "refused";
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
  /** Asked after a join: a confirmed route may wait until native code
   * knows the community is saved. */
  joined?: boolean;
}>;

let asked: IrohRouteChange | undefined;
let asking = 0;
const askListeners = new Set<() => void>();
/** The dialog's turn among the popups that open by themselves: it has it while
 * it asks and is mounted, straight from the pairing popup that led to it. */
const ASKER = Object.freeze({ asks: "iroh-route" });
const takeTurn = () =>
  asked && askListeners.size
    ? openQuestion.claimNext(ASKER)
    : openQuestion.release(ASKER);
const emitAsked = (next: IrohRouteChange | undefined) => {
  asked = next;
  takeTurn();
  for (const listener of askListeners) listener();
};

export const irohRouteChanges = {
  subscribe(listener: () => void) {
    askListeners.add(listener);
    takeTurn();
    return () => {
      askListeners.delete(listener);
      takeTurn();
    };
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
  const saved = await savedIrohNodeId(relay.url);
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

/** Saves the asked route (the person confirmed); false when native code
 * refused it, and nothing waits to be saved. A route asked after a join may
 * instead wait until its community is saved. */
export async function confirmIrohRouteChange(): Promise<boolean> {
  const change = asked;
  dismissIrohRouteChange();
  if (!change) return false;
  if (change.joined)
    return acceptJoinIrohRoute(
      change.community,
      change.host,
      change.endpointAddr,
    );
  // This answer replaces any earlier first-join route waiting for the host.
  offered.delete(change.host);
  return saveIrohRoute(change.community, change.endpointAddr);
}

/** The person declined (or closed the dialog): nothing is saved, and an
 * earlier confirmed route still waiting for the same relay won't be either. */
export function declineIrohRouteChange() {
  if (asked) offered.delete(asked.host);
  dismissIrohRouteChange();
}

/** Closes the question without an answer: nothing is saved. */
export function dismissIrohRouteChange() {
  asking++;
  if (asked) emitAsked(undefined);
}

/** Forget offered routes (for tests). */
export function resetOfferedIrohRoutes() {
  offered.clear();
  dismissIrohRouteChange();
}
