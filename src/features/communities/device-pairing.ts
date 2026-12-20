import { invoke, isTauri } from "@tauri-apps/api/core";
import { resolveCommunity } from "./destination";
import { acceptPairedIrohRoute } from "./invite-iroh-route";
import type { InviteLink } from "./invite-link";

/**
 * Pairing this device with a machine's private link (its buzz-host iroh
 * gateway), from a pairing link the machine's owner made on a device of
 * theirs (Machines → Your devices → Add a device):
 * `buzz://join?relay=…&code=…&iroh=<gateway>&pair=<secret>`.
 *
 * Native code proves to the gateway that this device holds the link's
 * secret, then waits. Both screens show the same 6 digits, derived from the
 * secret and both node ids, so a forged gateway address or someone else
 * using the link shows different digits. Once the owner taps "Codes match",
 * the gateway lets this device in and its route is saved, like a confirmed
 * invite route. The join itself goes on as for any invite.
 */
export type DevicePairing = Readonly<
  | { phase: "pairing"; host: string; code?: string }
  | { phase: "approved"; host: string }
  | { phase: "failed"; host: string; reason: string }
>;

let current: DevicePairing | undefined;
let run = 0;
/** Secrets already being paired: one link handed to first run and then the
 * app (or opened twice) pairs once. */
const started = new Set<string>();
const listeners = new Set<() => void>();

function set(next: DevicePairing | undefined) {
  current = next;
  for (const listener of listeners) listener();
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
  started.clear();
  run++;
  current = undefined;
}

/** Hides the prompt; a pairing still running keeps running natively. */
export function dismissDevicePairing() {
  run++;
  set(undefined);
}

const REASONS: Record<string, string> = {
  expired: "This pairing link expired. Ask for a new one.",
  used: "Another device already used this pairing link. Ask for a new one.",
  cancelled: "The pairing was cancelled on the other device.",
  wrong: "This pairing link isn't valid. Ask for a new one.",
  unknown: "This pairing link isn't valid anymore. Ask for a new one.",
  busy: "The machine is busy. Open the link again in a minute.",
};

/** A pairing failure in plain words. */
export function pairingFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (
    REASONS[text] ??
    `Couldn't reach the machine's private link. Check your connection and open the link again. (${text})`
  );
}

async function pair(community: string, endpointAddr: string, secret: string) {
  const mine = ++run;
  const host = new URL(resolveCommunity(community).url).hostname;
  set({ phase: "pairing", host });
  try {
    const code = await invoke<string>("relay_iroh_pair_code", {
      endpointAddr,
      secret,
    });
    if (mine !== run) return;
    set({ phase: "pairing", host, code });
    await invoke("relay_iroh_pair", { endpointAddr, secret });
    await acceptPairedIrohRoute(community, endpointAddr);
    if (mine === run) set({ phase: "approved", host });
  } catch (error) {
    if (mine === run)
      set({ phase: "failed", host, reason: pairingFailure(error) });
  }
}

/**
 * For a link that carries a pairing secret: starts pairing and returns the
 * invite without the route and secret, so the join doesn't also ask about
 * the route (pairing saves it once the owner confirms). Other links come back
 * unchanged.
 */
export function takeDevicePairing<T extends InviteLink>(invite: T): T {
  if (!invite.pair || !invite.iroh || !isTauri()) return invite;
  const { pair: secret, iroh, ...rest } = invite;
  if (!started.has(secret)) {
    started.add(secret);
    void pair(invite.community, iroh, secret);
  }
  return rest as T;
}
