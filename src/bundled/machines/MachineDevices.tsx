// The machine detail view's Your devices section: the devices that may use
// this machine's private link (its iroh gateway), with rename, remove and
// Add a device (pairing by link / QR code, MachinePairing.tsx). Owner only;
// state and wire calls live in machine-devices.ts. Devices that knock without
// being added are only in the gateway's journal, not here.
import {
  type ComponentType,
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  deviceCode,
  useDeviceNodeId,
} from "../../features/communities/connection-path";
import { communityDestination } from "../../features/communities/destination";
import { savedIrohNodeId } from "../../features/communities/invite-iroh-route";
import type { CommunityReader } from "../../features/communities/service";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import {
  CheckIcon,
  CopyIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
} from "../../shared/design-system/icons";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  type ApprovedDevice,
  type DeviceActions,
  MAX_DEVICE_NAME,
  modeLabel,
  modeLine,
  readFailure,
  showDevices,
  useGatewayDevices,
} from "./machine-devices";
import { type MachineClient, useMachineServices } from "./machine-services";
import {
  AddDevice,
  type PairingCommunity,
  type PersonTarget,
  SendPairing,
} from "./MachinePairing";
import {
  type PersonPairingRow,
  personPairingLine,
  usePersonPairings,
} from "./person-pairing-send";
import styles from "./MachinesMap.module.css";

type SectionComponent = ComponentType<{ title: string; children: ReactNode }>;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** A device code; the full node id on hover and from its copy button. */
function DeviceCode({ code, nodeId }: { code: string; nodeId: string }) {
  const { copied, copy, status } = useCopyFeedback({ reportsRefusal: true });
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <span className="font-mono" title={nodeId}>
        {code}
      </span>
      <IconButton
        size="xs"
        variant="ghost"
        aria-label={`Copy the full id of device ${code}`}
        icon={
          copied ? (
            <CheckIcon size={14} aria-hidden="true" />
          ) : (
            <CopyIcon size={14} aria-hidden="true" />
          )
        }
        onClick={() => void copy(() => writeClipboardText(nodeId))}
      />
      {status}
    </span>
  );
}

