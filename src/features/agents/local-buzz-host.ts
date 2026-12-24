import { freezeArray } from "../../shared/freeze-array";
import {
  Channel,
  invoke,
  isTauri as defaultIsTauri,
} from "@tauri-apps/api/core";
import type { CommunityReader } from "../communities/service";
import type { RelayData } from "../relay/service";
import {
  activeDiscoveryRelayUrls,
  attestRemoteMachineDiscovery,
} from "./remote-machine-discovery";
import {
  addRemoteMachine,
  canonicalWssUrl,
  deriveMachineName,
  irohEndpointId,
  isInsecureDowngrade,
  primaryWssUrl,
  probeRemoteMachine,
  type RemoteMachine,
  type RemoteMachineProbeResult,
  type RemoteMachineRoute,
  refreshRemoteMachine,
  remoteMachinesSnapshot,
  updateRemoteMachine,
} from "./remote-machines";

/** Whether "Run agents on this computer" is on. Off by default: Buzz installs and
 * starts nothing until the person turns it on. */
export const LOCAL_BUZZ_HOST_ENABLED_KEY =
  "local.buzz-host.local-host.enabled.v1";

export type LocalInstallKind = "none" | "portable" | "external";

export type LocalDiscoveryStatus = Readonly<{
  enabled: boolean;
  relays: readonly string[];
  attested: boolean;
}>;

export type LocalAgentSummary = Readonly<{
  pubkey: string;
  name: string;
  runtime: string;
  state: string;
  /** A Claude agent that is down: stopped by hand, or along with buzz-host.
   * Missing when buzz-host can't tell. */
  leftStopped?: boolean;
}>;

export type LocalHostStatus = Readonly<{
  supported: boolean;
  unsupportedReason?: string;
  target?: string;
  installKind: LocalInstallKind;
  version?: string;
  /** Short git commit of a deploy.sh install. */
  sourceRevision?: string;
  running: boolean;
  healthy: boolean;
  guestPort: number;
  loopbackUrl: string;
  url?: string;
  publicGuestUrl?: string;
  machineId?: string;
  irohNodeId?: string;
  tailscaleAvailable: boolean;
  tailscaleServeActive: boolean;
  hasUpToken: boolean;
  discovery?: LocalDiscoveryStatus;
  agents: readonly LocalAgentSummary[];
}>;

export type LocalHostProgress =
  | Readonly<{
      kind: "step";
      step:
        | "checking"
        | "downloading"
        | "verifying"
        | "installing"
        | "starting";
    }>
  | Readonly<{
      kind: "download";
      downloadedBytes: number;
      totalBytes?: number;
    }>
  | Readonly<{ kind: "log"; line: string }>;

export type LocalHostUpResult = Readonly<{
  installKind: LocalInstallKind;
  installed: boolean;
  version?: string;
  url: string;
  loopbackUrl: string;
  token?: string;
  pubkey?: string;
  machineId?: string;
}>;

export type LocalHostDownResult = Readonly<{
  installKind: LocalInstallKind;
  stopped: boolean;
  note?: string;
}>;

export type LocalHostPairResult = Readonly<{
  url: string;
  pairingUrl: string;
  deepLink: string;
  irohNodeId?: string;
}>;

export type LocalBuzzHostPhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "installing"
  | "starting"
  | "adopting"
  | "running"
  | "stopped"
  | "stopping"
  | "restarting"
  | "error"
  | "unsupported";

export type LocalBuzzHostSnapshot = Readonly<{
  desktop: boolean;
  /** "Run agents on this computer" is on (persisted). */
  enabled: boolean;
  phase: LocalBuzzHostPhase;
  status: LocalHostStatus | null;
  adoptedMachineId: string | null;
  attested: boolean;
  download: Readonly<{ downloadedBytes: number; totalBytes?: number }> | null;
  logs: readonly string[];
  error: string | null;
  note: string | null;
  tailscalePending: boolean;
}>;

/** What it takes to prove the owner's discovery authorization to the adopted
 * machine, once per relay. */
type AttestationContext = Readonly<{
  machine: RemoteMachine;
  machinePubkey: string;
  url: string;
}>;

