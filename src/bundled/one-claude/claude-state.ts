// The one Claude on each computer, as these screens show it: this computer's
// (its background program, the original Claude plugin and buzz-host's own
// answer together) and each other machine's. Read while something shows it,
// and again when a machine says its Claude changed.
import { useSyncExternalStore } from "react";
import {
  type LocalBuzzHostController,
  localBuzzHost,
  reachesThisComputer,
} from "../../features/agents/local-buzz-host";
import {
  machineConnection,
  MachineRpcError,
} from "../../features/agents/machine-connection";
import { watchMachines } from "../../features/agents/machine-events";
import {
  refreshRemoteMachine,
  type RemoteMachine,
  remoteMachinesSnapshot,
  subscribeRemoteMachines,
} from "../../features/agents/remote-machines";
import { type ClaudeStatus, parseClaudeStatus } from "./claude-status";
import { type ClaudePluginSwitch, claudePlugin } from "./plugin-switch";

export type MachineClaude = Readonly<{
  /** `old`: its buzz-host can't set Claude up. `offline`: no answer. */
  state: "checking" | "ready" | "old" | "offline";
  status?: ClaudeStatus;
}>;

export type ClaudeHere = Readonly<{
  /**
   * `app`: Claude agents answer only while Buzz is open. `unavailable`: Buzz
   * can't run a background program here, so the plugin is all there is.
   */
  state: "checking" | "unavailable" | "off" | "app" | "on" | "old" | "offline";
  machine?: RemoteMachine;
  status?: ClaudeStatus;
  /** Why there is no background program here, for `unavailable`. */
  reason?: string;
}>;

export type ClaudeSnapshot = Readonly<{
  here: ClaudeHere;
  /** The person's other machines; ones shared with them aren't theirs to set up. */
  others: readonly Readonly<{
    machine: RemoteMachine;
    claude: MachineClaude;
  }>[];
}>;

