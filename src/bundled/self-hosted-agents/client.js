// The plugin's calls to the machines saved in Buzz. Each goes to one machine:
// `options.machineId`'s, the one that runs `params.pubkey`, or, for a call
// about no agent, the one in use.
// The machines and their connections are Buzz's own, shared with the rest of
// the app.
import { resolveMachineWebSocketCandidates } from "../../features/agents/iroh-tunnel";
import {
  closeMachineConnections,
  connectMachine,
  machineConnection,
  machineConnectionState,
  pruneMachineConnections,
  subscribeMachineConnections,
} from "../../features/agents/machine-connection";
import {
  machinesPush,
  reachableMachines,
  watchMachines,
} from "../../features/agents/machine-events";
import {
  activeMachineIdSnapshot,
  machineForAgent,
  mergeAgentMachines,
  primaryWssUrl,
  remoteMachinesSnapshot,
  setAgentMachine,
  subscribeRemoteMachines,
} from "../../features/agents/remote-machines";

/** How long a list waits for a machine whose last list failed. */
const FAILED_WAIT_MS = 2000;

/** The saved machine with this id. */
export const machineById = (id) =>
  remoteMachinesSnapshot().find((machine) => machine.id === id);

const activeMachine = () => machineById(activeMachineIdSnapshot());

const sessionOf = (machine) =>
  (machine && machineConnectionState(machine.id)?.session) ?? null;

/** The machine that runs `pubkey`, or `machineId`'s, or every machine Buzz can reach. */
function machinesFor(pubkey, machineId) {
  if (!pubkey && !machineId) return reachableMachines();
  const machine =
    machineById(machineId) ??
    (pubkey ? machineForAgent(pubkey) : activeMachine());
  return machine ? [machine] : [];
}

