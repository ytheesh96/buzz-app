// The machine detail view's Your devices section: the devices that may use
// this machine's private link (its iroh gateway), with rename, remove and
// Add device (pairing by link / QR code, MachinePairing.tsx). Owner only;
// state and wire calls live in machine-devices.ts. Devices that knock without
// being added are only in the gateway's journal, not here.
import {
  type ComponentType,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useDeviceNodeId } from "../../features/communities/connection-path";
import { communityDestination } from "../../features/communities/destination";
import type { RelaySession } from "../../features/relay/session";
import { savedIrohNodeId } from "../../features/communities/invite-iroh-route";
import { communityName } from "../../features/communities/names";
import type { CommunityReader } from "../../features/communities/service";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import {
  CheckIcon,
  CopyIcon,
  DeviceMobileIcon,
  DevicesIcon,
  DotsThreeIcon,
  LaptopIcon,
  MonitorIcon,
} from "../../shared/design-system/icons";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import { useProfiles } from "../agents/AgentShareAccess";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  type ApprovedDevice,
  accessSentence,
  type DeviceActions,
  deviceKind,
  devicesByPerson,
  MAX_DEVICE_NAME,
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

/** A device code, revealed from the row's menu, with a copy button. */
function DeviceCode({ code, nodeId }: { code: string; nodeId: string }) {
  const { copied, copy, status } = useCopyFeedback({ reportsRefusal: true });
  return (
    <span className="inline-flex items-center gap-1 text-caption text-subtle">
      {"Code "}
      <span className="font-mono text-primary" title={nodeId}>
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

const KIND_ICONS = {
  phone: DeviceMobileIcon,
  laptop: LaptopIcon,
  desktop: MonitorIcon,
  unknown: DevicesIcon,
};

/** An icon guessed from the device's name; a neutral one when it says nothing. */
function DeviceIcon({ label }: { label: string }) {
  const Icon = KIND_ICONS[deviceKind(label)];
  return (
    <span className={styles.deviceIcon}>
      <Icon size={16} aria-hidden="true" />
    </span>
  );
}

/** Icon, name and a grey second line; `end` sits on the right. */
function DeviceLine({
  icon,
  name,
  muted = false,
  thisDevice = false,
  detail,
  end,
}: {
  icon: ReactNode;
  name: string;
  muted?: boolean;
  thisDevice?: boolean;
  detail?: ReactNode;
  end?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {icon}
      <span className="grid min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1">
          <span
            className={`min-w-0 truncate ${muted ? "text-body-sm text-subtle" : "text-label-sm"}`}
            title={name}
          >
            {name}
          </span>
          {/* Computed here from this app's own key, never from the host. */}
          {thisDevice && <Badge>This device</Badge>}
        </span>
        {detail && (
          <span className="min-w-0 truncate text-caption text-subtle">
            {detail}
          </span>
        )}
      </span>
      {end}
    </div>
  );
}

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
  mine,
  actions,
}: {
  device: ApprovedDevice;
  thisDevice: boolean;
  mine: boolean;
  actions: DeviceActions | undefined;
}) {
  const [mode, setMode] = useState<"idle" | "rename" | "remove">("idle");
  const [showCode, setShowCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const name = device.label || "Unnamed device";
  // Several devices can be unnamed: the code tells them apart.
  const distinctName = device.label ? name : `${name} (${device.code})`;
  const closeRemove = () => {
    setMode("idle");
    setError(undefined);
  };
  const menu = (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            size="xs"
            variant="ghost"
            aria-label={`Actions for ${distinctName}`}
            icon={<DotsThreeIcon size={16} aria-hidden="true" />}
          />
        }
      />
      <MenuPopup align="end">
        {actions && (
          <MenuItem onClick={() => setMode("rename")}>Rename</MenuItem>
        )}
        <MenuItem onClick={() => setShowCode((shown) => !shown)}>
          {showCode ? "Hide code" : "Show code"}
        </MenuItem>
        {actions && (
          <MenuItem tone="danger" onClick={() => setMode("remove")}>
            Remove
          </MenuItem>
        )}
      </MenuPopup>
    </MenuRoot>
  );
  return (
    <li className={styles.deviceRow} data-testid="approved-device">
      <DeviceLine
        icon={<DeviceIcon label={device.label} />}
        name={name}
        muted={!device.label}
        thisDevice={thisDevice}
        detail={
          device.lastSeen
            ? `Used ${relativeTimestamp(device.lastSeen)}`
            : "Not used yet"
        }
        end={mode !== "rename" && menu}
      />
      {showCode && (
        <span className="pl-10">
          <DeviceCode code={device.code} nodeId={device.nodeId} />
        </span>
      )}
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
        <AlertDialog
          title={`Remove ${distinctName}?`}
          description={`${thisDevice ? "This is the device you're using now. " : ""}It won't be able to connect anymore.${mine ? "" : " Its owner stays in the community."}`}
          pending={busy}
          onClose={closeRemove}
          actions={
            <>
              <Button disabled={busy} onClick={closeRemove}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={busy}
                onClick={() => {
                  setBusy(true);
                  setError(undefined);
                  actions.remove(device.nodeId).then(
                    () => {
                      setBusy(false);
                      setMode("idle");
                    },
                    (e) => {
                      setBusy(false);
                      setError(errorText(e));
                    },
                  );
                }}
              >
                Remove
              </Button>
            </>
          }
        >
          {error && (
            <p role="alert" className="m-0 text-body-sm text-danger">
              {error}
            </p>
          )}
        </AlertDialog>
      )}
    </li>
  );
}

