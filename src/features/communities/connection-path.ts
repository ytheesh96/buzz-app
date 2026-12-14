import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

/**
 * Which way the app reaches a community's relay: through its private iroh
 * route ("private link") or the public internet. Native code records the way
 * each connection to a routed relay host actually went
 * (`relay_connection_path`), so a saved route that fell back to DNS shows as
 * not in use.
 */
export type CommunityLink =
  | "private"
  | "public"
  /** A route is saved, but the last connection fell back to DNS. */
  | "fallback"
  /** A route is saved and nothing has connected since launch. */
  | "saved";

type NativePath = Readonly<{
  routed?: unknown;
  last?: unknown;
}>;

/** Reads the community's link; `undefined` when native code can't say. */
export async function communityLink(
  address: string,
): Promise<CommunityLink | undefined> {
  // The web build has no iroh: every connection is a regular one.
  if (!isTauri()) return "public";
  const path = await invoke<NativePath>("relay_connection_path", {
    community: address,
  }).catch(() => undefined);
  if (!path) return undefined;
  if (path.routed !== true) return "public";
  if (path.last === "iroh") return "private";
  if (path.last === "dns") return "fallback";
  return "saved";
}

export function communityLinkLabel(link: CommunityLink): string {
  switch (link) {
    case "private":
      return "Connection: Private link";
    case "public":
      return "Connection: Public internet";
    case "fallback":
      return "Private link saved, not in use (using public internet)";
    case "saved":
      return "Private link saved, not connected yet";
  }
}

const REFRESH_MS = 5000;

/** The community's link, re-read while mounted so a fallback shows up. */
export function useCommunityLink(address: string): CommunityLink | undefined {
  const [link, setLink] = useState<CommunityLink>();
  useEffect(() => {
    let alive = true;
    setLink(undefined);
    const read = () =>
      void communityLink(address).then((next) => {
        if (alive) setLink(next);
      });
    read();
    const timer = window.setInterval(read, REFRESH_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [address]);
  return link;
}
