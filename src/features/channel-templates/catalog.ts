import { useCallback, useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";
import type { ChannelKit } from "./capability";
import type { KitEntry } from "./model";

type Kit = Pick<ChannelKit, "refresh" | "snapshot" | "subscribe">;

/** Reads the saved catalog for a surface that needs it. While session recovery
 * retries a failure this waits, so the surface stays in its loading state (see
 * useCatalogOutage); it throws only for a failure that retrying cannot fix.
 * `wait: false` throws for any failure, for a read the person asked for. */
export async function loadCatalog(
  kit: Kit,
  { wait = true } = {},
): Promise<readonly KitEntry[]> {
  await kit.refresh();
  const waiting = () => {
    const { status, transient } = kit.snapshot();
    return transient || status === "loading";
  };
  if (wait && waiting())
    await new Promise<void>((resolve) => {
      const stop = kit.subscribe(() => {
        if (waiting()) return;
        stop();
        resolve();
      });
    });
  const { status, entries, error } = kit.snapshot();
  if (status !== "ready")
    throw new Error(error ?? "Workspace defaults are unavailable.");
  return entries;
}

/** Whether session recovery is retrying a catalog failure, and the failure
 * once it has retried for as long as it stays quiet. Both clear when a read
 * settles. */
export function useCatalogOutage(
  session: Pick<RelaySession, "channelKit" | "recovery"> | undefined,
) {
  const kit = session?.channelKit;
  const recovery = session?.recovery;
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = [kit?.subscribe(listener), recovery?.subscribe(listener)];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    [kit, recovery],
  );
  const retrying = () => !!kit?.snapshot().transient;
  const stalled = () =>
    retrying() && recovery?.snapshot().shown
      ? kit?.snapshot().error
      : undefined;
  return {
    retrying: useSyncExternalStore(subscribe, retrying, retrying),
    stalled: useSyncExternalStore(subscribe, stalled, stalled),
  };
}
