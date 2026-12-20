// A place for another part of the app to add to invites made here: the
// Machines plugin ties a device pairing to each new invite when this
// community is served by one of the owner's machines
// (machines/invite-pairing.ts), and cancels it when the invite is revoked.
import type { Invite } from "./api";

export type InviteHooks = Readonly<{
  /** The invite to show instead (e.g. its link with a pairing). Must not
   * throw: on any trouble it returns `invite` unchanged. */
  minted(community: string, invite: Invite): Promise<Invite>;
  /** After the relay revoked the invite. `pairingLeftOpen`: a pairing tied
   * to it couldn't be cancelled yet (it is retried). */
  revoked(
    community: string,
    target: { id: string } | { code: string },
  ): Promise<{ pairingLeftOpen?: true }>;
}>;

let hooks: InviteHooks | undefined;

/** Set the hooks; returns a cleanup that clears them again. */
export function provideInviteHooks(next: InviteHooks): () => void {
  hooks = next;
  return () => {
    if (hooks === next) hooks = undefined;
  };
}

export const inviteHooks = () => hooks;
