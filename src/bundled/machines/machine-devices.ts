// The Machines page's Devices list: devices approved to use a machine's iroh
// gateway (the private link to the community relay it runs), and the ones
// waiting for approval. buzz-host's owner-only `gateway.devices.*` RPCs back
// it (the same as `buzz-host devices` at a shell). Only shown for hosts that
// advertise `capabilities.gatewayDevices`; a failed read shows an error.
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
  /**
   * What the device says it is ("Work laptop — macOS"), from its hello to
   * the gateway; absent for apps that predate it. Untrusted display text:
   * cleaned again here, never used to decide anything.
   */
  description?: string;
  /** Its app version, from the same hello. */
  app?: string;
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
/** Longest description and app version kept (the host sends at most 64 / 32). */
const MAX_DESCRIPTION = 64;
const MAX_APP = 32;
/** The longest name the host accepts for a device. */
export const MAX_DEVICE_NAME = 60;

/**
 * `value` as one short line of display text, or "": control, line-separator
 * and format/bidi characters become spaces (so one name can't pose as
 * another or break the layout), runs of combining marks are cut to two (so
 * stacked marks can't draw over other rows), whitespace collapses, and it is
 * cut to `max`.
 */
export function untrustedText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return [
    ...value
      .slice(0, max * 4)
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
      .replace(/(\p{M}{2})\p{M}+/gu, "$1")
      .replace(/\s+/g, " ")
      .trim(),
  ]
    .slice(0, max)
    .join("")
    .trim();
}

/** `text` folded for comparing names: compatibility forms, case, spacing. */
const fold = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Whether a device's description claims to be this device. Only this app
 * can say which device is this one (from its own key), so such a
 * description is dropped rather than shown.
 */
const claimsThisDevice = (description: string) =>
  fold(description).includes("this device");

/**
 * The kinds of computer this app says it is (`device_kind` in the app's
 * relay_route.rs): its hello says "<kind>" or "<kind> — <system>".
 */
const DEVICE_KINDS = [
  "Mac (Apple silicon)",
  "Mac (Intel)",
  "Windows PC",
  "Linux PC",
  "Computer",
].map(fold);

/**
 * Whether a description is just one of this app's own type-and-system
 * strings ("Mac (Apple silicon) — macOS"). Many devices say the same, so
 * it is neither a clash nor a name worth suggesting.
 */
export const isDeviceType = (description: string) => {
  const text = fold(description);
  return DEVICE_KINDS.some(
    (kind) => text === kind || text.startsWith(`${kind} — `),
  );
};

/**
 * Waiting devices whose description copies a name the owner might trust:
 * an approved device's name ("approved") or another waiting device's
 * description ("waiting"). Such a name is flagged and not suggested. A
 * bare device type (`isDeviceType`) is never flagged: identical ones are
 * expected, and it is never suggested either.
 */
export function nameClashes(
  state: GatewayDevices,
): Map<string, "approved" | "waiting"> {
  const approved = new Set(
    state.devices.map((d) => fold(d.label)).filter(Boolean),
  );
  const counts = new Map<string, number>();
  const named = state.pending.filter(
    (p) => p.description && !isDeviceType(p.description),
  );
  for (const p of named)
    if (p.description) {
      const key = fold(p.description);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  const clashes = new Map<string, "approved" | "waiting">();
  for (const p of named) {
    if (!p.description) continue;
    const key = fold(p.description);
    if (approved.has(key)) clashes.set(p.nodeId, "approved");
    else if ((counts.get(key) ?? 0) > 1) clashes.set(p.nodeId, "waiting");
  }
  return clashes;
}

/**
 * The name an Approve form starts with: what the device said, as a valid
 * name; nothing for a bare device type, so the owner types a real name.
 */
export function suggestedName(device: PendingDevice): string {
  const said = device.description ?? "";
  if (isDeviceType(said)) return "";
  return [...said.replaceAll("#", " ")]
    .slice(0, MAX_DEVICE_NAME)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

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
    pending: list(r.pending).map((p) => {
      const said = untrustedText(p.description, MAX_DESCRIPTION);
      const description = claimsThisDevice(said) ? "" : said;
      const app = untrustedText(p.app, MAX_APP);
      return {
        nodeId: p.nodeId as string,
        code: deviceCode(p.nodeId as string),
        firstSeen: seconds(p.firstSeen),
        lastSeen: seconds(p.lastSeen),
        refused: seconds(p.refused),
        ...(description ? { description } : {}),
        ...(description && app ? { app } : {}),
      };
    }),
  };
}

