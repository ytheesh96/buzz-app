import { invoke, isTauri } from "@tauri-apps/api/core";
import { acceptPairedIrohRoute, sameRelay } from "./invite-iroh-route";
import type { Role } from "./roster";

/**
 * "Send to a person": the owner of a machine's private link pairs a
 * community member's device without a link or QR code (Machines → Your
 * devices → Send to a person).
 *
 * The owner's app seals the offer to the member with NIP-44 v2 in native
 * code and posts only the ciphertext in their DM (`buzz-person-pair` fence):
 * Buzz DMs are relay channels the relay can read, so the secret never goes
 * there in plaintext. This app shows the popup only when the sender is the
 * community's owner (not an admin: the popup names no machine, and the route
 * it saves is the community's) and native code could open the offer as one
 * sealed by that sender to this identity. Nothing is dialed before the
 * person taps Allow (the popup is the ask). Allow pairs without digits: the
 * device signs the session (offer id, both node ids, both nonces) with this
 * identity's Nostr key, buzz-host checks the signature against the person
 * the offer was made for and confirms, and the route is saved like a
 * confirmed pairing route. Not now hides the popup but keeps a notice until
 * the offer expires (24 hours) or the person dismisses it.
 */

export const PERSON_PAIR_FENCE = "buzz-person-pair";
const FENCE_RE = /```buzz-person-pair[ \t]*\r?\n([\s\S]*?)\r?\n```/;
const SEALED = /^[A-Za-z0-9+/=]{16,16384}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DECISIONS_KEY = "buzz.person-pairing.decisions.v1";
const MAX_DECISIONS = 64;

/** What native code opened: one sealed offer for this identity. */
export type PersonOffer = Readonly<{
  t: "buzz-person-pair/1";
  community: string;
  offer: string;
  secret: string;
  endpointAddr: string;
  /** Unix seconds. */
  expiresAt: number;
  recipient: string;
}>;

export type DeviceWord = "Mac" | "PC";

const REASONS: Record<string, string> = {
  expired: "This offer expired. Ask the community's owner to send a new one.",
  used: "Another device already used this offer. Ask for a new one.",
  cancelled: "The community's owner cancelled this offer.",
  wrong: "The machine didn't accept this device. Ask for a new offer.",
  unknown: "This offer isn't valid anymore. Ask for a new one.",
  busy: "The machine is busy. Try again in a minute.",
  refused: "The machine turned down the connection. Ask for a new offer.",
};

/** A failure in plain words; only known reasons are shown. */
export function personPairingFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return Object.hasOwn(REASONS, text)
    ? (REASONS[text] as string)
    : "Couldn't reach the machine's private link. Check your connection and try again.";
}

/** Whether trying the same offer again can help: not once the machine has
 * turned the offer down, only when it was busy or didn't answer. */
export function personPairingCanRetry(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text === "busy" || !Object.hasOwn(REASONS, text);
}

export type PersonPairingOffer = Readonly<{
  messageId: string;
  sender: string;
  /** What the sender's profile calls them: they choose it, so it is only ever
   * shown as their profile's word. "" when unknown. */
  senderName: string;
  community: string;
  offer: PersonOffer;
}>;

export type PersonPairing = Readonly<
  | { phase: "ask"; entry: PersonPairingOffer }
  | { phase: "pairing"; entry: PersonPairingOffer }
  | { phase: "connected"; entry: PersonPairingOffer }
  | {
      phase: "failed";
      entry: PersonPairingOffer;
      reason: string;
      retry: boolean;
    }
>;

export type PersonPairingSnapshot = Readonly<{
  /** The popup, if any. */
  current: PersonPairing | undefined;
  /** Offers the person put off with Not now, still open: the notice. */
  later: readonly PersonPairingOffer[];
}>;

