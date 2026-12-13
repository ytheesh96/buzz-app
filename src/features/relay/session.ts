// FOUNDATION: One relay session owns reads, local intent, delivery and shared views.
// The relay session: one viewer's connection to a relay and everything read,
// written and shown through it. Its code lives in ./session/, split by area.

import type { ReadTransport } from "./transport";
import { RelaySessionApi } from "./session/api";
import type { RelaySessionOptions } from "./session/types";

export {
  ROSTER_BACKSTOP_INTERVAL,
  UNREAD_BACKSTOP_INTERVAL,
} from "./session/helpers";
export type { EventViewSnapshot } from "./session/types";

/** The relay session. Its code is split by area into a chain of abstract
 * classes in ./session/, each extending the one before it:
 * - `core.ts`
 * - `basics.ts`
 * - `local.ts`
 * - `access.ts`
 * - `reads.ts`
 * - `accept.ts`
 * - `services.ts`
 * - `feeds.ts`
 * - `attend.ts`
 * - `mentions.ts`
 * - `writes.ts`
 * - `workspaces.ts`
 * - `setup.ts`
 * - `creation.ts`
 * - `object.ts`
 * - `roster.ts`
 * - `interests.ts`
 * - `catchup.ts`
 * - `traffic.ts`
 * - `api.ts`
 *
 * `core.ts` holds every field and the constructor. Each later file adds one
 * group of methods. Core declares the methods it calls from later files as
 * `abstract`. */
class Session extends RelaySessionApi {}

/** Compose once per relay/viewer. Plugins get one interface; the host owns disposal. */
export function createRelaySession(
  transport: ReadTransport | null,
  options: RelaySessionOptions = {},
) {
  return new Session(transport, options).api();
}
export type RelaySession = ReturnType<typeof createRelaySession>["session"];
