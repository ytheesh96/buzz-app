import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { visibleInterval } from "../../shared/visible-interval";

/**
 * Which way the app reaches a community's relay: through its private iroh
 * route ("private link") or the public internet. Native code records the way
 * each connection to a routed relay host actually went
 * (`relay_connection_path`), so a saved route that fell back to DNS shows as
 * not in use. An address no route can cover reads as the public internet.
 */
export type CommunityLink =
  | "private"
  | "public"
  /** A route is saved, but the last connection fell back to DNS. */
  | "fallback"
  /** A route is saved and nothing has connected since launch. */
  | "saved"
  /**
   * The gateway refused this device: its owner hasn't approved this app's
   * iroh node id yet, and nothing reaches the community meanwhile.
   */
  | "waiting"
  /** Refused as for "waiting", but connections fell back to DNS meanwhile. */
  | "waiting-public";

type NativePath = Readonly<{
  routed?: unknown;
  last?: unknown;
  waitingApproval?: unknown;
}>;

/** Characters of the node id shown as the device code (buzz-host shows the same). */
export const DEVICE_CODE_LENGTH = 12;

/**
 * This install's iroh node id (one per install, kept across launches), the
 * one a gateway's owner approves; `undefined` outside the desktop app or when
 * native code has none.
 */
export async function deviceNodeId(): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  const id = await invoke<unknown>("relay_iroh_device_id").catch(
    () => undefined,
  );
  return typeof id === "string" && /^[0-9a-f]{64}$/.test(id) ? id : undefined;
}

/** `abcd-ef01-2345`: the first 12 characters of a node id in groups of four. */
export const deviceCode = (nodeId: string) =>
  nodeId.slice(0, DEVICE_CODE_LENGTH).replace(/(.{4})(?=.)/g, "$1-");

/** This install's iroh node id, read once while mounted. */
export function useDeviceNodeId(): string | undefined {
  const [nodeId, setNodeId] = useState<string>();
  useEffect(() => {
    let alive = true;
    void deviceNodeId().then((id) => {
      if (alive && id) setNodeId(id);
    });
    return () => {
      alive = false;
    };
  }, []);
  return nodeId;
}

/**
 * What this device tells every private link it uses (its hello), shown
 * wherever this device's code is: never its name, only its type and system.
 */
export const DEVICE_HELLO_NOTE =
  "A private link's owner sees this device's type and system (such as Mac, macOS) and its code, not its name.";

/** This device's code, read once while mounted. */
export function useDeviceCode(): string | undefined {
  const nodeId = useDeviceNodeId();
  return nodeId ? deviceCode(nodeId) : undefined;
}

/**
 * Reads the community's link; `undefined` when native code can't say,
 * including in the web build, which has none.
 */
export async function communityLink(
  address: string,
): Promise<CommunityLink | undefined> {
  if (!isTauri()) return undefined;
  const path = await invoke<NativePath>("relay_connection_path", {
    community: address,
  }).catch(() => undefined);
  if (!path) return undefined;
  if (path.routed !== true) return "public";
  if (path.waitingApproval === true)
    return path.last === "dns" ? "waiting-public" : "waiting";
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
    case "waiting":
      return "Private link: waiting for the community's owner to approve this device. It can't connect until they do.";
    case "waiting-public":
      return "Private link: waiting for the community's owner to approve this device (using public internet meanwhile)";
  }
}

const REFRESH_MS = 5000;

/**
 * The community's link, re-read while mounted and the window is visible, so
 * a fallback shows up.
 */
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
    const stop = visibleInterval(read, REFRESH_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [address]);
  return link;
}
