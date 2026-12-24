// Turning Claude on, on this computer or another machine: the background
// program, Claude itself, then a sign-in. It runs outside its window, so
// closing the window leaves it going and opening it again shows where it is.
// The sign-in address and the API key pass through; neither is ever in a
// snapshot, an error or a log.
import { invoke } from "@tauri-apps/api/core";
import type { LocalBuzzHostSnapshot } from "../../features/agents/local-buzz-host";
import { agentLists } from "./agent-lists";
import {
  type ClaudeState,
  claudeState,
  type MachineClaude,
  saved,
} from "./claude-state";
import {
  type ClaudeInstall,
  type ClaudeStatus,
  parseAttempt,
  parseInstall,
  signInAddress,
} from "./claude-status";
import { APP_CLAUDE_TYPE } from "./plugin-switch";

export type TurnOnStep =
  | "ask"
  | "working"
  | "program-failed"
  | "download-failed"
  /** Its buzz-host is too old to set Claude up. */
  | "old"
  | "sign-in"
  | "opening"
  | "waiting"
  /** Signed in; Claude is being switched to it. */
  | "finishing"
  | "sign-in-failed"
  | "key"
  | "done";

export type TurnOnSnapshot = Readonly<{
  step: TurnOnStep;
  /** The background program: this computer's only. */
  program: Readonly<{ ready: boolean; percent?: number; phase?: string }>;
  install?: ClaudeInstall;
  /** Agents that were off and start with Claude, by name. */
  starts?: readonly string[];
  /** Whether those can include one that was stopped by hand: the background
   * program doesn't always know. Missing when nothing says. */
  startsStopped?: boolean;
  /** What went wrong, in plain words, for the failed steps. */
  error?: string;
  /** Claude's sign-in at the last reading. */
  status?: ClaudeStatus;
  /** It was signed in before anything was asked here. */
  alreadySignedIn?: boolean;
  /** The subscription was signed in or chosen just now. */
  viaSubscription?: boolean;
  /** Claude is there, and its agents are being started. */
  starting?: boolean;
  /** A short call is on its way. */
  busy: boolean;
}>;

/** `turn-on` ends with Claude on; `sign-in` only changes how it signs in. */
export type TurnOnGoal = "turn-on" | "sign-in";

export type TurnOnDeps = Readonly<{
  state?: ClaudeState;
  agents?: typeof agentLists;
  openUrl?: (url: string) => Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
}>;

/** Steps that go on by themselves, with or without the window. */
export const RUNNING_STEPS: ReadonlySet<TurnOnStep> = new Set([
  "working",
  "opening",
  "waiting",
  "finishing",
] as const);

const POLL_MS = 1000;
/** Failed readings in a row before a run gives up on the machine. */
const MOST_MISSES = 10;
/** Starting a sign-in waits for Claude's address. */
const SIGN_IN_TIMEOUT_MS = 60_000;
/** These wait for agents to start, or to take up another sign-in. */
export const SWITCH_TIMEOUT_MS = 60_000;

/** Starts the ones of `pubkeys` that don't run, then reads how it went. One
 * that didn't start is still named by that reading (`NotStarted.tsx`). */
