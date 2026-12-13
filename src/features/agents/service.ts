import type {} from "../navigation/service";
import type { Agents } from "./types";
import { AgentsServiceRequests } from "./service-requests";

export type * from "./types";
export { fromOwner, mentionAuthority } from "./owner-attestation";
export {
  CommunityChanged,
  HOSTED_INSTRUCTIONS_CHANGED,
  teamPrompt,
} from "./service-helpers";

/** The agents service. Its code is split by area into a chain of abstract
 * classes, each extending the one before it:
 * - `service-core.ts`
 * - `service-listing.ts`
 * - `service-teams.ts`
 * - `service-config.ts`
 * - `service-protection.ts`
 * - `service-sync.ts`
 * - `service-sessions.ts`
 * - `service-provision.ts`
 * - `service-removal.ts`
 * - `service-save.ts`
 * - `service-retype.ts`
 * - `service-registry.ts`
 * - `service-attention.ts`
 * - `service-requests.ts`
 *
 * `service-core.ts` holds every field and the constructor. Each later file
 * adds one group of methods. Core declares the methods it calls from later
 * files as `abstract`. */
export class AgentsService extends AgentsServiceRequests implements Agents {}
