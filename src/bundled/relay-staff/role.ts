import type { EventData } from "../../features/relay/events";
import { communityFromScope } from "../../features/relay/gifs";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import type { StaffRole } from "../../features/relay-staff/contract";
import type { StaffTarget } from "./staff";

/** NIP-SR: the relay's signed statement of the viewer's own staff role. */
const STAFF_ROLE_KIND = 39012;

/**
 * What the community relay says about the signer. `readOnly`: nobody is staff,
 * but the admin API serves reads without a key. `unknown`: an older relay, a
 * lost connection or any other answer.
 */
export type RoleAnswer = StaffRole | "readOnly" | "notStaff" | "unknown";

export async function readStaffRole(
  relay: RelayData,
  target: StaffTarget,
): Promise<RoleAnswer> {
  const connection = relay.snapshot();
  if (!isConnectedAs(connection, target)) return "unknown";
  const { session } = connection;
  try {
    const [event, ...others] = await session.readRemote([
      { kinds: [STAFF_ROLE_KIND], "#p": [target.signer], limit: 1 },
    ]);
    if (!event || others.length) return "unknown";
    return isRoleOf(event, target.signer, session.relayAuthor)
      ? parseAnswer(event.content)
      : "unknown";
  } catch {
    return "unknown";
  }
}

function parseAnswer(content: string): RoleAnswer {
  const { role, open_reads: openReads } = JSON.parse(content);
  if (role === null) return openReads === true ? "readOnly" : "notStaff";
  return role === "operator" || role === "moderator" ? role : "unknown";
}

const isConnectedAs = (
  { status, viewer, scope }: RelaySnapshot,
  { relay, signer }: StaffTarget,
) =>
  status === "ready" &&
  viewer === signer &&
  communityFromScope(scope ?? "") === relay;

const isRoleOf = (event: EventData, signer: string, relayAuthor?: string) =>
  event.kind === STAFF_ROLE_KIND &&
  event.pubkey === relayAuthor &&
  names(event, "d", signer) &&
  names(event, "p", signer);

const names = (event: EventData, tag: string, signer: string) => {
  const values = event.tags.filter(([name]) => name === tag);
  return values.length === 1 && values[0]?.[1] === signer;
};
