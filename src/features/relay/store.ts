// The channel store: the session-owned read model of channels, their heads
// and history windows. Its code lives in ./store/, split by area.

import type { ProfileDirectory } from "./profile-directory";
import { ChannelStoreApi } from "./store/api";
import type { ChannelStoreOptions, ChannelStoreTransport } from "./store/types";

export { FRESH_FOR } from "./store/helpers";
export type { ChannelMedia, ChannelStoreOptions } from "./store/types";

/** The channel store. Its code is split by area into a chain of abstract
 * classes in ./store/, each extending the one before it:
 * - `core.ts`
 * - `fold.ts`
 * - `windows.ts`
 * - `media.ts`
 * - `notices.ts`
 * - `heads.ts`
 * - `reads.ts`
 * - `hydration.ts`
 * - `roster.ts`
 * - `discover.ts`
 * - `resolve.ts`
 * - `directory.ts`
 * - `search.ts`
 * - `cache.ts`
 * - `references.ts`
 * - `queries.ts`
 * - `traffic.ts`
 * - `api.ts`
 *
 * `core.ts` holds every field and the constructor. Each later file adds one
 * group of methods. Core declares the methods it calls from later files as
 * `abstract`. */
class ChannelStore extends ChannelStoreApi {}

/** Session-owned read model. Broad byte-bounded heads are separate from the small history LRU.
 * Preparing a head never mounts a timeline or evicts a subscribed history window. */
export function createChannelStore(
  transport: ChannelStoreTransport | null,
  directory: ProfileDirectory,
  options: ChannelStoreOptions = {},
) {
  return new ChannelStore(transport, directory, options).api();
}
