import { invoke, isTauri } from "@tauri-apps/api/core";
import type { RemoteMachine } from "./remote-machines";

export type MachineRouteType = "iroh" | "wss";

export type MachineWebSocketCandidate = Readonly<{
  routeType: MachineRouteType;
  url: string;
}>;

type TunnelMachine = Pick<RemoteMachine, "id" | "url" | "routes" | "token"> &
  Partial<Pick<RemoteMachine, "machineId" | "reported">>;

/** How long to wait for what this computer says about its own buzz-host. */
const LOCAL_STATUS_TIMEOUT_MS = 5_000;

let available: Promise<boolean> | undefined;

/** Whether the native Iroh loopback tunnel can be used (desktop app only). */
export function irohTunnelAvailable(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  available ??= invoke<boolean>("iroh_tunnel_available").catch(() => false);
  return available;
}

/**
 * Registers the machine's Iroh endpoint with the native tunnel and returns
 * its `ws://127.0.0.1:<port>/t/…` URL, or null outside the desktop app.
 * Rejects when the endpoint is invalid or not allowed by the relay policy.
 */
export async function irohTunnelEndpoint(
  machineId: string,
  endpointAddr: string,
  path?: string,
): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string>("iroh_tunnel_endpoint", {
    machineId,
    endpointAddr,
    path: path ?? null,
  });
}

/** Drops the machine's pooled Iroh connection, if any. */
export async function irohTunnelDisconnect(machineId: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("iroh_tunnel_disconnect", { machineId }).catch(() => {});
}

/** How a connection carries data: straight between the computers, through a
 * relay server, or not connected. */
export type MachinePathKind = "direct" | "relay" | "none";

export type IrohTunnelPath = Readonly<{
  path: MachinePathKind;
  rttMs?: number;
}>;

/**
 * How the machine's pooled Iroh connection carries data right now, read
 * without dialing. Null outside the desktop app or when the read fails.
 */
export async function irohTunnelPath(
  machineId: string,
): Promise<IrohTunnelPath | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<{ path?: unknown; rttMs?: unknown }>(
      "iroh_tunnel_path",
      { machineId },
    );
    const path = raw?.path;
    if (path !== "direct" && path !== "relay" && path !== "none") return null;
    return typeof raw.rttMs === "number" && raw.rttMs >= 0
      ? { path, rttMs: raw.rttMs }
      : { path };
  } catch {
    return null;
  }
}

function withPath(wssUrl: string, path: string | undefined): string {
  if (!path) return wssUrl;
  try {
    const base = new URL(wssUrl);
    const target = new URL(path, "ws://path.invalid");
    base.pathname = `${base.pathname.replace(/\/+$/, "")}${target.pathname}`;
    base.search = target.search;
    return base.toString();
  } catch {
    return wssUrl;
  }
}

const isLoopback = (url: string) => url.startsWith("ws://127.0.0.1:");
const cardUrl = (machine: TunnelMachine) =>
  machine.routes.find((route) => route.type === "wss")?.url ?? machine.url;

type LocalHost = Readonly<{
  installKind?: string;
  loopbackUrl?: string;
  machineId?: string | null;
}>;

let localStatus: Promise<LocalHost | undefined> | undefined;
/** Asked once per app run for the order of routes, without waiting. */
let localHostAsked = false;

/** What this computer last said about its own buzz-host. It decides which route
 * is tried first, so nothing waits for a new answer, and stands in for a late
 * one. */
const LOCAL_HOST_KEY = "buzz.local-host.v1";

function rememberedLocalHost(): LocalHost | undefined {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_HOST_KEY) ?? "") ?? undefined;
  } catch {
    return undefined;
  }
}

function askLocalHost(): Promise<LocalHost | undefined> {
  localStatus ??= invoke<LocalHost | undefined>("local_buzz_host_status")
    .then((local) => {
      try {
        if (local?.loopbackUrl) {
          const { installKind, loopbackUrl, machineId } = local;
          localStorage.setItem(
            LOCAL_HOST_KEY,
            JSON.stringify({ installKind, loopbackUrl, machineId }),
          );
        }
      } catch {
        // Asked again next time.
      }
      return local;
    })
    .catch(() => undefined)
    .finally(() => {
      localStatus = undefined;
    });
  return localStatus;
}

