import { enteredRelayOrigin, resolveCommunity } from "./destination";
import { readIrohEndpointAddr } from "./invite-iroh-route";

export type InviteLink = Readonly<{
  community: string;
  code: string;
  /** The relay's private iroh route, from a `buzz://join` link's optional
   * `iroh` parameter; a malformed one is dropped, not the invite. */
  iroh?: string;
  /** A one-time secret for pairing this device with the gateway that `iroh`
   * names (`pair`, 32 bytes base64url; only with `iroh`). The owner made the
   * link on a device of theirs and confirms a code both screens show. */
  pair?: string;
  /** `bind=invite` (only with `pair`): the pairing belongs to this invite.
   * The app pairs on its own once the person has joined, signing with the
   * key that joined; there are no digits. */
  bind?: "invite";
}>;

const PAIR_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** Parse a relay invite (`buzz://join`) or a code-less community link
 * (`buzz://connect`, `buzz://add-community`) without treating its URL as
 * authority to join. */
export function parseInviteLink(input: string): InviteLink | null {
  if (input.length > 4096) return null;
  // Windows can supply an explicit root path before the query.
  const form = /^buzz:\/\/(join|connect|add-community)\/?\?/.exec(input)?.[1];
  if (!form) return null;
  try {
    const url = new URL(input);
    if (
      url.protocol !== "buzz:" ||
      url.host !== form ||
      (url.pathname !== "" && url.pathname !== "/") ||
      url.username ||
      url.password ||
      url.hash
    )
      return null;
    const relay = url.searchParams.getAll("relay");
    if (relay.length !== 1 || !relay[0]) return null;
    // Unlike the reference's broad URL parser, the target transport is HTTPS-only.
    // The relay policy is left to the join dialog, which says why it refuses.
    const community = resolveCommunity(relay[0]).url;
    if (form !== "join") return { community, code: "" };
    const codes = url.searchParams.getAll("code");
    const receipts = url.searchParams.getAll("policy_receipt");
    if (
      codes.length !== 1 ||
      receipts.length > 1 ||
      !codes[0] ||
      codes[0].length > 256 ||
      (receipts.length === 1 && !receipts[0])
    )
      return null;
    const iroh = url.searchParams.getAll("iroh");
    const route = iroh.length === 1 ? readIrohEndpointAddr(iroh[0]) : undefined;
    // Reading saves nothing: the route is offered only when the person
    // accepts the join, or confirms it for a community saved already.
    const pair = url.searchParams.getAll("pair");
    const secret =
      route && pair.length === 1 && PAIR_SECRET.test(pair[0] ?? "")
        ? pair[0]
        : undefined;
    const bind =
      secret && url.searchParams.getAll("bind").join() === "invite"
        ? ("invite" as const)
        : undefined;
    return route
      ? {
          community,
          code: codes[0],
          iroh: route,
          ...(secret ? { pair: secret } : {}),
          ...(bind ? { bind } : {}),
        }
      : { community, code: codes[0] };
  } catch {
    return null;
  }
}

/** Typed or pasted community input: the app link, the relay's invite page, or
 * a community address, where a bare host is a secure relay. A typed address
 * never resolves an alias. */
export function parsePastedInvite(input: string): InviteLink | null {
  const value = input.trim();
  if (value.length > 4096) return null;
  const link = parseInviteLink(value);
  if (link) return link;
  try {
    const url = new URL(value);
    const path = /^\/invite\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (path) {
      const code = decodeURIComponent(path);
      return url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        code.length <= 256
        ? { community: resolveCommunity(url.origin).url, code }
        : null;
    }
  } catch {
    // Not a URL; a bare host is read as wss:// below.
  }
  // Looking a code up as a host would send it to DNS and fail as a lookup.
  if (isBareInviteCode(value)) return null;
  try {
    return { community: enteredRelayOrigin(value), code: "" };
  } catch {
    return null;
  }
}

/** The relay mints a code as `v2.` (buzz-core `V2_PREFIX`) and 32 random
 * bytes as unpadded base64url: 43 characters. A scheme-less value whose
 * normalized hostname has that shape is a code pasted without its link,
 * whatever its case, final dot, port or root slash; `v2.dev`,
 * `v2.relay.example` and `wss://v2.<code>` stay addresses. */
export function isBareInviteCode(value: string) {
  try {
    return (
      !value.includes("://") &&
      /^v2\.[\w-]{43}$/.test(new URL(enteredRelayOrigin(value)).hostname)
    );
  } catch {
    return false;
  }
}

/** Refusal copy for input `parsePastedInvite` cannot read: a bare invite code
 * asks for its whole link, which also names the community. */
export function pastedInviteError(input: string, fallback: string) {
  return isBareInviteCode(input)
    ? "Paste the whole invite link, not only its code."
    : fallback;
}

const UNREADABLE = "Enter a community address or invite link.";

/**
 * Why typed community input can't be read, in words that say what to fix:
 * the address parser's own reason (a `ws://` address, a path, credentials)
 * rather than a repeat of the field's label.
 */
export function communityInputError(input: string) {
  const value = input.trim();
  if (!value) return UNREADABLE;
  if (isBareInviteCode(value))
    return "Paste the whole invite link, not only its code.";
  if (/^buzz:/i.test(value) || /\/invite\//i.test(value))
    return "This invite link isn’t complete. Copy the whole link and paste it again.";
  try {
    enteredRelayOrigin(value);
  } catch (error) {
    if (error instanceof Error && error.message) return error.message;
  }
  return UNREADABLE;
}
