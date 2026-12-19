// The Machines page's Devices list: devices approved to use a machine's iroh
// gateway (the private link to the community relay it runs), and the ones
// waiting for approval. buzz-host's owner-only `gateway.devices.*` RPCs back
// it (the same as `buzz-host devices` at a shell); guests and older hosts get
// an error, and the page then shows nothing.
import { useCallback, useEffect, useState } from "react";
import { deviceCode } from "../../features/communities/connection-path";
import { visibleInterval } from "../../shared/visible-interval";
import type { MachineClient } from "./machine-services";

/** "not-installed": no gateway; "off": a gateway that admits anyone. */
export type GatewayMode = "not-installed" | "off" | "log" | "enforce";

export type ApprovedDevice = Readonly<{
  nodeId: string;
  code: string;
  label: string;
  /** YYYY-MM-DD, or null for a line written by hand. */
  added: string | null;
  /** Unix seconds of its last connection, if the gateway has seen it. */
  lastSeen: number | null;
}>;

export type PendingDevice = Readonly<{
  nodeId: string;
  code: string;
  firstSeen: number;
  lastSeen: number;
  /** Connections the gateway refused (in log-only mode: would have). */
  refused: number;
}>;

export type GatewayDevices = Readonly<{
  mode: GatewayMode;
  devices: readonly ApprovedDevice[];
  pending: readonly PendingDevice[];
}>;

const NODE_ID = /^[0-9a-f]{64}$/;
const MODES: readonly GatewayMode[] = [
  "not-installed",
  "off",
  "log",
  "enforce",
];
const record = (value: unknown) =>
  value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
const seconds = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;

/** `gateway.devices.list`, keeping only well-formed entries. */
export function parseGatewayDevices(raw: unknown): GatewayDevices | undefined {
  const r = record(raw);
  const mode = record(r?.gateway)?.mode;
  if (!r || !MODES.includes(mode as GatewayMode)) return undefined;
  const list = (value: unknown) =>
    (Array.isArray(value) ? value : []).flatMap((item) => {
      const entry = record(item);
      return entry &&
        typeof entry.nodeId === "string" &&
        NODE_ID.test(entry.nodeId)
        ? [entry]
        : [];
    });
  return {
    mode: mode as GatewayMode,
    devices: list(r.devices).map((d) => ({
      nodeId: d.nodeId as string,
      code: deviceCode(d.nodeId as string),
      label: typeof d.label === "string" ? d.label : "",
      added: typeof d.added === "string" ? d.added : null,
      lastSeen: typeof d.lastSeen === "number" ? seconds(d.lastSeen) : null,
    })),
    pending: list(r.pending).map((p) => ({
      nodeId: p.nodeId as string,
      code: deviceCode(p.nodeId as string),
      firstSeen: seconds(p.firstSeen),
      lastSeen: seconds(p.lastSeen),
      refused: seconds(p.refused),
    })),
  };
}

/** Whether the machine has anything to show: a gateway, or approvals made before one. */
export const showDevices = (state: GatewayDevices | undefined) =>
  !!state &&
  (state.mode !== "not-installed" ||
    state.devices.length > 0 ||
    state.pending.length > 0);

export function modeLine(mode: GatewayMode): string {
  switch (mode) {
    case "enforce":
      return "Only approved devices can use this machine's private link.";
    case "log":
      return "Trial mode: every device still gets in, and devices that aren't approved are listed below.";
    case "off":
      return "The private link lets in any device that has its address. Approvals take effect once the owner turns the list on.";
    case "not-installed":
      return "This machine has no private link yet. Approvals are kept for when it does.";
  }
}

const REFRESH_MS = 10_000;

export type DeviceActions = Readonly<{
  approve(device: string, label: string): Promise<void>;
  remove(device: string): Promise<void>;
  rename(device: string, label: string): Promise<void>;
}>;

/** Pending devices whose displayed code another pending device also shows. */
export function sharedCodes(pending: readonly PendingDevice[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const p of pending) (seen.has(p.code) ? shared : seen).add(p.code);
  return shared;
}

/**
 * The machine's devices, re-read while shown and the window is visible (new
 * devices appear as they try to connect), plus the owner's actions. Only
 * enable it for a host that advertises `capabilities.gatewayDevices`. If the
 * first read fails `state` stays undefined; a later failed read keeps the
 * last list and sets `stale`, so the section (and any open form) stays.
 */
export function useGatewayDevices(
  machineId: string,
  client: MachineClient | undefined,
  enabled: boolean,
): Readonly<{
  state: GatewayDevices | undefined;
  stale: boolean;
  actions: DeviceActions | undefined;
}> {
  const [state, setState] = useState<GatewayDevices>();
  const [stale, setStale] = useState(false);
  const read = useCallback(
    async (signal?: AbortSignal) => {
      if (!client) return;
      const raw = await client
        .call(
          "gateway.devices.list",
          {},
          { machineId, ...(signal ? { signal } : {}) },
        )
        .catch(() => undefined);
      if (signal?.aborted) return;
      const next = parseGatewayDevices(raw);
      setStale(!next);
      if (next) setState(next);
    },
    [client, machineId],
  );
  useEffect(() => {
    setState(undefined);
    setStale(false);
    if (!enabled || !client) return;
    const controller = new AbortController();
    void read(controller.signal);
    const stop = visibleInterval(
      () => void read(controller.signal),
      REFRESH_MS,
    );
    return () => {
      controller.abort();
      stop();
    };
  }, [client, enabled, read]);
  const act = useCallback(
    async (method: string, params: Record<string, unknown>) => {
      if (!client) return;
      await client.call(method, params, { machineId });
      await read();
    },
    [client, machineId, read],
  );
  const actions: DeviceActions | undefined = client
    ? {
        approve: (device, label) =>
          act("gateway.devices.approve", { device, label }),
        remove: (device) => act("gateway.devices.remove", { device }),
        rename: (device, label) =>
          act("gateway.devices.rename", { device, label }),
      }
    : undefined;
  return { state, stale, actions };
}
