// Server push from buzz-host instead of polling it. A reader of a machine's
// data (its agent list, an agent's Attention, timers, recovery or tasks) says
// which topics it shows and how to read them; it reads again when buzz-host
// says one of them changed, and once more after each (re)subscription. Only
// while a machine doesn't push (an older buzz-host, or offline) does it poll,
// slowly and never while the window is hidden.

import {
  type MachineEvent,
  machineConnection,
  machinePushState,
} from "./machine-connection";
import {
  primaryWssUrl,
  type RemoteMachine,
  remoteMachinesSnapshot,
  subscribeAgentHostMap,
  subscribeRemoteMachines,
} from "./remote-machines";

/** How often a reader polls a machine that doesn't push. */
export const PUSH_FALLBACK_MS = 60_000;
/** Changes that arrive together are read once. */
const SETTLE_MS = 150;

export type MachineWatch = Readonly<{
  /** The machines to hear from, read again when the saved machines change.
   * Default: every saved machine with a route. */
  machines?: (() => readonly RemoteMachine[]) | undefined;
  /** Topics to read again on (`agents`, `attention`, `timers`, `recovery`,
   * `orchestrator`). */
  topics: readonly string[];
  /** Only changes for this agent (changes that name no agent still count). */
  pubkey?: string | undefined;
  /** Reads what the watcher shows. Called on a change, on a resync, and on
   * each fallback poll. */
  refresh: () => void;
  /** The fallback poll for machines that don't push (at least
   * PUSH_FALLBACK_MS; Infinity for none, when the caller polls itself). */
  fallbackMs?: number | undefined;
}>;

/** The saved machines Buzz can reach at all (a route to dial). */
export function reachableMachines(): readonly RemoteMachine[] {
  return remoteMachinesSnapshot().filter(
    (machine) =>
      Boolean(primaryWssUrl(machine)) ||
      Boolean(
        machine.token &&
          machine.routes.some((r) => r.type === "iroh" && r.endpointAddr),
      ),
  );
}

const pageHidden = () =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

/** Whether every machine in `machines` pushes changes right now (none: no). */
export function machinesPush(machines: readonly RemoteMachine[]): boolean {
  return (
    machines.length > 0 &&
    machines.every((machine) => machinePushState(machine.id) === "live")
  );
}

/**
 * Reads again on pushed changes, and polls only machines that don't push.
 * A change that arrives while the window is hidden is read when it is shown.
 * Returns a stop function.
 */
export function watchMachines({
  machines = reachableMachines,
  topics,
  pubkey,
  refresh,
  fallbackMs = PUSH_FALLBACK_MS,
}: MachineWatch): () => void {
  const want = new Set(topics);
  const agent = pubkey?.toLowerCase();
  const every = Math.max(fallbackMs, PUSH_FALLBACK_MS);
  /** machine id → its connection's unsubscribe, keyed by the connection. */
  const subscribed = new Map<
    string,
    { connection: unknown; stop: () => void }
  >();
  let stopped = false;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let lastRead = Date.now();

  const read = () => {
    if (stopped) return;
    clearTimeout(settle);
    settle = undefined;
    if (pageHidden()) {
      dirty = true;
      return;
    }
    dirty = false;
    lastRead = Date.now();
    refresh();
    schedulePoll();
  };

  const soon = () => {
    if (stopped || settle !== undefined) return;
    settle = setTimeout(read, SETTLE_MS);
  };

  const onEvent = (event: MachineEvent) => {
    if (event.type === "resync") return soon();
    if (!want.has(event.topic)) return;
    if (agent && event.pubkey && event.pubkey !== agent) return;
    soon();
  };

  // The fallback: while any machine doesn't push, poll; a machine that
  // starts pushing announces itself with a resync, which reads at once.
  function schedulePoll(wait = Math.max(0, lastRead + every - Date.now())) {
    clearTimeout(poll);
    poll = undefined;
    if (stopped || pageHidden() || !Number.isFinite(every)) return;
    poll = setTimeout(() => {
      poll = undefined;
      if (stopped) return;
      // Pushing: nothing to read; look again in a while (no network).
      if (machinesPush(machines())) return schedulePoll(every);
      read();
    }, wait);
  }

  // Follows the saved machines, their connections and which machine runs
  // which agent; a reader that moves to another machine reads once there.
  let synced = false;
  const sync = () => {
    const now = machines();
    let added = false;
    for (const [id, entry] of [...subscribed]) {
      const machine = now.find((m) => m.id === id);
      if (machine && machineConnection(machine) === entry.connection) continue;
      entry.stop();
      subscribed.delete(id);
    }
    for (const machine of now) {
      if (subscribed.has(machine.id)) continue;
      const connection = machineConnection(machine);
      subscribed.set(machine.id, {
        connection,
        stop: connection.subscribeEvents(onEvent),
      });
      added = true;
    }
    if (added && synced) soon();
    synced = true;
  };

  const visibility = () => {
    if (pageHidden()) {
      clearTimeout(poll);
      poll = undefined;
      return;
    }
    // Changes pushed while hidden, or a poll that came due: read now.
    const due = Number.isFinite(every) && Date.now() - lastRead >= every;
    if (dirty || (due && !machinesPush(machines()))) return read();
    schedulePoll();
  };

  sync();
  const stopMachines = subscribeRemoteMachines(sync);
  const stopAgentHosts = subscribeAgentHostMap(sync);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", visibility);
  schedulePoll();

  return () => {
    stopped = true;
    clearTimeout(settle);
    clearTimeout(poll);
    stopMachines();
    stopAgentHosts();
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", visibility);
    for (const entry of subscribed.values()) entry.stop();
    subscribed.clear();
  };
}
