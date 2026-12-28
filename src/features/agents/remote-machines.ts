import { freezeArray } from "../../shared/freeze-array";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  answeredByAnother,
  irohTunnelDisconnect,
  irohTunnelEndpoint,
  irohTunnelPath,
  type MachinePathKind,
  type MachineRouteType,
} from "./iroh-tunnel";
import {
  MachineRpcError,
  connectMachine,
  machineConnection,
  pruneMachineConnections,
} from "./machine-connection";

export const REMOTE_MACHINES_KEY = "local.buzz-host.machines.v1";
export const REMOTE_AGENT_HOSTS_KEY = "local.buzz-host.agent-hosts.v1";
/** machineId → the Nostr keys allowed to publish that machine's status. */
export const MACHINE_SIGNERS_KEY = "local.buzz-host.machine-signers.v1";
export const ACTIVE_MACHINE_KEY = "local.buzz-host.active-machine.v1";
export const LEGACY_URL_KEY = "local.buzz-host.url";
export const LEGACY_TOKEN_KEY = "local.buzz-host.token";
export const REMOTE_MACHINES_CHANGED = "buzz-host:machines-changed";
export const REMOTE_AGENT_HOSTS_CHANGED = "buzz-host:agent-hosts-changed";
export const SELF_HOSTED_TYPE_KEY = "local.buzz-host/omarchy";
export const DISCOVERY_FRESHNESS_MS = 120_000;

export type RemoteMachineRoute =
  | Readonly<{ type: "wss"; url: string }>
  | Readonly<{ type: "iroh"; nodeId: string; endpointAddr?: string }>;

export type RemoteMachineSource = "manual" | "discovered";

export type RemoteMachineCapabilities = Readonly<{
  desktop?: boolean;
  docker?: boolean;
  /** buzz-host can list and read files over `fs.list`/`fs.read`. Older hosts
   * omit it, so absence is not proof the capability is missing. */
  fs?: boolean;
  /** buzz-host can create, write, rename, and delete entries over
   * `fs.write`/`fs.mkdir`/`fs.rename`/`fs.delete`. Older hosts omit it, so
   * absence is not proof the capability is missing. */
  fsWrite?: boolean;
  /** buzz-host lets its owner list and approve iroh gateway devices over
   * `gateway.devices.*`. Older hosts omit it and don't have those methods. */
  gatewayDevices?: boolean;
  /** buzz-host lets its owner pair a new device by link / QR code over
   * `gateway.pair.*`. Older hosts omit it and don't have those methods. */
  gatewayPairing?: boolean;
  /** buzz-host can bind a pairing offer to a community member
   * (`gateway.pair.start` with `person`, confirmed by their signature) and
   * lists those offers (`gateway.pair.list`). Older hosts omit it. */
  gatewayPersonPairing?: boolean;
  /** The version of buzz-host's `claude.*` methods, which set up the
   * machine's Claude for its owner. Older hosts omit it and don't have them. */
  claude?: number;
}>;

export type RemoteMachine = Readonly<{
  id: string;
  /** Stable host UUID reported by `hello.machineId` and Nostr discovery. */
  machineId?: string;
  name: string;
  /** Primary wss:// URL (mirrors the first `wss` route, or empty for iroh-only machines). */
  url: string;
  token: string;
  routes: readonly RemoteMachineRoute[];
  source: RemoteMachineSource;
  platform?: string;
  host?: string;
  role?: "admin" | "guest" | undefined;
  runtimes?: readonly string[];
  capabilities?: RemoteMachineCapabilities;
  publicGuestUrl?: string | null;
  lastSeen?: number;
  /** The iroh node a `hello` over this machine's TLS-checked wss URL named
   * (`irohNodeId`): the only node an invite's iroh route may point it at. */
  pinnedIrohNodeId?: string;
  /** Added over an invite's iroh route alone, with no TLS-checked name: what
   * its `hello` says (name, machine id, role) is only its own claim. */
  unverified?: true | undefined;
  /** The keys the machine at this card's own address reported in an admin
   * `hello`: its discovery key and its agents'. They speak for this card
   * only. */
  reported?: ReportedKeys | undefined;
  /** Whether this card is the machine whose signed statuses name that id, once
   * checked (see `checkFoundMachine`), or no answer when Buzz couldn't tell.
   * An id alone is only this card's word. */
  checkedId?: CheckedId | undefined;
}>;

type CheckedId = Readonly<{ machineId: string; same?: boolean }>;

type ReportedKeys = Readonly<{
  machineId: string;
  machinePubkey: string;
  keys: readonly string[];
}>;

export type RemoteMachineStatus = Readonly<{
  state: "idle" | "checking" | "online" | "offline";
  error?: string;
  agentCount?: number;
  checkedAt?: number;
  /** The route the last successful check connected over. */
  activeRoute?: MachineRouteType;
  /** How that connection carries data, once measured: `direct` for a wss
   * route and for an Iroh connection on a direct IP path, `relay` for an
   * Iroh connection through its relay server. Absent until measured. */
  activePath?: MachinePathKind;
  /** The Iroh connection's round-trip estimate, when measured. */
  rttMs?: number;
}>;

export type RemoteMachineProbeResult = Readonly<{
  machineId?: string;
  /** The host's dedicated discovery signing key (returned to admins in `hello`). */
  machinePubkey?: string;
  /** The Iroh key it says it answers at (newer buzz-host). */
  irohNodeId?: string;
  /** It let this token in, not only the person's tailnet login. */
  tokenId?: string;
  platform?: string;
  host?: string;
  role?: "admin" | "guest";
  runtimes?: readonly string[];
  capabilities?: RemoteMachineCapabilities;
  publicGuestUrl?: string | null;
  agents: readonly Readonly<{ pubkey: string; name?: string }>[];
}>;

export type ParsedMachineInput = Readonly<{
  url: string;
  token: string | undefined;
  error?: string;
}>;

const EMPTY_MACHINES: readonly RemoteMachine[] = Object.freeze([]);
const EMPTY_AGENT_HOSTS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_STATUSES: Readonly<Record<string, RemoteMachineStatus>> =
  Object.freeze({});

/** Derive a friendly machine name from a wss:// host URL (e.g. omarchy.tail.ts.net -> Omarchy). */
export function deriveMachineName(url: string): string {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!hostname) return "Remote machine";
    if (parsed.protocol === "ws:" && LOOPBACK_HOSTS.has(parsed.hostname))
      return "This computer";
    if (/^\d+(?:\.\d+){3}$/.test(hostname) || hostname.includes(":")) {
      return hostname;
    }
    const first = hostname.split(".")[0] ?? hostname;
    const words = first.split(/[-_]+/).filter(Boolean);
    if (!words.length) return hostname;
    return words
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  } catch {
    return "Remote machine";
  }
}

/** Human-readable OS label from Node `process.platform`. */
export function formatPlatformLabel(platform: string | undefined): string {
  if (!platform) return "";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return platform;
}

/** First configured `wss` route URL for a machine (or legacy `machine.url`). */
export function primaryWssUrl(
  machine: Pick<RemoteMachine, "url" | "routes">,
): string {
  for (const route of machine.routes) {
    if (route.type === "wss" && route.url) return route.url;
  }
  return machine.url;
}

/**
 * Resolve the best connection route in priority order.
 * Prefers `iroh` when the native bridge is available; otherwise chooses `wss`.
 */
export function preferredRoute(
  machine: Pick<RemoteMachine, "routes">,
  options?: { irohAvailable?: boolean },
): RemoteMachineRoute | undefined {
  if (options?.irohAvailable) {
    const iroh = machine.routes.find((route) => route.type === "iroh");
    if (iroh) return iroh;
  }
  const wss = machine.routes.find((route) => route.type === "wss");
  if (wss) return wss;
  return machine.routes[0];
}

/** Hosts that name this computer. `ws://` is allowed only to these. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * True when moving a machine from `from` to `to` would trade `wss://` for
 * plaintext `ws://`. Buzz never does that silently: the token was shared
 * over TLS and must not start travelling in the clear.
 */
export function isInsecureDowngrade(from: string, to: string): boolean {
  return /^wss:\/\//i.test(from.trim()) && /^ws:\/\//i.test(to.trim());
}

/**
 * Parse a Server URL or 1-paste pairing link (`wss://host/_buzz-host#token=bha_...`).
 * Other computers need `wss://`. This computer may also use plaintext
 * `ws://127.0.0.1:<port>` (or `localhost` / `[::1]`), saved as `127.0.0.1`
 * because Buzz's WebView CSP permits only that plaintext WebSocket origin.
 */
export function parseMachineInput(raw: string): ParsedMachineInput {
  const text = String(raw ?? "").trim();
  if (!text)
    return {
      url: "",
      token: undefined,
      error: "Enter a pairing link or machine address.",
    };
  const hashIndex = text.indexOf("#");
  let base = text;
  let token: string | undefined;
  if (hashIndex >= 0) {
    base = text.slice(0, hashIndex).trim();
    const fragment = text.slice(hashIndex + 1);
    const params = new URLSearchParams(fragment);
    const parsedToken = params.get("token")?.trim();
    if (parsedToken) token = parsedToken;
  }
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return {
      url: base,
      token,
      error: "Enter a valid wss:// URL (or paste a pairing link).",
    };
  }
  if (parsed.protocol === "ws:") {
    if (
      !LOOPBACK_HOSTS.has(parsed.hostname) ||
      !parsed.port ||
      parsed.username ||
      parsed.password
    ) {
      return {
        url: base,
        token,
        error:
          "Use wss:// for other computers. Plain ws:// works only for this computer, as ws://127.0.0.1:<port>.",
      };
    }
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return {
      url: `ws://127.0.0.1:${parsed.port}${path}${parsed.search}`,
      token,
    };
  }
  if (parsed.protocol !== "wss:") {
    return {
      url: base,
      token,
      error:
        "Server URL must start with wss:// (or ws://127.0.0.1:<port> for this computer).",
    };
  }
  return { url: base, token };
}

function normalizeRoute(raw: unknown): RemoteMachineRoute | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.type === "wss") {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url) return null;
    return Object.freeze({ type: "wss", url });
  }
  if (item.type === "iroh") {
    const nodeId = typeof item.nodeId === "string" ? item.nodeId.trim() : "";
    if (!nodeId) return null;
    const endpointAddr =
      typeof item.endpointAddr === "string" && item.endpointAddr.trim()
        ? item.endpointAddr.trim()
        : undefined;
    return Object.freeze({
      type: "iroh",
      nodeId,
      ...(endpointAddr ? { endpointAddr } : {}),
    });
  }
  return null;
}

