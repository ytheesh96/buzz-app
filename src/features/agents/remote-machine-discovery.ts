import { invoke, isTauri as defaultIsTauri } from "@tauri-apps/api/core";
import { communityDestination, relayAddress } from "../communities/destination";
import type { CommunityReader } from "../communities/service";
import type { ReadFilter } from "../relay/events";
import type { RelayData } from "../relay/service";
import type { RelaySession } from "../relay/session";
import { visibleInterval } from "../../shared/visible-interval";
import { resolveMachineWebSocketCandidates } from "./iroh-tunnel";
import {
  DISCOVERY_FRESHNESS_MS,
  acceptMachineStatusSigner,
  machineHasBoundSigners,
  machineStatusSignerAllowed,
  mergeDiscoveredMachine,
  parseMachineInput,
  remoteMachinesSnapshot,
  remoteMachineStatusesSnapshot,
  sweepStaleDiscoveredMachines,
  updateDiscoveredMachineStatus,
  type RemoteMachine,
  type RemoteMachineCapabilities,
  type RemoteMachineRoute,
} from "./remote-machines";

export const DISCOVERY_STATUS_KIND = 30003;
export const DISCOVERY_AUTH_CONDITION = `kind=${DISCOVERY_STATUS_KIND}`;
export const DISCOVERY_STATUS_TOPIC = "buzz-host-status";
export const DISCOVERY_REFRESH_INTERVAL_MS = 45_000;
const MAX_CANDIDATE_EVENTS = 64;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const LOOPBACK_TUNNEL_URL = /^ws:\/\/127\.0\.0\.1:\d{1,5}(?:\/t\/|\/?$)/;

export type WireStatusEvent = Readonly<{
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: readonly (readonly string[])[];
  content: string;
  sig: string;
}>;

export type VerifiedRemoteMachineStatus = Readonly<{
  eventId: string;
  pubkey: string;
  createdAt: number;
  payload: Readonly<{
    v: number;
    status: "online" | "stopped";
    machineId: string;
    name: string;
    host?: string;
    platform?: string;
    runtimes: readonly string[];
    capabilities?: RemoteMachineCapabilities;
    routes: readonly RemoteMachineRoute[];
    agents: readonly Readonly<{ pubkey: string; name?: string }>[];
    publicGuestUrl?: string | null;
    updatedAt: number;
  }>;
}>;

export type RemoteMachineDiscoveryOptions = Readonly<{
  relay?: RelayData;
  communityReader?: CommunityReader;
  refreshIntervalMs?: number;
  isTauri?: () => boolean;
  decryptStatuses?: (
    events: readonly WireStatusEvent[],
  ) => Promise<readonly VerifiedRemoteMachineStatus[]>;
  now?: () => number;
}>;

export type RemoteMachineDiscoveryController = Readonly<{
  refresh: () => Promise<void>;
  stop: () => void;
}>;

type StatusVersion = Readonly<{
  createdAt: number;
  updatedAt: number;
  eventId: string;
}>;

function toEpochMs(ts: number): number {
  return ts >= 1e12 ? ts : ts * 1000;
}

function observedAtMs(status: VerifiedRemoteMachineStatus): number {
  const raw =
    status.payload.updatedAt > 0 ? status.payload.updatedAt : status.createdAt;
  return toEpochMs(raw);
}

/** True when `candidate` supersedes `current` by created_at, then updatedAt, then NIP-01 id tie-break. */
export function isNewerMachineStatus(
  current: StatusVersion | undefined,
  candidate: StatusVersion,
): boolean {
  if (!current) return true;
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }
  return candidate.eventId < current.eventId;
}

/**
 * Drop statuses whose signer may not speak for the machine they name: a key
 * other than the ones bound to that `machineId`. Any key the owner attested
 * can sign a status, so without this an agent's key could claim the owner's
 * machine and point its routes elsewhere. A machine nothing is bound to yet
 * is skipped while more than one key claims it, so a forged status can't win
 * the first binding by racing the real one in the same batch.
 */
export function filterBoundMachineStatuses(
  statuses: readonly VerifiedRemoteMachineStatus[],
): VerifiedRemoteMachineStatus[] {
  const signersById = new Map<string, Set<string>>();
  const allowed = statuses.filter((status) =>
    machineStatusSignerAllowed(status.payload.machineId, status.pubkey),
  );
  for (const status of allowed) {
    const id = status.payload.machineId;
    const signers = signersById.get(id) ?? new Set<string>();
    signers.add(status.pubkey.toLowerCase());
    signersById.set(id, signers);
  }
  return allowed.filter((status) => {
    const id = status.payload.machineId;
    if ((signersById.get(id)?.size ?? 0) <= 1) return true;
    // Several keys: only ones already bound to it, never a first binding.
    return machineHasBoundSigners(id);
  });
}

