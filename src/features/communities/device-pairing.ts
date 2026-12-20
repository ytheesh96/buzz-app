import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { resolveCommunity } from "./destination";
import { acceptPairedIrohRoute } from "./invite-iroh-route";
import { dropInvitePairing, holdInvitePairing } from "./invite-pairing";
import type { InviteLink } from "./invite-link";

/**
 * Pairing this device with a machine's private link (its buzz-host iroh
 * gateway), from a pairing link the machine's owner made on a device of
 * theirs (Machines → Your devices → Add a device):
 * `buzz://join?relay=…&code=…&iroh=<gateway>&pair=<secret>`.
 *
 * Opening the link dials nothing: the person is asked first. Once they agree,
 * native code proves to the gateway that this device holds the link's
 * secret and exchanges fresh nonces with it, then waits. Both screens show
 * the same 6 digits, derived from the secret, both node ids and both nonces,
 * so a forged gateway address or someone else using the link can't make
 * them match. Once the owner taps "Codes match", the gateway lets this
 * device in and proves it knows the secret, and the route is saved like a
 * confirmed invite route (a saved community with another route still gets
 * the "change the private address" warning). The join itself goes on as for
 * any invite.
 */
export type DevicePairing = Readonly<
  /** `invite`: asked for an invite that pairs (invite-pairing.ts), after the
   * join; there are no digits to compare. */
  | { phase: "ask"; host: string; invite?: true }
  | { phase: "pairing"; host: string; code?: string }
  | { phase: "approved"; host: string }
  | { phase: "failed"; host: string; reason: string }
>;

type Pending = Readonly<{
  community: string;
  endpointAddr: string;
  secret: string;
  host: string;
}>;

let current: DevicePairing | undefined;
let pending: Pending | undefined;
/** The pairing running natively, and what it shows. Hiding the prompt
 * doesn't stop it; opening its link again shows it again. */
type Active = {
  secret: string;
  state: Extract<DevicePairing, { phase: "pairing" }>;
};
let active: Active | undefined;
let hidden = false;
/** An invite pairing waiting for the person's answer (askInvitePairing). */
let inviteAsk: { resolve(ok: boolean): void } | undefined;
/** Secrets being asked about, paired or already paired: one link handed to
 * first run and then the app (or opened twice) asks and pairs once. A link
 * whose pairing failed or was declined can be opened again. */
const started = new Set<string>();
const listeners = new Set<() => void>();

function set(next: DevicePairing | undefined) {
  current = next;
  for (const listener of listeners) listener();
}

/** Shows `next` unless the person hid the running pairing. */
function show(next: DevicePairing) {
  if (!hidden) set(next);
}

export const devicePairing = Object.freeze({
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => current,
});

/** For tests: forget every pairing. */
export function resetDevicePairing() {
  inviteAsk?.resolve(false);
  inviteAsk = undefined;
  started.clear();
  pending = undefined;
  active = undefined;
  hidden = false;
  current = undefined;
}

/** Hides the prompt. A pairing still running keeps running natively; one
 * not yet agreed to is declined. */
export function dismissDevicePairing() {
  if (current?.phase === "ask") return declineDevicePairing();
  if (active) hidden = true;
  set(undefined);
}

/** The person doesn't want to pair: nothing is dialed, and opening the link
 * again asks again. */
export function declineDevicePairing() {
  if (inviteAsk) {
    const ask = inviteAsk;
    inviteAsk = undefined;
    set(undefined);
    ask.resolve(false);
    return;
  }
  if (pending) started.delete(pending.secret);
  pending = undefined;
  set(undefined);
}

/** The person agreed: dial the gateway and pair. */
export function acceptDevicePairing() {
  if (inviteAsk) {
    const ask = inviteAsk;
    inviteAsk = undefined;
    ask.resolve(true);
    return;
  }
  const next = pending;
  pending = undefined;
  if (next) void pair(next);
}

const REASONS: Record<string, string> = {
  expired: "This pairing link expired. Ask for a new one.",
  used: "Another device already used this pairing link. Ask for a new one.",
  cancelled: "The pairing was cancelled on the other device.",
  wrong: "This pairing link isn't valid. Ask for a new one.",
  unknown: "This pairing link isn't valid anymore. Ask for a new one.",
  busy: "The machine is busy. Open the link again in a minute.",
  refused: "The machine turned down the pairing. Ask for a new link.",
};

