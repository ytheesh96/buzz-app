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
  deriveMachineName,
  findDiscoveredMachineMatch,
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

/** Whether "Host on this computer" is on. Off by default: Buzz installs and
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
}>;

export type LocalHostStatus = Readonly<{
  supported: boolean;
  unsupportedReason?: string;
  target?: string;
  installKind: LocalInstallKind;
  version?: string;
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
  /** "Host on this computer" is on (persisted). */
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

type PendingAttestation = Readonly<{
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
      ...(existingIroh?.nodeId === irohNodeId && existingIroh.endpointAddr
        ? { endpointAddr: existingIroh.endpointAddr }
        : {}),
    });
  } else if (existingIroh) {
    routes.push(existingIroh);
  }
  for (const route of existing) {
    if (route.type === "ssh") routes.push(route);
  }
  return routes;
}

export function findLocalAdoptedMachine(
  info: Readonly<{
    machineId?: string | undefined;
    url?: string | undefined;
    loopbackUrl?: string | undefined;
    publicGuestUrl?: string | null | undefined;
  }>,
  machines: readonly RemoteMachine[] = remoteMachinesSnapshot(),
): RemoteMachine | undefined {
  if (info.machineId) {
    const byId = machines.find((m) => m.machineId === info.machineId);
    if (byId) return byId;
  }
  const urls = new Set(
    [info.url, info.loopbackUrl, info.publicGuestUrl]
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .map((u) => u.trim()),
  );
  if (urls.size > 0) {
    const byUrl = machines.find((m) => {
      const primary = primaryWssUrl(m).trim();
      const pub = m.publicGuestUrl?.trim();
      return (primary && urls.has(primary)) || (pub && urls.has(pub));
    });
    if (byUrl) return byUrl;
  }
  if (info.url) {
    return findDiscoveredMachineMatch({
      ...(info.machineId ? { machineId: info.machineId } : {}),
      url: info.url,
      ...(info.publicGuestUrl !== undefined
        ? { publicGuestUrl: info.publicGuestUrl }
        : {}),
    });
  }
  return undefined;
}

export async function adoptLocalBuzzHost(
  up: LocalHostUpResult,
  deps: Pick<
    LocalBuzzHostDeps,
    "probeMachine" | "attestMachine" | "refreshMachine"
  > = {},
): Promise<
  Readonly<{
    machine: RemoteMachine | null;
    attested: boolean;
    pendingAttestation: PendingAttestation | null;
    note: string | null;
  }>
