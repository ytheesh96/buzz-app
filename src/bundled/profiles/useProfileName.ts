import { useIdentityNames } from "../../features/identity-names/react";
import { useProfiles } from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { knownOwnerName } from "../../features/profiles/owner-label";
import { formatPublicKey } from "../../shared/identity/public-key";

/** The name to show for `pubkey`, loading its profile in the background
 * unless `load` is false. */
export function useProfileName(
  session: RelaySession,
  pubkey: string,
  options: { load?: boolean } = {},
): string {
  return useProfileNames(session, pubkey, options).shown;
}

/** `shown`, plus `known` once the profile has a real name. */
export function useProfileNames(
  session: RelaySession,
  pubkey: string,
  { load = true }: { load?: boolean } = {},
) {
  const profiles = useProfiles(session.profiles, [pubkey], { ensure: load });
  const identityName = useIdentityNames(session.names);
  const profile = profiles.get(pubkey);
  const known = knownOwnerName(profile);
  return {
    profile,
    shown: identityName(
      pubkey,
      profile?.name ?? formatPublicKey(pubkey) ?? pubkey,
    ),
    known: known ? identityName(pubkey, known) : undefined,
  };
}