export async function startAgents(
  state: ClaudeState,
  machineId: string,
  pubkeys: Iterable<string>,
): Promise<MachineClaude> {
  const now = await state.read(machineId);
  const wanted = new Set(pubkeys);
  const down = now.status?.agents.filter(
    (agent) => !agent.running && wanted.has(agent.pubkey),
  );
  const machine = saved(machineId);
  if (!machine || !down?.length) return now;
  await Promise.all(
    down.map(({ pubkey }) =>
      state.calls
        .call(machine, "restart", { pubkey }, SWITCH_TIMEOUT_MS)
        .catch(() => undefined),
    ),
  );
  return state.read(machineId);
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The background program forgets an install or sign-in when it restarts. */
const FORGOTTEN = "The background program restarted meanwhile. Try again.";

/** Why a sign-in failed, in Buzz's words. Claude's own can quote an address or
 * be cut short, so what isn't known here gets the window's plain sentence. */
const SIGN_IN_FAILURES: readonly [RegExp, string][] = [
  [/restarted meanwhile/i, FORGOTTEN],
  [
    /isn't installed/i,
    "Claude isn't installed here any more. Turn it on again.",
  ],
  [
    /didn't give an address|can't start claude's sign-in/i,
    "Claude's sign-in didn't start. Try again.",
  ],
  [/isn't signed in/i, "Claude finished, but isn't signed in yet. Try again."],
  [
    /not accepted|wasn't accepted|invalid.*(code|grant|request)|\bcode\b.*(invalid|expired)|status code 40[013]/i,
    "Claude didn't accept that sign-in. Start again in a new page.",
  ],
  [
    /fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|timed? ?out/i,
    "Claude couldn't be reached. Check your internet connection, then try again.",
  ],
  [
    /isn't connected|nothing answered|connection.*closed/i,
    "The background program doesn't answer. Try again.",
  ],
];
const signInFailure = (text = ""): { error: string } => ({
  error:
    SIGN_IN_FAILURES.find(([known]) => known.test(text))?.[1] ??
    "Claude couldn't sign in. Try again.",
});

/** The background program's download, as a whole percent. */
const programPercent = ({ download }: LocalBuzzHostSnapshot) =>
  download?.totalBytes
    ? Math.min(
        100,
        Math.round((download.downloadedBytes / download.totalBytes) * 100),
      )
    : undefined;

class Stopped extends Error {}

/** `machineId`: another machine, or undefined for this computer. */
export function createTurnOn(
  machineId: string | undefined,
  {
    state = claudeState(),
    agents = agentLists,
    openUrl = (url) => invoke("plugin:opener|open_url", { url }),
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: TurnOnDeps = {},
) {
  const { host, plugin, calls } = state;
  const listeners = new Set<() => void>();
  let snapshot: TurnOnSnapshot = {
    step: "ask",
    program: { ready: false },
    busy: false,
  };
  let goal: TurnOnGoal = "turn-on";
  /** The run in progress; a newer one, or Cancel, ends the older. */
  let run = 0;
  /** This run started the background program, so Cancel stops it again. */
  let startedProgram = false;
  /** Cancel or Close putting things back; the next run waits for it. */
  let undoing: Promise<void> = Promise.resolve();
  /** This run is turning Claude on where it was off, so Cancel turns it off
   * again, and the plugin too unless that was on before. */
  let turningOn: { plugin: boolean | undefined } | undefined;
  /** Agents that stopped with the background program. Starting that starts
   * none of them, and Claude itself may never have been off. */
  const stopped = new Map<string, string>();
  /** One of those may have been stopped by hand before. */
  let unsure = false;

  const set = (change: Partial<TurnOnSnapshot>) => {
    snapshot = Object.freeze({ ...snapshot, ...change });
    for (const listener of [...listeners]) listener();
  };
  const go = (
    step: TurnOnStep,
    change: Partial<TurnOnSnapshot> & { error?: string } = {},
  ) => {
    const { error: _error, starting: _starting, ...rest } = snapshot;
    snapshot = Object.freeze({ ...rest, step, busy: false, ...change });
    for (const listener of [...listeners]) listener();
  };

  /** Who starts along with Claude: its agents on that machine, and here the
   * ones Buzz runs itself or a stopped background program has. */
  const starts = (): readonly string[] => {
    const { here, others } = state.snapshot();
    const claude = machineId
      ? others.find((other) => other.machine.id === machineId)?.claude
      : here;
    const status = claude?.status;
    const found = new Map<string, string>();
    if (status && !status.on)
      for (const agent of status.agents)
        if (!agent.running && !agent.leftStopped)
          found.set(agent.pubkey, agent.name);
    if (!machineId) {
      const local = host.snapshot().status;
      if (local && !local.running)
        for (const agent of local.agents)
          if (agent.runtime === "claude" && !agent.leftStopped) {
            stopped.set(agent.pubkey, agent.name);
            unsure ||= agent.leftStopped === undefined;
          }
      for (const [pubkey, name] of stopped)
        if (!status?.agents.some((a) => a.pubkey === pubkey && a.running))
          found.set(pubkey, name);
      if (plugin.enabled() === false)
        for (const agent of agents()?.agents ?? [])
          if (agent.type === APP_CLAUDE_TYPE && agent.place === "here")
            found.set(agent.pubkey, agent.name);
    }
    return [...found.values()];
  };

  const reach = async () => (machineId ? saved(machineId) : state.reachHere());
  const call = async (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => {
    const to = await reach();
    if (!to) throw new Error("This machine isn't connected");
    return calls.call(to, method, params, timeoutMs);
  };

  /** Starts a run; `alive` throws once another run or Cancel took over. */
  const begin = () => {
    const mine = ++run;
    return () => {
      if (mine !== run) throw new Stopped();
    };
  };
  const attempt = async (
    work: (alive: () => void) => Promise<void>,
    failed: (error: unknown) => void,
  ) => {
    const alive = begin();
    const mine = run;
    try {
      await work(alive);
    } catch (error) {
      if (error instanceof Stopped || mine !== run) return;
      failed(error);
    }
  };

  /** Reads `claude.progress` until `ready` says so, forgiving a few misses. */
  const follow = async (
    alive: () => void,
    ready: (progress: Record<string, unknown>) => boolean,
  ) => {
    for (let misses = 0; ; ) {
      await wait(POLL_MS);
      alive();
      let progress: Record<string, unknown>;
      try {
        progress = (await call("claude.progress")) as Record<string, unknown>;
        misses = 0;
      } catch (error) {
        alive();
        if (++misses >= MOST_MISSES) throw error;
        continue;
      }
      alive();
      if (ready(progress)) return;
    }
  };

  const read = async (alive: () => void) => {
    const id = (await reach())?.id;
    const claude = id ? await state.read(id) : undefined;
    alive();
    return claude;
  };

  /** The background program, on this computer. False when it can't run. */
  const program = async (alive: () => void): Promise<boolean> => {
    if (await reach()) {
      alive();
      set({ program: { ready: true } });
      return true;
    }
    alive();
    const show = () => {
      const now = host.snapshot();
      const percent = programPercent(now);
      set({
        program: {
          ready: false,
          phase: now.phase,
          ...(percent !== undefined ? { percent } : {}),
        },
      });
    };
    const stop = host.subscribe(show);
    show();
    try {
      if (!host.snapshot().status) await host.refresh();
      alive();
      const { enabled, status } = host.snapshot();
      // One that ran already, or may have, keeps running, and its agents too.
      startedProgram ||= !enabled && status?.running === false;
      await host.setEnabled(true);
    } finally {
      stop();
    }
    alive();
    const reached = await reach();
    alive();
    if (reached) {
      set({ program: { ready: true } });
      return true;
    }
    const { error, status } = host.snapshot();
    go("program-failed", {
      program: { ready: false },
      error:
        error ??
        (status?.installKind === "external"
          ? "It was set up outside Buzz. Start it there, then try again."
          : "Check your internet connection, then try again."),
    });
    return false;
  };

  const signedIn = (
    status: ClaudeStatus | undefined,
    how: "already" | "subscription" | "other" = "other",
  ) =>
    go("done", {
      ...(status ? { status } : {}),
      alreadySignedIn: how === "already",
      viaSubscription: how === "subscription",
    });

  const turnOn = () =>
    attempt(
      async (alive) => {
        go("working", { program: { ready: Boolean(machineId) } });
        await undoing.catch(() => undefined);
        alive();
        if (!machineId && !(await program(alive))) return;
        const claude = await read(alive);
        if (claude?.state === "old") return go("old");
        if (!claude?.status) throw new Error("This machine doesn't answer.");
        if (claude.status.installed) set({ install: { state: "done" } });
        else {
          // Buzz was reloaded, or another device started it: follow that one.
          let install = ["downloading", "installing"].includes(
            claude.status.install.state,
          )
            ? claude.status.install
            : parseInstall(await call("claude.install.start"));
          alive();
          set({ install });
          while (!["done", "failed", "cancelled"].includes(install.state))
            await follow(alive, (progress) => {
              const next = parseInstall(progress.install);
              if (next.state === "idle") throw new Error(FORGOTTEN);
              // Where a failed download stopped is worth keeping.
              install =
                next.percent === undefined && install.percent !== undefined
                  ? { ...next, percent: install.percent }
                  : next;
              set({ install });
              return !["downloading", "installing"].includes(install.state);
            });
          if (install.state !== "done")
            return go("download-failed", {
              ...(install.error && !/fetch failed/i.test(install.error)
                ? { error: install.error }
                : {}),
            });
        }
        if (!claude.status.on) turningOn = { plugin: plugin.enabled() };
        set({ starting: true });
        // Agents that don't start are named by the status read below.
        await call("claude.set", { enabled: true }, SWITCH_TIMEOUT_MS);
        alive();
        if (!machineId && !(await plugin.set(true)))
          throw new Error("Couldn't turn on Claude in Buzz. Try again.");
        alive();
        const id = (await reach())?.id;
        const { status } = id
          ? await startAgents(state, id, stopped.keys())
          : {};
        alive();
        stopped.clear();
        unsure = false;
        startedProgram = false;
        turningOn = undefined;
        if (status?.signedIn) signedIn(status, "already");
        else go("sign-in", status ? { status } : {});
      },
      (error) => go("program-failed", { error: messageOf(error) }),
    );

  const openPage = async (progress: unknown) => {
    const url = signInAddress(progress);
    if (!url) return false;
    await openUrl(url);
    return true;
  };

  const startSignIn = async () => {
    try {
      return await call("claude.signin.start", {}, SIGN_IN_TIMEOUT_MS);
    } catch (error) {
      // Left from a window that was closed, or started on another device.
      if (!/already waiting/i.test(messageOf(error))) throw error;
      await call("claude.signin.cancel");
      return call("claude.signin.start", {}, SIGN_IN_TIMEOUT_MS);
    }
  };

  /** A key saved in Buzz wins over a subscription, so choosing the
   * subscription drops it. */
  const dropKey = async (alive: () => void) => {
    go("finishing");
    if (snapshot.status?.keySaved)
      await call("claude.key.remove", {}, SWITCH_TIMEOUT_MS);
    alive();
    signedIn((await read(alive))?.status, "subscription");
  };

  const failedSignIn = (error: unknown) =>
    go("sign-in-failed", signInFailure(messageOf(error)));

  const undo = async () => {
    const { step, install } = snapshot;
    run++;
    if (step === "waiting" || step === "opening") {
      go("sign-in");
      await call("claude.signin.cancel").catch(() => undefined);
      return;
    }
    go("ask");
    // Noted before anything is waited for: opening it again resets these.
    const before = turningOn;
    turningOn = undefined;
    const stopProgram = startedProgram;
    startedProgram = false;
    if (install && ["downloading", "installing"].includes(install.state))
      await call("claude.install.cancel").catch(() => undefined);
    // It is on its way there, so taking it back follows it.
    if (before) {
      await call("claude.set", { enabled: false }, SWITCH_TIMEOUT_MS).catch(
        () => undefined,
      );
      if (!machineId && !before.plugin) await plugin.set(false);
    }
    if (stopProgram) await host.setEnabled(false);
  };
  /** Stops what is under way and puts back what this run started. */
  const cancel = () => {
    // A second Cancel leaves the first one's work to be waited for.
    const earlier = undoing.catch(() => undefined);
    undoing = Promise.all([undo(), earlier]).then(() => undefined);
    return undoing;
  };

  return {
    machineId,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    goal: () => goal,
    /** From a button: asks first when something would be installed or
     * started, and picks up a run that is still going. `named`: the agents
     * that start are named beside the button already. */
    open(next: TurnOnGoal = "turn-on", named = false) {
      if (RUNNING_STEPS.has(snapshot.step)) return;
      goal = next;
      // An update in between starts none of them either.
      const updated = snapshot.step === "old";
      const agreed = updated ? (snapshot.starts ?? []) : [];
      if (!updated) {
        stopped.clear();
        unsure = false;
      }
      startedProgram = false;
      turningOn = undefined;
      const now = state.snapshot();
      const claude = machineId
        ? now.others.find((other) => other.machine.id === machineId)?.claude
        : now.here;
      const status = claude?.status;
      const known = status ? { status } : {};
      if (claude?.state === "old") return go("old");
      if (next === "sign-in" && status?.installed) return go("sign-in", known);
      const also = starts();
      if (
        status?.installed &&
        (named || also.every((name) => agreed.includes(name)))
      )
        return void turnOn();
      go("ask", {
        ...known,
        starts: also,
        ...(status || stopped.size ? { startsStopped: unsure } : {}),
      });
    },
    turnOn,
    /** Closing the window: goes on by itself, unless it had already failed.
     * Then nothing it started for this stays behind. */
    async close() {
      if (["program-failed", "download-failed"].includes(snapshot.step))
        await cancel();
    },
    cancel,
    subscription: () =>
      attempt(async (alive) => {
        const { status } = snapshot;
        if (status?.keySaved && status.subscription) return dropKey(alive);
        go("opening");
        const started = await startSignIn();
        alive();
        let opened = await openPage(started);
        alive();
        go("waiting");
        let end = parseAttempt(started);
        const over = () =>
          ["done", "failed", "timed-out", "cancelled"].includes(end.state);
        while (!over())
          await follow(alive, (progress) => {
            end = parseAttempt(progress.attempt);
            if (end.state === "idle") throw new Error(FORGOTTEN);
            if (!opened && signInAddress(progress.attempt)) {
              opened = true;
              void openPage(progress.attempt).catch(() => undefined);
            }
            return over();
          });
        if (end.state === "done") return dropKey(alive);
        if (end.state === "cancelled") return go("sign-in");
        go(
          "sign-in-failed",
          end.state === "failed" ? signInFailure(end.error) : {},
        );
      }, failedSignIn),
    /** Opens the waiting page again; its address is asked for, not kept. */
    async openAgain() {
      const progress = (await call("claude.progress")) as {
        attempt?: unknown;
      };
      await openPage(progress.attempt);
    },
    useKey: () => go("key"),
    back: () => go("sign-in"),
    /** Whether the key was saved; the caller holds it and clears it. */
    async saveKey(key: string): Promise<boolean> {
      let done = false;
      await attempt(
        async (alive) => {
          go("key", { busy: true });
          await call("claude.key.set", { key: key.trim() }, SWITCH_TIMEOUT_MS);
          done = true;
          alive();
          signedIn((await read(alive))?.status);
        },
        // Never the key itself, should an answer quote it.
        (error) =>
          go("key", {
            error: messageOf(error).split(key.trim()).join("the key"),
          }),
      );
      return done;
    },
    /** After a sign-in made on the other machine itself. */
    checkAgain: () =>
      attempt(async (alive) => {
        go("sign-in", { busy: true });
        await call("claude.status", { refresh: true });
        alive();
        const { status } = (await read(alive)) ?? {};
        if (status?.signedIn) signedIn(status);
        else
          go("sign-in", {
            ...(status ? { status } : {}),
            error: "Not signed in there yet.",
          });
      }, failedSignIn),
  };
}

export type TurnOn = ReturnType<typeof createTurnOn>;

export type TurnOnWindow = Readonly<{
  flow: TurnOn;
  /** After Claude is on, in place of the last step. */
  onReady?: () => void;
  /** Its update was asked for: it starts by itself. */
  update?: boolean;
}>;

const flows = new Map<string, TurnOn>();
const windowListeners = new Set<() => void>();
let shown: TurnOnWindow | undefined;

const show = (next: TurnOnWindow | undefined) => {
  shown = next;
  for (const listener of windowListeners) listener();
};

/** The one turn-on window of the app (`TurnOnDialog.tsx`). */
export const turnOnWindow = {
  snapshot: () => shown,
  /** Whether anything draws it: the Self-hosted Agents plugin does. */
  mounted: () => windowListeners.size > 0,
  subscribe(listener: () => void) {
    windowListeners.add(listener);
    return () => {
      windowListeners.delete(listener);
    };
  },
  open(
    machineId?: string,
    {
      goal,
      named,
      onReady,
      update,
    }: {
      goal?: TurnOnGoal;
      named?: boolean;
      onReady?: () => void;
      update?: boolean;
    } = {},
  ) {
    const key = machineId ?? "";
    const flow = flows.get(key) ?? createTurnOn(machineId);
    flows.set(key, flow);
    flow.open(goal, named);
    show({
      flow,
      ...(onReady ? { onReady } : {}),
      ...(update ? { update } : {}),
    });
  },
  close: () => show(undefined),
};

/** This computer's run, for a page that shows how far it is. */
export const turnOnHere = () => flows.get("");
