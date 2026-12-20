// Invites that pair: when the owner makes a community invite (Community
// settings → Invite people) and one of their machines serves that community's
// private link, buzz-host ties a pairing offer to the invite
// (`gateway.pair.start` with `invite`; it expires with the invite, works once)
// and the invite link carries it: `buzz://join?…&iroh=…&pair=…&bind=invite`.
// Whoever joins through it pairs on their own (features/communities/
// invite-pairing.ts), and buzz-host checks the joiner against the
// community's member list, read from `relay` itself. Revoking the invite
// cancels the offer (`gateway.pair.cancel` with `invite`); a cancel that
// doesn't reach the machine is retried, and the owner is told.
import { communityDestination } from "../../features/communities/destination";
import { savedIrohNodeId } from "../../features/communities/invite-iroh-route";
import { readRoster } from "../../features/communities/roster";
import type { CommunityReader } from "../../features/communities/service";
import {
  type RemoteMachine,
  remoteMachinesSnapshot,
} from "../../features/agents/remote-machines";
import type { Invite } from "../moderation/api";
import type { InviteHooks } from "../moderation/invite-hooks";
import { parseGatewayDevices } from "./machine-devices";
import { pairingLink, parsePairingOffer } from "./machine-pairing";
import type { MachineClient } from "./machine-services";

export type InvitePairingDeps = Readonly<{
  client: () => MachineClient | undefined;
  communities: () => CommunityReader | undefined;
  machines: () => readonly RemoteMachine[];
  savedNodeId: (community: string) => Promise<string | undefined>;
  /** For retries of a cancel that didn't go through. */
  sleep?: (ms: number) => Promise<void>;
}>;

const CALL_MS = 8000;
/** Waits between tries of a cancel on revoke (then it is queued). */
export const CANCEL_RETRY_MS = [2000] as const;
/** How often queued cancels are tried again while the app is open. */
export const CANCEL_QUEUE_MS = 60_000;

/** The machine whose gateway is this community's saved private route, among
 * those that can pair invites; `unreachable` when one of those couldn't be
 * asked (it may be the one). */
async function findGatewayMachine(
  community: string,
  deps: InvitePairingDeps,
): Promise<{ machineId?: string; unreachable: boolean }> {
  const client = deps.client();
  const nodeId = await deps.savedNodeId(community);
  if (!client || !nodeId) return { unreachable: false };
  let unreachable = false;
  for (const machine of deps.machines()) {
    if (machine.capabilities?.gatewayPersonPairing !== true) continue;
    try {
      const state = parseGatewayDevices(
        await client.call(
          "gateway.devices.list",
          {},
          { machineId: machine.id, timeoutMs: CALL_MS },
        ),
      );
      if (state?.gatewayNodeId === nodeId)
        return { machineId: machine.id, unreachable: false };
    } catch {
      // Not reachable, or not the owner's: try the next one.
      unreachable = true;
    }
  }
  return { unreachable };
}

export async function gatewayMachineFor(
  community: string,
  deps: InvitePairingDeps,
): Promise<string | undefined> {
  return (await findGatewayMachine(community, deps)).machineId;
}

/** The community's relay key and current members, from the owner's ready
 * session for it. */
async function communityState(community: string, deps: InvitePairingDeps) {
  const reader = deps.communities();
  const viewer = reader?.snapshot().viewer;
  if (!reader || !viewer) return undefined;
  const retained = reader.retained({ viewer, communityOrigin: community });
  if (retained?.status !== "ready" || retained.viewer !== viewer)
    return undefined;
  const { session } = retained;
  const members = await readRoster(session);
  if (!members || !session.relayAuthor) return undefined;
  return {
    relayAuthor: session.relayAuthor,
    members: members.map((m) => m.pubkey),
  };
}

/** The invite with a pairing tied to it, or unchanged when this community
 * isn't served by a machine that can pair invites. */
