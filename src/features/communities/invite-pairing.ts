import { invoke } from "@tauri-apps/api/core";
import { askInvitePairing, type InvitePairingProgress } from "./device-pairing";
import { communityDestination } from "./destination";
import {
  acceptPairedIrohRoute,
  irohEndpointNodeId,
  savedIrohNodeId,
} from "./invite-iroh-route";
import type { InviteLink } from "./invite-link";
import { MEMBERSHIP_KIND, type RosterReader } from "./roster";

/**
 * An invite that pairs (`buzz://join?…&iroh=…&pair=…&bind=invite`): the
 * owner made the invite in Community settings, and buzz-host tied a pairing
 * offer to it (it expires with the invite, works once and is cancelled when
 * the invite is revoked).
 *
 * Opening the link dials nothing and keeps the pairing aside as a candidate.
 * Whoever crafts a link picks its address and secret, so the candidate only
 * counts once the person joined through it: the join dialog's claim of this
 * link's code, in this session, must return "joined" (`inviteClaimed`). An
 * account that was already a member, a declined join or a failed claim drops
 * it, and so do another link for that community and closing the join dialog
 * (`dropInvitePairing`). Then, unless this community's saved route already names the same
 * gateway, the person is asked before anything is dialed. The device signs
 * the session with the key that joined; buzz-host reads the community's
 * member list from the relay itself and confirms only if it names that key
 * now and it wasn't a member when the invite was made. Then the private
 * route is saved.
 */
type Held = Readonly<{ endpointAddr: string; secret: string }>;
type Candidate = Held & Readonly<{ code: string }>;

/** Links opened but not yet joined through, by community origin. Kept in
 * memory only: the secret is never stored. */
const candidates = new Map<string, Candidate>();
const MAX_CANDIDATES = 8;
/** Joined through this session: waiting to pair, by community origin. */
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
  /** Changes whenever a pairing is armed or taken. */
  snapshot: () => version,
  /** Whether a pairing waits for `community` (its join went through). */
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
  candidates.clear();
  held.clear();
  taken.clear();
  running.clear();
  version = 0;
}

/**
 * For a link whose pairing belongs to its invite: keeps the pairing aside as
 * a candidate (nothing is dialed) and returns the invite without the route,
 * secret and binding, so the join neither asks about the route nor pairs
 * with digits. Other links come back unchanged.
 */
export function holdInvitePairing<T extends InviteLink>(invite: T): T {
  if (invite.bind !== "invite" || !invite.pair || !invite.iroh) return invite;
  const { pair: secret, iroh: endpointAddr, bind: _bind, ...rest } = invite;
  const origin = originOf(invite.community);
  const code = invite.code?.trim() ?? "";
  if (origin && code && !taken.has(secret)) {
    candidates.delete(origin);
    candidates.set(origin, { endpointAddr, secret, code });
    while (candidates.size > MAX_CANDIDATES)
      candidates.delete(candidates.keys().next().value as string);
  }
  return rest as T;
}

/**
 * Forgets the candidate held for `community`: another link for it was opened,
 * or the join dialog was closed without joining. A later join with the same
 * code (say, through the plain invite link) then arms nothing.
 */
export function dropInvitePairing(community: string | undefined) {
  const origin = community ? originOf(community) : undefined;
  if (origin) candidates.delete(origin);
}

/**
 * The join dialog claimed `code` for `community` (join.ts): `status` is the
 * relay's answer ("joined", "already_member") or "failed". Only a fresh join
 * with the candidate link's own code arms its pairing; anything else drops
 * it.
 */
export function inviteClaimed(community: string, code: string, status: string) {
  const origin = originOf(community);
  const candidate = origin ? candidates.get(origin) : undefined;
  if (!origin || !candidate) return;
  candidates.delete(origin);
  if (
    status !== "joined" ||
    candidate.code !== code.trim() ||
    taken.has(candidate.secret)
  )
    return;
  taken.add(candidate.secret);
  held.set(origin, {
    endpointAddr: candidate.endpointAddr,
    secret: candidate.secret,
  });
  changed();
}

type MembershipEvent = Readonly<{
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
}>;

export type InvitePairingSession = RosterReader;

export type InvitePairingDeps = Readonly<{
  pair(args: {
    endpointAddr: string;
    secret: string;
    invite: true;
    name: string | null;
  }): Promise<void>;
  saveRoute(
    community: string,
    endpointAddr: string,
  ): Promise<"saved" | "asked" | "refused">;
  savedNodeId(community: string): Promise<string | undefined>;
  /** Asks before dialing; `undefined` when the person declines. */
  ask(community: string): Promise<InvitePairingProgress | undefined>;
  sleep(ms: number): Promise<void>;
}>;

/** Shown nothing: the saved route already names this gateway. */
const silent: InvitePairingProgress = { done: () => {}, failed: () => {} };

const defaults: InvitePairingDeps = {
  pair: (args) => invoke("relay_iroh_pair_person", args),
  saveRoute: acceptPairedIrohRoute,
  savedNodeId: savedIrohNodeId,
  ask: askInvitePairing,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** How often, and how many times, to look for this account in the member
 * list right after joining (the relay updates it soon after; buzz-host reads
 * the same list, so pairing waits until it names this account). */
export const MEMBER_LIST_RETRY_MS = 2000;
export const MEMBER_LIST_TRIES = 8;

const HEX64 = /^[0-9a-f]{64}$/;

/** Whether the relay's latest member list names `viewer`. */
async function listedAsMember(
  session: InvitePairingSession,
  viewer: string,
): Promise<boolean> {
  const author = session.relayAuthor ?? "";
  if (!HEX64.test(author)) return false;
  const events = (await session.read(
    [{ kinds: [MEMBERSHIP_KIND], authors: [author], limit: 1 }],
    { fresh: true },
  )) as readonly Partial<MembershipEvent>[];
  const latest = [...events]
    .filter((e) => e?.pubkey === author && e.kind === MEMBERSHIP_KIND)
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
  return (
    !!latest &&
    Array.isArray(latest.tags) &&
    latest.tags.some((t) => t[0] === "member" && t[1] === viewer)
  );
}

export type InvitePairingResult =
  | "none"
  | "busy"
  | "paired"
  | "not-a-member"
  | "declined"
  | "failed";

/**
 * Pairs the device for `community` if this session joined it through an
 * invite that pairs (`inviteClaimed`). Runs once per armed pairing.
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
  let progress: InvitePairingProgress | undefined;
  try {
    let listed = false;
    for (let attempt = 0; attempt < MEMBER_LIST_TRIES && !listed; attempt++) {
      if (attempt) await deps.sleep(MEMBER_LIST_RETRY_MS);
      listed = await listedAsMember(session, viewer).catch(() => false);
    }
    held.delete(origin);
    changed();
    if (!listed) return "not-a-member";
    // The link names the gateway: unless this community already routes to
    // that node, ask before dialing it.
    const nodeId = irohEndpointNodeId(pending.endpointAddr);
    if (!nodeId) return "failed";
    const saved = await deps.savedNodeId(origin).catch(() => undefined);
    progress = saved === nodeId ? silent : await deps.ask(origin);
    if (!progress) return "declined";
    await deps.pair({
      endpointAddr: pending.endpointAddr,
      secret: pending.secret,
      invite: true,
      name: name.trim() || null,
    });
    const result = await deps.saveRoute(origin, pending.endpointAddr);
    progress.done(result === "asked");
    return "paired";
  } catch (error) {
    console.warn("[invite-pairing] pairing after the join failed", error);
    progress?.failed(error);
    return "failed";
  } finally {
    running.delete(origin);
  }
}
