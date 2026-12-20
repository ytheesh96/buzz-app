// "Add a device" on the Machines page: pair a new device with a machine's
// private link (its iroh gateway) by link / QR code and a matching code,
// backed by buzz-host's owner-only `gateway.pair.*` RPCs (buzz-host
// docs/iroh-gateway.md "Pairing a device"). Only for hosts that advertise
// `capabilities.gatewayPairing`.
//
// The link carries what a route-bearing invite carries (the community, a
// one-use invite code and the gateway's route) plus the pairing secret, so a
// brand-new install needs only this link.
import { useCallback, useEffect, useRef, useState } from "react";
import { communityRequest } from "../../features/communities/api";
import { communityDestination } from "../../features/communities/destination";
import { untrustedText } from "./machine-devices";
import type { MachineClient } from "./machine-services";

export type PairingOffer = Readonly<{
  offer: string;
  secret: string;
  /** Unix seconds. */
  expiresAt: number;
  gateway: Readonly<{ nodeId: string; endpointAddr: string }>;
}>;

export type ClaimedDevice = Readonly<{
  nodeId: string;
  code: string;
  /** What the device says it is (type and system): display text only. */
  description?: string;
  app?: string;
}>;

export type OwnerPairing = Readonly<
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "offer"; link: string; expiresAt: number }
  | {
      phase: "claimed";
      link: string;
      expiresAt: number;
      device: ClaimedDevice;
      code: string;
    }
  | { phase: "done"; name: string }
  | { phase: "ended"; message: string }
  | { phase: "error"; message: string }
>;

const OFFER = /^[0-9a-f]{16}$/;
const NODE_ID = /^[0-9a-f]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const ADDR = /^[A-Za-z0-9_-]{1,3072}$/;
/** How often the owner's screen asks whether a device opened the link. */
export const PAIR_POLL_MS = 1500;
/** The invite in a pairing link lives as long as the pairing (10 minutes). */
const INVITE_TTL_SECS = 600;

const record = (value: unknown) =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;

export function parsePairingOffer(raw: unknown): PairingOffer | undefined {
  const r = record(raw);
  const gateway = record(r?.gateway);
  if (
    !r ||
    !gateway ||
    typeof r.offer !== "string" ||
    !OFFER.test(r.offer) ||
    typeof r.secret !== "string" ||
    !SECRET.test(r.secret) ||
    typeof r.expiresAt !== "number" ||
    typeof gateway.nodeId !== "string" ||
    !NODE_ID.test(gateway.nodeId) ||
    typeof gateway.endpointAddr !== "string" ||
    !ADDR.test(gateway.endpointAddr)
  )
    return undefined;
  return {
    offer: r.offer,
    secret: r.secret,
    expiresAt: r.expiresAt,
    gateway: { nodeId: gateway.nodeId, endpointAddr: gateway.endpointAddr },
  };
}

export type PairingStatus = Readonly<
  | { state: "waiting" | "confirmed" | "expired" | "unknown" }
  | { state: "claimed"; device: ClaimedDevice; code: string }
>;

export function parsePairingStatus(raw: unknown): PairingStatus | undefined {
  const r = record(raw);
  const state = r?.state;
  if (
    state === "waiting" ||
    state === "confirmed" ||
    state === "expired" ||
    state === "unknown"
  )
    return { state };
  const device = record(r?.device);
  if (
    state !== "claimed" ||
    !device ||
    typeof device.nodeId !== "string" ||
    !NODE_ID.test(device.nodeId) ||
    typeof r?.verificationCode !== "string" ||
    !/^\d{6}$/.test(r.verificationCode)
  )
    return undefined;
  const description = untrustedText(device.description, 64);
  const app = untrustedText(device.app, 32);
  return {
    state,
    code: r.verificationCode,
    device: {
      nodeId: device.nodeId,
      code: device.nodeId.slice(0, 12).replace(/(.{4})(?=.)/g, "$1-"),
      ...(description ? { description } : {}),
      ...(app ? { app } : {}),
    },
  };
}

/**
 * The pairing link: `buzz://join?relay=wss://<host>&code=<invite>&iroh=<route>&pair=<secret>`.
 * Apps that predate pairing ignore `pair` and join with the route as usual.
 */