/**
 * This device, when it isn't in the list (its id comes from this app's own
 * key, never from the host), with an Add link so the owner can add the
 * device they're using without pairing it with itself.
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
    <li className={styles.deviceRow} data-testid="this-device">
      <DeviceLine
        icon={<DeviceIcon label="" />}
        name="This device"
        muted
        detail="Not added yet"
        end={
          actions &&
          !open && (
            <Button
              size="sm"
              variant="subtle"
              aria-label="Add this device…"
              onClick={() => setOpen(true)}
            >
              Add
            </Button>
          )
        }
      />
      {actions && open && (
        <NameForm
          label="Name for this device"
          initial="This device"
          submit="Add"
          onSubmit={(name) => actions.approve(nodeId, name)}
          onCancel={() => setOpen(false)}
        />
      )}
    </li>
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
        name: communityName(m) || new URL(communityDestination(m.id).url).host,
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

/** An offer sent to a person, under their name: "Invited" and Cancel. */
function PersonRow({
  row,
  name,
  onCancel,
}: {
  row: PersonPairingRow;
  name: string;
  onCancel?: (() => Promise<void>) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const open = row.state === "waiting" || row.state === "claimed";
  return (
    <li
      className={styles.deviceRow}
      data-waiting=""
      data-testid="person-pairing-row"
    >
      <DeviceLine
        icon={<DeviceIcon label="" />}
        name={open ? "Invited" : "Not connected"}
        muted
        detail={open ? "Hasn't accepted yet" : personPairingLine(row, name)}
        end={
          open &&
          onCancel && (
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
          )
        }
      />
    </li>
  );
}

const shortKey = (pubkey: string) =>
  abbreviatedPublicKey(pubkey) || `${pubkey.slice(0, 8)}…`;

/** One person's card: their name above, their devices and offers inside. */
function DeviceGroup({
  heading,
  label,
  children,
}: {
  heading: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="mt-2 grid gap-1" data-testid="device-group">
      <span className="truncate text-caption font-medium text-subtle">
        {heading}
      </span>
      <ul className={styles.deviceCard} aria-label={label}>
        {children}
      </ul>
    </div>
  );
}

/** A person's card, named from their profile (the host only knows their key). */
function ProfileGroup({
  session,
  person,
  fallback,
  children,
}: {
  session: RelaySession;
  person: string;
  fallback: string;
  children: (name: string) => ReactNode;
}) {
  const profiles = useProfiles(session, [person]);
  const name = profiles.get(person)?.name || fallback;
  return (
    <DeviceGroup heading={name} label={`${name}'s devices`}>
      {children(name)}
    </DeviceGroup>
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
  /** The host advertises `capabilities.gatewayPairing`: Add device. */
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
  // One card per person: the owner's devices ("You") first, then each
  // person a device was sent to, with their open offers in the same card.
  const offers = sendsToPeople
    ? people.rows.filter((r) => r.state !== "confirmed")
    : [];
  const groups = devicesByPerson(state.devices).map((g) => ({
    ...g,
    offers: [] as PersonPairingRow[],
  }));
  for (const row of offers) {
    const group = groups.find((g) => g.person === row.person);
    if (group) group.offers.push(row);
    else groups.push({ person: row.person, devices: [], offers: [row] });
  }
  // People's names come from their profiles in a community of this machine.
  const profileSession = personTargetOf(
    reader,
    preferred ?? communities[0]?.id ?? "",
  )?.session;
  const showThisDevice =
    !!thisNodeId && !listed && state.mode !== "not-installed";
  const empty = state.devices.length === 0 && offers.length === 0;
  return (
    <Section title="Your devices">
      <p className="m-0 text-caption text-subtle" data-testid="devices-mode">
        {accessSentence(state.mode)}
      </p>
      {(error || !online) && (
        <p
          className="m-0 text-caption text-warning"
          data-testid="devices-stale"
          {...(online && error ? { title: error } : {})}
        >
          {!online || !error
            ? "Showing the last list."
            : `Couldn't refresh: ${readFailure(error, machineName)} Showing the last list.`}
        </p>
      )}
      {empty && (
        <p
          className="m-0 mt-2 text-caption text-subtle"
          data-testid="devices-empty"
        >
          {pairing
            ? "No devices yet. Devices show up here when people open your invites."
            : "No devices yet. Update this machine to pair devices with a QR code."}
        </p>
      )}
      {groups.map((group) => {
        const mine = group.person === "";
        const rows = group.devices.length + group.offers.length;
        if (!mine && rows === 0) return null;
        if (mine && rows === 0 && !(showThisDevice && !empty)) return null;
        const items = (
          <>
            {group.devices.map((device) => (
              <ApprovedRow
                key={device.nodeId}
                device={device}
                thisDevice={device.nodeId === thisNodeId}
                mine={mine}
                actions={live}
              />
            ))}
            {mine && showThisDevice && thisNodeId && (
              <ThisDevice nodeId={thisNodeId} actions={live} />
            )}
          </>
        );
        const offerRows = (name: string) =>
          group.offers.map((row) => (
            <PersonRow
              key={row.offer}
              row={row}
              name={name}
              onCancel={live ? () => people.cancel(row.offer) : undefined}
            />
          ));
        if (mine)
          return (
            <DeviceGroup key="" heading="Your own" label="Your devices">
              {items}
            </DeviceGroup>
          );
        const fallback =
          group.offers.find((r) => r.personName)?.personName ??
          shortKey(group.person);
        return profileSession ? (
          <ProfileGroup
            key={group.person}
            session={profileSession}
            person={group.person}
            fallback={fallback}
          >
            {(name) => (
              <>
                {items}
                {offerRows(name)}
              </>
            )}
          </ProfileGroup>
        ) : (
          <DeviceGroup
            key={group.person}
            heading={fallback}
            label={`${fallback}'s devices`}
          >
            {items}
            {offerRows(fallback)}
          </DeviceGroup>
        );
      })}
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
      {empty && showThisDevice && thisNodeId && (
        <ul className={`${styles.deviceCard} mt-2`} aria-label="This device">
          <ThisDevice nodeId={thisNodeId} actions={live} />
        </ul>
      )}
      {/* Devices arrive with invites; this is for the owner's own new computers. */}
      {canPair && !adding && !sending && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="subtle"
            aria-label="Add device…"
            onClick={() => setAdding(true)}
          >
            Add device
          </Button>
          {sendsToPeople && (
            <Button
              size="sm"
              variant="subtle"
              aria-label="Send to a person…"
              onClick={() => setSending(true)}
            >
              Send to a person
            </Button>
          )}
        </div>
      )}
    </Section>
  );
}
