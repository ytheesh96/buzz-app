// The machine detail view's Devices section: who may use this machine's
// private link (its iroh gateway). Owner only; state and wire calls live in
// machine-devices.ts.
import { type ComponentType, type ReactNode, useState } from "react";
import {
  deviceCode,
  useDeviceNodeId,
} from "../../features/communities/connection-path";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import { CheckIcon, CopyIcon } from "../../shared/design-system/icons";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  type ApprovedDevice,
  type DeviceActions,
  modeLine,
  type PendingDevice,
  sharedCodes,
  showDevices,
  useGatewayDevices,
} from "./machine-devices";
import type { MachineClient } from "./machine-services";

type SectionComponent = ComponentType<{ title: string; children: ReactNode }>;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function seen(lastSeen: number | null) {
  return lastSeen ? `last used ${relativeTimestamp(lastSeen)}` : "not used yet";
}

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

/** A name field with a confirm and a cancel button. */
function NameForm({
  label,
  initial,
  submit,
  onSubmit,
  onCancel,
}: {
  label: string;
  initial: string;
  submit: string;
  onSubmit(name: string): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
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
      <div className="flex items-center gap-2">
        <Input
          aria-label={label}
          placeholder="Name, such as Work laptop"
          controlSize="sm"
          maxLength={60}
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <Button size="sm" variant="prominent" type="submit" loading={busy}>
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
  actions,
}: {
  device: PendingDevice;
  thisDevice: boolean;
  /** Another waiting device shows the same code. */
  sharedCode: boolean;
  actions: DeviceActions;
}) {
  const [approving, setApproving] = useState(false);
  return (
    <li className="grid gap-1 text-caption" data-testid="pending-device">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1">
          <DeviceCode code={device.code} nodeId={device.nodeId} />
          {thisDevice && " (this device)"}
          <span className="block text-subtle">
            {`First tried ${relativeTimestamp(device.firstSeen)} · last ${relativeTimestamp(device.lastSeen)} · ${device.refused} ${device.refused === 1 ? "attempt" : "attempts"}`}
          </span>
          {sharedCode && (
            <span className="block text-warning" data-testid="shared-code">
              {`Another waiting device shows the same code. Compare the full id before approving: ${device.nodeId}`}
            </span>
          )}
        </span>
        {!approving && (
          <Button
            size="sm"
            aria-label={`Approve device ${device.code}`}
            onClick={() => setApproving(true)}
          >
            Approve…
          </Button>
        )}
      </div>
      {approving && (
        <NameForm
          label={`Name for device ${device.code}`}
          initial={thisDevice ? "This device" : ""}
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
  actions: DeviceActions;
}) {
  const [mode, setMode] = useState<"idle" | "rename" | "remove">("idle");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const name = device.label || "Unnamed device";
  return (
    <li className="grid gap-1 text-caption" data-testid="approved-device">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1">
          <span className="truncate">{name}</span>
          {thisDevice && <span className="text-subtle"> (this device)</span>}
          <span className="block text-subtle">
            <DeviceCode code={device.code} nodeId={device.nodeId} />
            {`${device.added ? ` · approved ${device.added}` : ""} · ${seen(device.lastSeen)}`}
          </span>
        </span>
        {mode === "idle" && (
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
      {mode === "rename" && (
        <NameForm
          label={`New name for ${name}`}
          initial={device.label}
          submit="Rename"
          onSubmit={(next) => actions.rename(device.nodeId, next)}
          onCancel={() => setMode("idle")}
        />
      )}
      {mode === "remove" && (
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

/** Approve this device before it has tried to connect (by its full node id). */
function ApproveThisDevice({
  nodeId,
  actions,
}: {
  nodeId: string;
  actions: DeviceActions;
}) {
  const [open, setOpen] = useState(false);
  return open ? (
    <NameForm
      label="Name for this device"
      initial="This device"
      submit="Approve"
      onSubmit={(name) => actions.approve(nodeId, name)}
      onCancel={() => setOpen(false)}
    />
  ) : (
    <Button size="sm" variant="subtle" onClick={() => setOpen(true)}>
      Approve this device…
    </Button>
  );
}

/**
 * The owner's Devices section for a machine that runs (or will run) the
 * private link; nothing for guests, older hosts, or a machine without one.
 */
export function MachineDevices({
  machineId,
  client,
  online,
  section: Section,
}: {
  machineId: string;
  client: MachineClient | undefined;
  online: boolean;
  section: SectionComponent;
}) {
  const { state, stale, actions } = useGatewayDevices(
    machineId,
    client,
    online,
  );
  // This app's own node id, to mark it in the lists and offer to approve it.
  const thisNodeId = useDeviceNodeId();
  if (!state || !actions || !showDevices(state)) return null;
  const approvedHere =
    !!thisNodeId && state.devices.some((d) => d.nodeId === thisNodeId);
  const pendingHere =
    !!thisNodeId && state.pending.some((p) => p.nodeId === thisNodeId);
  const code = thisNodeId ? deviceCode(thisNodeId) : undefined;
  const shared = sharedCodes(state.pending);
  return (
    <Section title="Devices">
      <p className="m-0 text-caption text-subtle" data-testid="devices-mode">
        {modeLine(state.mode)}
      </p>
      {stale && (
        <p
          className="m-0 text-caption text-warning"
          data-testid="devices-stale"
        >
          Couldn't refresh the list; showing the last one.
        </p>
      )}
      {code && thisNodeId && (
        <p className="m-0 text-caption" data-testid="this-device">
          {"This device: "}
          <DeviceCode code={code} nodeId={thisNodeId} />
          {approvedHere
            ? " · approved"
            : pendingHere
              ? " · waiting for approval"
              : ""}
        </p>
      )}
      {thisNodeId && !approvedHere && !pendingHere && (
        <ApproveThisDevice nodeId={thisNodeId} actions={actions} />
      )}
      {state.pending.length > 0 && (
        <>
          <h4 className="m-0 mt-2 text-caption font-medium">
            Waiting for approval
          </h4>
          <p className="m-0 text-caption text-subtle">
            Approve only a code someone gave you: anyone with an invite can show
            up here.
          </p>
          <ul className="m-0 grid list-none gap-2 p-0">
            {state.pending.map((device) => (
              <PendingRow
                key={device.nodeId}
                device={device}
                thisDevice={device.nodeId === thisNodeId}
                sharedCode={shared.has(device.code)}
                actions={actions}
              />
            ))}
          </ul>
        </>
      )}
      <h4 className="m-0 mt-2 text-caption font-medium">Approved</h4>
      {state.devices.length === 0 ? (
        <p className="m-0 text-caption text-subtle">No approved devices yet.</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {state.devices.map((device) => (
            <ApprovedRow
              key={device.nodeId}
              device={device}
              thisDevice={device.nodeId === thisNodeId}
              actions={actions}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}