export function pairingLink(
  community: string,
  inviteCode: string,
  offer: PairingOffer,
): string {
  const host = new URL(communityDestination(community).url).host;
  const query = new URLSearchParams({
    relay: `wss://${host}`,
    code: inviteCode,
    iroh: offer.gateway.endpointAddr,
    pair: offer.secret,
  });
  return `buzz://join?${query}`;
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** A one-use invite to `community`, valid as long as the pairing. */
async function mintPairingInvite(community: string): Promise<string> {
  const invite = await communityRequest<{ code?: unknown }>(
    community,
    "invite",
    { ttl_secs: INVITE_TTL_SECS, max_uses: 1 },
  );
  if (typeof invite?.code !== "string" || !invite.code)
    throw new Error("The community didn't return an invite code.");
  return invite.code;
}

export type PairingDeps = Readonly<{
  mintInvite(community: string): Promise<string>;
}>;

const defaultDeps: PairingDeps = { mintInvite: mintPairingInvite };

/**
 * One "Add a device" session for a machine: `start(community)` mints the
 * offer and the invite, then the status is polled until a device claims it
 * (the code to compare), it ends, or the owner confirms or cancels. Closing
 * (unmount) cancels an offer no device was confirmed for.
 */
export function useOwnerPairing(
  machineId: string,
  client: MachineClient | undefined,
  onPaired: () => void,
  deps: PairingDeps = defaultDeps,
) {
  const [state, setState] = useState<OwnerPairing>({ phase: "idle" });
  const offer = useRef<string>(undefined);
  const settled = useRef(false);
  const call = useCallback(
    (method: string, params: Record<string, unknown>) => {
      if (!client) throw new Error("This machine isn't connected.");
      return client.call(method, params, { machineId });
    },
    [client, machineId],
  );
  const cancel = useCallback(async () => {
    const id = offer.current;
    offer.current = undefined;
    if (id && !settled.current)
      await call("gateway.pair.cancel", { offer: id }).catch(() => undefined);
  }, [call]);
  // Closing the panel withdraws the link.
  useEffect(() => () => void cancel(), [cancel]);
  const start = useCallback(
    async (community: string) => {
      await cancel();
      settled.current = false;
      setState({ phase: "starting" });
      try {
        const started = parsePairingOffer(await call("gateway.pair.start", {}));
        if (!started)
          throw new Error("The machine sent a reply Buzz can't read.");
        offer.current = started.offer;
        let code: string;
        try {
          code = await deps.mintInvite(community);
        } catch (error) {
          await cancel();
          throw new Error(
            `Couldn't make an invite to the community: ${errorText(error)} Only a community admin can add devices.`,
          );
        }
        setState({
          phase: "offer",
          link: pairingLink(community, code, started),
          expiresAt: started.expiresAt,
        });
      } catch (error) {
        setState({ phase: "error", message: errorText(error) });
      }
    },
    [call, cancel, deps],
  );
  const polling = state.phase === "offer" || state.phase === "claimed";
  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    const tick = async () => {
      const id = offer.current;
      if (!id) return;
      let status: PairingStatus | undefined;
      try {
        status = parsePairingStatus(
          await call("gateway.pair.status", { offer: id }),
        );
      } catch {
        return; // A missed poll; the next one tries again.
      }
      if (stopped || !status || id !== offer.current) return;
      if (status.state === "claimed") {
        const { device, code } = status;
        setState((s) =>
          s.phase === "offer" || s.phase === "claimed"
            ? {
                phase: "claimed",
                link: s.link,
                expiresAt: s.expiresAt,
                device,
                code,
              }
            : s,
        );
      } else if (status.state === "expired" || status.state === "unknown") {
        settled.current = true;
        setState({
          phase: "ended",
          message:
            status.state === "expired"
              ? "The link expired. Start again to make a new one."
              : "The link was cancelled.",
        });
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), PAIR_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [call, polling]);
  const confirm = useCallback(
    async (device: ClaimedDevice, name: string) => {
      const id = offer.current;
      if (!id) throw new Error("This pairing has ended.");
      await call("gateway.pair.confirm", {
        offer: id,
        device: device.nodeId,
        label: name,
      });
      settled.current = true;
      offer.current = undefined;
      setState({ phase: "done", name: name || "The device" });
      onPaired();
    },
    [call, onPaired],
  );
  const reset = useCallback(async () => {
    await cancel();
    setState({ phase: "idle" });
  }, [cancel]);
  return { state, start, confirm, reset };
}