export function createClient() {
  const listeners = new Set();

  // The machine in use and its connection.
  function read(epoch) {
    const machine = activeMachine();
    const connection = machine && machineConnectionState(machine.id);
    return {
      status: connection?.status ?? "idle",
      url: connection?.url || (machine ? primaryWssUrl(machine) : ""),
      routeType: connection?.routeType ?? null,
      machineId: machine?.id ?? "default",
      error: connection?.error ?? "",
      session: connection?.session ?? null,
      epoch,
    };
  }

  let state = read(0);

  const update = (epoch = state.epoch) => {
    state = read(epoch);
    for (const listener of [...listeners]) listener();
  };

  function resolveTarget(params, options, method) {
    const known =
      machineById(options?.machineId) ??
      (typeof params?.pubkey === "string"
        ? machineForAgent(params.pubkey)
        : undefined);
    // Another machine doesn't have the agent, so its answer would mean nothing.
    if (!known && params?.pubkey && method !== "provision")
      throw new Error("The computer it runs on isn’t connected here");
    const target = known ?? activeMachine();
    if (!target)
      throw new Error(
        "No machine added yet. Open Machines → Add machine and paste the machine's pairing link or address.",
      );
    return target;
  }

  const stopMachines = subscribeRemoteMachines(() => {
    pruneMachineConnections(remoteMachinesSnapshot());
    update(state.epoch + 1);
  });
  const stopConnections = subscribeMachineConnections((machineId) => {
    if (machineId === activeMachineIdSnapshot()) update();
  });

  const recordAgents = (machine, agents) =>
    mergeAgentMachines(
      machine.id,
      agents.map((a) => a.pubkey).filter((p) => typeof p === "string" && p),
    );

  // Machines whose last list failed: id -> why.
  const failedLists = new Map();

  async function callAllList(params, { onPart, onLate, ...options }) {
    const machines = remoteMachinesSnapshot();
    if (!machines.length) return { agents: [], errors: [] };
    const settled = new Array(machines.length);
    const readings = machines.map(async (machine) => {
      const hasIroh =
        machine.token &&
        machine.routes.some((r) => r.type === "iroh" && r.endpointAddr);
      if (!primaryWssUrl(machine) && !hasIroh) return [];
      const res = await machineConnection(machine).call(
        "list",
        params,
        options,
      );
      const agents = Array.isArray(res?.agents) ? res.agents : [];
      recordAgents(machine, agents);
      const session = sessionOf(machine);
      const platform = machine.platform ?? session?.platform ?? undefined;
      const desktop =
        machine.capabilities?.desktop ?? session?.capabilities?.desktop;
      const desktopSupported =
        desktop !== undefined ? desktop !== false : platform !== "darwin";
      return agents.map((a) => ({
        ...a,
        machineId: machine.id,
        machineName: machine.name,
        machinePlatform: platform,
        desktopSupported,
      }));
    });
    const wait = async (machine, reading) => {
      const known = failedLists.get(machine.id);
      reading.then(
        () => failedLists.delete(machine.id),
        (reason) => failedLists.set(machine.id, reason),
      );
      if (known === undefined) return reading;
      // It failed last time: the others wait only briefly for this one, and
      // its agents are read again when it answers after all.
      let timer;
      const late = Symbol("late");
      const first = await Promise.race([
        reading,
        new Promise((resolve) => {
          timer = setTimeout(resolve, FAILED_WAIT_MS, late);
        }),
      ]).finally(() => clearTimeout(timer));
      if (first !== late) return first;
      reading.then(
        () => onLate?.(),
        () => {},
      );
      throw known;
    };
    await Promise.all(
      readings.map(async (reading, i) => {
        try {
          const value = await wait(machines[i], reading);
          settled[i] = { status: "fulfilled", value };
        } catch (reason) {
          settled[i] = { status: "rejected", reason };
          return;
        }
        const pending = machines.filter((_, at) => !settled[at]);
        if (pending.length)
          onPart?.({
            ...mergeLists(machines, settled),
            pending: pending.map((machine) => machine.id),
          });
      }),
    );
    const { agents, errors } = mergeLists(machines, settled);
    if (!agents.length && errors.length === machines.length) {
      throw new Error(errors[0].error);
    }
    return { agents, errors };
  }

  /** One list from the machines that answered so far, and why others failed. */
  function mergeLists(machines, settled) {
    const agents = [];
    const seen = new Set();
    const errors = [];
    settled.forEach((outcome, i) => {
      if (outcome.status === "rejected") {
        errors.push({
          machineId: machines[i].id,
          machineName: machines[i].name,
          error:
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason),
        });
        return;
      }
      for (const agent of outcome.value) {
        const key = String(agent.pubkey || "").toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        agents.push(agent);
      }
    });
    return { agents, errors };
  }

  async function call(method, params = {}, options = {}) {
    if (options.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    if (method === "list" && options.allMachines) {
      return callAllList(params, options);
    }
    const target = resolveTarget(params, options, method);
    const result = await machineConnection(target).call(
      method,
      params,
      options,
    );
    if (method === "provision" && result?.pubkey) {
      setAgentMachine(result.pubkey, target.id);
    }
    // Also when its setup is finished later, maybe after Buzz was reopened.
    if (method === "activate" && typeof params.pubkey === "string") {
      setAgentMachine(params.pubkey, target.id);
    }
    if (method === "list" && Array.isArray(result?.agents)) {
      recordAgents(target, result.agents);
    }
    return result;
  }

  return {
    call,
    snapshot: () => state,
    sessionFor: (machineId) =>
      sessionOf(machineId ? machineById(machineId) : activeMachine()),
    machineFor: (pubkeyOrId) =>
      pubkeyOrId
        ? (machineForAgent(pubkeyOrId) ?? machineById(pubkeyOrId))
        : activeMachine(),
    urlForAgent(pubkey) {
      const machine = pubkey ? machineForAgent(pubkey) : activeMachine();
      return machine ? primaryWssUrl(machine) : "";
    },
    async resolveUrlsForAgent(pubkey, wsPath) {
      const machine = pubkey ? machineForAgent(pubkey) : activeMachine();
      return machine
        ? resolveMachineWebSocketCandidates(machine, { path: wsPath })
        : [];
    },
    listMachines: () => remoteMachinesSnapshot(),
    /**
     * Server push: calls `refresh` when buzz-host says one of `topics`
     * changed (for `pubkey`, when given), and polls every `fallbackMs` (at
     * least a minute, window shown) only while a machine doesn't push. Reads
     * the machine that runs `pubkey`, or `machineId`'s, or every machine.
     * Returns a stop function.
     */
    watch({ topics, pubkey, machineId, refresh, fallbackMs }) {
      const machines = () => machinesFor(pubkey, machineId);
      return watchMachines({ machines, topics, pubkey, refresh, fallbackMs });
    },
    /** Whether those machines (as for `watch`) push changes now. */
    pushes: ({ pubkey, machineId } = {}) =>
      machinesPush(machinesFor(pubkey, machineId)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Sign in to a machine that isn't saved yet, and return its `hello`. Leaves nothing behind. */
    async tryMachine(machine) {
      const connection = connectMachine(machine);
      try {
        return await connection.call("hello");
      } finally {
        connection.close();
      }
    },
    async reconnect(machineId) {
      closeMachineConnections(
        machineId ? resolveTarget({}, { machineId }).id : undefined,
      );
      update(state.epoch + 1);
      return machineConnection(resolveTarget({}, { machineId })).open();
    },
    close() {
      stopMachines();
      stopConnections();
      closeMachineConnections();
    },
  };
}
