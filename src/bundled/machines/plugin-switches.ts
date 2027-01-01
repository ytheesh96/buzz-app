// Tells the user's buzz-host machines which plugins are on here, so the agents
// they own there have the same plugin tools as the agents this app runs. Sent
// when a machine connects and when a switch is flipped, only to a buzz-host that
// says which plugins it has tools of (`capabilities.plugins`), and only for those.
// A machine that isn't known to be the user's own hears only of Docs.
//
// A report is an artifact event signed as the user and never published, so a
// machine takes it for the user alone, also one that is shared with them.
// `at` says when a switch was flipped on this computer (0: never seen), because
// of several computers the switch flipped last counts.
import {
  reachableMachines,
  watchMachines,
} from "../../features/agents/machine-events";
import {
  isOwnMachine,
  subscribeRemoteMachines,
} from "../../features/agents/remote-machines";
import type { RelayEvent } from "../../features/relay/events";
import type { RelayData } from "../../features/relay/service";
import type { MachineClient } from "./machine-services";

const KIND = 45010;
const TYPE = "buzz-host.plugins";
const STORAGE_KEY = "buzz-plugin-switches.v1";
const RETRY_MS = 60_000;
/** What a machine that isn't known to be the user's own may hear of. */
const SHARED_PLUGINS: readonly unknown[] = ["buzz.docs"];

type Switch = Readonly<{ on: boolean; at: number }>;

/** What was last seen of the switches here, kept to notice a flip after a restart. */
function savedSwitches(): Map<string, Switch> {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "{}",
    );
    return new Map(
      Object.entries(saved as Record<string, Switch>).filter(
        ([, entry]) =>
          typeof entry?.on === "boolean" && Number.isSafeInteger(entry.at),
      ),
    );
  } catch {
    return new Map();
  }
}

export function startPluginSwitches({
  relay,
  client,
  switches,
  subscribe,
}: Readonly<{
  relay: RelayData;
  client: MachineClient;
  /** Each plugin's switch; undefined while that isn't known. */
  switches: () => ReadonlyMap<string, boolean> | undefined;
  subscribe: (listener: () => void) => () => void;
}>): () => void {
  const stopped = new AbortController();
  const { signal } = stopped;
  /** What this window last saw. Another window can be ahead of it. */
  let seen: ReadonlyMap<string, boolean> | undefined;
  let viewer: string | undefined;
  /** Machines being told now, and whether to tell them once more after that. */
  const telling = new Map<string, { again: boolean }>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Machines told only of `SHARED_PLUGINS`. */
  const limited = new Set<string>();
  /** The ones signed, by what they say, until something changes. */
  const signed = new Map<string, Promise<RelayEvent>>();

  /** Notes what was flipped. -> whether anything was */
  function look(): boolean {
    const now = switches();
    if (!now) return false;
    const saved = savedSwitches();
    let changed = false;
    for (const [id, on] of now) {
      if (seen?.get(id) === on) continue;
      const before = saved.get(id);
      if (before?.on === on) continue;
      saved.set(id, { on, at: before ? Date.now() : 0 });
      changed = true;
    }
    seen = now;
    if (changed) {
      signed.clear();
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(Object.fromEntries(saved)),
        );
      } catch {
        return false; // storage is full: machines keep what they know
      }
    }
    return changed;
  }

  async function tell(machineId: string) {
    const hello = (await client.call("hello", {}, { machineId, signal })) as {
      capabilities?: { plugins?: unknown };
    } | null;
    const asked = hello?.capabilities?.plugins;
    const own = reachableMachines().some(
      (machine) => machine.id === machineId && isOwnMachine(machine),
    );
    if (own) limited.delete(machineId);
    else limited.add(machineId);
    const { status, cached, viewer: owner, session } = relay.snapshot();
    const writer = session.configArtifactWriter;
    if (!Array.isArray(asked) || status !== "ready" || cached || !writer)
      return;
    const wanted = own
      ? asked
      : asked.filter((id) => SHARED_PLUGINS.includes(id));
    const saved = savedSwitches();
    const plugins = Object.fromEntries(
      // Saved ones that aren't among the switches now are nobody's business.
      [...saved].filter(([id]) => seen?.has(id) && wanted.includes(id)),
    );
    if (!Object.keys(plugins).length) return;
    const content = JSON.stringify({ plugins });
    const key = `${owner}:${content}`;
    const signing =
      signed.get(key) ??
      writer.sign(
        {
          kind: KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["type", TYPE]],
          content,
        },
        signal,
      );
    signed.set(key, signing);
    let event: RelayEvent;
    try {
      event = await signing;
    } catch (error) {
      signed.delete(key);
      throw error;
    }
    await client.call("plugins.report", { event }, { machineId, signal });
  }

  /** Each machine on its own: one that is off or hangs doesn't hold up the others. */
  async function keepTold(id: string) {
    clearTimeout(retries.get(id));
    retries.delete(id);
    const busy = telling.get(id);
    if (busy) {
      busy.again = true;
      return;
    }
    const turn = { again: true };
    telling.set(id, turn);
    let failed = false;
    while (turn.again && !signal.aborted) {
      turn.again = false;
      failed = await tell(id).then(
        () => false,
        () => true,
      );
    }
    telling.delete(id);
    if (
      failed &&
      !signal.aborted &&
      reachableMachines().some((machine) => machine.id === id)
    )
      retries.set(
        id,
        setTimeout(() => void keepTold(id), RETRY_MS),
      );
  }

  function report() {
    if (signal.aborted) return;
    look();
    // Not before the switches are known: what was saved may be old by now.
    if (!seen) return;
    for (const { id } of reachableMachines()) void keepTold(id);
  }

  const stopSwitches = subscribe(() => {
    const first = !seen;
    if (look() || (first && seen)) report();
  });
  const signedIn = () => {
    const { status, cached, viewer: now, session } = relay.snapshot();
    const next =
      status === "ready" && !cached && session.configArtifactWriter
        ? now
        : undefined;
    if (next === viewer) return;
    viewer = next;
    if (next) report();
  };
  const stopRelay = relay.subscribe(signedIn);
  // Also once for each machine that connects.
  const stopMachines = watchMachines({
    topics: [],
    refresh: report,
    fallbackMs: Number.POSITIVE_INFINITY,
  });
  // One that turns out to be the user's own hears the rest.
  const stopOwn = subscribeRemoteMachines(() => {
    for (const machine of reachableMachines())
      if (limited.has(machine.id) && isOwnMachine(machine))
        void keepTold(machine.id);
  });
  look();
  signedIn();
  return () => {
    stopped.abort();
    for (const retry of retries.values()) clearTimeout(retry);
    stopSwitches();
    stopRelay();
    stopMachines();
    stopOwn();
  };
}