function normalizeRoutes(
  rawRoutes: unknown,
  fallbackUrl: string,
): readonly RemoteMachineRoute[] {
  const routes: RemoteMachineRoute[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawRoutes)) {
    for (const entry of rawRoutes) {
      const normalized = normalizeRoute(entry);
      if (!normalized) continue;
      const key =
        normalized.type === "wss"
          ? `wss:${normalized.url}`
          : `iroh:${normalized.nodeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push(normalized);
    }
  }
  if (fallbackUrl && !routes.some((route) => route.type === "wss")) {
    routes.push(Object.freeze({ type: "wss", url: fallbackUrl }));
  }
  return Object.freeze(routes);
}

function normalizeCapabilities(
  raw: unknown,
): RemoteMachineCapabilities | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Record<string, unknown>;
  const desktop = typeof item.desktop === "boolean" ? item.desktop : undefined;
  const docker = typeof item.docker === "boolean" ? item.docker : undefined;
  const fs = typeof item.fs === "boolean" ? item.fs : undefined;
  const fsWrite = typeof item.fsWrite === "boolean" ? item.fsWrite : undefined;
  const gatewayDevices =
    typeof item.gatewayDevices === "boolean" ? item.gatewayDevices : undefined;
  const gatewayPairing =
    typeof item.gatewayPairing === "boolean" ? item.gatewayPairing : undefined;
  const gatewayPersonPairing =
    typeof item.gatewayPersonPairing === "boolean"
      ? item.gatewayPersonPairing
      : undefined;
  const claude = typeof item.claude === "number" ? item.claude : undefined;
  if (
    desktop === undefined &&
    docker === undefined &&
    fs === undefined &&
    fsWrite === undefined &&
    gatewayDevices === undefined &&
    gatewayPairing === undefined &&
    gatewayPersonPairing === undefined &&
    claude === undefined
  )
    return undefined;
  return Object.freeze({
    ...(desktop !== undefined ? { desktop } : {}),
    ...(docker !== undefined ? { docker } : {}),
    ...(fs !== undefined ? { fs } : {}),
    ...(fsWrite !== undefined ? { fsWrite } : {}),
    ...(gatewayDevices !== undefined ? { gatewayDevices } : {}),
    ...(gatewayPairing !== undefined ? { gatewayPairing } : {}),
    ...(gatewayPersonPairing !== undefined ? { gatewayPersonPairing } : {}),
    ...(claude !== undefined ? { claude } : {}),
  });
}

function normalizeRuntimes(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clean = [
    ...new Set(
      raw
        // buzz-host's hello names each with whether it is installed there.
        .map((entry) =>
          (entry as { available?: unknown } | null)?.available === false
            ? undefined
            : ((entry as { id?: unknown } | null)?.id ?? entry),
        )
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
  return clean.length ? Object.freeze(clean) : undefined;
}

function isSshRoute(route: unknown): boolean {
  return (route as { type?: unknown } | null)?.type === "ssh";
}

function hasSshRoute(machine: unknown): boolean {
  const routes = (machine as { routes?: unknown } | null)?.routes;
  return Array.isArray(routes) && routes.some(isSshRoute);
}

function normalizeReported(raw: unknown): ReportedKeys | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Record<string, unknown>;
  const machineId =
    typeof item.machineId === "string" ? item.machineId.trim() : "";
  const [machinePubkey] = cleanPubkeys([item.machinePubkey]);
  if (!machineId || !machinePubkey) return undefined;
  const keys = cleanPubkeys(Array.isArray(item.keys) ? item.keys : []);
  return Object.freeze({ machineId, machinePubkey, keys });
}

function normalizeCheckedId(raw: unknown): CheckedId | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { machineId, same } = raw as Record<string, unknown>;
  return typeof machineId === "string" && machineId
    ? Object.freeze({
        machineId,
        ...(typeof same === "boolean" ? { same } : {}),
      })
    : undefined;
}

function normalizeMachine(raw: unknown): RemoteMachine | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  // Older versions reached some machines over SSH, with `url` as the local
  // forward. Never dial that port again: its owner would get the token.
  const rawUrl =
    typeof item.url === "string" && !hasSshRoute(item) ? item.url.trim() : "";
  const routes = normalizeRoutes(item.routes, rawUrl);
  // A machine whose only route was SSH stays listed, without a route.
  const routeless = Array.isArray(item.routes) && item.routes.every(isSshRoute);
  if (!id || (routes.length === 0 && !routeless)) return null;
  const wssRoute = routes.find((route) => route.type === "wss");
  const url = rawUrl || wssRoute?.url || "";
  const name =
    typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : url
        ? deriveMachineName(url)
        : "Remote machine";
  const token = typeof item.token === "string" ? item.token.trim() : "";
  const source: RemoteMachineSource =
    item.source === "discovered" ? "discovered" : "manual";
  const machineId =
    typeof item.machineId === "string" && item.machineId.trim()
      ? item.machineId.trim()
      : undefined;
  const platform =
    typeof item.platform === "string" && item.platform.trim()
      ? item.platform.trim()
      : undefined;
  const host =
    typeof item.host === "string" && item.host.trim()
      ? item.host.trim()
      : undefined;
  const role =
    item.role === "admin" || item.role === "guest" ? item.role : undefined;
  const runtimes = normalizeRuntimes(item.runtimes);
  const capabilities = normalizeCapabilities(item.capabilities);
  const publicGuestUrl =
    typeof item.publicGuestUrl === "string"
      ? item.publicGuestUrl
      : item.publicGuestUrl === null
        ? null
        : undefined;
  const lastSeen =
    typeof item.lastSeen === "number" && Number.isFinite(item.lastSeen)
      ? item.lastSeen
      : undefined;
  const pinnedIrohNodeId =
    typeof item.pinnedIrohNodeId === "string" &&
    /^[0-9a-f]{64}$/i.test(item.pinnedIrohNodeId.trim())
      ? item.pinnedIrohNodeId.trim().toLowerCase()
      : undefined;
  const unverified = item.unverified === true;
  const reported = normalizeReported(item.reported);
  const checkedId = normalizeCheckedId(item.checkedId);
  return Object.freeze({
    id,
    ...(machineId ? { machineId } : {}),
    name,
    url,
    token,
    routes,
    source,
    ...(platform ? { platform } : {}),
    ...(host ? { host } : {}),
    ...(role ? { role } : {}),
    ...(runtimes ? { runtimes } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(publicGuestUrl !== undefined ? { publicGuestUrl } : {}),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
    ...(pinnedIrohNodeId ? { pinnedIrohNodeId } : {}),
    ...(unverified ? { unverified: true as const } : {}),
    ...(reported ? { reported } : {}),
    ...(checkedId ? { checkedId } : {}),
  });
}

function storage(): Storage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function dispatchLocalEvent(name: string) {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(name));
  } catch {
    // Ignore environments without CustomEvent support.
  }
}

let cachedMachinesRaw: string | null | undefined;
let cachedLegacyUrlRaw: string | null | undefined;
let cachedLegacyTokenRaw: string | null | undefined;
let cachedMachines: readonly RemoteMachine[] = EMPTY_MACHINES;

function readMachinesFromStorage(): readonly RemoteMachine[] {
  const store = storage();
  if (!store) return EMPTY_MACHINES;
  let raw: string | null = null;
  let legacyUrl: string | null = null;
  let legacyToken: string | null = null;
  try {
    raw = store.getItem(REMOTE_MACHINES_KEY);
    legacyUrl = store.getItem(LEGACY_URL_KEY);
    legacyToken = store.getItem(LEGACY_TOKEN_KEY);
  } catch {
    return EMPTY_MACHINES;
  }
  if (
    raw === cachedMachinesRaw &&
    legacyUrl === cachedLegacyUrlRaw &&
    legacyToken === cachedLegacyTokenRaw
  ) {
    return cachedMachines;
  }

  let machines: RemoteMachine[] = [];
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        for (const entry of parsed) {
          const normalized = normalizeMachine(entry);
          if (!normalized || seen.has(normalized.id)) continue;
          seen.add(normalized.id);
          machines.push(normalized);
        }
        // An older Buzz reads the saved machines too, so drop SSH there as well.
        if (parsed.some(hasSshRoute)) {
          const migrated = JSON.stringify(machines);
          try {
            store.setItem(REMOTE_MACHINES_KEY, migrated);
            raw = migrated;
          } catch {
            // Keep the in-memory migration even when storage is read-only.
          }
        }
      }
    } catch {
      machines = [];
    }
  } else if (legacyUrl?.trim()) {
    const cleanUrl = legacyUrl.trim();
    const cleanToken = legacyToken?.trim() ?? "";
    const migrated = normalizeMachine({
      id: "default",
      name: deriveMachineName(cleanUrl),
      url: cleanUrl,
      token: cleanToken,
      routes: [{ type: "wss", url: cleanUrl }],
      source: "manual",
    });
    if (migrated) {
      machines = [migrated];
      try {
        store.setItem(REMOTE_MACHINES_KEY, JSON.stringify(machines));
        raw = store.getItem(REMOTE_MACHINES_KEY);
      } catch {
        // Keep in-memory migration even when storage is read-only.
      }
    }
  }

  cachedMachinesRaw = raw;
  cachedLegacyUrlRaw = legacyUrl;
  cachedLegacyTokenRaw = legacyToken;
  cachedMachines = machines.length ? Object.freeze(machines) : EMPTY_MACHINES;
  return cachedMachines;
}

function syncLegacyKeys(
  store: Storage,
  machines: readonly RemoteMachine[],
  preferredId?: string,
) {
  const activeId =
    preferredId ??
    (() => {
      try {
        return store.getItem(ACTIVE_MACHINE_KEY)?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();
  const selected =
    (activeId ? machines.find((m) => m.id === activeId) : undefined) ??
    machines[0];
  const url = selected ? primaryWssUrl(selected) : "";
  if (url) {
    store.setItem(LEGACY_URL_KEY, url);
    if (selected?.token) store.setItem(LEGACY_TOKEN_KEY, selected.token);
    else store.removeItem(LEGACY_TOKEN_KEY);
  } else {
    store.removeItem(LEGACY_URL_KEY);
    store.removeItem(LEGACY_TOKEN_KEY);
  }
  cachedLegacyUrlRaw = url || null;
  cachedLegacyTokenRaw = url && selected?.token ? selected.token : null;
}

function writeMachinesToStorage(
  machines: readonly RemoteMachine[],
  preferredId?: string,
) {
  const store = storage();
  if (!store) return;
  const serialized = JSON.stringify(machines);
  store.setItem(REMOTE_MACHINES_KEY, serialized);
  syncLegacyKeys(store, machines, preferredId);
  cachedMachinesRaw = serialized;
  cachedMachines = machines.length
    ? freezeArray([...machines])
    : EMPTY_MACHINES;
  pruneMachineConnections(cachedMachines);
  dispatchLocalEvent(REMOTE_MACHINES_CHANGED);
}

let cachedAgentHostsRaw: string | null | undefined;
let cachedAgentHosts: Readonly<Record<string, string>> = EMPTY_AGENT_HOSTS;

function readAgentHostsFromStorage(): Readonly<Record<string, string>> {
  const store = storage();
  if (!store) return EMPTY_AGENT_HOSTS;
  let raw: string | null = null;
  try {
    raw = store.getItem(REMOTE_AGENT_HOSTS_KEY);
  } catch {
    return EMPTY_AGENT_HOSTS;
  }
  if (raw === cachedAgentHostsRaw) return cachedAgentHosts;
  const next: Record<string, string> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [pubkey, machineId] of Object.entries(parsed)) {
          if (typeof pubkey === "string" && typeof machineId === "string") {
            const cleanPubkey = pubkey.trim().toLowerCase();
            const cleanId = machineId.trim();
            if (cleanPubkey && cleanId) next[cleanPubkey] = cleanId;
          }
        }
      }
    } catch {
      // Ignore corrupt cache; discovery will repopulate it.
    }
  }
  cachedAgentHostsRaw = raw;
  cachedAgentHosts = Object.keys(next).length
    ? Object.freeze(next)
    : EMPTY_AGENT_HOSTS;
  return cachedAgentHosts;
}

function writeAgentHostsToStorage(map: Readonly<Record<string, string>>) {
  const store = storage();
  if (!store) return;
  const serialized = JSON.stringify(map);
  try {
    store.setItem(REMOTE_AGENT_HOSTS_KEY, serialized);
  } catch {
    return;
  }
  cachedAgentHostsRaw = serialized;
  cachedAgentHosts = Object.keys(map).length
    ? Object.freeze({ ...map })
    : EMPTY_AGENT_HOSTS;
  dispatchLocalEvent(REMOTE_AGENT_HOSTS_CHANGED);
}

type MachineSigners = Readonly<{
  /** The host's own discovery key, from an admin `hello`. */
  machinePubkey?: string;
  /** Other keys allowed to publish its status: the first key seen for it,
   * and the agents an allowed status or the host itself listed. */
  keys: readonly string[];
}>;

const MAX_SIGNER_KEYS = 256;
const HEX_PUBKEY = /^[0-9a-f]{64}$/;

function cleanPubkeys(keys: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const clean = key.trim().toLowerCase();
    if (HEX_PUBKEY.test(clean)) out.add(clean);
  }
  return [...out].slice(0, MAX_SIGNER_KEYS);
}

function readMachineSigners(): Readonly<Record<string, MachineSigners>> {
  const store = storage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(MACHINE_SIGNERS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const out: Record<string, MachineSigners> = {};
    for (const [machineId, raw] of Object.entries(parsed)) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      const [machinePubkey] =
        typeof entry.machinePubkey === "string"
          ? cleanPubkeys([entry.machinePubkey])
          : [];
      const keys = cleanPubkeys(Array.isArray(entry.keys) ? entry.keys : []);
      if (!machinePubkey && keys.length === 0) continue;
      out[machineId] = { ...(machinePubkey ? { machinePubkey } : {}), keys };
    }
    return out;
  } catch {
    return {};
  }
}

function writeMachineSigners(machineId: string, entry: MachineSigners): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(
      MACHINE_SIGNERS_KEY,
      JSON.stringify({ ...readMachineSigners(), [machineId]: entry }),
    );
  } catch {
    // Without storage the binding lasts only as long as this check.
  }
}

function forgetMachineSigners(machineId: string): void {
  const { [machineId]: _gone, ...rest } = readMachineSigners();
  try {
    storage()?.setItem(MACHINE_SIGNERS_KEY, JSON.stringify(rest));
  } catch {
    // As when writing them.
  }
}

/** Whether the machine at `card`'s address reported `signer` for `machineId`. */
function reportedOver(
  card: RemoteMachine,
  machineId: string,
  signer: string,
): boolean {
  const { reported } = card;
  return (
    reported?.machineId === machineId &&
    (reported.machinePubkey === signer || reported.keys.includes(signer))
  );
}

/** True once some key is bound to `machineId`. */
export function machineHasBoundSigners(machineId: string): boolean {
  const id = machineId.trim();
  return (
    id in readMachineSigners() ||
    readMachinesFromStorage().some((m) => m.reported?.machineId === id)
  );
}

/** True when `signer` may publish the status of `machineId`: nothing is bound
 * to it yet, or `signer` is one of the keys bound to it or reported over a
 * card (whose status then counts for that card, see `mergeDiscoveredMachine`). */
export function machineStatusSignerAllowed(
  machineId: string,
  signer: string,
): boolean {
  const id = machineId.trim();
  const clean = signer.trim().toLowerCase();
  if (readMachinesFromStorage().some((m) => reportedOver(m, id, clean)))
    return true;
  const entry = readMachineSigners()[id];
  if (!entry) return !machineHasBoundSigners(id);
  return entry.machinePubkey === clean || entry.keys.includes(clean);
}

/** Whether `signer` is a key already bound to `machineId` itself. */
function signerBound(machineId: string, signer: string): boolean {
  const entry = readMachineSigners()[machineId];
  return entry?.machinePubkey === signer || !!entry?.keys.includes(signer);
}

/**
 * Accept a status of `machineId` signed by `signer`, binding the machine to
 * that key the first time one is seen. Returns false for a key that isn't
 * bound to it. The agents an accepted status lists may publish it later too,
 * since a host without an attested machine key publishes with an agent key.
 */
export function acceptMachineStatusSigner(
  machineId: string,
  signer: string,
  listedAgents: readonly string[] = [],
): boolean {
  const cleanId = machineId.trim();
  const [cleanSigner] = cleanPubkeys([signer]);
  if (!cleanId || !cleanSigner) return false;
  if (!machineStatusSignerAllowed(cleanId, cleanSigner)) return false;
  const cards = readMachinesFromStorage().filter((m) =>
    reportedOver(m, cleanId, cleanSigner),
  );
  for (const { id, reported } of cards) {
    if (!reported) continue;
    const keys = cleanPubkeys([...reported.keys, ...listedAgents]);
    if (keys.length !== reported.keys.length)
      updateRemoteMachine(id, { reported: { ...reported, keys } });
  }
  const entry = readMachineSigners()[cleanId];
  // A found card's own signer stays known beside a card that reports it.
  if (cards.length && !signerBound(cleanId, cleanSigner)) return true;
  if (!entry) {
    writeMachineSigners(cleanId, {
      keys: cleanPubkeys([cleanSigner, ...listedAgents]),
    });
    return true;
  }
  const keys = cleanPubkeys([...entry.keys, ...listedAgents]);
  if (keys.length !== entry.keys.length)
    writeMachineSigners(cleanId, { ...entry, keys });
  return true;
}

/** Bind `machineId` to the discovery key its own admin `hello` reported, and
 * to the agents it listed. Replaces any binding learned from statuses. */
function bindMachineKey(
  machineId: string,
  machinePubkey: string,
  agents: readonly string[],
): void {
  const [key] = cleanPubkeys([machinePubkey]);
  if (!key) return;
  writeMachineSigners(machineId, {
    machinePubkey: key,
    keys: cleanPubkeys(agents),
  });
}

/** Bind a machine that is found for the first time to what its own status
 * says. Keys from before can come from a card that only claims its id. */
function bindFoundMachine(
  machineId: string,
  signer: string,
  agents: readonly string[],
): void {
  const [key] = cleanPubkeys([signer]);
  if (!key) return;
  writeMachineSigners(machineId, {
    ...(readMachineSigners()[machineId]?.machinePubkey === key
      ? { machinePubkey: key }
      : {}),
    keys: cleanPubkeys([key, ...agents]),
  });
}

/** True when `signer` is the discovery key that `machineId`'s own `hello`
 * reported over this very card. */
function isMachineKey(
  card: RemoteMachine,
  machineId: string,
  signer: string,
): boolean {
  return (
    card.reported?.machineId === machineId &&
    card.reported.machinePubkey === signer
  );
}

/** The Iroh endpoint id inside an advertised `endpointAddr` (base64url JSON). */
export function irohEndpointId(
  endpointAddr: string | undefined,
): string | undefined {
  if (!endpointAddr) return undefined;
  try {
    const b64 = endpointAddr.trim().replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(atob(b64 + "===".slice((b64.length + 3) % 4)));
    return parsed && typeof parsed.id === "string" && parsed.id
      ? parsed.id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The routes a card holding a token keeps after a status from a key other than
 * the machine's own: its own routes, with only fresh addresses for an Iroh
 * endpoint it already uses. Iroh authenticates the endpoint id, so new
 * addresses for the same id can't send the token anywhere else.
 */
function refreshIrohAddresses(
  existing: readonly RemoteMachineRoute[],
  incoming: readonly RemoteMachineRoute[],
): readonly RemoteMachineRoute[] {
  return existing.map((route) => {
    if (route.type !== "iroh") return route;
    const id = irohEndpointId(route.endpointAddr);
    if (!id) return route;
    const fresh = incoming.find(
      (next) =>
        next.type === "iroh" &&
        next.endpointAddr &&
        irohEndpointId(next.endpointAddr) === id,
    );
    return fresh?.type === "iroh" && fresh.endpointAddr
      ? Object.freeze({ ...route, endpointAddr: fresh.endpointAddr })
      : route;
  });
}

export function remoteMachinesSnapshot(): readonly RemoteMachine[] {
  return readMachinesFromStorage();
}

export function agentHostMapSnapshot(): Readonly<Record<string, string>> {
  return readAgentHostsFromStorage();
}

export function activeMachineIdSnapshot(): string | undefined {
  const store = storage();
  const machines = readMachinesFromStorage();
  if (!machines.length) return undefined;
  try {
    const stored = store?.getItem(ACTIVE_MACHINE_KEY)?.trim();
    if (stored && machines.some((m) => m.id === stored)) return stored;
  } catch {
    // Fall back to first configured machine.
  }
  return machines[0]?.id;
}

/**
 * Mark a machine as the active target for new-agent creation and mirror its
 * wss:// route + token into the legacy keys, which older versions read.
 */
export function selectActiveMachine(id: string): RemoteMachine | undefined {
  const machines = readMachinesFromStorage();
  const target = machines.find((m) => m.id === id);
  if (!target) return undefined;
  const store = storage();
  if (store) {
    try {
      store.setItem(ACTIVE_MACHINE_KEY, target.id);
      syncLegacyKeys(store, machines, target.id);
    } catch {
      // Ignore storage write failures.
    }
  }
  dispatchLocalEvent(REMOTE_MACHINES_CHANGED);
  return target;
}

export function subscribeRemoteMachines(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === REMOTE_MACHINES_KEY ||
      event.key === ACTIVE_MACHINE_KEY ||
      event.key === LEGACY_URL_KEY ||
      event.key === LEGACY_TOKEN_KEY
    ) {
      cachedMachinesRaw = undefined;
      listener();
    }
  };
  const onLocal = () => {
    cachedMachinesRaw = undefined;
    listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(REMOTE_MACHINES_CHANGED, onLocal);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(REMOTE_MACHINES_CHANGED, onLocal);
  };
}

export function subscribeAgentHostMap(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === REMOTE_AGENT_HOSTS_KEY) {
      cachedAgentHostsRaw = undefined;
      listener();
    }
  };
  const onLocal = () => {
    cachedAgentHostsRaw = undefined;
    listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(REMOTE_AGENT_HOSTS_CHANGED, onLocal);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(REMOTE_AGENT_HOSTS_CHANGED, onLocal);
  };
}

function generateMachineId(existing: readonly RemoteMachine[]): string {
  const used = new Set(existing.map((m) => m.id));
  for (let i = 0; i < 8; i++) {
    const candidate =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `m_${crypto.randomUUID().slice(0, 8)}`
        : `m_${Math.random().toString(36).slice(2, 10)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `m_${Date.now().toString(36)}`;
}

export function addRemoteMachine(input: {
  id?: string;
  machineId?: string;
  name?: string;
  url?: string;
  token?: string;
  routes?: readonly RemoteMachineRoute[];
  source?: RemoteMachineSource;
  platform?: string;
  host?: string;
  role?: "admin" | "guest";
  runtimes?: readonly string[];
  capabilities?: RemoteMachineCapabilities;
  publicGuestUrl?: string | null;
  lastSeen?: number;
  pinnedIrohNodeId?: string;
  unverified?: true;
  checkedId?: CheckedId | undefined;
}): RemoteMachine {
  const existing = [...readMachinesFromStorage()];
  const cleanUrl = input.url?.trim() ?? "";
  const routes = input.routes?.length
    ? input.routes
    : cleanUrl
      ? [{ type: "wss" as const, url: cleanUrl }]
      : [];
  const machine = normalizeMachine({
    id: input.id?.trim() || generateMachineId(existing),
    machineId: input.machineId,
    name: input.name?.trim() || (cleanUrl ? deriveMachineName(cleanUrl) : ""),
    url: cleanUrl,
    token: input.token?.trim() ?? "",
    routes,
    source: input.source ?? "manual",
    platform: input.platform,
    host: input.host,
    role: input.role,
    runtimes: input.runtimes,
    capabilities: input.capabilities,
    publicGuestUrl: input.publicGuestUrl,
    lastSeen: input.lastSeen,
    pinnedIrohNodeId: input.pinnedIrohNodeId,
    unverified: input.unverified,
    checkedId: input.checkedId,
  });
  if (!machine?.routes.length)
    throw new Error("Invalid remote machine configuration.");
  existing.push(machine);
  writeMachinesToStorage(existing);
  return machine;
}

export function updateRemoteMachine(
  id: string,
  patch: Partial<Omit<RemoteMachine, "id">>,
): RemoteMachine | undefined {
  const existing = [...readMachinesFromStorage()];
  const index = existing.findIndex((m) => m.id === id);
  if (index < 0) return undefined;
  const current = existing[index];
  if (!current) return undefined;
  let nextRoutes = patch.routes ?? current.routes;
  if (patch.url !== undefined && patch.routes === undefined) {
    const cleanUrl = patch.url.trim();
    const nonWss = current.routes.filter((route) => route.type !== "wss");
    nextRoutes = cleanUrl
      ? [...nonWss, Object.freeze({ type: "wss" as const, url: cleanUrl })]
      : nonWss;
  }
  const nextWss = nextRoutes.find((route) => route.type === "wss")?.url ?? "";
  if (isInsecureDowngrade(primaryWssUrl(current), nextWss))
    throw new Error(
      "This machine was paired over wss://, so Buzz won't switch it to ws://. Add this computer as a separate machine instead.",
    );
  const updated = normalizeMachine({
    ...current,
    // With another token it can be another machine's card.
    ...(patch.token !== undefined && patch.token.trim() !== current.token
      ? { reported: undefined, checkedId: undefined }
      : {}),
    ...patch,
    routes: nextRoutes,
    id,
  });
  if (!updated) throw new Error("Invalid remote machine configuration.");
  existing[index] = updated;
  writeMachinesToStorage(existing);
  return updated;
}

export type DiscoveredMachineInput = Readonly<{
  machineId: string;
  name: string;
  routes: readonly RemoteMachineRoute[];
  platform?: string;
  host?: string;
  runtimes?: readonly string[];
  capabilities?: RemoteMachineCapabilities;
  publicGuestUrl?: string | null;
  agents?: readonly Readonly<{ pubkey: string; name?: string }>[];
  lastSeen?: number;
  /** The key that signed the status. Only the machine's own discovery key,
   * as its admin `hello` reported it, may change the routes of a card that
   * holds a token. */
  signer?: string;
}>;

export function canonicalWssUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const path =
      parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function knownMachineId(machine: RemoteMachine): string | undefined {
  return (
    machine.machineId ??
    (machine.source === "discovered" ? machine.id : undefined)
  );
}

/** What a found machine's own signed status says about where it is. */
type SignedAddresses = Pick<RemoteMachine, "routes" | "publicGuestUrl">;

function signedUrls(signed: SignedAddresses): string[] {
  return [
    ...signed.routes.flatMap((r) => (r.type === "wss" ? [r.url] : [])),
    signed.publicGuestUrl ?? "",
  ].filter((url) => /^wss:\/\//i.test(url));
}

function isTailnetUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".ts.net");
  } catch {
    return false;
  }
}