/** The message the owner's app posts in the member's DM. */
export function personPairingMessage(sealed: string): string {
  return [
    "Private connection offer — open Buzz on your computer to accept it.",
    "",
    `\`\`\`${PERSON_PAIR_FENCE}`,
    JSON.stringify({ v: 1, sealed }),
    "```",
  ].join("\n");
}

/** The sealed offer in a DM message, or undefined. */
export function parsePersonPairingMessage(
  content: unknown,
): string | undefined {
  if (typeof content !== "string" || content.length > 20_000) return undefined;
  const match = FENCE_RE.exec(content);
  if (!match) return undefined;
  try {
    const body = JSON.parse(match[1] ?? "") as {
      v?: unknown;
      sealed?: unknown;
    };
    if (body?.v !== 1 || typeof body.sealed !== "string") return undefined;
    return SEALED.test(body.sealed) ? body.sealed : undefined;
  } catch {
    return undefined;
  }
}

/** "Mac" on Apple computers, else "PC". */
export function deviceWord(
  platform: string = typeof navigator === "undefined" ? "" : navigator.platform,
): DeviceWord {
  return /^mac/i.test(platform) ? "Mac" : "PC";
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_NAME = 60;

/** A self-chosen name, safe to show in quotes: it can't seem to close them and
 * go on in the app's own words, or hide or reorder text. */
function quotableName(raw: string) {
  const name = raw
    // Invisible and direction-changing marks.
    .replace(/\p{C}/gu, "")
    // An apostrophe stays inside a word (O'Brien) only; two in a row, or one
    // at the end, would read as a quotation mark.
    .replace(
      /(?<![\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{M}])['\u2019\u02bb\u02bc]|['\u2019\u02bb\u02bc](?![\p{Lu}\p{Ll}\p{Lt}\p{Lo}])/gu,
      "",
    )
    // Quotation marks, and the primes, accents and ornaments that look alike.
    .replace(
      /(?!['\u2019])\p{Quotation_Mark}|[`\u00a8\u00b4\u02b9\u02ba\u02bd-\u02bf\u02c8\u02ca\u02cb\u02dd\u02ee\u02f5\u02f6\u0384\u0385\u055a\u055d\u05f3\u05f4\u07f4\u07f5\u1cd3\u1fbd-\u1fc1\u1fcd-\u1fcf\u1fdd-\u1fdf\u1fed-\u1fef\u1ffd\u1ffe\u2032-\u2037\u2057\u275b-\u2760\u3003\ua78b\ua78c\u{1f676}-\u{1f678}]/gu,
      "",
    )
    // An accent with nothing under it can draw one too.
    .replace(/(?<![\p{L}\p{M}\p{Emoji}])\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  let kept = "";
  for (const { segment } of graphemes.segment(name)) {
    if (kept.length + segment.length > MAX_NAME) break;
    kept += segment;
  }
  return kept.trim();
}

/**
 * Who is asking, from what this app checked and not from what the sender says:
 * the offer's author is the owner of this community (its member list), and the
 * address is the one this app is connected to. The owner's display name isn't
 * used here: it is self-chosen and could be someone else's.
 */
export function personPairingTitle(community: string) {
  return `Allow a private link from the owner of ${communityHost(community)}?`;
}

export function personPairingBody(ownerName: string, word: DeviceWord) {
  const name = quotableName(ownerName);
  const ask = `Buzz on this ${word} will use it to reach the community.`;
  return name ? `${ask} The owner's profile name is "${name}".` : ask;
}

/** The community's address as people see it: `studio.example.org`. */
export function communityHost(community: string) {
  try {
    return new URL(community).host;
  } catch {
    return community;
  }
}

const isOffer = (value: unknown): value is PersonOffer => {
  const o = value as Record<string, unknown> | null;
  return (
    !!o &&
    o.t === "buzz-person-pair/1" &&
    typeof o.community === "string" &&
    typeof o.offer === "string" &&
    /^[0-9a-f]{16}$/.test(o.offer) &&
    typeof o.secret === "string" &&
    typeof o.endpointAddr === "string" &&
    typeof o.expiresAt === "number" &&
    typeof o.recipient === "string"
  );
};

export type PersonPairingDeps = Readonly<{
  /** Native: open a sealed offer `sender` sent this identity. */
  open(sender: string, sealed: string): Promise<unknown>;
  /** Native: pair with the gateway, signing as this identity. */
  pair(endpointAddr: string, secret: string): Promise<void>;
  /** Save the route once paired. */
  saveRoute(
    community: string,
    endpointAddr: string,
  ): Promise<"saved" | "asked" | "refused">;
  now(): number;
  storage: Pick<Storage, "getItem" | "setItem"> | undefined;
}>;

const nativeDeps: PersonPairingDeps = {
  open: (sender, sealed) => invoke("person_pair_open", { sender, sealed }),
  pair: (endpointAddr, secret) =>
    invoke("relay_iroh_pair_person", { endpointAddr, secret }),
  saveRoute: acceptPairedIrohRoute,
  now: () => Date.now(),
  storage: typeof localStorage === "undefined" ? undefined : localStorage,
};

let deps: PersonPairingDeps = nativeDeps;
let current: PersonPairing | undefined;
let later: PersonPairingOffer[] = [];
/** Offer ids seen this run (asked, put off, or being paired). */
const seen = new Set<string>();
let snapshotCache: PersonPairingSnapshot = { current, later };
const listeners = new Set<() => void>();

function emit() {
  snapshotCache = { current, later };
  for (const listener of listeners) listener();
}

export const personPairing = Object.freeze({
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => snapshotCache,
});

/** For tests: forget everything and use `next` instead of native code. */
export function resetPersonPairing(next: Partial<PersonPairingDeps> = {}) {
  deps = { ...nativeDeps, ...next };
  current = undefined;
  later = [];
  seen.clear();
  emit();
}

function decisions(): Record<string, string> {
  try {
    const raw = deps.storage?.getItem(DECISIONS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/** Remembers that an offer was used or dismissed, so a reload doesn't ask again. */
function decide(offer: string, value: "connected" | "dismissed") {
  try {
    const map = { ...decisions(), [offer]: value };
    const keys = Object.keys(map);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_DECISIONS)))
      delete map[key];
    deps.storage?.setItem(DECISIONS_KEY, JSON.stringify(map));
  } catch {
    // Storage full or unavailable: it asks again next run.
  }
}

const open = (entry: PersonPairingOffer) =>
  entry.offer.expiresAt * 1000 > deps.now();

function dropExpired() {
  const kept = later.filter(open);
  if (kept.length !== later.length) later = kept;
}

export type IncomingOffer = Readonly<{
  messageId: string;
  /** The message's (verified) author. */
  authorId: string;
  content: string;
  /** The community this DM came from (its relay URL). */
  community: string;
  /** This identity. */
  viewer: string;
  /** The author's role in that community (from its member list). */
  role(pubkey: string): Promise<Role | undefined>;
  /** The author's display name. */
  name(pubkey: string): string;
}>;

export type AdmitResult =
  | "shown"
  | "queued"
  | "ignored:not-an-offer"
  | "ignored:not-owner"
  | "ignored:unreadable"
  | "ignored:not-for-this-community"
  | "ignored:expired"
  | "ignored:done";

/**
 * Looks at one DM message. Shows the popup for a person offer sent by the
 * community's owner that native code opens as sealed by that
 * sender to this identity, for this community and not expired. Everything
 * else is ignored without a word.
 */
export async function admitPersonPairing(
  incoming: IncomingOffer,
): Promise<AdmitResult> {
  if (!isTauri() && deps === nativeDeps) return "ignored:not-an-offer";
  const sealed = parsePersonPairingMessage(incoming.content);
  if (!sealed) return "ignored:not-an-offer";
  const sender = incoming.authorId.toLowerCase();
  const viewer = incoming.viewer.toLowerCase();
  if (!HEX64.test(sender) || sender === viewer) return "ignored:not-owner";
  let role: Role | undefined;
  try {
    role = await incoming.role(sender);
  } catch {
    role = undefined;
  }
  if (role !== "owner") return "ignored:not-owner";
  let offer: unknown;
  try {
    offer = await deps.open(sender, sealed);
  } catch {
    return "ignored:unreadable";
  }
  if (!isOffer(offer) || offer.recipient !== viewer)
    return "ignored:unreadable";
  if (!sameRelay(offer.community, incoming.community))
    return "ignored:not-for-this-community";
  if (offer.expiresAt * 1000 <= deps.now()) return "ignored:expired";
  if (seen.has(offer.offer) || decisions()[offer.offer]) return "ignored:done";
  seen.add(offer.offer);
  const entry: PersonPairingOffer = {
    messageId: incoming.messageId,
    sender,
    senderName: incoming.name(sender),
    community: incoming.community,
    offer,
  };
  if (current && current.phase !== "connected" && current.phase !== "failed") {
    // One question at a time; this one waits in the notice.
    later = [entry, ...later];
    emit();
    return "queued";
  }
  current = { phase: "ask", entry };
  emit();
  return "shown";
}

/** Not now: hide the popup; the notice keeps the offer until it expires. */
export function notNowPersonPairing() {
  if (current?.phase !== "ask") return;
  const { entry } = current;
  current = undefined;
  later = [entry, ...later.filter((e) => e.offer.offer !== entry.offer.offer)];
  dropExpired();
  emit();
}

/** Dismiss on the notice: this offer isn't shown again. Nothing is dialed. */
export function dismissPersonPairingOffer(offer: string) {
  const kept = later.filter((e) => e.offer.offer !== offer);
  if (kept.length === later.length) return;
  later = kept;
  decide(offer, "dismissed");
  dropExpired();
  emit();
}

/** From the notice: ask again about an offer put off earlier. */
export function reopenPersonPairing(offer: string) {
  dropExpired();
  const entry = later.find((e) => e.offer.offer === offer);
  if (
    !entry ||
    (current && current.phase !== "connected" && current.phase !== "failed")
  ) {
    emit();
    return;
  }
  later = later.filter((e) => e !== entry);
  current = { phase: "ask", entry };
  emit();
}

/** Closes the Connected or failed popup. */
export function dismissPersonPairing() {
  if (current?.phase === "connected" || current?.phase === "failed") {
    current = undefined;
    dropExpired();
    emit();
  }
}

/** Try again after a failure: the person's Allow stands for the same offer,
 * which goes through the same checks as the first time. */
export async function retryPersonPairing() {
  if (current?.phase !== "failed" || !current.retry) return;
  current = { phase: "ask", entry: current.entry };
  await allowPersonPairing();
}

/** Allow: pair (signing as this identity), save the route, say Connected. */
export async function allowPersonPairing() {
  if (current?.phase !== "ask") return;
  const { entry } = current;
  if (!open(entry)) {
    current = {
      phase: "failed",
      entry,
      reason: personPairingFailure("expired"),
      retry: false,
    };
    emit();
    return;
  }
  current = { phase: "pairing", entry };
  emit();
  try {
    await deps.pair(entry.offer.endpointAddr, entry.offer.secret);
    const saved = await deps.saveRoute(
      entry.community,
      entry.offer.endpointAddr,
    );
    decide(entry.offer.offer, "connected");
    // A saved community with another route is asked about in its own dialog.
    current = saved === "asked" ? undefined : { phase: "connected", entry };
  } catch (error) {
    current = {
      phase: "failed",
      entry,
      reason: personPairingFailure(error),
      retry: personPairingCanRetry(error),
    };
  }
  emit();
}