export type LocalBuzzHostDeps = Readonly<{
  isTauri?: () => boolean;
  status?: () => Promise<LocalHostStatus>;
  up?: (options: {
    releaseDir?: string;
    tailscaleServe?: boolean;
    onProgress: (event: LocalHostProgress) => void;
  }) => Promise<LocalHostUpResult>;
  down?: () => Promise<LocalHostDownResult>;
  restart?: () => Promise<LocalHostStatus>;
  setTailscaleServe?: (enabled: boolean) => Promise<LocalHostStatus>;
  pair?: () => Promise<LocalHostPairResult>;
  probeMachine?: typeof probeRemoteMachine;
  attestMachine?: typeof attestRemoteMachineDiscovery;
  refreshMachine?: typeof refreshRemoteMachine;
  activeRelays?: () => readonly string[];
  storage?: () => Pick<Storage, "getItem" | "setItem"> | undefined;
}>;

const MAX_LOG_LINES = 40;

function defaultStorage(): Storage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether an Iroh route ends at `nodeId`. The connection is made to the key
 * inside its address, and a machine can name another key beside that. */
const dialsOnly = (
  route: Extract<RemoteMachineRoute, { type: "iroh" }>,
  nodeId: string | undefined,
) =>
  route.nodeId === nodeId &&
  (!route.endpointAddr || irohEndpointId(route.endpointAddr) === nodeId);

function mergeRoutes(
  existing: readonly RemoteMachineRoute[],
  preferredUrl: string,
  irohNodeId: string | undefined,
): readonly RemoteMachineRoute[] {
  const routes: RemoteMachineRoute[] = [];
  const existingWss = existing.find(
    (route): route is Extract<RemoteMachineRoute, { type: "wss" }> =>
      route.type === "wss",
  );
  // Never downgrade an existing wss:// route to plaintext ws:// automatically.
  const nextUrl =
    existingWss && isInsecureDowngrade(existingWss.url, preferredUrl)
      ? existingWss.url
      : preferredUrl;
  if (nextUrl) {
    routes.push({ type: "wss", url: nextUrl });
  }
  const existingIroh = existing.find(
    (route): route is Extract<RemoteMachineRoute, { type: "iroh" }> =>
      route.type === "iroh",
  );
  if (irohNodeId) {
    routes.push({
      type: "iroh",
      nodeId: irohNodeId,
      ...(existingIroh?.endpointAddr && dialsOnly(existingIroh, irohNodeId)
        ? { endpointAddr: existingIroh.endpointAddr }
        : {}),
    });
  }
  // Without a key of its own here, one from before can't be told from another
  // machine's.
  return routes;
}

/** This computer's own addresses, as its background program's files and the
 * program itself, started here, give them. */
export type LocalAddresses = Readonly<{
  url?: string | undefined;
  loopbackUrl?: string | undefined;
  publicGuestUrl?: string | null | undefined;
  irohNodeId?: string | undefined;
}>;

/** A tailnet name belongs to one computer, whichever port answers on it. */
const tailnetHost = (url: string) => {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "wss:" && hostname.endsWith(".ts.net")
      ? hostname
      : undefined;
  } catch {
    return undefined;
  }
};

/** Whether whatever goes to `machine` reaches this computer: its address is one
 * of this computer's own. The id, role and public address that a machine
 * reports about itself don't count. */
export function reachesThisComputer(
  machine: Pick<RemoteMachine, "url" | "routes" | "unverified">,
  local: LocalAddresses,
): boolean {
  if (machine.unverified) return false;
  const own = [local.url, local.loopbackUrl, local.publicGuestUrl]
    .map((url) => canonicalWssUrl(url ?? ""))
    .filter(Boolean);
  const hosts = own.map(tailnetHost).filter(Boolean);
  const routes = machine.routes.length
    ? machine.routes
    : [{ type: "wss" as const, url: machine.url }];
  return routes.every((route) =>
    route.type === "iroh"
      ? dialsOnly(route, local.irohNodeId)
      : own.includes(canonicalWssUrl(route.url)) ||
        hosts.includes(tailnetHost(route.url)),
  );
}