/** Collapse a batch of verified statuses to the latest event per `machineId`. */
export function selectLatestMachineStatuses(
  statuses: readonly VerifiedRemoteMachineStatus[],
): Map<string, VerifiedRemoteMachineStatus> {
  const latest = new Map<string, VerifiedRemoteMachineStatus>();
  for (const status of statuses) {
    const machineId = status.payload.machineId;
    const existing = latest.get(machineId);
    if (
      !existing ||
      isNewerMachineStatus(
        {
          createdAt: existing.createdAt,
          updatedAt: existing.payload.updatedAt,
          eventId: existing.eventId,
        },
        {
          createdAt: status.createdAt,
          updatedAt: status.payload.updatedAt,
          eventId: status.eventId,
        },
      )
    ) {
      latest.set(machineId, status);
    }
  }
  return latest;
}

function toWireEvent(event: unknown): WireStatusEvent | undefined {
  if (!event || typeof event !== "object") return undefined;
  const raw = event as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.pubkey !== "string" ||
    typeof raw.created_at !== "number" ||
    typeof raw.kind !== "number" ||
    typeof raw.content !== "string" ||
    typeof raw.sig !== "string" ||
    !Array.isArray(raw.tags)
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    pubkey: raw.pubkey,
    created_at: raw.created_at,
    kind: raw.kind,
    tags: raw.tags as readonly (readonly string[])[],
    content: raw.content,
    sig: raw.sig,
  };
}

function collectReadySessions(
  relay: RelayData | undefined,
  communityReader: CommunityReader | undefined,
): { viewer: string | undefined; sessions: RelaySession[] } {
  const account = communityReader?.snapshot();
  const active = relay?.snapshot();
  const viewer = account?.viewer ?? active?.viewer;
  if (!viewer) return { viewer: undefined, sessions: [] };

  const seen = new Set<RelaySession>();
  const sessions: RelaySession[] = [];
  const add = (session: RelaySession | undefined) => {
    if (!session || seen.has(session)) return;
    seen.add(session);
    sessions.push(session);
  };

  if (
    active?.status === "ready" &&
    !active.cached &&
    active.viewer === viewer
  ) {
    add(active.session);
  }

  if (communityReader && account?.viewer === viewer) {
    for (const membership of account.memberships) {
      let communityOrigin: string;
      try {
        communityOrigin = communityDestination(membership.id).url;
      } catch {
        continue;
      }
      const retained = communityReader.retained({ viewer, communityOrigin });
      if (
        retained?.status === "ready" &&
        !retained.cached &&
        retained.viewer === viewer
      ) {
        add(retained.session);
      }
    }
  }

  return { viewer, sessions };
}

type DiscoveryRelaySource = Readonly<{
  relay?: RelayData | undefined;
  communityReader?: CommunityReader | undefined;
}>;

const activeDiscoverySources = new Set<DiscoveryRelaySource>();

function collectReadyRelayUrls(
  relay: RelayData | undefined,
  communityReader: CommunityReader | undefined,
): readonly string[] {
  const account = communityReader?.snapshot();
  const active = relay?.snapshot();
  const viewer = account?.viewer ?? active?.viewer;
  if (!viewer) return [];
  const urls = new Set<string>();
  const add = (origin: string | undefined) => {
    if (!origin) return;
    try {
      urls.add(relayAddress(origin));
    } catch {
      // Ignore malformed origins.
    }
  };
  if (
    active?.status === "ready" &&
    !active.cached &&
    active.viewer === viewer
  ) {
    add(active.origin);
  }
  if (communityReader && account?.viewer === viewer) {
    for (const membership of account.memberships) {
      let communityOrigin: string;
      try {
        communityOrigin = communityDestination(membership.id).url;
      } catch {
        continue;
      }
      const retained = communityReader.retained({ viewer, communityOrigin });
      if (
        retained?.status === "ready" &&
        !retained.cached &&
        retained.viewer === viewer
      ) {
        add(communityOrigin);
      }
    }
  }
  return [...urls];
}

