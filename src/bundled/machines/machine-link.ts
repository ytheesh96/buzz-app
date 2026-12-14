import type {
  RemoteMachine,
  RemoteMachineStatus,
} from "../../features/agents/remote-machines";

/**
 * How the app reaches a machine, in plain words: over its private (iroh)
 * link or its direct address (a wss URL, which may be public, on a tailnet or
 * on this network), from the route the last successful check actually used.
 * A machine added over a private link alone, with no checked name, is marked
 * unverified. `undefined` while no check has connected.
 */
export function machineLinkLabel(
  machine: Pick<RemoteMachine, "unverified">,
  status: RemoteMachineStatus | undefined,
): string | undefined {
  if (status?.state !== "online") return undefined;
  const path =
    status.activeRoute === "iroh"
      ? "Private link"
      : status.activeRoute === "wss"
        ? "Direct address"
        : undefined;
  if (!path) return undefined;
  return machine.unverified ? `${path} (unverified)` : path;
}