/** The saved machine that is this computer, by its address alone. */
export function findLocalAdoptedMachine(
  local: LocalAddresses,
  machines: readonly RemoteMachine[] = remoteMachinesSnapshot(),
): RemoteMachine | undefined {
  // Its Iroh key is unknown while the program is stopped; its other address
  // still tells which one it is. Nothing is sent on that alone.
  const mine = machines.filter((machine) =>
    reachesThisComputer(
      local.irohNodeId
        ? machine
        : {
            ...machine,
            routes: machine.routes.some(({ type }) => type === "wss")
              ? machine.routes.filter(({ type }) => type === "wss")
              : machine.routes,
          },
      local,
    ),
  );
  // One shared with the person can't set anything up, even here. One added by
  // hand comes before a found one, which then joins it.
  const own = mine.filter(({ role }) => role !== "guest");
  return own.find(({ source }) => source === "manual") ?? own[0] ?? mine[0];
}

/** This computer's owner token belongs on a card with this computer's address.
 * Another card that holds it gets that address, or loses the token when there
 * already is a card for this computer. */
function takeBackToken(up: LocalHostUpResult, local: LocalAddresses): void {
  const isHere = (machine: RemoteMachine) =>
    findLocalAdoptedMachine(local, [machine]) !== undefined;
  const machines = remoteMachinesSnapshot();
  // A found card isn't one yet: it joins the card that has the token. One known
  // to be another machine's never becomes this computer's.
  let here = machines.some((m) => m.source === "manual" && isHere(m));
  const found = machines.find((m) => m.source === "discovered" && isHere(m));
  const ownIds = [up.machineId, found?.machineId].filter(Boolean);
  for (const machine of machines) {
    if (machine.token !== up.token || isHere(machine)) continue;
    const others =
      machine.machineId &&
      ownIds.length > 0 &&
      !ownIds.includes(machine.machineId);
    if (here || others) {
      // Without its role it no longer holds on to agents that run here.
      updateRemoteMachine(machine.id, { token: "", role: undefined });
      continue;
    }
    const routes = mergeRoutes(
      machine.routes.filter((route) => isHere({ ...machine, routes: [route] })),
      up.loopbackUrl || up.url,
      up.pubkey,
    );
    // Not a downgrade: it lets go of the other address first.
    updateRemoteMachine(machine.id, { url: "", routes: [] });
    updateRemoteMachine(machine.id, {
      url: primaryWssUrl({ url: "", routes }),
      routes,
      reported: undefined,
      checkedId: undefined,
    });
    here = true;
  }
}

export async function adoptLocalBuzzHost(
  up: LocalHostUpResult,
  deps: Pick<
    LocalBuzzHostDeps,
    "probeMachine" | "attestMachine" | "refreshMachine" | "activeRelays"
  > = {},
  /** Asked before every proof is sent, so a toggle-off or removed machine
   * stops the fan-out mid-flight. */
  canAttest: (machine: RemoteMachine) => boolean = () => true,
): Promise<
  Readonly<{
    machine: RemoteMachine | null;
    /** Set when the machine can be attested (admin token with a machine key). */
    attestation: AttestationContext | null;
    /** Relays the owner's proof reached while adopting. */
    attestedRelays: readonly string[];
    note: string | null;
  }>
