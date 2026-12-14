import { communityLinkLabel, useCommunityLink } from "./connection-path";

/** One quiet line: whether this community is reached over its private link. */
export function CommunityConnectionStatus({ address }: { address: string }) {
  const link = useCommunityLink(address);
  if (!link) return null;
  return (
    <p
      className="m-0 text-body-sm text-muted"
      data-testid="community-connection-status"
      data-link={link}
    >
      {communityLinkLabel(link)}
    </p>
  );
}