const UNREACHABLE =
  "Couldn't reach the machine's private link. Check your connection and open the link again.";

/** A pairing failure in plain words. Only known reasons are shown; anything
 * else (which a node named in a link could choose) gets a fixed message. */
export function pairingFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return Object.hasOwn(REASONS, text) ? (REASONS[text] as string) : UNREACHABLE;
}

async function pair({ community, endpointAddr, secret, host }: Pending) {
  const mine: Active = { secret, state: { phase: "pairing", host } };
  active = mine;
  hidden = false;
  set(mine.state);
  try {
    const onCode = new Channel<string>();
    onCode.onmessage = (code) => {
      if (active !== mine || !/^\d{6}$/.test(code)) return;
      mine.state = { phase: "pairing", host, code };
      show(mine.state);
    };
    await invoke("relay_iroh_pair", { endpointAddr, secret, onCode });
    const saved = await acceptPairedIrohRoute(community, endpointAddr);
    if (active === mine) active = undefined;
    // A route change for a saved community is asked about in its own dialog.
    if (saved === "asked") set(undefined);
    else show({ phase: "approved", host });
  } catch (error) {
    // Opening the link again tries again.
    started.delete(secret);
    if (active === mine) active = undefined;
    show({ phase: "failed", host, reason: pairingFailure(error) });
  }
}

/** How an invite pairing the person agreed to is shown: connecting, then
 * the result. */
export type InvitePairingProgress = Readonly<{
  /** Paired; `asked`: the route change is asked about in its own dialog. */
  done(asked?: boolean): void;
  failed(error: unknown): void;
}>;

/**
 * Asks whether to pair this device through the invite the person just joined
 * with (invite-pairing.ts), before anything is dialed. Resolves `undefined`
 * when they decline, or when another pairing is on screen (nothing is
 * dialed then; the owner can still send them a pairing).
 */
export function askInvitePairing(
  community: string,
): Promise<InvitePairingProgress | undefined> {
  let host: string;
  try {
    host = new URL(resolveCommunity(community).url).hostname;
  } catch {
    return Promise.resolve(undefined);
  }
  if (inviteAsk || pending || active || current)
    return Promise.resolve(undefined);
  return new Promise<boolean>((resolve) => {
    inviteAsk = { resolve };
    set({ phase: "ask", host, invite: true });
  }).then((ok) => {
    if (!ok) return undefined;
    const state = { phase: "pairing", host } as const;
    hidden = false;
    set(state);
    return {
      done: (asked?: boolean) =>
        asked ? set(undefined) : show({ phase: "approved", host }),
      failed: (error: unknown) =>
        show({ phase: "failed", host, reason: pairingFailure(error) }),
    };
  });
}

/**
 * For a link that carries a pairing secret: asks whether to pair (nothing is
 * dialed before the person agrees) and returns the invite without the route
 * and secret, so the join doesn't also ask about the route (pairing saves it
 * once the owner confirms). A link whose pairing belongs to its invite
 * (`bind=invite`) asks nothing yet: invite-pairing.ts keeps it until the join
 * dialog's claim of that code admits this account, then asks.
 * Other links come back unchanged.
 */
export function takeDevicePairing<T extends InviteLink>(invite: T): T {
  // Any other link for this community replaces an invite pairing it held.
  if (invite.bind !== "invite") dropInvitePairing(invite.community);
  if (!invite.pair || !invite.iroh || !isTauri()) return invite;
  // An invite's own pairing: kept aside until this account joins through it
  // (invite-pairing.ts), which asks before dialing.
  if (invite.bind === "invite") return holdInvitePairing(invite);
  const { pair: secret, iroh, ...rest } = invite;
  if (active?.secret === secret) {
    // Still pairing (the prompt was hidden): show it again.
    hidden = false;
    set(active.state);
  } else if (active || inviteAsk || current?.phase === "pairing") {
    // Another pairing is running, or the invite's pairing is being asked
    // about: this link can be opened again after it.
  } else if (!started.has(secret)) {
    let host: string;
    try {
      host = new URL(resolveCommunity(invite.community).url).hostname;
    } catch {
      return rest as T;
    }
    started.add(secret);
    // A newer link replaces a question still open.
    if (pending) started.delete(pending.secret);
    pending = { community: invite.community, endpointAddr: iroh, secret, host };
    set({ phase: "ask", host });
  }
  return rest as T;
}