> {
  const probeFn = deps.probeMachine ?? probeRemoteMachine;
  const attestFn = deps.attestMachine ?? attestRemoteMachineDiscovery;
  const refreshFn = deps.refreshMachine ?? refreshRemoteMachine;
  const activeRelays = deps.activeRelays ?? activeDiscoveryRelayUrls;

  const local = {
    url: up.url,
    loopbackUrl: up.loopbackUrl,
    irohNodeId: up.pubkey,
  };
  if (up.token) takeBackToken(up, local);
  const existing = findLocalAdoptedMachine(local);

  if (!up.token) {
    if (existing) {
      void refreshFn(existing.id);
      return {
        machine: existing,
        attestation: null,
        attestedRelays: [],
        note:
          up.installKind === "external"
            ? "Detected externally deployed buzz-host (deploy.sh). Managed outside Buzz."
            : null,
      };
    }
    return {
      machine: null,
      attestation: null,
      attestedRelays: [],
      note:
        up.installKind === "external"
          ? "Detected externally deployed buzz-host (deploy.sh) without an up-token. Pair it in Agent setup → Self-hosted or wait for relay discovery."
          : null,
    };
  }

  // Always probe over loopback first on this computer so adoption never blocks
  // on Tailscale or external DNS; fall back to up.url if loopback fails.
  const probeUrl = up.loopbackUrl || up.url;
  let probe: RemoteMachineProbeResult;
  let activeProbeUrl = probeUrl;
  try {
    probe = await probeFn({ url: probeUrl, token: up.token });
  } catch (loopbackError) {
    if (up.url && up.url !== probeUrl) {
      probe = await probeFn({ url: up.url, token: up.token });
      activeProbeUrl = up.url;
    } else {
      throw loopbackError;
    }
  }

  const matched =
    findLocalAdoptedMachine({
      url: up.url,
      loopbackUrl: up.loopbackUrl,
      publicGuestUrl: probe.publicGuestUrl,
      irohNodeId: up.pubkey,
    }) ?? existing;

  // On this computer, prefer loopback ws://127.0.0.1:<port> for local traffic
  // so local access never depends on Tailscale or external DNS and toggling
  // Tailscale Serve on/off never triggers a wss:// -> ws:// downgrade. Any
  // existing wss:// route on an already-saved machine is still preserved by
  // mergeRoutes.
  const preferredUrl = up.loopbackUrl || up.url;
  const publicGuestUrl =
    probe.publicGuestUrl !== undefined
      ? probe.publicGuestUrl
      : up.url.startsWith("wss://")
        ? up.url
        : null;
  const cleanName =
    matched?.name ||
    probe.host?.trim() ||
    deriveMachineName(preferredUrl) ||
    "This computer";

  const routes = mergeRoutes(matched?.routes ?? [], preferredUrl, up.pubkey);
  const effectiveUrl =
    routes.find(
      (r): r is Extract<RemoteMachineRoute, { type: "wss" }> =>
        r.type === "wss",
    )?.url ?? preferredUrl;

  // This computer's own program names its id. When Buzz can't read it, a found
  // card with this computer's address has it.
  const foundId = findLocalAdoptedMachine(
    local,
    remoteMachinesSnapshot().filter(({ source }) => source === "discovered"),
  )?.machineId;
  const machineId = probe.machineId ?? up.machineId ?? foundId;
  const ownId = foundId === machineId ? foundId : up.machineId;

  const commonFields = {
    name: cleanName,
    url: effectiveUrl,
    token: up.token,
    routes,
    source: "manual" as const,
    ...(machineId ? { machineId } : {}),
    // A found card with this computer's id is this computer too.
    ...(ownId ? { checkedId: { machineId: ownId, same: true } } : {}),
    ...(probe.platform ? { platform: probe.platform } : {}),
    ...(probe.host ? { host: probe.host } : {}),
    ...(probe.role ? { role: probe.role } : {}),
    ...(probe.runtimes ? { runtimes: probe.runtimes } : {}),
    ...(probe.capabilities ? { capabilities: probe.capabilities } : {}),
    publicGuestUrl,
    lastSeen: Date.now(),
  };

  const saved = matched
    ? updateRemoteMachine(matched.id, commonFields)
    : addRemoteMachine(commonFields);

  if (!saved) {
    return {
      machine: null,
      attestation: null,
      attestedRelays: [],
      note: null,
    };
  }

  const attestation: AttestationContext | null =
    probe.role === "admin" && probe.machinePubkey
      ? {
          machine: saved,
          machinePubkey: probe.machinePubkey,
          url: activeProbeUrl,
        }
      : null;
  const attestedRelays = attestation
    ? await attestRelays(attestation, activeRelays(), attestFn, canAttest)
    : [];

  void refreshFn(saved.id);
  return { machine: saved, attestation, attestedRelays, note: null };
}

