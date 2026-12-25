// A machine's buzz-host release update (buzz-host #51): what `host.update.status`
// reports, and the app's Update button running `host.update.start` and
// following it to the end. Kept per machine outside React so the card and the
// detail view share one run, and a second click while it runs does nothing.
// The RPCs are admin only; a guest connection, an older buzz-host without them
// or a git-deployed host (`managed: false`) simply shows no button.
import { useEffect, useSyncExternalStore } from "react";
import { refreshRemoteMachine } from "../../features/agents/remote-machines";
import type { MachineClient } from "./machine-services";

/** `hello.update` / `host.update.status`, keeping only what the page shows. */
export type MachineUpdateInfo = Readonly<{
  managed: boolean;
  reason?: string;
  installed: string | null;
  latest: string | null;
  available: boolean;
  inProgress: boolean;
  /** idle, an active step (downloading…), or the last outcome (done, rolled-back, failed). */
  state: string;
  lastError?: string;
  failedVersion?: string;
  lastFinishedAt?: string;
}>;

export type MachineUpdate = Readonly<{
  info?: MachineUpdateInfo;
  /** "starting": host.update.start is in flight; "updating": following the run. */
  phase: "idle" | "starting" | "updating" | "done" | "failed";
  /** The version the run is installing (or installed). */
  target?: string | null;
  /** Why the run failed, for phase "failed". */
  error?: string;
  /** The run failed and the machine went back to the previous version. */
  rolledBack?: boolean;
}>;

const str = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;

export function parseUpdateInfo(raw: unknown): MachineUpdateInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.managed !== "boolean") return undefined;
  const reason = str(r.reason);
  const lastError = str(r.lastError);
  const failedVersion = str(r.failedVersion);
  const lastFinishedAt = str(r.lastFinishedAt);
  return {
    managed: r.managed,
    installed: str(r.installed) ?? null,
    latest: str(r.latest) ?? null,
    available: r.available === true,
    inProgress: r.inProgress === true,
    state: str(r.state) ?? "idle",
    ...(reason ? { reason } : {}),
    ...(lastError ? { lastError } : {}),
    ...(failedVersion ? { failedVersion } : {}),
    ...(lastFinishedAt ? { lastFinishedAt } : {}),
  };
}

/** "0.2.0" → "v0.2.0"; a version that already has its "v" keeps it. */
export const versionLabel = (version: string | null | undefined) =>
  version ? (/^v/i.test(version) ? version : `v${version}`) : "";

const STEP_LABELS: Readonly<Record<string, string>> = {
  checking: "Checking for the release…",
  downloading: "Downloading…",
  installing: "Installing…",
  restarting: "Restarting the machine's service…",
  "rolling-back": "Rolling back…",
  "restarting-agents": "Restarting agents as they go idle…",
};

/** One line for the machine's update, or "" when there is nothing to say. */
export function updateLine(update: MachineUpdate | undefined): string {
  if (!update) return "";
  const { info, phase, target } = update;
  const to = versionLabel(target ?? info?.latest);
  if (phase === "starting") return `Starting the update to ${to}…`;
  if (phase === "updating") {
    const step = info?.inProgress ? STEP_LABELS[info.state] : undefined;
    return `Updating to ${to}… ${step ?? "Waiting for the updater…"}`;
  }
  if (phase === "done") return `Updated to ${to}.`;
  if (phase === "failed") {
    const why = update.error ? `: ${update.error}` : ".";
    return update.rolledBack
      ? `Update to ${to} failed and was rolled back${why}`
      : `Update failed${why}`;
  }
  if (info?.managed && info.available && info.installed && info.latest)
    return `Update ready: ${versionLabel(info.latest)}`;
  return "";
}

/** The Update button is offered (enabled or not) for this state. */
export function canOfferUpdate(update: MachineUpdate | undefined): boolean {
  if (!update?.info?.managed) return false;
  if (update.phase === "starting" || update.phase === "updating") return true;
  return update.info.available;
}

export const isUpdating = (update: MachineUpdate | undefined) =>
  update?.phase === "starting" || update?.phase === "updating";

/** Poll cadence and how long to follow a run before giving up. */
export const UPDATE_POLL_MS = 3000;
export const UPDATE_GIVE_UP_MS = 30 * 60 * 1000;

const updates = new Map<string, MachineUpdate>();
const listeners = new Set<() => void>();

/** Every machine's update state, replaced on each change (for React). */
let all: ReadonlyMap<string, MachineUpdate> = new Map();

function emit() {
  all = new Map(updates);
  for (const listener of listeners) listener();
}

function set(machineId: string, next: MachineUpdate) {
  updates.set(machineId, next);
  emit();
}