function sameNamedMachine(a: string, b: string): boolean {
  if (canonicalWssUrl(a) === canonicalWssUrl(b)) return true;
  try {
    const [one, two] = [new URL(a), new URL(b)];
    if (one.protocol !== "wss:" || two.protocol !== "wss:") return false;
    if (one.hostname !== two.hostname) return false;
    // A tailnet name is one computer. Elsewhere, buzz-host's admin address is
    // the root of the name that its shared address has a path on.
    return (
      one.hostname.endsWith(".ts.net") ||
      (one.pathname === "/") !== (two.pathname === "/")
    );
  } catch {
    return false;
  }
}

/** Whether the signed addresses include the one this card is reached at: its
 * `wss` address, whose name TLS checks, or its private link when that's what
 * it uses. What the card's machine says about itself doesn't count. */
function namesCard(
  signed: SignedAddresses,
  card: Pick<RemoteMachine, "url" | "routes">,
  via?: MachineRouteType,
): boolean {
  const url = primaryWssUrl(card);
  if (via === "iroh" || !url) {
    const ids = irohIds(signed.routes);
    return irohIds(card.routes).some((id) => ids.includes(id));
  }
  return signedUrls(signed).some((own) => sameNamedMachine(own, url));
}

function irohIds(routes: readonly RemoteMachineRoute[]): string[] {
  return routes.flatMap((route) => {
    const id =
      route.type === "iroh" ? irohEndpointId(route.endpointAddr) : undefined;
    return id ? [id.toLowerCase()] : [];
  });
}