/** Sends the owner's proof to `relays` one at a time (a host reports success if
 * any relay took it, so only a single-relay call says which one did). Returns
 * the relays that succeeded. */
async function attestRelays(
  attestation: AttestationContext,
  relays: readonly string[],
  attestFn: typeof attestRemoteMachineDiscovery,
  canAttest: (machine: RemoteMachine) => boolean,
): Promise<readonly string[]> {
  const attested: string[] = [];
  for (const relay of relays) {
    if (!canAttest(attestation.machine)) break;
    const ok = await attestFn({
      machine: attestation.machine,
      machinePubkey: attestation.machinePubkey,
      url: attestation.url,
      relayUrls: [relay],
    });
    if (ok) attested.push(relay);
  }
  return attested;
}

export type LocalBuzzHostController = Readonly<{
  snapshot(): LocalBuzzHostSnapshot;
  subscribe(listener: () => void): () => void;
  /** Reads the service state without installing or starting anything. */
  refresh(): Promise<void>;
  /** On app start: starts or adopts the service only while it is turned on. */
  ensureRunningIfEnabled(): Promise<void>;
  /** Turns "Run agents on this computer" on (install if needed, start, adopt) or
   * off (`buzz-host down` for a Buzz-managed install; a deploy.sh install is
   * left running). Waits for an operation already in progress. */
  setEnabled(
    enabled: boolean,
    options?: { releaseDir?: string },
  ): Promise<void>;
  /** Before the plugin that starts the service comes back on without anybody
   * asking for the service: one that was stopped meanwhile stays off. */
  keepStopped(): Promise<void>;
  /** Installs (or reinstalls from `releaseDir`) and starts the service. */
  start(options?: {
    releaseDir?: string;
    tailscaleServe?: boolean;
  }): Promise<void>;
  restart(): Promise<void>;
  setTailscaleServe(enabled: boolean): Promise<void>;
  getPairingLink(): Promise<LocalHostPairResult>;
  tryPendingAttestation(): Promise<void>;
  dispose(): void;
}>;

