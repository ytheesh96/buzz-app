import { invoke } from "@tauri-apps/api/core";
import { communityDestination } from "./destination";
import { acceptPairedIrohRoute } from "./invite-iroh-route";
import type { InviteLink } from "./invite-link";
import { MEMBERSHIP_KIND, type RosterReader } from "./roster";

/**
 * An invite that pairs (`buzz://join?…&iroh=…&pair=…&bind=invite`): the
 * owner made the invite in Community settings, and buzz-host tied a pairing
 * offer to it (it expires with the invite, works once and is cancelled when
 * the invite is revoked).
 *
 * Opening the link asks nothing about pairing: the join goes on as for any
 * invite, over the community's usual address. Once this account is a member,
 * the app pairs on its own. It signs the session with the key that joined
 * and sends the relay-signed member list naming it, and buzz-host confirms
 * only if that list names the key and it wasn't a member when the invite was
 * made. Then the private route is saved. Nothing is shown unless asked: the
 * person already agreed to join.
 */
type Held = Readonly<{ endpointAddr: string; secret: string }>;

/** Waiting for the join, by community origin. Kept in memory only: the
 * secret is never stored. */
const held = new Map<string, Held>();
/** Secrets already taken: a link opened twice pairs once. */
const taken = new Set<string>();
const running = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const originOf = (community: string) => {
  try {
    return communityDestination(community).url;
  } catch {
    return undefined;
  }
};

export const invitePairing = Object.freeze({
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Changes whenever a pairing is held or taken. */
  snapshot: () => version,
  /** Whether a pairing waits for `community`'s join. */
  holds: (community: string) => {
    const origin = originOf(community);
    return !!origin && held.has(origin);
  },
});

function changed() {
  version += 1;
  for (const listener of listeners) listener();
}

/** For tests: forget every pairing. */
export function resetInvitePairing() {
  held.clear();
  taken.clear();
  running.clear();
  version = 0;
}

/**
 * For a link whose pairing belongs to its invite: holds the pairing for after
 * the join and returns the invite without the route, secret and binding, so
 * the join neither asks about the route nor pairs with digits. Other links
 * come back unchanged.
 */
export function holdInvitePairing<T extends InviteLink>(invite: T): T {
  if (invite.bind !== "invite" || !invite.pair || !invite.iroh) return invite;
  const { pair: secret, iroh: endpointAddr, bind: _bind, ...rest } = invite;
  const origin = originOf(invite.community);
  if (origin && !taken.has(secret)) {
    taken.add(secret);
    held.set(origin, { endpointAddr, secret });
    changed();
  }
  return rest as T;
}

type MembershipEvent = Readonly<{
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}>;

export type InvitePairingSession = RosterReader;

export type InvitePairingDeps = Readonly<{
  pair(args: {
    endpointAddr: string;
    secret: string;
    membership: string;
    name: string | null;
  }): Promise<void>;
  saveRoute(community: string, endpointAddr: string): Promise<unknown>;
  sleep(ms: number): Promise<void>;
}>;

const defaults: InvitePairingDeps = {
  pair: (args) => invoke("relay_iroh_pair_person", args),
  saveRoute: acceptPairedIrohRoute,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** How often, and how many times, to look for this account in the member
 * list right after joining (the relay updates it soon after). */
export const MEMBER_LIST_RETRY_MS = 2000;
export const MEMBER_LIST_TRIES = 8;

const HEX64 = /^[0-9a-f]{64}$/;

/** The relay's latest signed member list, whole (with its signature), when
 * it names `viewer`. */
async function memberListNaming(
  session: InvitePairingSession,
  viewer: string,
): Promise<MembershipEvent | undefined> {
  const author = session.relayAuthor ?? "";
  if (!HEX64.test(author)) return undefined;
  const events = (await session.read(
    [{ kinds: [MEMBERSHIP_KIND], authors: [author], limit: 1 }],
    { fresh: true },
  )) as Partial<MembershipEvent>[];
  const latest = [...events]
    .filter((e) => e?.pubkey === author && e.kind === MEMBERSHIP_KIND)
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
  if (
    !latest ||
    typeof latest.id !== "string" ||
    typeof latest.sig !== "string" ||
    typeof latest.content !== "string" ||
    typeof latest.created_at !== "number" ||
    !Array.isArray(latest.tags) ||
    !latest.tags.some((t) => t[0] === "member" && t[1] === viewer)
  )
    return undefined;
  const { id, pubkey, created_at, kind, tags, content, sig } =
    latest as MembershipEvent;
  return { id, pubkey, created_at, kind, tags, content, sig };
}

export type InvitePairingResult =
  | "none"
  | "busy"
  | "paired"
  | "not-a-member"
  | "failed";

/**
 * Pairs the device for `community` if its invite's pairing is held and this
 * account is now a member. Runs once per held pairing; failures are only
 * logged (the person can still be sent a pairing by the owner).
 */
export async function runInvitePairing(
  session: InvitePairingSession,
  viewer: string,
  community: string,
  name: string,
  deps: InvitePairingDeps = defaults,
): Promise<InvitePairingResult> {
  const origin = originOf(community);
  const pending = origin ? held.get(origin) : undefined;
  if (!origin || !pending) return "none";
  if (running.has(origin)) return "busy";
  running.add(origin);
  try {
    let event: MembershipEvent | undefined;
    for (let attempt = 0; attempt < MEMBER_LIST_TRIES && !event; attempt++) {
      if (attempt) await deps.sleep(MEMBER_LIST_RETRY_MS);
      event = await memberListNaming(session, viewer).catch(() => undefined);
    }
    held.delete(origin);
    changed();
    if (!event) return "not-a-member";
    await deps.pair({
      endpointAddr: pending.endpointAddr,
      secret: pending.secret,
      membership: JSON.stringify(event),
      name: name.trim() || null,
    });
    await deps.saveRoute(origin, pending.endpointAddr);
    return "paired";
  } catch (error) {
    console.warn("[invite-pairing] pairing after the join failed", error);
    return "failed";
  } finally {
    running.delete(origin);
  }
}