/** Connected community relay `wss://` URLs currently monitored for machine discovery. */
export function activeDiscoveryRelayUrls(): readonly string[] {
  const urls = new Set<string>();
  for (const source of activeDiscoverySources) {
    for (const url of collectReadyRelayUrls(
      source.relay,
      source.communityReader,
    )) {
      urls.add(url);
    }
  }
  return [...urls];
}

function sendMachineAttestRpc({
  url,
  token,
  auth,
  relays,
  allowLoopbackTunnel,
  timeoutMs,
  WebSocketImpl,
}: {
  url: string;
  token: string;
  auth: readonly string[];
  relays: readonly string[];
  allowLoopbackTunnel: boolean;
  timeoutMs: number;
  WebSocketImpl: new (url: string) => WebSocket;
}): Promise<boolean> {
  const tunnelled = allowLoopbackTunnel && LOOPBACK_TUNNEL_URL.test(url);
  const parsed = tunnelled ? { url, token: undefined } : parseMachineInput(url);
  if ("error" in parsed && parsed.error) return Promise.resolve(false);
  const cleanUrl = parsed.url;
  const cleanToken = (parsed.token ?? token).trim();

  return new Promise<boolean>((resolve) => {
    let ws: WebSocket;
    let settled = false;
    let nextId = 1;
    const pending = new Map<
      number,
      { resolve(value: unknown): void; reject(reason: Error): void }
    >();

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const entry of pending.values()) entry.reject(new Error("closed"));
      pending.clear();
      try {
        ws?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    try {
      ws = new WebSocketImpl(cleanUrl);
    } catch {
      finish(false);
      return;
    }

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<unknown>((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          pending.delete(id);
          rej(error instanceof Error ? error : new Error(String(error)));
        }
      });

    ws.onmessage = (event) => {
      let msg: { id?: number; result?: unknown; error?: string };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(msg.result);
    };

    ws.onopen = () => {
      void (async () => {
        try {
          if (cleanToken) {
            await rpc("auth", { token: cleanToken });
          }
          let anyOk = false;
          for (const relay of relays) {
            try {
              await rpc("machine.attest", { auth, relay });
              anyOk = true;
            } catch {
              // Keep trying remaining relays; older hosts or restricted allowCommunities fail cleanly.
            }
          }
          finish(anyOk);
        } catch {
          finish(false);
        }
      })();
    };

    ws.onclose = () => finish(false);
  });
}

/**
 * Best-effort zero-agent discovery attestation for an explicitly added/saved
 * admin machine. Signs a `kind=30003`-scoped NIP-OA proof via the native
 * signer and calls `machine.attest { auth, relay }` on the host. Never call
 * from passive/background probes; never throws and silently ignores older
 * hosts that do not support `machine.attest`.
 */