export function machineUpdateSnapshot(
  machineId: string,
): MachineUpdate | undefined {
  return updates.get(machineId);
}

/** For tests: forget every machine's update state. */
export function resetMachineUpdates() {
  updates.clear();
  looks.clear();
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

async function readStatus(
  client: MachineClient,
  machineId: string,
  signal?: AbortSignal,
) {
  return parseUpdateInfo(await askStatus(client, machineId, {}, signal));
}

const askStatus = (
  client: MachineClient,
  machineId: string,
  params: { refresh?: true },
  signal?: AbortSignal,
) =>
  client.call("host.update.status", params, {
    machineId,
    // A forced check waits for the release server.
    timeoutMs: params.refresh ? 45_000 : 15_000,
    ...(signal ? { signal } : {}),
  });

type Deps = Readonly<{
  refresh?: (machineId: string) => unknown;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}>;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Follow a run until buzz-host reports it finished. buzz-host restarts during
 * the run, so failed reads are expected and retried. It is finished once it is
 * no longer in progress and its `lastFinishedAt` moved past `baseline` (the
 * value before the run, so an earlier outcome isn't mistaken for this one).
 */
async function follow(
  client: MachineClient,
  machineId: string,
  baseline: string | undefined,
  deps: Deps,
) {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const giveUpAt = now() + UPDATE_GIVE_UP_MS;
  while (now() < giveUpAt) {
    await sleep(UPDATE_POLL_MS);
    if (!isUpdating(updates.get(machineId))) return; // reset meanwhile
    let info: MachineUpdateInfo | undefined;
    try {
      info = await readStatus(client, machineId);
    } catch {
      continue; // buzz-host is restarting
    }
    const current = updates.get(machineId);
    if (!info || !current || !isUpdating(current)) continue;
    const finished =
      !info.inProgress &&
      info.lastFinishedAt !== undefined &&
      info.lastFinishedAt !== baseline;
    if (!finished) {
      // While its files are swapped it can't tell that it is a release install.
      set(machineId, { ...current, info: { ...info, managed: true } });
      continue;
    }
    if (info.state === "done") {
      set(machineId, {
        info,
        phase: "done",
        target: info.installed ?? current.target ?? null,
      });
      // The machine's card re-reads its agents and status after a check.
      void deps.refresh?.(machineId);
      return;
    }
    set(machineId, {
      info,
      phase: "failed",
      target: current.target ?? info.failedVersion ?? info.latest,
      rolledBack: info.state === "rolled-back",
      ...(info.lastError ? { error: info.lastError } : {}),
    });
    return;
  }
  const current = updates.get(machineId);
  if (current && isUpdating(current))
    set(machineId, {
      ...current,
      phase: "failed",
      error:
        "the machine didn't report a result in 30 minutes. Check it again later.",
    });
}

/** Read a machine's update status into the store (admin connections only). */
export async function loadMachineUpdate(
  client: MachineClient,
  machineId: string,
  signal?: AbortSignal,
  deps: Deps = { refresh: refreshRemoteMachine },
): Promise<void> {
  let info: MachineUpdateInfo | undefined;
  try {
    info = await readStatus(client, machineId, signal);
  } catch {
    // Not permitted (guest), an older buzz-host, or offline: no button.
    return;
  }
  if (signal?.aborted || !info) return;
  const current = updates.get(machineId);
  if (isUpdating(current)) return; // the run's own polling owns the state
  if (info.inProgress) {
    // An update someone else started (the daily job, the CLI): follow it.
    set(machineId, { info, phase: "updating", target: info.latest });
    void follow(client, machineId, info.lastFinishedAt, deps);
    return;
  }
  // Keep a finished run's outcome on screen until there is something newer: a
  // later version to install, or a later result.
  if (
    (current?.phase === "done" || current?.phase === "failed") &&
    current.info?.lastFinishedAt === info.lastFinishedAt &&
    !(
      info.available &&
      versionLabel(info.latest) !== versionLabel(current.target)
    )
  ) {
    set(machineId, { ...current, info });
    return;
  }
  set(machineId, { info, phase: "idle" });
}

/** An older buzz-host looks at most once a minute, also after a look that
 * failed, and doesn't say that its answer is an earlier one. A newer one says
 * `looked` and looks whenever it is asked. */
const LOOK_EVERY_MS = 60_000;
type Look = Readonly<{ at: number; ok: boolean; wait: boolean }>;
const looks = new Map<string, Look>();

type LookAnswer = {
  managed?: unknown;
  latest?: unknown;
  checkedAt?: unknown;
  looked?: unknown;
} | null;

/** Whether `raw` is what the machine found just now. */
function lookedNow(
  before: LookAnswer,
  raw: LookAnswer,
  at: number,
  last: Look | undefined,
) {
  if (raw?.managed === false) return true;
  if (typeof raw?.looked === "boolean") return raw.looked;
  if (!str(raw?.latest)) return false;
  const seen = Date.parse(str(raw?.checkedAt) ?? "");
  if (Number.isNaN(seen)) return false;
  const earlier = Date.parse(str(before?.checkedAt) ?? "");
  if (Number.isNaN(earlier) || seen > earlier) return true;
  // The same answer: it failed, or found this within its minute. Its clock can
  // be off, so what this app saw counts too.
  return (
    Math.abs(at - seen) < LOOK_EVERY_MS ||
    (last?.ok === true && at - last.at < LOOK_EVERY_MS)
  );
}

/**
 * Has the machine look for a new version now, instead of once a day, and reads
 * the result into the store. False when it couldn't look. `onWait` is called
 * when an older buzz-host won't look again before its minute is over.
 */
export async function lookForMachineUpdate(
  client: MachineClient,
  machineId: string,
  signal?: AbortSignal,
  deps: Deps = { refresh: refreshRemoteMachine },
  onWait?: () => void,
): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const last = looks.get(machineId);
  if (last?.wait) {
    const wait = last.at + LOOK_EVERY_MS - now();
    if (wait > 0) {
      onWait?.();
      await (deps.sleep ?? defaultSleep)(wait);
    }
    if (signal?.aborted) return false;
  }
  let ok = false;
  let answered = false;
  let raw: LookAnswer = null;
  try {
    const before = (await askStatus(
      client,
      machineId,
      {},
      signal,
    )) as LookAnswer;
    answered = true;
    const at = now();
    raw = (await askStatus(client, machineId, { refresh: true })) as LookAnswer;
    ok = lookedNow(before, raw, at, last);
  } catch {
    // Offline, or too old to be asked.
  }
  // The machine's minute starts once it is asked, so count from the answer. One
  // that didn't answer wasn't asked, so there is nothing to wait for.
  const wait = answered && !ok && typeof raw?.looked !== "boolean";
  looks.set(machineId, { at: now(), ok, wait });
  if (answered && !signal?.aborted)
    await loadMachineUpdate(client, machineId, signal, deps);
  return ok;
}

/** Looks unless it did in the last ten minutes: for a page that was opened. */
export async function lookSometimes(
  client: MachineClient,
  machineId: string,
  signal?: AbortSignal,
) {
  if (Date.now() - (looks.get(machineId)?.at ?? 0) > 10 * LOOK_EVERY_MS)
    await lookForMachineUpdate(client, machineId, signal);
}

/** The Update button: start the update and follow it. A second call while one runs is ignored. */
export async function startMachineUpdate(
  client: MachineClient,
  machineId: string,
  deps: Deps = { refresh: refreshRemoteMachine },
): Promise<void> {
  const current = updates.get(machineId);
  if (!current?.info || isUpdating(current)) return;
  const { info } = current;
  set(machineId, { info, phase: "starting", target: info.latest });
  let started: unknown;
  try {
    started = await client.call(
      "host.update.start",
      {},
      { machineId, timeoutMs: 45000 },
    );
  } catch (reason) {
    set(machineId, {
      info,
      phase: "failed",
      target: info.latest,
      error: message(reason),
    });
    return;
  }
  const latest = str((started as { latest?: unknown } | null)?.latest);
  set(machineId, {
    info,
    phase: "updating",
    target: latest ?? info.latest,
  });
  await follow(client, machineId, info.lastFinishedAt, deps);
}

/**
 * A machine's update state, read from buzz-host while `enabled` (an online
 * machine you own; pass false for guest access).
 */
export function useMachineUpdate(
  machineId: string,
  client: MachineClient | undefined,
  enabled: boolean,
  checkedAt?: number,
): MachineUpdate | undefined {
  const update = useSyncExternalStore(
    subscribe,
    () => updates.get(machineId),
    () => updates.get(machineId),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-read after each check of the machine.
  useEffect(() => {
    if (!client || !enabled) return;
    const controller = new AbortController();
    void loadMachineUpdate(client, machineId, controller.signal);
    return () => controller.abort();
  }, [client, machineId, enabled, checkedAt]);
  // buzz-host restarts mid-update, so the machine reads offline for a moment:
  // a run and its outcome stay on screen while it does.
  return enabled || (update && update.phase !== "idle") ? update : undefined;
}

/** Every machine's update state, for a summary across machines. Each
 * machine's own `useMachineUpdate` loads its state. */
export function useMachineUpdates(): ReadonlyMap<string, MachineUpdate> {
  return useSyncExternalStore(
    subscribe,
    () => all,
    () => all,
  );
}
