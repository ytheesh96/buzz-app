import {
  communityLinkLabel,
  DEVICE_HELLO_NOTE,
  useCommunityLink,
  useDeviceCode,
} from "./connection-path";

/**
 * One quiet block: whether this community is reached over its private link.
 * With a private link, also this device's code, which the gateway's owner
 * approves (and, while they haven't, that it's waiting for that).
 */
export function CommunityConnectionStatus({ address }: { address: string }) {
  const link = useCommunityLink(address);
  const code = useDeviceCode();
  if (!link) return null;
  const waiting = link === "waiting" || link === "waiting-public";
  return (
    <div className="grid gap-1">
      <p
        className={`m-0 text-body-sm ${waiting ? "text-warning" : "text-muted"}`}
        data-testid="community-connection-status"
        data-link={link}
        role={waiting ? "status" : undefined}
      >
        {communityLinkLabel(link)}
      </p>
      {link !== "public" && code && (
        <p
          className="m-0 text-body-sm text-muted"
          data-testid="community-device-code"
        >
          {waiting
            ? `This device: ${code}. Send this code to the owner so they can approve it.`
            : `This device: ${code}`}
        </p>
      )}
      {link !== "public" && code && (
        <p
          className="m-0 text-caption text-muted"
          data-testid="community-device-note"
        >
          {DEVICE_HELLO_NOTE}
        </p>
      )}
    </div>
  );
}