> {
  const probeFn = deps.probeMachine ?? probeRemoteMachine;
  const attestFn = deps.attestMachine ?? attestRemoteMachineDiscovery;
  const refreshFn = deps.refreshMachine ?? refreshRemoteMachine;

  const existing = findLocalAdoptedMachine({
    machineId: up.machineId,
    url: up.url,
    loopbackUrl: up.loopbackUrl,
  });

  if (!up.token) {
    if (existing) {
      void refreshFn(existing.id);
      return {
        machine: existing,
        attested: false,
        pendingAttestation: null,
        note:
          up.installKind === "external"
            ? "Detected externally deployed buzz-host (deploy.sh). Managed outside Buzz."
            : null,
      };
    }
    return {
      machine: null,
      attested: false,
      pendingAttestation: null,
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
      machineId: probe.machineId ?? up.machineId,
      url: up.url,
      loopbackUrl: up.loopbackUrl,
      publicGuestUrl: probe.publicGuestUrl,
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

  const commonFields = {
    name: cleanName,
    url: effectiveUrl,
    token: up.token,
    routes,
    source: "manual" as const,
    ...((probe.machineId ?? up.machineId)
      ? { machineId: probe.machineId ?? up.machineId }
      : {}),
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
      attested: false,
      pendingAttestation: null,
      note: null,
    };
  }

  let attested = false;
  let pendingAttestation: PendingAttestation | null = null;
  if (probe.role === "admin" && probe.machinePubkey) {
    attested = await attestFn({
      machine: saved,
      machinePubkey: probe.machinePubkey,
      url: activeProbeUrl,
      allowLoopbackTunnel: false,
    });
    if (!attested) {
      pendingAttestation = {
        machine: saved,
        machinePubkey: probe.machinePubkey,
        url: activeProbeUrl,
      };
    }
  }

  void refreshFn(saved.id);
  return { machine: saved, attested, pendingAttestation, note: null };
}

export type LocalBuzzHostController = Readonly<{
  snapshot(): LocalBuzzHostSnapshot;
  subscribe(listener: () => void): () => void;
  /** Reads the service state without installing or starting anything. */
  refresh(): Promise<void>;
  /** On app start: starts or adopts the service only while it is turned on. */
  ensureRunningIfEnabled(): Promise<void>;
  /** Turns "Host on this computer" on (install if needed, start, adopt) or
   * off (`buzz-host down` for a Buzz-managed install; a deploy.sh install is
   * left running). Waits for an operation already in progress. */
  setEnabled(
    enabled: boolean,
    options?: { releaseDir?: string },
  ): Promise<void>;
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
  let pendingAttestation: PendingAttestation | null = null;
  let attestingPending = false;
  const listeners = new Set<() => void>();

  let state: LocalBuzzHostSnapshot = Object.freeze({
    desktop,
    enabled: desktop && readEnabled(),
    phase: desktop ? "idle" : "unsupported",
    status: null,
    adoptedMachineId: null,
    attested: false,
    download: null,
    logs: Object.freeze([]),
    error: null,
    note: desktop ? null : "Local Buzz Host requires the Buzz desktop app.",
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

  const applyStatus = (status: LocalHostStatus) => {
    const adopted = findLocalAdoptedMachine({
      machineId: status.machineId,
      url: status.url,
      loopbackUrl: status.loopbackUrl,
      publicGuestUrl: status.publicGuestUrl,
    });
    const phase: LocalBuzzHostPhase = !status.supported
      ? "unsupported"
      : status.running
        ? "running"
        : "stopped";
    emit({
      status,
      phase,
      adoptedMachineId: adopted?.id ?? state.adoptedMachineId,
      attested: Boolean(status.discovery?.attested || state.attested),
      download: null,
      error: null,
      note: !status.supported
        ? (status.unsupportedReason ??
          "Local Buzz Host is not supported on this platform.")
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
        emit({ phase: "adopting", download: null });
        const adopted = await adoptLocalBuzzHost(up, deps);
        if (disposed) return;
        pendingAttestation = adopted.pendingAttestation;
        emit({
          adoptedMachineId: adopted.machine?.id ?? state.adoptedMachineId,
          attested: adopted.attested || state.attested,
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
                      "Local Buzz Host is not supported on this platform.",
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
        machineId: status.machineId,
        url: status.url,
        loopbackUrl: status.loopbackUrl,
        publicGuestUrl: status.publicGuestUrl,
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
      emit({ tailscalePending: false, error: errorMessage(error) });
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
    emit({ enabled, error: null });
    // A download or `buzz-host up` cannot be cancelled midway; act once it ends.
    await settle();
    if (disposed || state.enabled !== enabled) return;
    if (enabled) await start(options);
    else await stop();
  };

  const getPairingLink = async () => {
    if (!desktop) {
      throw new Error("Local Buzz Host requires the Buzz desktop app.");
    }
    return callPair();
  };

  const tryPendingAttestation = async () => {
    if (disposed || !pendingAttestation || attestingPending) return;
    if (activeRelays().length === 0) return;
    attestingPending = true;
    const pending = pendingAttestation;
    try {
      const ok = await attestFn({
        machine: pending.machine,
        machinePubkey: pending.machinePubkey,
        url: pending.url,
        allowLoopbackTunnel: false,
      });
      if (ok && !disposed) {
        pendingAttestation = null;
        emit({ attested: true });
        void refresh();
      }
    } finally {
      attestingPending = false;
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

/** Starts the service in the background if "Host on this computer" is on, and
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