/** What the check of this card's claim to `machineId` found, if it could tell. */
function checkedSame(
  card: RemoteMachine,
  machineId: string | undefined,
): boolean | undefined {
  return machineId && card.checkedId?.machineId === machineId
    ? card.checkedId.same
    : undefined;
}

/** Whether this is a machine of the person's own: one that a signed status
 * naming them as its owner was found for, or a card added by hand that was
 * checked to be that machine (see `checkFoundMachine`). Its role alone is only
 * what the machine says. */
export function isOwnMachine(card: RemoteMachine): boolean {
  if (card.role === "guest" || card.unverified) return false;
  return (
    card.source === "discovered" ||
    checkedSame(card, knownMachineId(card)) === true
  );
}

/** The card added by hand that may be the same machine as this found one:
 * it reports the same id, and Buzz checked but couldn't tell. Only one that
 * answers: joined, the agents could only be reached there. */
export function possibleSameMachine(
  found: RemoteMachine,
  machines: readonly RemoteMachine[],
  statuses: Readonly<Record<string, RemoteMachineStatus>> = statusMap,
): RemoteMachine | undefined {
  const machineId = knownMachineId(found);
  if (found.source !== "discovered" || !machineId) return undefined;
  return machines.find(
    (m) =>
      m.source === "manual" &&
      m.role !== "guest" &&
      m.machineId === machineId &&
      m.checkedId?.machineId === machineId &&
      m.checkedId.same === undefined &&
      answered(statuses[m.id]),
  );
}

/** Whether the last finished check reached the machine. A new check keeps the
 * error of the one before until it ends. */
function answered(status: RemoteMachineStatus | undefined): boolean {
  if (status?.state === "checking") return !!status.checkedAt && !status.error;
  return status?.state === "online";
}

function machineHasCanonicalUrl(
  machine: RemoteMachine,
  canonicalUrl: string,
): boolean {
  if (!canonicalUrl) return false;
  if (canonicalWssUrl(primaryWssUrl(machine)) === canonicalUrl) return true;
  if (
    machine.publicGuestUrl &&
    canonicalWssUrl(machine.publicGuestUrl) === canonicalUrl
  ) {
    return true;
  }
  return false;
}

function mergeManualRoutes(
  existingWss: string,
  incomingRoutes: readonly RemoteMachineRoute[],
): { url: string; routes: readonly RemoteMachineRoute[] } {
  const incomingWss =
    incomingRoutes.find((route) => route.type === "wss")?.url ?? "";
  if (!existingWss) {
    return { url: incomingWss, routes: incomingRoutes };
  }
  const incomingNonWss = incomingRoutes.filter((route) => route.type !== "wss");
  return {
    url: existingWss,
    routes: normalizeRoutes(
      [...incomingNonWss, { type: "wss" as const, url: existingWss }],
      existingWss,
    ),
  };
}

/**
 * buzz-host access tokens are guest tokens. Only move one onto a tokenless card
 * when both cards use the same WSS listener (or the card has no WSS route);
 * otherwise a tokenless admin card (e.g. tailnet Serve on `:8447`) would start
 * authenticating as a guest over Iroh.
 */
export function canAdoptToken(
  card: Pick<RemoteMachine, "url" | "routes" | "token">,
  donor: Pick<RemoteMachine, "url" | "routes" | "token">,
): boolean {
  if (card.token || !donor.token) return false;
  const cardWss = canonicalWssUrl(primaryWssUrl(card));
  return !cardWss || cardWss === canonicalWssUrl(primaryWssUrl(donor));
}

/** Whether `card` is the machine that `found` was found for. */
function isSameMachine(
  card: RemoteMachine,
  found: RemoteMachine,
  via?: MachineRouteType,
): boolean {
  return (
    checkedSame(card, knownMachineId(found)) === true ||
    namesCard(found, card, via)
  );
}

/**
 * Fold any `source: "discovered"` duplicate entries that share `machineId` into
 * the kept card (`keepId`), preserving the kept card's manual identity/URL while
 * absorbing routes, token (when missing), metadata, active selection, and agent
 * host mappings. Only a card known to be that machine absorbs one (see
 * `isSameMachine`). A duplicate holding a token the kept card can't adopt (see
 * `canAdoptToken`) is promoted to a separate manual card instead of being
 * dropped, so the token is neither lost nor moved onto another listener.
 */