export type ClaudeCalls = Readonly<{
  call(
    machine: RemoteMachine,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
  /** Reads who the machine is again, and answers it as saved after that. */
  check(machine: RemoteMachine): Promise<RemoteMachine | undefined>;
}>;

export type ClaudeStateDeps = Readonly<{
  host?: LocalBuzzHostController;
  plugin?: ClaudePluginSwitch;
  calls?: ClaudeCalls;
  watch?: typeof watchMachines;
}>;

const CHECKING: MachineClaude = Object.freeze({ state: "checking" });
const CALL_TIMEOUT_MS = 30_000;
/** How often, and how many times, this computer's addresses are read again. */
const PROOF_MS = 1000;
const MOST_PROOFS = 5;

export const saved = (id: string | undefined | null) =>
  id
    ? remoteMachinesSnapshot().find((machine) => machine.id === id)
    : undefined;

const machineCalls: ClaudeCalls = {
  call: (machine, method, params = {}, timeoutMs = CALL_TIMEOUT_MS) =>
    machineConnection(machine).call(method, params, { timeoutMs }),
  check: async (machine) =>
    (await refreshRemoteMachine(machine.id)) ? saved(machine.id) : undefined,
};

const setsUpClaude = (machine: RemoteMachine) =>
  (machine.capabilities?.claude ?? 0) >= 1;

/** buzz-host's answer to a method it doesn't have. */
const unknownMethod = (error: unknown) =>
  error instanceof MachineRpcError && /unknown method/i.test(error.message);

export function createClaudeState({
  host = localBuzzHost(),
  plugin = claudePlugin,
  calls = machineCalls,
  watch = watchMachines,
}: ClaudeStateDeps = {}) {
  const listeners = new Set<() => void>();
  const known = new Map<string, MachineClaude>();
  /** What a machine was read at: read again only when this changes. */
  const readAt = new Map<string, string>();
  const reads = new Map<string, number>();
  let stop: (() => void) | undefined;

  // Asked again each time: a key and new agents go to whatever this names.
  const hereMachine = () => {
    const { status, adoptedMachineId } = host.snapshot();
    const machine = status?.running ? saved(adoptedMachineId) : undefined;
    return machine && status && reachesThisComputer(machine, status)
      ? machine
      : undefined;
  };

  let proving: Promise<void> | undefined;
  let provenAt: string | undefined;
  /** Its Iroh key can be known only a moment after it started: the machine is
   * then saved with an address this computer hasn't read as its own yet. */
  const unproven = () => {
    const { status, adoptedMachineId } = host.snapshot();
    return status?.running && !hereMachine()
      ? saved(adoptedMachineId)
      : undefined;
  };
  const prove = () => {
    proving ??= (async () => {
      for (let tries = 0; unproven() && tries < MOST_PROOFS; tries++) {
        if (tries) await new Promise((done) => setTimeout(done, PROOF_MS));
        await host.refresh();
      }
    })().finally(() => {
      proving = undefined;
      sync();
    });
    return proving;
  };

  const here = (): ClaudeHere => {
    const local = host.snapshot();
    const { status } = local;
    if (!local.desktop) return { state: "unavailable" };
    if (!status && local.phase !== "error") return { state: "checking" };
    if (status && !status.supported)
      return {
        state: "unavailable",
        ...(status.unsupportedReason
          ? { reason: status.unsupportedReason }
          : {}),
      };
    // On without the background program, or with one that never had Claude
    // turned on: the agents Buzz runs itself still answer while it is open.
    const without = plugin.enabled() ? "app" : "off";
    const machine = hereMachine();
    if (!machine) return { state: proving ? "checking" : without };
    const claude = known.get(machine.id) ?? CHECKING;
    if (claude.state !== "ready" || !claude.status)
      return {
        state: claude.state === "ready" ? "checking" : claude.state,
        machine,
      };
    return {
      state: claude.status.on ? "on" : without,
      machine,
      status: claude.status,
    };
  };

  const compute = (): ClaudeSnapshot => {
    const mine = here();
    return Object.freeze({
      here: Object.freeze(mine),
      others: Object.freeze(
        remoteMachinesSnapshot()
          .filter(
            (machine) =>
              machine.role !== "guest" &&
              !machine.unverified &&
              machine.token &&
              machine.id !== host.snapshot().adoptedMachineId,
          )
          .map((machine) => ({
            machine,
            claude: known.get(machine.id) ?? CHECKING,
          })),
      ),
    });
  };

  let snapshot = compute();
  const publish = () => {
    snapshot = compute();
    for (const listener of [...listeners]) listener();
  };

  const print = ({ url, token, capabilities, routes }: RemoteMachine) =>
    JSON.stringify([url, token, capabilities?.claude ?? 0, routes]);

  /** Reads one machine's Claude now. */
  async function read(id: string): Promise<MachineClaude> {
    const mine = (reads.get(id) ?? 0) + 1;
    reads.set(id, mine);
    const settle = (next: MachineClaude) => {
      if (reads.get(id) !== mine) return known.get(id) ?? next;
      known.set(id, next);
      const machine = saved(id);
      if (machine) readAt.set(id, print(machine));
      publish();
      return next;
    };
    let machine = saved(id);
    if (!machine) return settle({ state: "offline" });
    if (!setsUpClaude(machine)) {
      machine = await calls.check(machine).catch(() => undefined);
      if (!machine) return settle({ state: "offline" });
      if (!setsUpClaude(machine)) return settle({ state: "old" });
    }
    try {
      const status = parseClaudeStatus(
        await calls.call(machine, "claude.status"),
      );
      return settle(status ? { state: "ready", status } : { state: "old" });
    } catch (error) {
      return settle({ state: unknownMethod(error) ? "old" : "offline" });
    }
  }

  const shown = () => {
    const mine = hereMachine();
    return [
      ...(mine ? [mine] : []),
      ...compute().others.map(({ machine }) => machine),
    ];
  };

  /** Reads machines that are new here, or that changed since they were read. */
  const sync = () => {
    const late = unproven();
    if (late && provenAt !== print(late)) {
      provenAt = print(late);
      void prove();
    }
    for (const machine of shown()) {
      const now = print(machine);
      if (readAt.get(machine.id) === now) continue;
      readAt.set(machine.id, now);
      void read(machine.id);
    }
    publish();
  };

  const start = () => {
    void host.refresh();
    const stops = [
      host.subscribe(sync),
      plugin.subscribe(publish),
      subscribeRemoteMachines(sync),
      watch({
        // Ones that are too old as well: they come back updated, with nobody
        // here having asked for it.
        machines: shown,
        topics: ["claude"],
        refresh: () => {
          for (const machine of shown()) void read(machine.id);
        },
      }),
    ];
    // Signing in or out in a terminal is announced by nobody, so a machine that
    // answered is read again when the person comes back from there.
    const back = () => {
      for (const { id } of shown())
        if (known.get(id)?.state === "ready") void read(id);
    };
    globalThis.window?.addEventListener("focus", back);
    stops.push(() => globalThis.window?.removeEventListener("focus", back));
    readAt.clear();
    sync();
    stop = () => {
      for (const end of stops) end();
    };
  };

  return {
    host,
    plugin,
    calls,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        stop?.();
        stop = undefined;
      };
    },
    read,
    hereMachine,
    /** The same, for a call: reads this computer's addresses again first when
     * they don't tell. */
    async reachHere() {
      if (unproven()) await prove();
      return hereMachine();
    },
    /** Reads it all again. */
    async refresh() {
      await host.refresh();
      await Promise.all(shown().map((machine) => read(machine.id)));
    },
  };
}

export type ClaudeState = ReturnType<typeof createClaudeState>;

let shared: ClaudeState | undefined;
/** This app's one view of Claude, shared by every screen that shows it. */
export function claudeState(): ClaudeState {
  shared ??= createClaudeState();
  return shared;
}

export function useClaude(state: ClaudeState = claudeState()): ClaudeSnapshot {
  return useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot);
}
