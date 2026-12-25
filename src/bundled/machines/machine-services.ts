// What the Machines page needs from the Self-hosted Agents plugin: its
// buzz-host client (agents per machine) and its agent type's `machineSharing`
// adapter (who a machine is shared with). The page draws everything; the
// plugin owns the wire calls, the same split as an agent's `shareAccess`.
import type { CommunityReader } from "../../features/communities/service";
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  refreshRemoteMachine,
  type RemoteMachine,
  type RemoteMachineStatus,
} from "../../features/agents/remote-machines";

export type MachineShareLimits = Readonly<{
  maxAgents: number;
  maxConcurrency: number;
  /** Runtime ids; empty means the machine's defaults. */
  allowedRuntimes: readonly string[];
  allowSandboxDesktop: boolean;
}>;

export type MachineSharePerson = Readonly<{
  id: string;
  /** The person's Buzz pubkey; null for an invite link nobody has used yet. */
  pubkey: string | null;
  label: string;
  /** "pending": invited, not connected yet. "link": a copied link, unused. */
  state: "active" | "pending" | "link";
  agentCount: number;
  limits: MachineShareLimits;
}>;

export type MachineSharingState = Readonly<{
  role: "admin" | "guest";
  people: readonly MachineSharePerson[];
  runtimes: readonly Readonly<{ id: string; title: string }>[];
  /** Admin: friends can reach this machine (it has a public guest address). */
  invitable?: boolean;
  /** Guest: whoever shared the machine with you, when the machine knows. */
  sharedBy?: string | null;
}>;

export type MachineInviteResult = Readonly<{
  id?: string;
  sent: boolean;
  inviteUrl?: string;
  dmError?: string;
  /** Sends the same invite once more, after it failed to send. */
  sendAgain?(): Promise<unknown>;
}>;

export type MachineSharing = Readonly<{
  read(
    machine: RemoteMachine,
    signal?: AbortSignal,
  ): Promise<MachineSharingState>;
  invite(
    machine: RemoteMachine,
    invite: Readonly<{
      pubkey: string;
      name: string;
      limits?: Partial<MachineShareLimits>;
      invitedBy?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<MachineInviteResult>;
  createLink(
    machine: RemoteMachine,
    link?: Readonly<{
      label?: string;
      limits?: Partial<MachineShareLimits>;
      invitedBy?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<Readonly<{ id?: string; inviteUrl: string }>>;
  update(
    machine: RemoteMachine,
    id: string,
    limits: Partial<MachineShareLimits>,
    signal?: AbortSignal,
  ): Promise<void>;
  remove(
    machine: RemoteMachine,
    id: string,
    signal?: AbortSignal,
  ): Promise<void>;
}>;

/** The buzz-host client calls the page makes itself. */
export type MachineClient = Readonly<{
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: Readonly<{
      machineId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    }>,
  ): Promise<unknown>;
}>;

export type MachineServices = Readonly<{
  sharing?: MachineSharing | undefined;
  client?: MachineClient | undefined;
  /** The app's communities, for the invite in a device pairing link. */
  communities?: CommunityReader | undefined;
}>;

let services: MachineServices = Object.freeze({});
const listeners = new Set<() => void>();

/** Set (or with `undefined`, clear) one service; returns a cleanup that clears it again. */
export function provideMachineService<K extends keyof MachineServices>(
  key: K,
  value: MachineServices[K],
): () => void {
  services = Object.freeze({ ...services, [key]: value });
  for (const listener of listeners) listener();
  return () => {
    if (services[key] !== value) return;
    services = Object.freeze({ ...services, [key]: undefined });
    for (const listener of listeners) listener();
  };
}

export function machineServicesSnapshot(): MachineServices {
  return services;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMachineServices(): MachineServices {
  return useSyncExternalStore(
    subscribe,
    machineServicesSnapshot,
    machineServicesSnapshot,
  );
}

export type MachineAgent = Readonly<{
  pubkey: string;
  name: string;
  runtime?: string;
  runner?: string;
  status?: string;
  desktop?: boolean;
  desktopRunning?: boolean;
}>;

/** buzz-host `list` agents, keeping only what the page shows. */
export function machineAgentsFrom(raw: unknown): readonly MachineAgent[] {
  const agents = (raw as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) return [];
  return agents.flatMap((agent) => {
    const a = agent as Record<string, unknown>;
    if (typeof a.pubkey !== "string" || !/^[0-9a-f]{64}$/.test(a.pubkey))
      return [];
    if (a.activated === false) return [];
    return [
      {
        pubkey: a.pubkey,
        name:
          typeof a.name === "string" && a.name ? a.name : a.pubkey.slice(0, 8),
        ...(typeof a.runtime === "string" ? { runtime: a.runtime } : {}),
        ...(typeof a.runner === "string" ? { runner: a.runner } : {}),
        ...(typeof a.status === "string" ? { status: a.status } : {}),
        desktop: a.desktop === true,
        desktopRunning: a.desktopRunning === true,
      },
    ];
  });
}

export const isRunning = (agent: MachineAgent) => agent.status === "active";

/**
 * Check each listed machine once that has no status yet, or that is online
 * with no route. The app checks its machines at startup only, so one added
 * later (an accepted invite, a pairing link) would otherwise read "Checking…"
 * until someone clicks Check now. A host's relay heartbeat also marks it
 * online without a route (for example after the startup check failed), and
 * only a check finds the route its line is drawn from.
 */
export function useCheckNewMachines(
  machines: readonly RemoteMachine[],
  statuses: Readonly<Record<string, RemoteMachineStatus>>,
  refresh: (id: string) => Promise<unknown> = refreshRemoteMachine,
): void {
  const started = useRef(new Set<string>());
  useEffect(() => {
    for (const machine of machines) {
      const status = statuses[machine.id];
      const routed =
        status && !(status.state === "online" && !status.activeRoute);
      if (routed || started.current.has(machine.id)) continue;
      started.current.add(machine.id);
      void refresh(machine.id);
    }
  }, [machines, statuses, refresh]);
}