/** ` · a · b` after a device code; each part wraps as a whole. */
function Details({ items, title }: { items: string[]; title?: string }) {
  return (
    <span {...(title ? { title } : {})}>
      {items.map((item) => (
        <Fragment key={item}>
          {" "}
          <span className="whitespace-nowrap">{`· ${item}`}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** "This device": computed here from this app's own key, never from the host. */
const ThisDeviceBadge = () => <Badge tone="success">This device</Badge>;

/** A visibly labeled name field with a confirm and a cancel button. */
function NameForm({
  label,
  initial,
  submit,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  label: string;
  initial: string;
  submit: string;
  /** The submit button's accessible name, when `submit` alone is ambiguous. */
  submitLabel?: string;
  onSubmit(name: string): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = useId();
  return (
    <form
      className="grid gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError(undefined);
        onSubmit(name.trim()).then(onCancel, (e) => {
          setBusy(false);
          setError(errorText(e));
        });
      }}
    >
      <label htmlFor={id} className="text-caption text-subtle">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          placeholder="Such as Work laptop"
          controlSize="sm"
          maxLength={MAX_DEVICE_NAME}
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <Button
          size="sm"
          variant="prominent"
          type="submit"
          loading={busy}
          {...(submitLabel ? { "aria-label": submitLabel } : {})}
        >
          {submit}
        </Button>
        <Button size="sm" variant="subtle" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="m-0 text-caption text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

function ApprovedRow({
  device,
  thisDevice,
  actions,
}: {
  device: ApprovedDevice;
  thisDevice: boolean;
  actions: DeviceActions | undefined;
}) {
  const [mode, setMode] = useState<"idle" | "rename" | "remove">("idle");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const name = device.label || "Unnamed device";
  const details = [
    device.lastSeen
      ? `used ${relativeTimestamp(device.lastSeen)}`
      : "not used yet",
  ];
  return (
    <li
      className="grid min-w-0 gap-1 text-caption"
      data-testid="approved-device"
    >
      {/* Name and actions share the first line; the code and details get the
          full width below, so nothing wraps or overflows at the inspector's
          304 px. */}
      <div className="flex min-w-0 items-center gap-1">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={`min-w-0 truncate ${device.label ? "" : "text-subtle"}`}
            title={name}
          >
            {name}
          </span>
          {thisDevice && <ThisDeviceBadge />}
        </span>
        {actions && mode === "idle" && (
          <span className="flex shrink-0 items-center">
            <IconButton
              size="xs"
              variant="ghost"
              aria-label={`Rename ${name}`}
              icon={<PencilSimpleIcon size={14} aria-hidden="true" />}
              onClick={() => setMode("rename")}
            />
            <IconButton
              size="xs"
              variant="ghost"
              aria-label={`Remove ${name}`}
              icon={<TrashIcon size={14} aria-hidden="true" />}
              onClick={() => setMode("remove")}
            />
          </span>
        )}
      </div>
      <span className="whitespace-nowrap text-subtle">
        <DeviceCode code={device.code} nodeId={device.nodeId} />
        <Details
          items={details}
          {...(device.added ? { title: `Added ${device.added}` } : {})}
        />
      </span>
      {actions && mode === "rename" && (
        <NameForm
          label={`New name for ${name}`}
          initial={device.label}
          submit="Rename"
          onSubmit={(next) => actions.rename(device.nodeId, next)}
          onCancel={() => setMode("idle")}
        />
      )}
      {actions && mode === "remove" && (
        <div className="grid gap-1">
          <p className="m-0 text-caption">
            {`Remove ${name}? It can't use the private link anymore${thisDevice ? ", including this device" : ""}. It stays a member of the community.`}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              loading={busy}
              onClick={() => {
                setBusy(true);
                setError(undefined);
                actions.remove(device.nodeId).catch((e) => {
                  setBusy(false);
                  setError(errorText(e));
                });
              }}
            >
              Remove
            </Button>
            <Button size="sm" variant="subtle" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
          {error && (
            <p role="alert" className="m-0 text-caption text-danger">
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * This device, when it isn't in the list: its code (from this app's own key,
 * never from the host) and an Add button, so the owner can add the device
 * they're using without pairing it with itself.
 */
function ThisDevice({
  nodeId,
  actions,
}: {
  nodeId: string;
  actions: DeviceActions | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid min-w-0 gap-1 text-caption" data-testid="this-device">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1">
          {"This device isn't in the list: "}
          <span className="whitespace-nowrap">
            <DeviceCode code={deviceCode(nodeId)} nodeId={nodeId} />
          </span>
        </span>
        {actions && !open && (
          <Button
            size="sm"
            variant="subtle"
            aria-label="Add this device…"
            onClick={() => setOpen(true)}
          >
            Add…
          </Button>
        )}
      </div>
      {actions && open && (
        <NameForm
          label="Name for this device"
          initial="This device"
          submit="Add"
          onSubmit={(name) => actions.approve(nodeId, name)}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * The communities a pairing link can invite to, and the one this machine's
 * private link serves (its saved route names the gateway), when known.
 */
function usePairingCommunities(
  reader: CommunityReader | undefined,
  gatewayNodeId: string | undefined,
): { communities: PairingCommunity[]; preferred: string | undefined } {
  const subscribe = reader?.subscribe ?? noSubscribe;
  const snapshot = useSyncExternalStore(subscribe, () => reader?.snapshot());
  const memberships = snapshot?.memberships;
  const communities = useMemo(
    () =>
      (memberships ?? []).map((m) => ({
        id: m.id,
        name:
          m.localName || m.name || new URL(communityDestination(m.id).url).host,
      })),
    [memberships],
  );
  const [preferred, setPreferred] = useState<string>();
  useEffect(() => {
    let live = true;
    setPreferred(undefined);
    if (!gatewayNodeId) return;
    void (async () => {
      for (const c of communities) {
        const saved = await savedIrohNodeId(communityDestination(c.id).url);
        if (!live) return;
        if (saved === gatewayNodeId) return setPreferred(c.id);
      }
    })();
    return () => {
      live = false;
    };
  }, [communities, gatewayNodeId]);
  return { communities, preferred };
}

const noSubscribe = () => () => undefined;

/** The open session of `community`, for "Send to a person". */
export function personTargetOf(
  reader: CommunityReader | undefined,
  community: string,
): PersonTarget | undefined {
  const viewer = reader?.snapshot().viewer;
  if (!reader || !viewer) return undefined;
  let communityOrigin: string;
  try {
    communityOrigin = communityDestination(community).url;
  } catch {
    return undefined;
  }
  const retained = reader.retained({ viewer, communityOrigin });
  if (retained?.status !== "ready" || retained.viewer !== viewer)
    return undefined;
  return { session: retained.session, community: communityOrigin, viewer };
}

/** An offer sent to a person: "Waiting for Alex…" with Cancel while open. */
function PersonRow({
  row,
  onCancel,
}: {
  row: PersonPairingRow;
  onCancel?: (() => Promise<void>) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const name = row.personName || `${row.person.slice(0, 8)}…`;
  const open = row.state === "waiting" || row.state === "claimed";
  return (
    <li
      className="flex min-w-0 items-center justify-between gap-2"
      data-testid="person-pairing-row"
    >
      <span
        className={`truncate text-caption ${open ? "" : "text-subtle"}`}
        role={open ? "status" : undefined}
      >
        {personPairingLine(row, name)}
      </span>
      {open && onCancel && (
        <Button
          size="sm"
          variant="subtle"
          loading={busy}
          aria-label={`Cancel the offer to ${name}`}
          onClick={() => {
            setBusy(true);
            onCancel().finally(() => setBusy(false));
          }}
        >
          Cancel
        </Button>
      )}
    </li>
  );
}

/**
 * The owner's Your devices section for a machine whose buzz-host has the
 * devices list (`supported`). It stays once shown: while the machine is
 * offline or a refresh fails it keeps the last list and says so, and a first
 * read that fails shows the error and a Retry button. Nothing for a machine
 * that has no private link and no devices.
 */
export function MachineDevices({
  machineId,
  machineName,
  client,
  online,
  supported,
  pairing = false,
  personPairing = false,
  section: Section,
}: {
  machineId: string;
  /** The machine's name, for plain-words errors. */
  machineName: string;
  client: MachineClient | undefined;
  online: boolean;
  /** The host advertises `capabilities.gatewayDevices` (owner, recent buzz-host). */
  supported: boolean;
  /** The host advertises `capabilities.gatewayPairing`: Add a device. */
  pairing?: boolean;
  /** The host advertises `capabilities.gatewayPersonPairing`: Send to a person. */
  personPairing?: boolean;
  section: SectionComponent;
}) {
  const { state, error, reload, actions } = useGatewayDevices(
    machineId,
    client,
    supported && online,
  );
  // This app's own node id, to mark it in the list and offer to add it.
  const thisNodeId = useDeviceNodeId();
  const { communities: reader } = useMachineServices();
  const { communities, preferred } = usePairingCommunities(
    reader,
    state?.gatewayNodeId,
  );
  const [adding, setAdding] = useState(false);
  const [sending, setSending] = useState(false);
  const sendsToPeople =
    personPairing && pairing && supported && online && !!client;
  const people = usePersonPairings(machineId, client, sendsToPeople);
  // A person's device confirmed by its signature joins the list.
  const confirmed = people.rows.filter((r) => r.state === "confirmed").length;
  const seenConfirmed = useRef(confirmed);
  useEffect(() => {
    if (confirmed > seenConfirmed.current) reload();
    seenConfirmed.current = confirmed;
  }, [confirmed, reload]);
  if (!supported) return null;
  if (!state) {
    if (!error || !online) return null;
    return (
      <Section title="Your devices">
        <p role="alert" className="m-0 text-caption text-danger" title={error}>
          {`Couldn't load the devices. ${readFailure(error, machineName)}`}
        </p>
        <div>
          <Button size="sm" variant="subtle" onClick={reload}>
            Try again
          </Button>
        </div>
      </Section>
    );
  }
  if (!showDevices(state)) return null;
  const live = online ? actions : undefined;
  const listed = state.devices.some((d) => d.nodeId === thisNodeId);
  // Pairing needs a running gateway with an allowlist.
  const canPair =
    pairing &&
    !!live &&
    (state.mode === "log" || state.mode === "enforce") &&
    !!state.gatewayNodeId;
  const addButton = canPair && !adding && !sending && (
    <div className="flex flex-wrap gap-2">
      <Button
        size="sm"
        variant={state.devices.length === 0 ? "prominent" : "subtle"}
        onClick={() => setAdding(true)}
      >
        <PlusIcon size={14} aria-hidden="true" />
        Add a device
      </Button>
      {sendsToPeople && (
        <Button size="sm" variant="subtle" onClick={() => setSending(true)}>
          Send to a person
        </Button>
      )}
    </div>
  );
  return (
    <Section title="Your devices">
      {/* The inspector's label/value row (MachineInspector's Row). */}
      <span className={`${styles.row} text-caption`}>
        <span>Access</span>
        <span>{modeLabel(state.mode)}</span>
      </span>
      <p className="m-0 text-caption text-subtle" data-testid="devices-mode">
        {modeLine(state.mode)}
      </p>
      {(error || !online) && (
        <p
          className="m-0 text-caption text-warning"
          data-testid="devices-stale"
          {...(online && error ? { title: error } : {})}
        >
          {!online || !error
            ? "Can't reach this machine; showing the last list."
            : `Couldn't refresh: ${readFailure(error, machineName)} Showing the last list.`}
        </p>
      )}
      {state.devices.length === 0 ? (
        <p
          className="m-0 mt-2 text-caption text-subtle"
          data-testid="devices-empty"
        >
          {canPair
            ? "No devices yet. Pair one with a QR code or a link."
            : pairing
              ? "No devices yet."
              : "No devices yet. Update buzz-host on this machine to pair devices with a QR code."}
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {state.devices.map((device) => (
            <ApprovedRow
              key={device.nodeId}
              device={device}
              thisDevice={device.nodeId === thisNodeId}
              actions={live}
            />
          ))}
        </ul>
      )}
      {sendsToPeople && people.rows.length > 0 && (
        <ul
          aria-label="Sent to people"
          className="m-0 grid list-none gap-2 p-0"
        >
          {people.rows.map((row) => (
            <PersonRow
              key={row.offer}
              row={row}
              onCancel={live ? () => people.cancel(row.offer) : undefined}
            />
          ))}
        </ul>
      )}
      {addButton}
      {canPair && adding && (
        <AddDevice
          machineId={machineId}
          client={client}
          communities={communities}
          preferred={preferred}
          onPaired={reload}
          onClose={() => setAdding(false)}
        />
      )}
      {canPair && sendsToPeople && sending && (
        <SendPairing
          machineId={machineId}
          client={client}
          communities={communities}
          preferred={preferred}
          person={(community) => personTargetOf(reader, community)}
          onSent={people.refresh}
          onClose={() => setSending(false)}
        />
      )}
      {thisNodeId && !listed && state.mode !== "not-installed" && (
        <ThisDevice nodeId={thisNodeId} actions={live} />
      )}
    </Section>
  );
}
