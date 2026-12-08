import { useEffect, useSyncExternalStore } from "react";
import {
  findLocalAdoptedMachine,
  localBuzzHost,
  type LocalBuzzHostSnapshot,
} from "./local-buzz-host";
import {
  remoteMachinesSnapshot,
  subscribeRemoteMachines,
  useRemoteMachineForAgent,
  type RemoteMachine,
} from "./remote-machines";

/** Where a buzz-host agent runs, as the message byline names it. */
export type AgentHostLocation = Readonly<{
  /** The agent runs on the buzz-host of the computer this app runs on. */
  local: boolean;
  /** Short byline label: "This computer", the machine's name, or "Remote". */
  label: string;
  /** The agent's machine name, when known. */
  machineName: string | undefined;
}>;

/** Whether `pubkey` runs on this computer's buzz-host: the host lists the
 * agent itself, or the agent's machine is the one this computer adopted. */
export function agentRunsHere(
  pubkey: string,
  machine: RemoteMachine | undefined,
  local: Pick<LocalBuzzHostSnapshot, "desktop" | "status">,
  machines: readonly RemoteMachine[],
): boolean {
  const status = local.desktop ? local.status : null;
  if (!status || status.installKind === "none") return false;
  const key = pubkey.trim().toLowerCase();
  if (status.agents.some((agent) => agent.pubkey.toLowerCase() === key))
    return true;
  if (!machine) return false;
  return (
    findLocalAdoptedMachine(
      {
        machineId: status.machineId,
        url: status.url,
        loopbackUrl: status.loopbackUrl,
        publicGuestUrl: status.publicGuestUrl,
      },
      machines,
    )?.id === machine.id
  );
}

/** Byline copy for an agent whose execution is remote (any buzz-host agent). */
export function agentHostLocation(
  local: boolean,
  machineName: string | undefined,
): AgentHostLocation {
  const named =
    machineName && machineName !== "Remote machine" ? machineName : undefined;
  return Object.freeze({
    local,
    label: local ? "This computer" : (named ?? "Remote"),
    machineName: named,
  });
}

let statusRequested = false;

/** Reads this computer's buzz-host status once per app run, so the byline
 * knows local agents even when "Host on this computer" is off (a deploy.sh or
 * install.sh host) and the Machines page has not been opened. */
function useLocalHostSnapshot() {
  const controller = localBuzzHost();
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  useEffect(() => {
    if (statusRequested || !snapshot.desktop || snapshot.status) return;
    statusRequested = true;
    void controller.refresh();
  }, [controller, snapshot.desktop, snapshot.status]);
  return snapshot;
}

export function useAgentHostLocation(pubkey: string): AgentHostLocation {
  const machine = useRemoteMachineForAgent(pubkey);
  const machines = useSyncExternalStore(
    subscribeRemoteMachines,
    remoteMachinesSnapshot,
    remoteMachinesSnapshot,
  );
  const local = useLocalHostSnapshot();
  return agentHostLocation(
    agentRunsHere(pubkey, machine, local, machines),
    machine?.name,
  );
}
