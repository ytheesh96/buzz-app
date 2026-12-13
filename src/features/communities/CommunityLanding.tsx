import { useState, useSyncExternalStore } from "react";
import { JoinCommunity } from "../identity/JoinCommunity";
import type { SettingsCards } from "../settings/service";
import { CommunityDialog, type JoinReports } from "./CommunityDialog";
import type { FederatedIdentity } from "../federated-identity/service";
import type { InviteLink } from "./invite-link";
import type { JoinRequest } from "./invite-intent";
import type { Communities } from "./service";

/** First run with no community: joining replaces the empty shell. */
export function CommunityLanding({
  communities,
  federatedIdentity,
  invite,
  onInviteClose,
  joinReports,
  settingsCards,
  onJoined,
  onCreate,
  onIdentity,
}: {
  communities: Communities;
  federatedIdentity?: FederatedIdentity | undefined;
  invite?: (JoinRequest & { requestId: string }) | undefined;
  onInviteClose(requestId: string): void;
  /** The open join dialog's reports to the app: writes and the typed address. */
  joinReports?: JoinReports | undefined;
  settingsCards: Pick<SettingsCards, "subscribe" | "has">;
  onJoined(id: string): void;
  onCreate(): void;
  /** Opens Settings → Identity, for someone whose communities may be under
   * a different identity. */
  onIdentity?: (() => void) | undefined;
}) {
  const [link, setLink] = useState("");
  const [joining, setJoining] = useState<InviteLink>();
  const hostedAvailable = useSyncExternalStore(settingsCards.subscribe, () =>
    settingsCards.has("block.builderlab/login"),
  );
  // Read as the join dialog reads it: the landing shows once the key is here.
  const client = communities.snapshot();
  const opened = invite ?? joining;
  if (opened)
    return (
      <CommunityDialog
        key={invite ? invite.requestId : `${opened.community} ${opened.code}`}
        communities={communities}
        federatedIdentity={federatedIdentity}
        mode="join"
        onboarding
        {...joinReports}
        submittedDestination={!invite || invite.submitted === true}
        invite={opened}
        onIdentity={
          onIdentity &&
          (() => {
            setJoining(undefined);
            if (invite) onInviteClose(invite.requestId);
            onIdentity();
          })
        }
        onJoined={onJoined}
        close={() => {
          setJoining(undefined);
          if (invite) onInviteClose(invite.requestId);
        }}
      />
    );
  // The same Join a community as first run's: one heading, field and button.
  return (
    <JoinCommunity
      url={link}
      onUrlChange={setLink}
      onFind={(community, code = "") => setJoining({ community, code })}
      onCreate={hostedAvailable ? onCreate : undefined}
      viewer={client.viewer || undefined}
      name={client.profile.name}
      onSwitchAccount={onIdentity}
      switchAccountLabel="Check your identity"
    />
  );
}
