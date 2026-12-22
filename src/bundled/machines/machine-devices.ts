// The Machines page's Your devices list: devices approved to use a machine's
// iroh gateway (the private link to the community relay it runs). New ones
// are added by pairing (machine-pairing.ts); the host still reports devices
// that knocked without being added, which the list doesn't show. buzz-host's
// owner-only `gateway.devices.*` RPCs back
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
  /**
   * Whose device it is (a member's pubkey, lowercase hex) when it was paired
   * through a person or invite offer; absent for the owner's own devices.
   * The name comes from the member's profile, never from the host.
   */
  memberPubkey?: string;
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
  /** The gateway's own node id while it runs (to find the community it serves). */
  gatewayNodeId?: string;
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
const PUBKEY = /^[0-9a-f]{64}$/;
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
  const gatewayNodeId = record(r.gateway)?.nodeId;
  return {
    mode: mode as GatewayMode,
    ...(typeof gatewayNodeId === "string" && NODE_ID.test(gatewayNodeId)
      ? { gatewayNodeId }
      : {}),
    devices: list(r.devices).map((d) => ({
      nodeId: d.nodeId as string,
      code: deviceCode(d.nodeId as string),
      label: typeof d.label === "string" ? d.label : "",
      added: typeof d.added === "string" ? d.added : null,
      lastSeen: typeof d.lastSeen === "number" ? seconds(d.lastSeen) : null,
      ...(typeof d.memberPubkey === "string" && PUBKEY.test(d.memberPubkey)
        ? { memberPubkey: d.memberPubkey }
        : {}),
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

/**
 * One plain sentence for who can connect, in place of the Access row: what
 * the owner needs to know, not the gateway's mode name.
 */
export function accessSentence(mode: GatewayMode): string {
  switch (mode) {
    case "enforce":
      return "Only the devices below can connect.";
    case "log":
      return "Everyone in your community can connect for now.";
    case "off":
      return "Anyone with this machine's address can connect.";
    case "not-installed":
      return "This machine has no private link yet.";
  }
}

export type DeviceKind = "phone" | "laptop" | "desktop" | "unknown";

/** A guess from the device's name, for its icon only. */
export function deviceKind(label: string): DeviceKind {
  if (/phone|pixel|android|galaxy|mobile|ipad|tablet/i.test(label))
    return "phone";
  if (/laptop|macbook|notebook|thinkpad|chromebook/i.test(label))
    return "laptop";
  if (
    /desktop|computer|workstation|tower|imac|\b(?:mac|pc|linux|windows)\b/i.test(
      label,
    )
  )
    return "desktop";
  return "unknown";
}

/**
 * Devices grouped by whose they are: the owner's (`person` "", "You") first,
 * then each person's pubkey in the order their first device is listed.
 */
export function devicesByPerson(
  devices: readonly ApprovedDevice[],
): { person: string; devices: ApprovedDevice[] }[] {
  const groups = new Map<string, ApprovedDevice[]>([["", []]]);
  for (const d of devices) {
    const key = d.memberPubkey ?? "";
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return [...groups].map(([person, list]) => ({ person, devices: list }));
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
