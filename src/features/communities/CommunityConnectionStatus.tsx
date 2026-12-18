import {
  communityLinkLabel,
  useCommunityLink,
  useDeviceCode,
} from "./connection-path";

/**
 * One quiet line: whether this community is reached over its private link.
 * With a private link, also this device's code, which the gateway's owner
 * approves (and, while they haven't, that it's waiting for that).
 */
export function CommunityConnectionStatus({ address }: { address: string }) {
  const link = useCommunityLink(address);
  const code = useDeviceCode();
  if (!link) return null;
  return (
    <>
      <p
        className={`m-0 text-body-sm ${link === "waiting" ? "text-warning" : "text-muted"}`}
        data-testid="community-connection-status"
        data-link={link}
        role={link === "waiting" ? "status" : undefined}
      >
        {communityLinkLabel(link)}
      </p>
      {link !== "public" && code && (
        <p
          className="m-0 text-body-sm text-muted"
          data-testid="community-device-code"
        >
          {link === "waiting"
            ? `This device: ${code}. Send this code to the owner so they can approve it.`
            : `This device: ${code}`}
        </p>
      )}
    </>
  );
}