export function createLocalBuzzHostController(
  deps: LocalBuzzHostDeps = {},
): LocalBuzzHostController {
  const isTauri = deps.isTauri ?? defaultIsTauri;
  const desktop = isTauri();

  const callStatus =
    deps.status ?? (() => invoke<LocalHostStatus>("local_buzz_host_status"));
  const callUp =
    deps.up ??
    (({ releaseDir, tailscaleServe, onProgress }) => {
      const channel = new Channel<LocalHostProgress>();
      channel.onmessage = onProgress;
      return invoke<LocalHostUpResult>("local_buzz_host_up", {
        releaseDir: releaseDir?.trim() || null,
        tailscaleServe: tailscaleServe ?? null,
        onProgress: channel,
      });
    });
  const callDown =
    deps.down ?? (() => invoke<LocalHostDownResult>("local_buzz_host_down"));
  const callRestart =
    deps.restart ?? (() => invoke<LocalHostStatus>("local_buzz_host_restart"));
  const callSetTailscaleServe =
    deps.setTailscaleServe ??
    ((enabled: boolean) =>
      invoke<LocalHostStatus>("local_buzz_host_set_tailscale_serve", {
        enabled,
      }));
  const callPair =
    deps.pair ?? (() => invoke<LocalHostPairResult>("local_buzz_host_pair"));
  const attestFn = deps.attestMachine ?? attestRemoteMachineDiscovery;
  const refreshMachineFn = deps.refreshMachine ?? refreshRemoteMachine;
  const activeRelays = deps.activeRelays ?? activeDiscoveryRelayUrls;
  const storage = deps.storage ?? defaultStorage;

  const readEnabled = () => {
    try {
      return storage()?.getItem(LOCAL_BUZZ_HOST_ENABLED_KEY) === "true";
    } catch {
      return false;
    }
  };
  const writeEnabled = (enabled: boolean) => {
    try {
      storage()?.setItem(LOCAL_BUZZ_HOST_ENABLED_KEY, String(enabled));
    } catch {
      // Not persisted; the toggle still applies to this session.
    }
  };

  let disposed = false;
  let inFlight: Promise<void> | null = null;
  // The adopted machine's proof context and the relays its proof reached. Both
  // reset when the machine changes or the feature is turned off.
  let attestation: AttestationContext | null = null;
  let attestedRelays = new Set<string>();
  let attesting = false;
  /** This computer's Iroh key, which a status leaves out while Iroh starts. */
  let irohNodeId: string | undefined;
  const listeners = new Set<() => void>();

  let state: LocalBuzzHostSnapshot = Object.freeze({
    desktop,
    enabled: desktop && readEnabled(),
    phase: desktop ? "idle" : "unsupported",
    status: null,
    adoptedMachineId: null,
    attested: false,
    download: null,
    logs: freezeArray([]),
    error: null,
    note: desktop
      ? null
      : "Running agents on this computer needs the Buzz desktop app.",
    tailscalePending: false,
  });

  const emit = (patch: Partial<LocalBuzzHostSnapshot>) => {
    if (disposed) return;
    state = Object.freeze({ ...state, ...patch });
    for (const listener of listeners) listener();
  };

  const appendLog = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const next = [...state.logs, trimmed].slice(-MAX_LOG_LINES);
    emit({ logs: Object.freeze(next) });
  };

  const clearAttestation = () => {
    attestation = null;
    attestedRelays = new Set();
  };

  /** Attested means every active relay has the proof; without a proof context
   * (or any relay) the host's own report decides. */
  const deriveAttested = (status: LocalHostStatus | null) => {
    const relays = activeRelays();
    if (attestation && relays.length > 0) {
      return relays.every((relay) => attestedRelays.has(relay));
    }
    return Boolean(status?.discovery?.attested);
  };

  const applyStatus = (read: LocalHostStatus) => {
    irohNodeId = read.irohNodeId ?? irohNodeId;
    const status = irohNodeId ? { ...read, irohNodeId } : read;
    const adopted = findLocalAdoptedMachine({
      url: status.url,
      loopbackUrl: status.loopbackUrl,
      publicGuestUrl: status.publicGuestUrl,
      irohNodeId: status.irohNodeId,
    });
    if (
      attestation &&
      ((status.machineId &&
        attestation.machine.machineId &&
        status.machineId !== attestation.machine.machineId) ||
        (adopted && adopted.id !== attestation.machine.id))
    ) {
      clearAttestation();
    }
    const phase: LocalBuzzHostPhase = !status.supported
      ? "unsupported"
      : status.running
        ? "running"
        : "stopped";
    emit({
      status,
      phase,
      adoptedMachineId: adopted?.id ?? state.adoptedMachineId,
      attested: deriveAttested(status),
      download: null,
      error: null,
      note: !status.supported
        ? (status.unsupportedReason ??
          "Running agents on this computer isn't supported on this platform.")
        : status.installKind === "external"
          ? "Detected externally deployed buzz-host (deploy.sh). Managed outside Buzz."
          : state.note,
    });
  };

  const refresh = async () => {
    // An install or stop in progress reports its own phase and final state.
    if (!desktop || disposed || inFlight) return;
    try {
      const status = await callStatus();
      applyStatus(status);
    } catch (error) {
      emit({ phase: "error", error: errorMessage(error) });
    }
  };

  const start = async (
    options: { releaseDir?: string; tailscaleServe?: boolean } = {},
  ) => {
    if (!desktop || disposed) return;
    if (inFlight) return inFlight;

    const task = (async () => {
      emit({
        phase: "checking",
        error: null,
        note: null,
        download: null,
      });
      try {
        const up = await callUp({
          ...(options.releaseDir ? { releaseDir: options.releaseDir } : {}),
          ...(options.tailscaleServe !== undefined
            ? { tailscaleServe: options.tailscaleServe }
            : {}),
          onProgress(event) {
            if (disposed) return;
            if (event.kind === "step") {
              emit({ phase: event.step });
            } else if (event.kind === "download") {
              emit({
                phase: "downloading",
                download: Object.freeze({
                  downloadedBytes: event.downloadedBytes,
                  ...(event.totalBytes !== undefined
                    ? { totalBytes: event.totalBytes }
                    : {}),
                }),
              });
            } else if (event.kind === "log") {
              appendLog(event.line);
            }
          },
        });
        if (disposed) return;
        irohNodeId = up.pubkey ?? irohNodeId;
        emit({ phase: "adopting", download: null });
        const adopted = await adoptLocalBuzzHost(
          up,
          deps,
          (machine) =>
            !disposed &&
            state.enabled &&
            remoteMachinesSnapshot().some((saved) => saved.id === machine.id),
        );
        if (disposed) return;
        // Turned off while adopting: its proof must not outlive the toggle.
        if (state.enabled) {
          attestation = adopted.attestation;
          attestedRelays = new Set(adopted.attestedRelays);
        } else {
          clearAttestation();
        }
        emit({
          adoptedMachineId: adopted.machine?.id ?? state.adoptedMachineId,
          attested: deriveAttested(state.status),
          note: adopted.note,
        });
        const status = await callStatus();
        if (disposed) return;
        applyStatus(status);
      } catch (error) {
        if (disposed) return;
        emit({
          phase: "error",
          download: null,
          error: errorMessage(error),
        });
        // Refresh status best-effort so the UI still reflects what is installed.
        try {
          const status = await callStatus();
          if (!disposed) {
            emit({
              status,
              ...(!status.supported
                ? {
                    phase: "unsupported",
                    error: null,
                    note:
                      status.unsupportedReason ??
                      "Running agents on this computer isn't supported on this platform.",
                  }
                : {}),
            });
          }
        } catch {
          // Keep the primary error.
        }
      }
    })().finally(() => {
      inFlight = null;
    });

    inFlight = task;
    return task;
  };

  const ensureRunningIfEnabled = async () => {
    if (!desktop || disposed || !state.enabled) return;
    try {
      const status = await callStatus();
      if (disposed) return;
      if (!status.supported) {
        applyStatus(status);
        return;
      }
      emit({ status });
    } catch {
      // Proceed to start() which will surface any actionable error.
    }
    await start();
  };

  const restart = async () => {
    if (!desktop || disposed) return;
    if (inFlight) return inFlight;
    const task = (async () => {
      emit({ phase: "restarting", error: null });
      try {
        const status = await callRestart();
        if (disposed) return;
        applyStatus(status);
        if (state.adoptedMachineId) {
          void refreshMachineFn(state.adoptedMachineId);
        }
      } catch (error) {
        emit({ phase: "error", error: errorMessage(error) });
      }
    })().finally(() => {
      inFlight = null;
    });
    inFlight = task;
    return task;
  };

  const stop = async () => {
    if (!desktop || disposed) return;
    if (inFlight) return inFlight;
    const task = (async () => {
      emit({ phase: "stopping", error: null });
      clearAttestation();
      try {
        const res = await callDown();
        if (disposed) return;
        emit({ note: res.note ?? null });
        const status = await callStatus();
        if (disposed) return;
        applyStatus(status);
        if (state.adoptedMachineId) {
          void refreshMachineFn(state.adoptedMachineId);
        }
      } catch (error) {
        emit({ phase: "error", error: errorMessage(error) });
      }
    })().finally(() => {
      inFlight = null;
    });
    inFlight = task;
    return task;
  };

  const setTailscaleServe = async (enabled: boolean) => {
    if (!desktop || disposed || state.tailscalePending) return;
    emit({ tailscalePending: true, error: null });
    try {
      const status = await callSetTailscaleServe(enabled);
      if (disposed) return;
      const adopted = findLocalAdoptedMachine({
        url: status.url,
        loopbackUrl: status.loopbackUrl,
        publicGuestUrl: status.publicGuestUrl,
        irohNodeId: status.irohNodeId,
      });
      if (adopted) {
        updateRemoteMachine(adopted.id, {
          publicGuestUrl: status.publicGuestUrl ?? null,
        });
        void refreshMachineFn(adopted.id);
      }
      applyStatus(status);
      emit({ tailscalePending: false });
    } catch (error) {
      const message = errorMessage(error);
      // A failed enable can still have turned Serve on, and a failed disable
      // leaves it on: show what is true, then the error.
      try {
        const status = await callStatus();
        if (!disposed) applyStatus(status);
      } catch {
        // Keep the primary error.
      }
      emit({ tailscalePending: false, error: message });
    }
  };

  const settle = async () => {
    while (inFlight) await inFlight;
  };

  const setEnabled = async (
    enabled: boolean,
    options: { releaseDir?: string } = {},
  ) => {
    if (!desktop || disposed) return;
    writeEnabled(enabled);
    if (!enabled) clearAttestation();
    emit({ enabled, error: null });
    // A download or `buzz-host up` cannot be cancelled midway; act once it ends.
    await settle();
    if (disposed || state.enabled !== enabled) return;
    if (enabled) await start(options);
    else await stop();
  };

  const keepStopped = async () => {
    if (!desktop || disposed || !state.enabled) return;
    const status = await callStatus().catch(() => undefined);
    if (disposed || status?.running) return;
    writeEnabled(false);
    emit({ enabled: false });
  };

  const getPairingLink = async () => {
    if (!desktop) {
      throw new Error(
        "Running agents on this computer needs the Buzz desktop app.",
      );
    }
    return callPair();
  };

  /** The adopted machine, while "Run agents on this computer" is on and Buzz still
   * has it saved. */
  const attestableMachine = (context: AttestationContext | null) => {
    if (disposed || !state.enabled || !context) return undefined;
    return remoteMachinesSnapshot().find(
      (machine) => machine.id === context.machine.id,
    );
  };

  /** Sends the proof to every active relay that does not have it yet: relays
   * connected after adoption, and relays that failed earlier. */
  const tryPendingAttestation = async () => {
    if (attesting) return;
    attesting = true;
    try {
      let tried = new Set<string>();
      let triedFor: AttestationContext | null = null;
      for (;;) {
        const context = attestation;
        if (context !== triedFor) {
          tried = new Set();
          triedFor = context;
        }
        const machine = attestableMachine(context);
        if (!context || !machine) {
          if (context && !disposed && state.enabled) clearAttestation();
          return;
        }
        const missing = activeRelays().filter(
          (relay) => !attestedRelays.has(relay) && !tried.has(relay),
        );
        if (missing.length === 0) return;
        for (const relay of missing) {
          tried.add(relay);
          const ok = await attestFn({
            machine,
            machinePubkey: context.machinePubkey,
            url: context.url,
            relayUrls: [relay],
          });
          // Turned off or re-adopted meanwhile: this result is for a stale proof.
          if (attestation !== context || !attestableMachine(context)) break;
          if (ok) {
            attestedRelays.add(relay);
            void refresh();
          }
        }
        if (attestation === context) {
          emit({ attested: deriveAttested(state.status) });
        }
      }
    } finally {
      attesting = false;
    }
  };

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    ensureRunningIfEnabled,
    setEnabled,
    keepStopped,
    start,
    restart,
    setTailscaleServe,
    getPairingLink,
    tryPendingAttestation,
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}

let shared: LocalBuzzHostController | undefined;

/** This app's one Local Buzz Host controller, shared by the Self-hosted
 * plugin's startup and its machines dialog. */
export function localBuzzHost(): LocalBuzzHostController {
  shared ??= createLocalBuzzHostController();
  return shared;
}

/** Starts the service in the background if "Run agents on this computer" is on, and
 * retries a pending discovery proof when relays or communities change. The
 * returned cleanup only unsubscribes: the OS service keeps running after Buzz
 * quits. */
export function startLocalBuzzHost({
  relay,
  communityReader,
}: Readonly<{
  relay?: RelayData | undefined;
  communityReader?: CommunityReader | undefined;
}>): () => void {
  const controller = localBuzzHost();
  const retry = () => void controller.tryPendingAttestation();
  const stops = [relay?.subscribe(retry), communityReader?.subscribe(retry)];
  void controller.ensureRunningIfEnabled();
  return () => {
    for (const stop of stops) stop?.();
  };
}