function consolidateDiscoveredDuplicates(
  keepId: string,
  machineId: string,
  via?: MachineRouteType,
): RemoteMachine | undefined {
  const cleanMachineId = machineId.trim();
  const machines = readMachinesFromStorage();
  const keepIndex = machines.findIndex((m) => m.id === keepId);
  if (keepIndex < 0) return undefined;
  let kept = machines[keepIndex];
  if (!kept || !cleanMachineId) return kept;

  const keeper = kept;
  const duplicates = machines.filter(
    (m) =>
      m.id !== keepId &&
      m.source === "discovered" &&
      knownMachineId(m) === cleanMachineId &&
      isSameMachine(keeper, m, via),
  );
  if (duplicates.length === 0) return kept;

  const duplicateIds = new Set<string>();
  const promoted = new Map<string, RemoteMachine>();
  for (const dup of duplicates) {
    if (dup.token && dup.token !== kept.token && !canAdoptToken(kept, dup)) {
      const asManual = normalizeMachine({
        ...dup,
        machineId: cleanMachineId,
        source: "manual",
      });
      if (asManual) promoted.set(dup.id, asManual);
      continue;
    }
    duplicateIds.add(dup.id);
    // A discovered card's routes came from statuses, which never change the
    // routes of a card that holds a token.
    const keptToken = kept.token || dup.token;
    const mergedRoutes = keptToken
      ? kept.token
        ? {
            url: kept.url,
            routes: refreshIrohAddresses(kept.routes, dup.routes),
          }
        : // Adopting the duplicate's token: keep the routes it was used with.
          { url: primaryWssUrl(dup) || kept.url, routes: dup.routes }
      : kept.source === "manual"
        ? mergeManualRoutes(primaryWssUrl(kept), [
            ...dup.routes.filter((r) => r.type !== "wss"),
            ...kept.routes,
          ])
        : {
            url: primaryWssUrl(kept) || primaryWssUrl(dup),
            routes: normalizeRoutes(
              [...kept.routes, ...dup.routes],
              primaryWssUrl(kept) || primaryWssUrl(dup),
            ),
          };
    const nextLastSeen =
      kept.lastSeen !== undefined && dup.lastSeen !== undefined
        ? Math.max(kept.lastSeen, dup.lastSeen)
        : (kept.lastSeen ?? dup.lastSeen);
    const merged = normalizeMachine({
      ...kept,
      machineId: cleanMachineId,
      url: mergedRoutes.url,
      routes: mergedRoutes.routes,
      token: kept.token || dup.token,
      reported: kept.token || !dup.token ? kept.reported : dup.reported,
      platform: kept.platform ?? dup.platform,
      host: kept.host ?? dup.host,
      runtimes: kept.runtimes ?? dup.runtimes,
      capabilities: kept.capabilities ?? dup.capabilities,
      publicGuestUrl:
        kept.publicGuestUrl !== undefined
          ? kept.publicGuestUrl
          : dup.publicGuestUrl,
      ...(nextLastSeen !== undefined ? { lastSeen: nextLastSeen } : {}),
    });
    if (merged) kept = merged;
  }

  const nextMachines = machines
    .filter((m) => !duplicateIds.has(m.id))
    .map((m) => (m.id === keepId ? kept : (promoted.get(m.id) ?? m)));

  const store = storage();
  let preferredId: string | undefined;
  if (store) {
    try {
      const currentActive = store.getItem(ACTIVE_MACHINE_KEY)?.trim();
      if (currentActive && duplicateIds.has(currentActive)) {
        store.setItem(ACTIVE_MACHINE_KEY, keepId);
        preferredId = keepId;
      }
    } catch {
      // Ignore storage errors.
    }
  }
  writeMachinesToStorage(nextMachines, preferredId);

  const hosts = readAgentHostsFromStorage();
  let hostsChanged = false;
  const nextHosts: Record<string, string> = {};
  for (const [pubkey, hostMachineId] of Object.entries(hosts)) {
    if (duplicateIds.has(hostMachineId)) {
      nextHosts[pubkey] = keepId;
      hostsChanged = true;
    } else {
      nextHosts[pubkey] = hostMachineId;
    }
  }
  if (hostsChanged) writeAgentHostsToStorage(nextHosts);

  let statusChanged = false;
  const nextStatuses = { ...statusMap };
  for (const dupId of duplicateIds) {
    statusOriginMap.delete(dupId);
    probeCheckedAtMap.delete(dupId);
    if (dupId in nextStatuses) {
      delete nextStatuses[dupId];
      statusChanged = true;
    }
    void irohTunnelDisconnect(dupId);
  }
  if (statusChanged) {
    statusMap = Object.freeze(nextStatuses);
    emitStatuses();
  }

  return kept;
}

/**
 * Find an existing `source: "discovered"` card that corresponds to a manually
 * added machine, by the address it was added at, so the editor can promote it
 * in place instead of creating a duplicate card. A machine at another address
 * that names the same `machineId` is checked once it is saved.
 */
export function findDiscoveredMachineMatch(input: {
  machineId?: string;
  url?: string;
}): RemoteMachine | undefined {
  const url = input.url?.trim() ?? "";
  if (!url) return undefined;
  const machines = readMachinesFromStorage().filter(
    (m) =>
      m.source === "discovered" && namesCard(m, { url, routes: [] }, "wss"),
  );
  const cleanId = input.machineId?.trim();
  return (
    machines.find((m) => cleanId && knownMachineId(m) === cleanId) ??
    machines.find((m) => machineHasCanonicalUrl(m, canonicalWssUrl(url)))
  );
}

/**
 * Merge a discovered machine record (from Nostr kind:30003 presence) into the
 * registry. Matches by `machineId`, primary `wss` URL, or `publicGuestUrl`
 * (preferring manual cards over discovered duplicates), never clobbers a
 * user-configured `token`, manual `name`, or manual `wss` URL, keeps
 * `source: "manual"` on manually configured machines, creates brand-new
 * machines with `source: "discovered"` and `id: machineId`, and merges
 * advertised `agents`.
 */
export function mergeDiscoveredMachine(
  input: DiscoveredMachineInput,
): RemoteMachine | undefined {
  const machineId = input.machineId.trim();
  if (!machineId) return undefined;
  // A machine's own ws:// URL names its loopback, not this computer's: only
  // wss:// addresses are usable from here.
  const incomingRoutes = normalizeRoutes(input.routes, "").filter(
    (route) => route.type !== "wss" || /^wss:\/\//i.test(route.url),
  );
  const incomingWss =
    incomingRoutes.find((route) => route.type === "wss")?.url ?? "";
  const incomingCanonical = canonicalWssUrl(incomingWss);
  const incomingGuestCanonical = canonicalWssUrl(input.publicGuestUrl ?? "");
  const machines = readMachinesFromStorage();
  const signer = input.signer?.trim().toLowerCase() ?? "";
  // Signed by the key bound to this id, its addresses tell which card it is.
  const own = !signer || signerBound(machineId, signer);
  const signed: SignedAddresses = {
    routes: incomingRoutes,
    publicGuestUrl: input.publicGuestUrl ?? null,
  };
  const found =
    own &&
    machines.some(
      (m) => m.source === "discovered" && knownMachineId(m) === machineId,
    );
  const named = (m: RemoteMachine) => own && namesCard(signed, m);
  const mayBe = (m: RemoteMachine) =>
    m.source === "discovered"
      ? own
      : named(m) || (checkedSame(m, machineId) ?? !found);
  // A key reported over a card speaks for that card only.
  const speakers = machines.filter(
    (m) => reportedOver(m, machineId, signer) && mayBe(m),
  );
  const addressees =
    speakers.length && !found
      ? speakers
      : machines.filter(
          (m) =>
            mayBe(m) &&
            (!signer ||
              m.source === "discovered" ||
              m.reported?.machineId !== machineId ||
              speakers.includes(m)),
        );
  const matchesBySource = (source: RemoteMachineSource) => {
    const subset = addressees.filter((m) => m.source === source);
    // An address match never moves a card that knows its machine onto
    // another machineId.
    const sameMachine = (m: RemoteMachine) =>
      (knownMachineId(m) ?? machineId) === machineId;
    const tiers = [
      (m: RemoteMachine) => (m.machineId ?? m.id) === machineId,
      (m: RemoteMachine) =>
        sameMachine(m) && machineHasCanonicalUrl(m, incomingCanonical),
      (m: RemoteMachine) =>
        sameMachine(m) && machineHasCanonicalUrl(m, incomingGuestCanonical),
    ];
    return tiers.flatMap((matches) => subset.filter(matches));
  };
  // Several manual cards can point at one host (e.g. a tokenless admin card and
  // a guest card). Heartbeats carry Iroh routes, which only work with an access
  // token, so prefer a manual card that has one.
  const manualMatches = matchesBySource("manual");
  const existing =
    manualMatches.find((m) => m.token) ??
    manualMatches[0] ??
    matchesBySource("discovered")[0];
  const lastSeen = input.lastSeen ?? Date.now();

  // Another card of this machine (a guest one, say) still gets fresh addresses
  // for the Iroh endpoint it already uses.
  if (speakers.length) {
    for (const card of machines) {
      if (!card.token || card.machineId !== machineId) continue;
      if (speakers.includes(card)) continue;
      const routes = refreshIrohAddresses(card.routes, incomingRoutes);
      if (routes.some((route, i) => route !== card.routes[i]))
        updateRemoteMachine(card.id, { routes });
    }
  }

  if (!existing) {
    // Only a card that turned out to be another machine reported its signer.
    if (incomingRoutes.length === 0 || !own) return undefined;
    const created = addRemoteMachine({
      ...(machines.some((m) => m.id === machineId) ? {} : { id: machineId }),
      machineId,
      name: input.name,
      url: incomingWss,
      routes: incomingRoutes,
      source: "discovered",
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.runtimes !== undefined ? { runtimes: input.runtimes } : {}),
      ...(input.capabilities !== undefined
        ? { capabilities: input.capabilities }
        : {}),
      ...(input.publicGuestUrl !== undefined
        ? { publicGuestUrl: input.publicGuestUrl }
        : {}),
      lastSeen,
    });
    bindFoundMachine(
      machineId,
      signer,
      (input.agents ?? []).map((a) => a.pubkey),
    );
    if (input.agents !== undefined) {
      mergeAgentMachines(
        created.id,
        input.agents.map((a) => a.pubkey),
        lastSeen,
      );
    }
    return created;
  }

  let nextRoutes = existing.routes;
  let nextUrl = existing.url;
  // A card with only a private link keeps it until it is known to be this
  // machine: with another link, the check would ask the wrong one.
  const unproven =
    !primaryWssUrl(existing) &&
    !named(existing) &&
    checkedSame(existing, machineId) !== true;
  if (
    existing.token &&
    (unproven || !isMachineKey(existing, machineId, signer))
  ) {
    // A status alone never points a card's token at another endpoint.
    nextRoutes = refreshIrohAddresses(existing.routes, incomingRoutes);
  } else if (incomingRoutes.length > 0) {
    if (existing.source === "manual") {
      const mergedManual = mergeManualRoutes(
        primaryWssUrl(existing),
        incomingRoutes,
      );
      nextUrl = mergedManual.url;
      nextRoutes = mergedManual.routes;
    } else {
      nextUrl = incomingWss;
      nextRoutes = incomingRoutes;
    }
  }

  let updated = updateRemoteMachine(existing.id, {
    machineId,
    ...(existing.source === "discovered" && input.name.trim()
      ? { name: input.name.trim() }
      : {}),
    url: nextUrl,
    routes: nextRoutes,
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.runtimes !== undefined ? { runtimes: input.runtimes } : {}),
    // Merged, not replaced: a discovery status names fewer capabilities than
    // hello does (older hosts announce only desktop/docker), and dropping
    // the rest (gatewayDevices, fs) hid those sections until the next hello.
    ...(input.capabilities !== undefined
      ? {
          capabilities: Object.freeze({
            ...existing.capabilities,
            ...input.capabilities,
          }),
        }
      : {}),
    ...(input.publicGuestUrl !== undefined
      ? { publicGuestUrl: input.publicGuestUrl }
      : {}),
    ...(existing.source === "manual" && named(existing)
      ? { checkedId: { machineId, same: true } }
      : {}),
    lastSeen,
  });
  if (updated?.source === "manual" && own) checkLater(updated, input);
  if (updated) {
    updated = consolidateDiscoveredDuplicates(updated.id, machineId) ?? updated;
  }
  if (updated && input.agents !== undefined) {
    mergeAgentMachines(
      updated.id,
      input.agents.map((a) => a.pubkey),
      lastSeen,
    );
  }
  return updated;
}