export async function pairInvite(
  community: string,
  invite: Invite,
  deps: InvitePairingDeps,
): Promise<Invite> {
  try {
    const origin = communityDestination(community).url;
    const state = await communityState(origin, deps);
    const client = deps.client();
    if (!state || !client) return invite;
    const machineId = await gatewayMachineFor(origin, deps);
    if (!machineId) return invite;
    const raw = await client.call(
      "gateway.pair.start",
      {
        invite: {
          id: invite.invite_id,
          code: invite.code,
          expiresAt: invite.expires_at,
        },
        relay: origin,
        relayAuthor: state.relayAuthor,
        members: state.members,
      },
      { machineId, timeoutMs: CALL_MS },
    );
    const offer = parsePairingOffer(raw);
    if (!offer) return invite;
    // A host that doesn't know invite offers mints a plain one (confirmed by
    // digits): withdraw it and keep the plain invite.
    if ((raw as { invite?: unknown }).invite !== invite.invite_id) {
      await client
        .call(
          "gateway.pair.cancel",
          { offer: offer.offer },
          { machineId, timeoutMs: CALL_MS },
        )
        .catch(() => {});
      return invite;
    }
    return {
      ...invite,
      url: `${pairingLink(community, invite.code, offer)}&bind=invite`,
    };
  } catch (error) {
    console.warn("[invite-pairing] the invite has no pairing", error);
    return invite;
  }
}

/** One try: `done` (cancelled, or no machine of yours serves the
 * community), or `failed` (the machine couldn't be reached or refused). */
async function tryCancel(
  origin: string,
  target: { id: string } | { code: string },
  deps: InvitePairingDeps,
): Promise<"done" | "failed"> {
  const client = deps.client();
  if (!client) return "failed";
  try {
    const { machineId, unreachable } = await findGatewayMachine(origin, deps);
    if (!machineId) return unreachable ? "failed" : "done";
    await client.call(
      "gateway.pair.cancel",
      { invite: target },
      { machineId, timeoutMs: CALL_MS },
    );
    return "done";
  } catch {
    return "failed";
  }
}

type QueuedCancel = Readonly<{
  origin: string;
  target: { id: string } | { code: string };
  deps: InvitePairingDeps;
}>;
/** Cancels that didn't go through, tried again while the app is open. */
const queued = new Map<string, QueuedCancel>();
let queueTimer: ReturnType<typeof setInterval> | undefined;

async function retryQueued() {
  for (const [key, entry] of [...queued]) {
    if ((await tryCancel(entry.origin, entry.target, entry.deps)) === "done")
      queued.delete(key);
  }
  if (!queued.size && queueTimer) {
    clearInterval(queueTimer);
    queueTimer = undefined;
  }
}

/** For tests: the queued cancels, and a way to run them now. */
export const cancelQueue = Object.freeze({
  size: () => queued.size,
  retry: retryQueued,
  clear() {
    queued.clear();
    if (queueTimer) clearInterval(queueTimer);
    queueTimer = undefined;
  },
});

/**
 * The invite was revoked: cancel the pairing tied to it, if any. Tries a few
 * times; if the machine still can't be reached, the cancel is queued (tried
 * again every minute while the app is open) and `pairingLeftOpen` tells the
 * owner.
 */
export async function cancelInvitePairing(
  community: string,
  target: { id: string } | { code: string },
  deps: InvitePairingDeps,
): Promise<{ pairingLeftOpen?: true }> {
  const origin = communityDestination(community).url;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    if ((await tryCancel(origin, target, deps)) === "done") return {};
    const wait = CANCEL_RETRY_MS[attempt];
    if (wait === undefined) break;
    await sleep(wait);
  }
  queued.set(`${origin} ${JSON.stringify(target)}`, { origin, target, deps });
  queueTimer ??= setInterval(() => void retryQueued(), CANCEL_QUEUE_MS);
  console.warn(
    "[invite-pairing] the pairing tied to a revoked invite is still open; will retry",
  );
  return { pairingLeftOpen: true };
}

export function invitePairingHooks(deps: InvitePairingDeps): InviteHooks {
  return {
    minted: (community, invite) => pairInvite(community, invite, deps),
    revoked: (community, target) =>
      cancelInvitePairing(community, target, deps),
  };
}

export const appInvitePairingDeps = (
  services: () => {
    client?: MachineClient | undefined;
    communities?: CommunityReader | undefined;
  },
): InvitePairingDeps => ({
  client: () => services().client,
  communities: () => services().communities,
  machines: remoteMachinesSnapshot,
  savedNodeId: savedIrohNodeId,
});
