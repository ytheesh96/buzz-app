// Whether a community's relay accepts maintainer grants, from its public
// NIP-11 document. Shapes the UI only: the relay decides every grant change.
import { useEffect, useSyncExternalStore } from "react";
import { readPublicRelayInfo } from "../../features/communities/community-icon";

const TTL = 5 * 60_000;
type Snapshot = Readonly<{
  supported: boolean;
  /** The last read failed, so `supported` is the last answer the relay gave. */
  failed: boolean;
  nextReadAt: number;
}>;
const entries = new Map<
  string,
  { snapshot?: Snapshot; read?: Promise<void> }
>();
const listeners = new Set<() => void>();

/** Reads the relay's support unless a recent answer stands; `reopened`
 * retries a read that failed. */
function load(community: string, reopened = false) {
  const entry = entries.get(community) ?? {};
  entries.set(community, entry);
  const { snapshot } = entry;
  if (
    entry.read ||
    (snapshot &&
      !(reopened && snapshot.failed) &&
      performance.now() < snapshot.nextReadAt)
  )
    return;
  entry.read = readPublicRelayInfo(community, AbortSignal.timeout(12_000))
    .then(
      (info) => ({
        supported:
          Array.isArray(info.supported_extensions) &&
          info.supported_extensions.includes("buzz-community-maintainers"),
        failed: false,
      }),
      // A failed read leaves the last answer standing; none yet means hidden.
      () => ({ supported: entry.snapshot?.supported === true, failed: true }),
    )
    .then((answer) => {
      entry.snapshot = { ...answer, nextReadAt: performance.now() + TTL };
    })
    .finally(() => {
      delete entry.read;
      for (const listener of listeners) listener();
    });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** True once the relay has said it supports `buzz-community-maintainers`,
 * until it answers without it. */
export function useMaintainerGrants(community: string | undefined) {
  const snapshot = useSyncExternalStore(subscribe, () =>
    community ? entries.get(community)?.snapshot : undefined,
  );
  useEffect(() => {
    if (community) load(community, true);
  }, [community]);
  useEffect(() => {
    if (!community || !snapshot) return;
    const timer = setTimeout(
      () => load(community),
      Math.max(0, Math.ceil(snapshot.nextReadAt - performance.now())),
    );
    return () => clearTimeout(timer);
  }, [community, snapshot]);
  return snapshot?.supported === true;
}