/** Whether the machine has anything to show: a gateway, or approvals made before one. */
export const showDevices = (state: GatewayDevices | undefined) =>
  !!state &&
  (state.mode !== "not-installed" ||
    state.devices.length > 0 ||
    state.pending.length > 0);

/** The mode as a short value for the section's Access row. */
export function modeLabel(mode: GatewayMode): string {
  switch (mode) {
    case "enforce":
      return "Approved devices only";
    case "log":
      return "Trial: everyone still gets in";
    case "off":
      return "Open: approvals not used yet";
    case "not-installed":
      return "No private link yet";
  }
}

export function modeLine(mode: GatewayMode): string {
  switch (mode) {
    case "enforce":
      return "Only approved devices can use this machine's private link.";
    case "log":
      return "Devices that aren't approved are listed below. They still get in until you switch to approved devices only.";
    case "off":
      return "The private link lets in any device that has its address. Approvals take effect once the owner turns the list on.";
    case "not-installed":
      return "This machine has no private link yet. Approvals are kept for when it does.";
  }
}

/**
 * A failed read in plain words: a timeout or a lost connection says the
 * machine didn't answer; anything else is the machine's own message. No
 * "Try again": a Retry button or the automatic refresh says that.
 */
export function readFailure(error: string, machineName: string): string {
  if (/time[ds]? ?out|timeout/i.test(error))
    return `${machineName} didn't answer.`;
  if (
    /clos(ed|ing)|disconnect|not connected|connection|unreachable|offline|network|refused|reset|abort/i.test(
      error,
    )
  )
    return `Lost the connection to ${machineName}.`;
  return error;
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
 * The machine's devices, re-read every few seconds while `enabled` (the host
 * advertises `capabilities.gatewayDevices` and is online) and the window is
 * visible, plus the owner's actions. The last list is kept when `enabled`
 * turns off or a read fails, so the section never blinks out: `error` is the
 * last read's failure (with no list yet, the first read failed). Only a
 * different machine or client starts over.
 */
export function useGatewayDevices(
  machineId: string,
  client: MachineClient | undefined,
  enabled: boolean,
): Readonly<{
  state: GatewayDevices | undefined;
  error: string | undefined;
  /** Read again now (the Retry button). */
  reload(): void;
  actions: DeviceActions | undefined;
}> {
  const [state, setState] = useState<GatewayDevices>();
  const [error, setError] = useState<string>();
  const read = useCallback(
    async (signal?: AbortSignal) => {
      if (!client) return;
      let raw: unknown;
      let failure: string | undefined;
      try {
        raw = await client.call(
          "gateway.devices.list",
          {},
          { machineId, ...(signal ? { signal } : {}) },
        );
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }
      if (signal?.aborted) return;
      const next = failure === undefined ? parseGatewayDevices(raw) : undefined;
      setError(
        next
          ? undefined
          : (failure ?? "The machine sent a list Buzz can't read."),
      );
      if (next) setState(next);
    },
    [client, machineId],
  );
  // A different machine or client: forget the last one's list.
  useEffect(() => {
    void machineId;
    void client;
    setState(undefined);
    setError(undefined);
  }, [client, machineId]);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    void nonce;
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
  }, [client, enabled, read, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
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
  return { state, error, reload, actions };
}