/** Whether a card at `url` is `local`'s. If that can't be told, it is. */
function isLocalHost(
  local: LocalHost | undefined,
  url: string,
  machineId: string | undefined,
): boolean {
  if (!local?.loopbackUrl) return true;
  if (machineId && machineId === local.machineId) return true;
  return (
    local.installKind !== "none" &&
    (url === local.loopbackUrl || url.startsWith(`${local.loopbackUrl}/`))
  );
}

/** What this computer says about its own buzz-host, or last said if that takes
 * too long. */
async function localHost(): Promise<LocalHost | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const local = await Promise.race([
    askLocalHost(),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LOCAL_STATUS_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  return local?.loopbackUrl ? local : rememberedLocalHost();
}

/** Whether the machine that answers for this card has to say which one it is:
 * the card is a tunnel, whose port can lead anywhere, or may be one. */
export function checksWhoAnswers(machine: TunnelMachine): boolean {
  const url = cardUrl(machine);
  const local = rememberedLocalHost();
  return (
    Boolean(machine.machineId) &&
    isLoopback(url) &&
    // A machine that stops takes its private link back until it is on again.
    (Boolean(machine.reported) ||
      machine.routes.some((route) => route.type === "iroh")) &&
    !(local && isLocalHost(local, url, machine.machineId))
  );
}

/** Whether `answered`, the machine id given on a connection, is another
 * machine's than this card's. This computer's own card may get a new id, but
 * only once it is known to be this computer's. */
export async function answeredByAnother(
  machine: TunnelMachine,
  answered: string | undefined,
): Promise<boolean> {
  if (!checksWhoAnswers(machine)) return false;
  if (!answered || answered === machine.machineId) return false;
  const local = await localHost();
  return !local || !isLocalHost(local, cardUrl(machine), machine.machineId);
}

/**
 * What to try once a machine's 127.0.0.1 address didn't answer: its private
 * link, when that address is a tunnel to another computer. This computer's own
 * card never uses one. Asked only then, so connecting never waits for it.
 */
export async function closedTunnelCandidates(
  machine: TunnelMachine,
): Promise<readonly MachineWebSocketCandidate[]> {
  const wss = cardUrl(machine);
  const routes = machine.routes.filter((route) => route.type === "iroh");
  if (!isLoopback(wss) || !machine.token || !routes.length) return [];
  if (!(await irohTunnelAvailable())) return [];
  if (isLocalHost(await localHost(), wss, machine.machineId)) return [];
  return resolveMachineWebSocketCandidates({ ...machine, url: "", routes });
}

/**
 * WebSocket URLs to try for a machine, best first: the Iroh tunnel when it is
 * available and the machine advertises an endpoint, then its `wss` route. The
 * tunnel ends at buzz-host's token-gated listener, so a machine without a
 * token (a tailnet-only one) uses its `wss` route.
 */
export async function resolveMachineWebSocketCandidates(
  machine: TunnelMachine,
  options?: Readonly<{ path?: string }>,
): Promise<readonly MachineWebSocketCandidate[]> {
  const path = options?.path;
  const candidates: MachineWebSocketCandidate[] = [];
  const wss = cardUrl(machine);
  const iroh = machine.routes.find(
    (route) => route.type === "iroh" && route.endpointAddr,
  );
  if (iroh && isLoopback(wss) && !localHostAsked) {
    localHostAsked = true;
    void askLocalHost();
  }
  if (
    iroh?.type === "iroh" &&
    iroh.endpointAddr &&
    (machine.token || !wss) &&
    // A tunnel's port can lead to another machine later; the private link
    // can't. This computer's own card, or one not known yet, goes to its own
    // address first: see `closedTunnelCandidates`.
    !(
      isLoopback(wss) &&
      isLocalHost(rememberedLocalHost(), wss, machine.machineId)
    ) &&
    (await irohTunnelAvailable())
  ) {
    try {
      const url = await irohTunnelEndpoint(machine.id, iroh.endpointAddr, path);
      if (url) candidates.push(Object.freeze({ routeType: "iroh", url }));
    } catch {
      // An endpoint the relay policy rejects falls back to wss.
    }
  }
  if (wss) {
    candidates.push(
      Object.freeze({ routeType: "wss", url: withPath(wss, path) }),
    );
  }
  return Object.freeze(candidates);
}

/** Forget the cached availability (for tests). */
export function resetIrohTunnelCache(): void {
  available = undefined;
  localStatus = undefined;
  localHostAsked = false;
}