export async function attestRemoteMachineDiscovery({
  machine,
  machinePubkey,
  url,
  allowLoopbackTunnel = false,
  relayUrls,
  timeoutMs = 10_000,
  isTauri = defaultIsTauri,
  prepareAuth,
  WebSocketImpl = WebSocket,
}: {
  machine: Pick<RemoteMachine, "id" | "url" | "routes" | "token">;
  machinePubkey: string;
  url?: string;
  allowLoopbackTunnel?: boolean;
  relayUrls?: readonly string[];
  timeoutMs?: number;
  isTauri?: () => boolean;
  prepareAuth?: (pubkey: string) => Promise<readonly string[]>;
  WebSocketImpl?: new (url: string) => WebSocket;
}): Promise<boolean> {
  try {
    if (!isTauri()) return false;
    const cleanPubkey = machinePubkey.trim().toLowerCase();
    if (!HEX64.test(cleanPubkey)) return false;
    const relays = [...new Set(relayUrls ?? activeDiscoveryRelayUrls())].filter(
      (r) => /^wss?:\/\/[^\s#]+$/.test(r),
    );
    if (relays.length === 0) return false;
    const auth = prepareAuth
      ? await prepareAuth(cleanPubkey)
      : await invoke<string[]>(
          "identity_prepare_machine_discovery_authorization",
          { machinePubkey: cleanPubkey },
        );
    if (
      !Array.isArray(auth) ||
      auth.length !== 4 ||
      auth[0] !== "auth" ||
      typeof auth[1] !== "string" ||
      !HEX64.test(auth[1]) ||
      auth[2] !== DISCOVERY_AUTH_CONDITION ||
      typeof auth[3] !== "string" ||
      !HEX128.test(auth[3])
    ) {
      return false;
    }
    const candidates = url
      ? [{ url, allowLoopbackTunnel }]
      : (await resolveMachineWebSocketCandidates(machine)).map((candidate) => ({
          url: candidate.url,
          allowLoopbackTunnel: candidate.routeType !== "wss",
        }));
    for (const candidate of candidates) {
      const ok = await sendMachineAttestRpc({
        url: candidate.url,
        token: machine.token,
        auth,
        relays,
        allowLoopbackTunnel: candidate.allowLoopbackTunnel,
        timeoutMs,
        WebSocketImpl,
      });
      if (ok) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function defaultDecryptStatuses(
  events: readonly WireStatusEvent[],
): Promise<readonly VerifiedRemoteMachineStatus[]> {
  return invoke<VerifiedRemoteMachineStatus[]>(
    "remote_machine_decrypt_statuses",
    { events },
  );
}

/**
 * Create a Nostr NIP-44 remote-machine discovery loop.
 * Reads kind 30003 `buzz-host-status` events from all connected/retained
 * communities, decrypts and verifies them through the native Tauri host,
 * merges discovered machines into the registry, and sweeps stale discovered
 * machines offline after 120s.
 */
export function createRemoteMachineDiscovery(
  options: RemoteMachineDiscoveryOptions,
): RemoteMachineDiscoveryController {
  const isTauri = options.isTauri ?? defaultIsTauri;
  if (!isTauri()) {
    return {
      refresh: () => Promise.resolve(),
      stop: () => {},
    };
  }

  const refreshIntervalMs =
    options.refreshIntervalMs ?? DISCOVERY_REFRESH_INTERVAL_MS;
  const decryptStatuses = options.decryptStatuses ?? defaultDecryptStatuses;
  const now = options.now ?? (() => Date.now());

  let disposed = false;
  let activeViewer: string | undefined;
  let inFlight: Promise<void> | undefined;
  let inFlightAbort: AbortController | undefined;
  let pendingRefresh = false;
  let scheduledMicrotask = false;
  let stalenessTimer: ReturnType<typeof setTimeout> | undefined;
  const appliedByMachine = new Map<string, StatusVersion>();

  const scheduleStalenessSweep = () => {
    if (stalenessTimer !== undefined) {
      clearTimeout(stalenessTimer);
      stalenessTimer = undefined;
    }
    if (disposed) return;

    const currentNow = now();
    const statuses = remoteMachineStatusesSnapshot();
    let earliestDelay: number | undefined;

    for (const machine of remoteMachinesSnapshot()) {
      if (machine.source !== "discovered") continue;
      const status = statuses[machine.id];
      if (status?.state === "offline" || status?.state === "checking") continue;
      const lastSeen = machine.lastSeen ?? status?.checkedAt;
      if (lastSeen === undefined) continue;
      const delay = lastSeen + DISCOVERY_FRESHNESS_MS + 1 - currentNow;
      if (earliestDelay === undefined || delay < earliestDelay) {
        earliestDelay = delay;
      }
    }

    if (earliestDelay === undefined) return;
    stalenessTimer = setTimeout(
      () => {
        stalenessTimer = undefined;
        // Hidden, no refresh brings heartbeats, so silence isn't a machine
        // going offline. The refresh on return sweeps and schedules again.
        if (disposed || document.visibilityState === "hidden") return;
        sweepStaleDiscoveredMachines(now());
        scheduleStalenessSweep();
      },
      Math.max(1, earliestDelay),
    );
  };

  const applyVerified = (verified: readonly VerifiedRemoteMachineStatus[]) => {
    const latestByMachine = selectLatestMachineStatuses(
      filterBoundMachineStatuses(verified),
    );
    const currentNow = now();

    for (const [machineId, status] of latestByMachine) {
      const version: StatusVersion = {
        createdAt: status.createdAt,
        updatedAt: status.payload.updatedAt,
        eventId: status.eventId,
      };
      const previous = appliedByMachine.get(machineId);
      const isSameEvent = previous?.eventId === version.eventId;
      if (
        previous &&
        !isSameEvent &&
        !isNewerMachineStatus(previous, version)
      ) {
        continue;
      }
      if (
        !acceptMachineStatusSigner(
          machineId,
          status.pubkey,
          status.payload.agents.map((agent) => agent.pubkey),
        )
      ) {
        continue;
      }
      appliedByMachine.set(machineId, version);
      const observedAt = observedAtMs(status);
      const merged = mergeDiscoveredMachine({
        machineId,
        name: status.payload.name,
        routes: status.payload.routes,
        ...(status.payload.platform !== undefined
          ? { platform: status.payload.platform }
          : {}),
        ...(status.payload.host !== undefined
          ? { host: status.payload.host }
          : {}),
        runtimes: status.payload.runtimes,
        ...(status.payload.capabilities !== undefined
          ? { capabilities: status.payload.capabilities }
          : {}),
        ...(status.payload.publicGuestUrl !== undefined
          ? { publicGuestUrl: status.payload.publicGuestUrl }
          : {}),
        agents: status.payload.agents,
        lastSeen: observedAt,
        signer: status.pubkey,
      });
      if (merged) {
        updateDiscoveredMachineStatus(merged.id, {
          status: status.payload.status,
          observedAt,
          agentCount: status.payload.agents.length,
          now: currentNow,
        });
      }
    }
  };

  const runOnce = async () => {
    if (disposed) return;
    const { viewer, sessions } = collectReadySessions(
      options.relay,
      options.communityReader,
    );
    if (viewer !== activeViewer) {
      activeViewer = viewer;
      appliedByMachine.clear();
    }
    if (!viewer || sessions.length === 0) {
      sweepStaleDiscoveredMachines(now());
      scheduleStalenessSweep();
      return;
    }

    const filter: ReadFilter = {
      kinds: [DISCOVERY_STATUS_KIND],
      "#k": [DISCOVERY_STATUS_TOPIC],
      "#p": [viewer],
      limit: MAX_CANDIDATE_EVENTS,
    };

    const controller = new AbortController();
    inFlightAbort = controller;
    try {
      const results = await Promise.allSettled(
        sessions.map((session) =>
          session.read([filter], { signal: controller.signal }),
        ),
      );
      if (disposed || controller.signal.aborted) return;

      const byId = new Map<string, WireStatusEvent>();
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        for (const event of result.value) {
          const wire = toWireEvent(event);
          if (wire && !byId.has(wire.id)) byId.set(wire.id, wire);
        }
      }

      if (byId.size > 0) {
        const candidates = [...byId.values()]
          .sort(
            (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
          )
          .slice(0, MAX_CANDIDATE_EVENTS);
        try {
          const verified = await decryptStatuses(candidates);
          if (
            !disposed &&
            !controller.signal.aborted &&
            viewer === activeViewer
          ) {
            applyVerified(verified);
          }
        } catch {
          // Native decrypt/verification errors are non-fatal; retry next cycle.
        }
      }
    } finally {
      if (inFlightAbort === controller) inFlightAbort = undefined;
      if (!disposed) {
        sweepStaleDiscoveredMachines(now());
        scheduleStalenessSweep();
      }
    }
  };

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (inFlight) {
      pendingRefresh = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        await runOnce();
      } finally {
        inFlight = undefined;
      }
      if (pendingRefresh && !disposed) {
        pendingRefresh = false;
        await refresh();
      }
    })();
    return inFlight;
  };

  const scheduleRefresh = () => {
    if (disposed || scheduledMicrotask) return;
    scheduledMicrotask = true;
    void Promise.resolve().then(() => {
      scheduledMicrotask = false;
      if (!disposed) void refresh();
    });
  };

  const source: DiscoveryRelaySource = {
    relay: options.relay,
    communityReader: options.communityReader,
  };
  activeDiscoverySources.add(source);

  const unsubRelay = options.relay?.subscribe(scheduleRefresh);
  const unsubCommunities = options.communityReader?.subscribe(scheduleRefresh);
  const stopRefreshing = visibleInterval(
    () => void refresh(),
    refreshIntervalMs,
  );

  void refresh();

  return {
    refresh,
    stop() {
      if (disposed) return;
      disposed = true;
      activeDiscoverySources.delete(source);
      pendingRefresh = false;
      stopRefreshing();
      if (stalenessTimer !== undefined) {
        clearTimeout(stalenessTimer);
        stalenessTimer = undefined;
      }
      inFlightAbort?.abort();
      inFlightAbort = undefined;
      unsubRelay?.();
      unsubCommunities?.();
    },
  };
}

/** Start remote-machine Nostr discovery and return a disposer that stops it. */
export function startRemoteMachineDiscovery(
  options: RemoteMachineDiscoveryOptions,
): () => void {
  return createRemoteMachineDiscovery(options).stop;
}
