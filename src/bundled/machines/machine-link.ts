import type {
  RemoteMachine,
  RemoteMachineStatus,
} from "../../features/agents/remote-machines";

/**
 * How the app reaches a machine, in plain words: over its private (iroh)
 * link or the public internet (its wss address), from the route the last
 * successful check actually used. A machine added over a private link alone,
 * with no checked name, is "Unverified" whichever way it connects.
 * `undefined` while no check has connected.
 */
export function machineLinkLabel(
  machine: Pick<RemoteMachine, "unverified">,
  status: RemoteMachineStatus | undefined,
): string | undefined {
  if (machine.unverified) return "Unverified";
  if (status?.state !== "online") return undefined;
  if (status.activeRoute === "iroh") return "Private link";
  if (status.activeRoute === "wss") return "Public internet";
  return undefined;
}
