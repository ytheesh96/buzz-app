// Invites that pair: when the owner makes a community invite (Community
// settings → Invite people) and one of their machines serves that community's
// private link, buzz-host ties a pairing offer to the invite
// (`gateway.pair.start` with `invite`; it expires with the invite, works once)
// and the invite link carries it: `buzz://join?…&iroh=…&pair=…&bind=invite`.
// Whoever joins through it pairs on their own (features/communities/
// invite-pairing.ts). Revoking the invite cancels the offer
// (`gateway.pair.cancel` with `invite`).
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
}>;

const CALL_MS = 8000;

/** The machine whose gateway is this community's saved private route, among
 * those that can pair invites. */
export async function gatewayMachineFor(
  community: string,
  deps: InvitePairingDeps,
): Promise<string | undefined> {
  const client = deps.client();
  const nodeId = await deps.savedNodeId(community);
  if (!client || !nodeId) return undefined;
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
      if (state?.gatewayNodeId === nodeId) return machine.id;
    } catch {
      // Not reachable, or not the owner's: try the next one.
    }
  }
  return undefined;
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

/** The invite was revoked: cancel the pairing tied to it, if any. */
export async function cancelInvitePairing(
  community: string,
  target: { id: string } | { code: string },
  deps: InvitePairingDeps,
): Promise<void> {
  const client = deps.client();
  if (!client) return;
  const origin = communityDestination(community).url;
  const machineId = await gatewayMachineFor(origin, deps);
  if (!machineId) return;
  await client.call(
    "gateway.pair.cancel",
    { invite: target },
    { machineId, timeoutMs: CALL_MS },
  );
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