/**
 * Merge a discovered machine record (e.g. from Nostr kind:30003 presence) into
 * the registry without overwriting a user's manually assigned name or token.
 */
export function upsertDiscoveredMachine(input: {
  id: string;
  name: string;
  routes: readonly RemoteMachineRoute[];
  platform?: string;
  host?: string;
  runtimes?: readonly string[];
  capabilities?: RemoteMachineCapabilities;
  publicGuestUrl?: string | null;
  agents?: readonly Readonly<{ pubkey: string; name?: string }>[];
  lastSeen?: number;
}): RemoteMachine {
  const merged = mergeDiscoveredMachine({
    machineId: input.id,
    name: input.name,
    routes: input.routes,
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.runtimes !== undefined ? { runtimes: input.runtimes } : {}),
    ...(input.capabilities !== undefined
      ? { capabilities: input.capabilities }
      : {}),
    ...(input.publicGuestUrl !== undefined
      ? { publicGuestUrl: input.publicGuestUrl }
      : {}),
    ...(input.agents !== undefined ? { agents: input.agents } : {}),
    ...(input.lastSeen !== undefined ? { lastSeen: input.lastSeen } : {}),
  });
  if (!merged) throw new Error("Could not update discovered machine.");
  return merged;
}

export function removeRemoteMachine(id: string): void {
  const existing = readMachinesFromStorage();
  const next = existing.filter((m) => m.id !== id);
  if (next.length === existing.length) return;
  const store = storage();
  if (store) {
    try {
      if (store.getItem(ACTIVE_MACHINE_KEY)?.trim() === id) {
        if (next[0]) store.setItem(ACTIVE_MACHINE_KEY, next[0].id);
        else store.removeItem(ACTIVE_MACHINE_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
  }
  writeMachinesToStorage(next);
  // Its id is open again: what this card said about it goes with it.
  const removed = existing.find((m) => m.id === id);
  const machineId = removed && knownMachineId(removed);
  if (machineId && !next.some((m) => knownMachineId(m) === machineId))
    forgetMachineSigners(machineId);
  const hosts = readAgentHostsFromStorage();
  const filtered: Record<string, string> = {};
  let changed = false;
  for (const [pubkey, machineId] of Object.entries(hosts)) {
    if (machineId === id) {
      changed = true;
      continue;
    }
    filtered[pubkey] = machineId;
  }
  if (changed) writeAgentHostsToStorage(filtered);
  statusOriginMap.delete(id);
  probeCheckedAtMap.delete(id);
  if (statusMap[id]) {
    const nextStatuses = { ...statusMap };
    delete nextStatuses[id];
    statusMap = Object.freeze(nextStatuses);
    emitStatuses();
  }
  void irohTunnelDisconnect(id);
}

/** When this device put an agent on a machine. A list that machine made before
 * then doesn't have it, and one that was on its way can still arrive after. */
const placedAt = new Map<string, number>();
const PLACED_SLACK_MS = 30_000;
/** `listedAt`: at the latest when that list was made. */
const listedBeforePlaced = (pubkey: string, listedAt: number) =>
  listedAt - (placedAt.get(pubkey) ?? Number.NEGATIVE_INFINITY) <
  PLACED_SLACK_MS;

/** Whether another card than this one has that machine id. */
const idElsewhere = (
  machines: readonly RemoteMachine[],
  cardId: string,
  machineId: string,
) => machines.some((m) => m.id !== cardId && knownMachineId(m) === machineId);

/** A machine signs its status with an agent's key once it has one. This device
 * put that agent there, so its key counts before the machine lists it. For the
 * machine id itself it counts only while no other card has that id, as in
 * `recordProbe`: a card's machine says for itself which id it has. */
function learnAgentSigner(card: RemoteMachine, pubkey: string): void {
  const { reported } = card;
  if (!reported || reported.keys.includes(pubkey)) return;
  updateRemoteMachine(card.id, {
    reported: { ...reported, keys: cleanPubkeys([...reported.keys, pubkey]) },
  });
  const entry = readMachineSigners()[reported.machineId];
  if (
    entry &&
    entry.machinePubkey === reported.machinePubkey &&
    checkedSame(card, reported.machineId) !== false &&
    !idElsewhere(readMachinesFromStorage(), card.id, reported.machineId)
  )
    writeMachineSigners(reported.machineId, {
      ...entry,
      keys: cleanPubkeys([...entry.keys, pubkey]),
    });
}

export function setAgentMachine(pubkey: string, machineId: string): void {
  const cleanPubkey = pubkey.trim().toLowerCase();
  const cleanId = machineId.trim();
  if (!cleanPubkey || !cleanId) return;
  // Only a checked machine holds an agent (see `mergeAgentMachines`).
  const card = readMachinesFromStorage().find((m) => m.id === cleanId);
  if (card?.unverified) return;
  placedAt.set(cleanPubkey, Date.now());
  if (card) learnAgentSigner(card, cleanPubkey);
  const current = readAgentHostsFromStorage();
  if (current[cleanPubkey] === cleanId) return;
  writeAgentHostsToStorage({ ...current, [cleanPubkey]: cleanId });
}

/** How much a machine's claim to an agent counts: the owner's own (admin)
 * machines first, then ones whose role isn't known yet, then guest machines.
 * An unverified machine's claim counts for nothing against a checked one. */
function agentClaimRank(machine: RemoteMachine | undefined): number {
  if (!machine || machine.unverified) return -1;
  if (machine.role === "admin") return 2;
  if (machine.role === "guest") return 0;
  return 1;
}

/**
 * Record the agents a machine lists. A machine drops the agents it no longer
 * lists, except one put there after the list was made, but it can't take an
 * agent from another saved machine that still lists it, unless this one ranks
 * higher (see `agentClaimRank`): an admin machine takes it from a guest one. A
 * found card's agents are signed for, so only a card known to be that machine
 * takes them, and a found card takes its own back from a card that turned out
 * to be another machine. Otherwise any machine, a guest one included, could
 * route another machine's agent to itself by listing its pubkey. An unverified
 * machine (only an unchecked iroh route vouches for it) claims none, and drops
 * any it held.
 */
export function mergeAgentMachines(
  machineId: string,
  pubkeys: readonly string[],
  /** When the machine made the list: a relay keeps an old one. */
  listedAt = Date.now(),
): void {
  const cleanId = machineId.trim();
  if (!cleanId) return;
  const current = readAgentHostsFromStorage();
  const machines = readMachinesFromStorage();
  const byId = new Map(machines.map((m) => [m.id, m] as const));
  const claimant = byId.get(cleanId);
  const claimantRank = agentClaimRank(claimant);
  const next: Record<string, string> = {};
  const owned = new Set(
    claimant?.unverified
      ? []
      : pubkeys.map((p) => p.trim().toLowerCase()).filter(Boolean),
  );
  for (const [pubkey, existingId] of Object.entries(current)) {
    if (
      existingId === cleanId &&
      !owned.has(pubkey) &&
      (claimant?.unverified || !listedBeforePlaced(pubkey, listedAt))
    )
      continue;
    next[pubkey] = existingId;
  }
  for (const pubkey of owned) {
    const holderId = next[pubkey];
    const holder = holderId ? byId.get(holderId) : undefined;
    if (holder && claimant && holder !== claimant) {
      const claimedId = knownMachineId(claimant);
      const takesBack =
        checkedSame(holder, claimedId) === false &&
        (claimant.source === "discovered" ||
          checkedSame(claimant, claimedId) === true);
      if (!takesBack && agentClaimRank(holder) >= claimantRank) continue;
      if (
        holder.source === "discovered" &&
        !holder.unverified &&
        !isSameMachine(claimant, holder)
      )
        continue;
    }
    next[pubkey] = cleanId;
  }
  const prevKeys = Object.keys(current);
  const nextKeys = Object.keys(next);
  if (
    prevKeys.length === nextKeys.length &&
    nextKeys.every((key) => current[key] === next[key])
  ) {
    return;
  }
  writeAgentHostsToStorage(next);
}

export function machineForAgent(
  pubkey: string | undefined,
): RemoteMachine | undefined {
  if (!pubkey) return undefined;
  const clean = pubkey.trim().toLowerCase();
  const hosts = readAgentHostsFromStorage();
  const machineId = hosts[clean];
  if (!machineId) return undefined;
  return readMachinesFromStorage().find((m) => m.id === machineId);
}

export function remoteMachineNameForAgent(
  pubkey: string | undefined,
): string | undefined {
  return machineForAgent(pubkey)?.name;
}

export function useRemoteMachines(): readonly RemoteMachine[] {
  return useSyncExternalStore(
    subscribeRemoteMachines,
    remoteMachinesSnapshot,
    () => EMPTY_MACHINES,
  );
}

export function useRemoteMachineForAgent(
  pubkey: string | undefined,
): RemoteMachine | undefined {
  return useSyncExternalStore(
    (listener) => {
      const stopMachines = subscribeRemoteMachines(listener);
      const stopHosts = subscribeAgentHostMap(listener);
      return () => {
        stopMachines();
        stopHosts();
      };
    },
    () => machineForAgent(pubkey),
    () => undefined,
  );
}

export function useRemoteAgentHosts(): Readonly<Record<string, string>> {
  return useSyncExternalStore(
    subscribeAgentHostMap,
    agentHostMapSnapshot,
    () => EMPTY_AGENT_HOSTS,
  );
}

function subscribeMachinesAndAgentHosts(listener: () => void): () => void {
  const stopMachines = subscribeRemoteMachines(listener);
  const stopHosts = subscribeAgentHostMap(listener);
  return () => {
    stopMachines();
    stopHosts();
  };
}

const NO_MACHINE_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The name of the machine each of `pubkeys` runs on (agents on no saved
 * machine are left out). Re-renders only when one of these names changes, not
 * each time discovery rewrites the machine list or another agent's host.
 */
export function useRemoteMachineNamesForAgents(
  pubkeys: readonly string[],
): ReadonlyMap<string, string> {
  const key = pubkeys.join(",");
  const snapshot = useCallback(
    () =>
      key
        ? key
            .split(",")
            .map((pubkey) => remoteMachineNameForAgent(pubkey) ?? "")
            .join("\n")
        : "",
    [key],
  );
  const names = useSyncExternalStore(
    subscribeMachinesAndAgentHosts,
    snapshot,
    () => "",
  );
  return useMemo(() => {
    if (!key) return NO_MACHINE_NAMES;
    const list = names.split("\n");
    const map = new Map<string, string>();
    key.split(",").forEach((pubkey, i) => {
      if (list[i]) map.set(pubkey, list[i]);
    });
    return map;
  }, [key, names]);
}

// ----- Live probe & per-machine status store -----

type StatusOrigin = "probe" | "discovery";

let statusMap: Readonly<Record<string, RemoteMachineStatus>> = EMPTY_STATUSES;
const statusOriginMap = new Map<string, StatusOrigin>();
const probeCheckedAtMap = new Map<string, number>();
const statusListeners = new Set<() => void>();

function emitStatuses() {
  for (const listener of [...statusListeners]) listener();
}

function setMachineStatus(id: string, status: RemoteMachineStatus) {
  statusMap = Object.freeze({ ...statusMap, [id]: Object.freeze(status) });
  emitStatuses();
}

/**
 * Update a machine's live status from a verified Nostr discovery heartbeat.
 * Respects the 120s freshness window and explicit `status: "stopped"`, and
 * never clobbers an in-flight or newer manual probe.
 */
export function updateDiscoveredMachineStatus(
  id: string,
  input: Readonly<{
    status: "online" | "stopped";
    observedAt: number;
    agentCount?: number;
    now?: number;
  }>,
): void {
  const machine = readMachinesFromStorage().find((m) => m.id === id);
  if (!machine) return;
  const current = statusMap[id];
  if (current?.state === "checking") return;
  const now = input.now ?? Date.now();
  const lastProbeAt = probeCheckedAtMap.get(id);
  if (lastProbeAt !== undefined && lastProbeAt > input.observedAt) return;

  const next: RemoteMachineStatus =
    input.status === "stopped"
      ? {
          state: "offline",
          error: "Host stopped.",
          ...(input.agentCount !== undefined
            ? { agentCount: input.agentCount }
            : {}),
          checkedAt: input.observedAt,
        }
      : now - input.observedAt <= DISCOVERY_FRESHNESS_MS
        ? {
            state: "online",
            ...(input.agentCount !== undefined
              ? { agentCount: input.agentCount }
              : {}),
            checkedAt: input.observedAt,
            ...(current?.state === "online" && current.activeRoute
              ? {
                  activeRoute: current.activeRoute,
                  ...(current.activePath
                    ? { activePath: current.activePath }
                    : {}),
                  ...(current.rttMs !== undefined
                    ? { rttMs: current.rttMs }
                    : {}),
                }
              : {}),
          }
        : {
            state: "offline",
            error: "Host heartbeat timed out.",
            ...(input.agentCount !== undefined
              ? { agentCount: input.agentCount }
              : {}),
            checkedAt: input.observedAt,
          };

  statusOriginMap.set(id, "discovery");
  if (
    current &&
    current.state === next.state &&
    current.error === next.error &&
    current.agentCount === next.agentCount &&
    current.checkedAt === next.checkedAt &&
    current.activeRoute === next.activeRoute &&
    current.activePath === next.activePath &&
    current.rttMs === next.rttMs
  ) {
    return;
  }
  setMachineStatus(id, next);
}

/**
 * Mark stale discovered machines offline once `lastSeen` exceeds the 120s
 * freshness window, without clobbering active or manual probes when no
 * discovery event exists.
 */
export function sweepStaleDiscoveredMachines(now = Date.now()): boolean {
  const machines = readMachinesFromStorage();
  let changed = false;
  let nextStatuses: Record<string, RemoteMachineStatus> | undefined;
  for (const machine of machines) {
    const origin = statusOriginMap.get(machine.id);
    if (machine.source !== "discovered" && origin !== "discovery") continue;
    const current = statusMap[machine.id];
    if (current?.state === "checking") continue;
    const lastProbeAt = probeCheckedAtMap.get(machine.id);
    if (
      origin === "probe" &&
      lastProbeAt !== undefined &&
      now - lastProbeAt <= DISCOVERY_FRESHNESS_MS
    ) {
      continue;
    }
    const lastSeen = machine.lastSeen ?? current?.checkedAt;
    if (lastSeen !== undefined && now - lastSeen <= DISCOVERY_FRESHNESS_MS) {
      continue;
    }
    if (current?.state === "offline") continue;
    if (!nextStatuses) nextStatuses = { ...statusMap };
    nextStatuses[machine.id] = Object.freeze({
      state: "offline",
      error: "Host heartbeat timed out.",
      ...(current?.agentCount !== undefined
        ? { agentCount: current.agentCount }
        : {}),
      checkedAt: lastSeen ?? now,
    });
    statusOriginMap.set(machine.id, "discovery");
    changed = true;
  }
  if (changed && nextStatuses) {
    statusMap = Object.freeze(nextStatuses);
    emitStatuses();
  }
  return changed;
}

export function remoteMachineStatusesSnapshot(): Readonly<
  Record<string, RemoteMachineStatus>
> {
  return statusMap;
}

export function subscribeRemoteMachineStatuses(
  listener: () => void,
): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function useRemoteMachineStatuses(): Readonly<
  Record<string, RemoteMachineStatus>
> {
  return useSyncExternalStore(
    subscribeRemoteMachineStatuses,
    remoteMachineStatusesSnapshot,
    () => EMPTY_STATUSES,
  );
}

/** The native tunnel's `ws://127.0.0.1:<port>/t/…` URLs (never user input). */
const LOOPBACK_TUNNEL_URL = /^ws:\/\/127\.0\.0\.1:\d{1,5}\/t\//;

const CHECK_TIMEOUT_MS = 15_000;
/** A direct address that doesn't open a socket by then isn't going to: Add
 * machine says so instead of waiting out the usual 20 s. An Iroh tunnel
 * still gets the usual time to find its route. */
const PROBE_CONNECT_TIMEOUT_MS = 8_000;

/** Ask a machine who it is and which agents it runs. */
async function checkMachine(
  ask: (method: string) => Promise<unknown>,
): Promise<RemoteMachineProbeResult> {
  const answer = async (method: string) => {
    const result = await ask(method);
    return result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  };
  const [hello, list] = await Promise.all([answer("hello"), answer("list")]);
  const rawAgents = Array.isArray(list.agents) ? list.agents : [];
  const agents = rawAgents
    .filter((a): a is { pubkey: string; name?: string } =>
      Boolean(
        a &&
          typeof a === "object" &&
          typeof (a as { pubkey?: unknown }).pubkey === "string",
      ),
    )
    .map((a) =>
      Object.freeze({
        pubkey: a.pubkey.toLowerCase(),
        ...(typeof a.name === "string" ? { name: a.name } : {}),
      }),
    );
  const machineId =
    typeof hello.machineId === "string" && hello.machineId.trim()
      ? hello.machineId.trim()
      : undefined;
  const machinePubkey =
    typeof hello.machinePubkey === "string" &&
    /^[0-9a-f]{64}$/i.test(hello.machinePubkey.trim())
      ? hello.machinePubkey.trim().toLowerCase()
      : undefined;
  const irohNodeId =
    typeof hello.irohNodeId === "string" &&
    /^[0-9a-f]{64}$/i.test(hello.irohNodeId.trim())
      ? hello.irohNodeId.trim().toLowerCase()
      : undefined;
  const platform =
    typeof hello.platform === "string" ? hello.platform : undefined;
  const capabilities =
    normalizeCapabilities(hello.capabilities) ??
    (platform ? Object.freeze({ desktop: platform === "linux" }) : undefined);
  const runtimes = normalizeRuntimes(hello.runtimes);
  const role =
    hello.role === "admin" || hello.role === "guest" ? hello.role : undefined;
  return Object.freeze({
    ...(typeof hello.tokenId === "string" && hello.tokenId
      ? { tokenId: hello.tokenId }
      : {}),
    ...(machineId ? { machineId } : {}),
    ...(machinePubkey ? { machinePubkey } : {}),
    ...(irohNodeId ? { irohNodeId } : {}),
    ...(platform ? { platform } : {}),
    ...(typeof hello.host === "string" ? { host: hello.host } : {}),
    ...(role ? { role } : {}),
    ...(runtimes ? { runtimes } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(typeof hello.publicGuestUrl === "string" ||
    hello.publicGuestUrl === null
      ? { publicGuestUrl: hello.publicGuestUrl }
      : {}),
    agents: Object.freeze(agents),
  });
}

/** Check a machine that isn't saved yet, on a connection of its own. */
export async function probeRemoteMachine({
  url,
  token = "",
  signal,
  timeoutMs = CHECK_TIMEOUT_MS,
  allowLoopbackTunnel = false,
}: {
  url: string;
  token?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Also accept the native Iroh tunnel's loopback URL. */
  allowLoopbackTunnel?: boolean;
}): Promise<RemoteMachineProbeResult> {
  const tunnelled = allowLoopbackTunnel && LOOPBACK_TUNNEL_URL.test(url);
  const parsed = tunnelled ? { url, token: undefined } : parseMachineInput(url);
  if ("error" in parsed && parsed.error) throw new Error(parsed.error);
  const connection = connectMachine(
    {
      id: "probe",
      url: parsed.url,
      token: parsed.token ?? token,
      routes: [],
    },
    undefined,
    tunnelled ? {} : { connectTimeoutMs: PROBE_CONNECT_TIMEOUT_MS },
  );
  try {
    return await checkMachine((method) =>
      connection.call(method, {}, { signal, timeoutMs }),
    );
  } finally {
    connection.close();
  }
}

/** How often a check is repeated because its card changed meanwhile. */
const MAX_REPEATS = 3;

/** Check a saved machine and record whether it is online. */
export async function refreshRemoteMachine(
  id: string,
  options?: { signal?: AbortSignal; timeoutMs?: number; repeats?: number },
): Promise<RemoteMachineProbeResult | undefined> {
  const machine = readMachinesFromStorage().find((m) => m.id === id);
  if (!machine) return undefined;
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? CHECK_TIMEOUT_MS;
  statusOriginMap.set(id, "probe");
  setMachineStatus(id, {
    ...statusMap[id],
    state: "checking",
  });
  const connection = machineConnection(machine);
  const startedAt = Date.now();
  try {
    await connection.openBestRoute();
    if (signal?.aborted) return undefined;
    const result = await checkMachine((method) =>
      connection.call(method, {}, { signal, timeoutMs }),
    );
    const route = connection.snapshot().routeType ?? "wss";
    recordProbe(id, result, route, startedAt);
    // Nobody waits for this: an address that doesn't answer takes a while.
    void checkFoundMachine(id, result, route, startedAt, options?.repeats);
    return result;
  } catch (error) {
    if (signal?.aborted) return undefined;
    const saved = readMachinesFromStorage().find((m) => m.id === id);
    if (!saved) return undefined;
    // Its address or token changed meanwhile: that closed this connection.
    if (machineConnection(saved) !== connection)
      return refreshRemoteMachine(id, options);
    const now = Date.now();
    statusOriginMap.set(id, "probe");
    probeCheckedAtMap.set(id, now);
    setMachineStatus(id, {
      state: "offline",
      error: !machine.routes.length
        ? "Buzz no longer connects over SSH. Edit this machine and paste its pairing link."
        : error instanceof Error
          ? error.message
          : String(error),
      checkedAt: now,
    });
    return undefined;
  }
}

function recordProbe(
  id: string,
  result: RemoteMachineProbeResult,
  activeRoute: MachineRouteType,
  /** The machine listed its agents at some time after this. */
  startedAt: number,
) {
  const now = Date.now();
  // An unverified machine's identity is only its own claim: it never takes a
  // machine id (nor binds keys or folds cards by one), a name or a role.
  const machines = readMachinesFromStorage();
  const card = machines.find((m) => m.id === id);
  // Nor does a found one take another id than its signed status names.
  const otherId =
    card?.source === "discovered" &&
    result.machineId !== undefined &&
    result.machineId !== knownMachineId(card);
  const claimed = card?.unverified || otherId ? undefined : result;
  const { machineId, machinePubkey } = claimed ?? {};
  // An agent put there while this check ran signs too, though it isn't listed.
  const hosted = readAgentHostsFromStorage();
  const agentKeys = [
    ...result.agents.map((a) => a.pubkey),
    ...Object.keys(hosted).filter(
      (pubkey) =>
        hosted[pubkey] === id && listedBeforePlaced(pubkey, startedAt),
    ),
  ];
  // Answering at its own address, it says which private link is its own.
  const saved = machines.find((m) => m.id === id)?.routes ?? [];
  const routes =
    activeRoute === "wss" && machineId && claimed?.irohNodeId
      ? ownIrohRoutes(saved, claimed.irohNodeId)
      : saved;
  const updated = updateRemoteMachine(id, {
    ...(routes.length < saved.length ? { routes } : {}),
    ...(machineId ? { machineId } : {}),
    ...(machineId && machinePubkey
      ? { reported: { machineId, machinePubkey, keys: agentKeys } }
      : {}),
    ...(result.platform ? { platform: result.platform } : {}),
    ...(claimed?.host ? { host: claimed.host } : {}),
    ...(claimed?.role ? { role: claimed.role } : {}),
    ...(result.runtimes ? { runtimes: result.runtimes } : {}),
    ...(result.capabilities ? { capabilities: result.capabilities } : {}),
    ...(claimed && claimed.publicGuestUrl !== undefined
      ? { publicGuestUrl: claimed.publicGuestUrl }
      : {}),
    lastSeen: now,
  });
  if (!updated) return;
  // An id is bound to a key only while no other card has that id.
  if (
    machineId &&
    machinePubkey &&
    checkedSame(updated, machineId) !== false &&
    !idElsewhere(machines, id, machineId)
  ) {
    bindMachineKey(machineId, machinePubkey, agentKeys);
  }
  if (machineId) {
    consolidateDiscoveredDuplicates(id, machineId, activeRoute);
  }
  mergeAgentMachines(
    id,
    result.agents.map((a) => a.pubkey),
    startedAt,
  );
  statusOriginMap.set(id, "probe");
  probeCheckedAtMap.set(id, now);
  setMachineStatus(id, {
    state: "online",
    agentCount: result.agents.length,
    checkedAt: now,
    activeRoute,
    // A wss route goes straight to the machine's server.
    ...(activeRoute === "iroh" ? {} : { activePath: "direct" as const }),
  });
  if (activeRoute === "iroh") void measureMachinePath(id);
}

/** The last signed status of each machine whose card is still to be checked. */
const uncheckedStatuses = new Map<string, DiscoveredMachineInput>();
const checksStarted = new Map<string, number>();
const checksRunning = new Set<string>();
const CHECK_AGAIN_MS = 10 * 60_000;

/** Has a card at another address than its status names checked, now and then
 * until that gives an answer. */
function checkLater(card: RemoteMachine, status: DiscoveredMachineInput): void {
  if (checkedSame(card, status.machineId) !== undefined || !card.token) return;
  const now = Date.now();
  uncheckedStatuses.set(status.machineId, { lastSeen: now, ...status });
  if (now - (checksStarted.get(card.id) ?? -Infinity) < CHECK_AGAIN_MS) return;
  checksStarted.set(card.id, now);
  void refreshRemoteMachine(card.id);
}

/**
 * Checks a card whose machine reports the id of a found machine but is reached
 * at another address, such as a tunnel. It is the same machine when it names
 * one of the signed addresses as its own and its token works there too.
 */
async function checkFoundMachine(
  id: string,
  probe: RemoteMachineProbeResult,
  via: MachineRouteType,
  startedAt: number,
  repeats = 0,
): Promise<void> {
  const { machineId } = probe;
  const before = readMachinesFromStorage();
  const card = before.find((m) => m.id === id);
  if (!machineId || card?.machineId !== machineId) return;
  if (card.source !== "manual" || checkedSame(card, machineId)) return;
  if (checksRunning.has(id)) return;
  const found = before.find(
    (m) => m.source === "discovered" && knownMachineId(m) === machineId,
  );
  const status = uncheckedStatuses.get(machineId);
  const signed = found ?? status;
  if (!signed) return;
  let same: boolean | undefined = namesCard(signed, card, via);
  if (!same) {
    checksRunning.add(id);
    same = await answersAtSigned(card, probe, signed).finally(() =>
      checksRunning.delete(id),
    );
  }
  const now = readMachinesFromStorage().find((m) => m.id === id);
  if (!now) return;
  if (now.token !== card.token || primaryWssUrl(now) !== primaryWssUrl(card)) {
    // Checks of the changed card were skipped while this one ran. A card that
    // keeps changing waits for its next usual check.
    if (repeats < MAX_REPEATS)
      void refreshRemoteMachine(id, { repeats: repeats + 1 });
    return;
  }
  if (now.machineId !== machineId || checkedSame(now, machineId)) return;
  if (same === undefined) {
    if (now.checkedId?.machineId !== machineId)
      updateRemoteMachine(id, { checkedId: { machineId } });
    return;
  }
  const ids = irohIds(signed.routes);
  updateRemoteMachine(id, {
    checkedId: { machineId, same },
    ...(same
      ? {}
      : {
          routes: now.routes.filter(
            (route) => !irohIds([route]).some((node) => ids.includes(node)),
          ),
        }),
  });
  if (same) {
    consolidateDiscoveredDuplicates(id, machineId);
    mergeAgentMachines(
      id,
      probe.agents.map((a) => a.pubkey),
      startedAt,
    );
  } else if (!found && status) mergeDiscoveredMachine(status);
}

/** Undefined when it can't be told: nothing answered, or this machine doesn't
 * say where else it is. Its token only goes to an address it calls its own. */
async function answersAtSigned(
  card: RemoteMachine,
  probe: RemoteMachineProbeResult,
  signed: SignedAddresses & { lastSeen?: number },
): Promise<boolean | undefined> {
  const { token } = card;
  const node = probe.irohNodeId;
  if (!token || probe.role !== "admin") return undefined;
  const link = signed.routes.find(
    (route) => node && irohIds([route]).includes(node),
  );
  const guestUrl = canonicalWssUrl(probe.publicGuestUrl ?? "");
  const url = signedUrls(signed).find((u) => canonicalWssUrl(u) === guestUrl);
  if (!link && !url) {
    // An old status can name a private link the machine no longer has.
    const age = Date.now() - (signed.lastSeen ?? 0);
    return node &&
      irohIds(signed.routes).length &&
      age <= DISCOVERY_FRESHNESS_MS
      ? false
      : undefined;
  }
  // At a tailnet address buzz-host lets its owner in whatever the token is, so
  // there a token that isn't the owner's elsewhere says nothing.
  const notItsToken = isTailnetUrl(primaryWssUrl(card)) ? undefined : false;
  const checkId = `check-${card.id}`;
  for (const target of [link, url]) {
    if (!target) continue;
    try {
      const at =
        typeof target === "string"
          ? target
          : target.type === "iroh" && target.endpointAddr
            ? await irohTunnelEndpoint(checkId, target.endpointAddr)
            : null;
      if (!at) continue;
      const there = await probeRemoteMachine({
        url: at,
        token,
        allowLoopbackTunnel: typeof target !== "string",
      });
      if (there.machineId !== probe.machineId) return false;
      // buzz-host's tailnet address lets its owner in whatever the token is.
      if (typeof target === "string" && isTailnetUrl(target) && !there.tokenId)
        return undefined;
      return there.role === "admin" || notItsToken;
    } catch (error) {
      // Only a refused token is an answer.
      if (error instanceof MachineRpcError && /token/i.test(error.message))
        return notItsToken;
    } finally {
      if (typeof target !== "string") void irohTunnelDisconnect(checkId);
    }
  }
  return undefined;
}

/**
 * Reads how an online machine's Iroh connection carries data (direct or
 * through the relay) into its status, without dialing. Iroh starts on the
 * relay and moves to a direct path once hole punching works, so callers that
 * show the path re-measure while it is on screen.
 */
export async function measureMachinePath(id: string): Promise<void> {
  const before = statusMap[id];
  if (before?.state !== "online" || before.activeRoute !== "iroh") return;
  const measured = await irohTunnelPath(id);
  const current = statusMap[id];
  // Only the connection the status describes; a newer check owns the rest.
  if (
    !measured ||
    current?.state !== "online" ||
    current.activeRoute !== "iroh" ||
    current.checkedAt !== before.checkedAt
  )
    return;
  if (current.activePath === measured.path && current.rttMs === measured.rttMs)
    return;
  const { activePath: _path, rttMs: _rtt, ...rest } = current;
  setMachineStatus(id, {
    ...rest,
    activePath: measured.path,
    ...(measured.rttMs !== undefined ? { rttMs: measured.rttMs } : {}),
  });
}

/** `routes` without a private link to any other Iroh key than `own`. */
function ownIrohRoutes(
  routes: readonly RemoteMachineRoute[],
  own: string,
): readonly RemoteMachineRoute[] {
  return routes.filter((route) => {
    if (route.type !== "iroh") return true;
    const id = irohEndpointId(route.endpointAddr)?.toLowerCase();
    return id === undefined || id === own;
  });
}

/**
 * Checks that each card's private link belongs to the machine at its `wss`
 * address, and drops it if not; the machine's next status brings its own. A
 * machine that can't be reached there, or doesn't say, keeps its routes.
 */
export async function dropForeignIrohRoutes(): Promise<void> {
  await Promise.all(
    readMachinesFromStorage().map(async (machine) => {
      const { id, token, routes, unverified } = machine;
      const url = routes.find((route) => route.type === "wss")?.url;
      if (!token || !url || unverified) return;
      if (!routes.some((route) => route.type === "iroh")) return;
      const own = await probeRemoteMachine({ url, token }).then(
        async (probe) =>
          probe.machineId &&
          !(await answeredByAnother(machine, probe.machineId))
            ? probe.irohNodeId
            : undefined,
        () => undefined,
      );
      const saved = readMachinesFromStorage().find((m) => m.id === id);
      if (!own || saved?.token !== token || primaryWssUrl(saved) !== url)
        return;
      const kept = ownIrohRoutes(saved.routes, own);
      if (kept.length === saved.routes.length) return;
      updateRemoteMachine(id, { routes: kept, reported: undefined });
      await refreshRemoteMachine(id);
    }),
  );
}

export async function refreshAllRemoteMachines(options?: {
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const machines = readMachinesFromStorage();
  await Promise.all(
    machines.map((machine) => refreshRemoteMachine(machine.id, options)),
  );
}

/** Reset in-memory caches (for tests). */
export function resetRemoteMachinesCache(): void {
  cachedMachinesRaw = undefined;
  cachedLegacyUrlRaw = undefined;
  cachedLegacyTokenRaw = undefined;
  cachedMachines = EMPTY_MACHINES;
  cachedAgentHostsRaw = undefined;
  cachedAgentHosts = EMPTY_AGENT_HOSTS;
  placedAt.clear();
  statusOriginMap.clear();
  probeCheckedAtMap.clear();
  uncheckedStatuses.clear();
  checksStarted.clear();
  checksRunning.clear();
  statusMap = EMPTY_STATUSES;
  emitStatuses();
}
