// The machine detail view's Devices section: who may use this machine's
// private link (its iroh gateway). Owner only; state and wire calls live in
// machine-devices.ts.
import {
  type ComponentType,
  Fragment,
  type ReactNode,
  useId,
  useState,
} from "react";
import {
  DEVICE_HELLO_NOTE,
  deviceCode,
  useDeviceNodeId,
} from "../../features/communities/connection-path";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import { CheckIcon, CopyIcon } from "../../shared/design-system/icons";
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
  nameClashes,
  type PendingDevice,
  readFailure,
  sharedCodes,
  showDevices,
  suggestedName,
  useGatewayDevices,
} from "./machine-devices";
import type { MachineClient } from "./machine-services";
import styles from "./MachinesMap.module.css";

type SectionComponent = ComponentType<{ title: string; children: ReactNode }>;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const attempts = (n: number) => `${n} ${n === 1 ? "attempt" : "attempts"}`;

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
      <div className="flex items-center gap-2">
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

function PendingRow({
  device,
  thisDevice,
  sharedCode,
  clash,
  actions,
}: {
  device: PendingDevice;
  thisDevice: boolean;
  /** Another waiting device shows the same code. */
  sharedCode: boolean;
  /** Its name copies an approved device's or another waiting device's. */
  clash: "approved" | "waiting" | undefined;
  actions: DeviceActions | undefined;
}) {
  const [approving, setApproving] = useState(false);
  // What the device says it is (untrusted, display only), else its code.
  const title = device.description ?? "Unnamed device";
  const details = [
    `seen ${relativeTimestamp(device.lastSeen)}`,
    ...(device.app ? [`app ${device.app}`] : []),
  ];
  // Attempts are the caller's to inflate, so they stay out of the way.
  const history = [
    `First seen ${relativeTimestamp(device.firstSeen)}`,
    ...(device.refused > 0 ? [attempts(device.refused)] : []),
  ].join(" · ");
  return (
    <li className="grid gap-1 text-caption" data-testid="pending-device">
      <div className="flex items-center gap-2">
        <span className="grid min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={`truncate overflow-hidden ${device.description ? "" : "text-subtle"}`}
              title={
                device.description
                  ? `${device.description} (as the device describes itself)`
                  : "This device's app is too old to say what it is"
              }
            >
              {title}
            </span>
            {thisDevice && <ThisDeviceBadge />}
          </span>
          <span className="text-subtle">
            <DeviceCode code={device.code} nodeId={device.nodeId} />
            <Details items={details} title={history} />
          </span>
          {clash && (
            <span className="text-warning" data-testid="name-clash">
              {clash === "approved"
                ? "An approved device already has this name. This may be a different device using it: check the code before approving."
                : "Another waiting device uses the same name. Check the codes before approving."}
            </span>
          )}
          {sharedCode && (
            <span className="text-warning" data-testid="shared-code">
              {`Another waiting device shows the same code. Compare the full id before approving: ${device.nodeId}`}
            </span>
          )}
        </span>
        {actions && !approving && (
          <Button
            size="sm"
            aria-label={`Approve ${device.description ? `${device.description} (${device.code})` : `device ${device.code}`}`}
            onClick={() => setApproving(true)}
          >
            Approve…
          </Button>
        )}
      </div>
      {actions && approving && (
        <NameForm
          label={`Name for device ${device.code}`}
          initial={
            (clash ? "" : suggestedName(device)) ||
            (thisDevice ? "This device" : "")
          }
          submit="Approve"
          onSubmit={(name) => actions.approve(device.nodeId, name)}
          onCancel={() => setApproving(false)}
        />
      )}
    </li>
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
    <li className="grid gap-1 text-caption" data-testid="approved-device">
      <div className="flex items-center gap-2">
        <span className="grid min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className={`truncate ${device.label ? "" : "text-subtle"}`}>
              {name}
            </span>
            {thisDevice && <ThisDeviceBadge />}
          </span>
          <span className="text-subtle">
            <DeviceCode code={device.code} nodeId={device.nodeId} />
            <Details
              items={details}
              {...(device.added ? { title: `Approved ${device.added}` } : {})}
            />
          </span>
        </span>
        {actions && mode === "idle" && (
          <>
            <Button
              size="sm"
              variant="subtle"
              aria-label={`Rename ${name}`}
              onClick={() => setMode("rename")}
            >
              Rename
            </Button>
            <Button
              size="sm"
              variant="subtle"
              aria-label={`Remove ${name}`}
              onClick={() => setMode("remove")}
            >
              Remove
            </Button>
          </>
        )}
      </div>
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
 * "This device: <code>", from this app's own key (never from the host or a
 * device's description), so the owner always has their own code to compare
 * against; with an Approve button while it's in neither list.
 */
function ThisDevice({
  nodeId,
  status,
  actions,
}: {
  nodeId: string;
  status: "approved" | "waiting" | "unlisted";
  actions: DeviceActions | undefined;
}) {
  const [open, setOpen] = useState(false);
  const unlisted = status === "unlisted";
  return (
    <div className="grid gap-1 text-caption" data-testid="this-device">
      <div className="flex items-center gap-2">
        <span className="grid min-w-0 flex-1">
          <span>
            {"This device: "}
            {/* The code and its status stay on one line. */}
            <span className="whitespace-nowrap">
              <DeviceCode code={deviceCode(nodeId)} nodeId={nodeId} />
              <Details
                items={[
                  status === "approved"
                    ? "approved"
                    : status === "waiting"
                      ? "waiting for approval"
                      : "not approved",
                ]}
              />
            </span>
          </span>
          <span className="text-subtle">{DEVICE_HELLO_NOTE}</span>
        </span>
        {actions && unlisted && !open && (
          <Button
            size="sm"
            aria-label="Approve this device…"
            onClick={() => setOpen(true)}
          >
            Approve…
          </Button>
        )}
      </div>
      {actions && unlisted && open && (
        <NameForm
          label="Name for this device"
          initial="This device"
          submit="Approve"
          onSubmit={(name) => actions.approve(nodeId, name)}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h4 className="m-0 mt-2 text-caption font-medium">{children}</h4>;
}

/**
 * The owner's Devices section for a machine whose buzz-host has the Devices
 * list (`supported`). It stays once shown: while the machine is offline or a
 * refresh fails it keeps the last list and says so, and a first read that
 * fails shows the error and a Retry button. Nothing for a machine that has no
 * private link and no approvals.
 */
export function MachineDevices({
  machineId,
  machineName,
  client,
  online,
  supported,
  section: Section,
}: {
  machineId: string;
  /** The machine's name, for plain-words errors. */
  machineName: string;
  client: MachineClient | undefined;
  online: boolean;
  /** The host advertises `capabilities.gatewayDevices` (owner, recent buzz-host). */
  supported: boolean;
  section: SectionComponent;
}) {
  const { state, error, reload, actions } = useGatewayDevices(
    machineId,
    client,
    supported && online,
  );
  // This app's own node id, to mark it in the lists and offer to approve it.
  const thisNodeId = useDeviceNodeId();
  if (!supported) return null;
  if (!state) {
    if (!error || !online) return null;
    return (
      <Section title="Devices">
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
  const thisStatus = state.devices.some((d) => d.nodeId === thisNodeId)
    ? "approved"
    : state.pending.some((p) => p.nodeId === thisNodeId)
      ? "waiting"
      : "unlisted";
  const shared = sharedCodes(state.pending);
  const clashes = nameClashes(state);
  const empty = state.pending.length === 0 && state.devices.length === 0;
  return (
    <Section title="Devices">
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
      {thisNodeId && (
        <ThisDevice nodeId={thisNodeId} status={thisStatus} actions={live} />
      )}
      {empty ? (
        <p
          className="m-0 mt-2 text-caption text-subtle"
          data-testid="devices-empty"
        >
          No devices yet. A device shows up here when it tries to use the
          private link.
        </p>
      ) : (
        <>
          {state.pending.length > 0 && (
            <>
              <Heading>{`Waiting for approval (${state.pending.length})`}</Heading>
              <p className="m-0 text-caption text-subtle">
                Each device says what type it is. Approve only a device you
                expect, and check its code: anyone who has this machine's
                address can show up here.
              </p>
              <ul className="m-0 grid list-none gap-2 p-0">
                {state.pending.map((device) => (
                  <PendingRow
                    key={device.nodeId}
                    device={device}
                    thisDevice={device.nodeId === thisNodeId}
                    sharedCode={shared.has(device.code)}
                    clash={clashes.get(device.nodeId)}
                    actions={live}
                  />
                ))}
              </ul>
            </>
          )}
          <Heading>{`Approved (${state.devices.length})`}</Heading>
          {state.devices.length === 0 ? (
            <p className="m-0 text-caption text-subtle">
              No approved devices yet.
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
        </>
      )}
    </Section>
  );
}
