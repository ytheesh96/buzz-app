// The Machines page inspector: the selected machine's status, connection,
// agents and sharing, with every action for it. This computer's inspector
// also holds its hosting controls.
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  formatPlatformLabel,
  primaryWssUrl,
  refreshRemoteMachine,
  type RemoteMachine,
  type RemoteMachineStatus,
} from "../../features/agents/remote-machines";
import {
  type LocalBuzzHostSnapshot,
  localBuzzHost,
} from "../../features/agents/local-buzz-host";
import type { MachineRouteType } from "../../features/agents/iroh-tunnel";
import type { OpenTarget } from "../../features/navigation/targets";
import type { Profile } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import {
  DotsThreeIcon,
  LaptopIcon,
  MonitorIcon,
  ShareIcon,
} from "../../shared/design-system/icons";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { LocalBuzzHostSection } from "../../app/LocalBuzzHostSection";
import { MachineSectionsSlot } from "../../features/machine-sections/MachineSectionsSlot";
import { useProfiles } from "../agents/AgentShareAccess";
import { agentTarget } from "../agents/routes";
import {
  isRunning,
  machineAgentsFrom,
  type MachineAgent,
  type MachineClient,
  type MachineSharingState,
  useMachineServices,
} from "./machine-services";
import { MachineShareDialog, personStatus } from "./MachineShareDialog";
import { MachineDevices } from "./MachineDevices";
import { MachineCardUpdate } from "./MachineUpdate";
import {
  type MachineUpdate,
  useMachineUpdate,
  versionLabel,
} from "./machine-update";
import { machineLinkLabel } from "./machine-link";
import styles from "./MachinesMap.module.css";

export type Navigator = Readonly<{ open(target: OpenTarget): unknown }>;

const SHARE_HINT = "Let a friend run their own agents on this machine";

const ROUTE_LABELS: Record<MachineRouteType, string> = {
  iroh: "direct connection (Iroh)",
  wss: "web address (WSS)",
};

/** An agent's desktop in Viewport; Viewport offers to turn it on when it is off. */
const desktopTarget = (pubkey: string): OpenTarget => ({
  version: 1,
  kind: "page",
  pluginId: "local.buzz-host.viewport",
  pageId: "desktops",
  route: { version: 1, params: { pubkey } },
});

const AGENTS_PAGE: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "buzz.agents",
  pageId: "agents",
};

export function Row({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <span className={`${styles.row} text-caption`}>
      <span>{label}</span>
      <span>{children}</span>
    </span>
  );
}

export const muted = (text: string) => (
  <span className="text-subtle">{text}</span>
);

/** A machine's agents from buzz-host, refreshed when its status changes. */
function useMachineAgents(
  machine: RemoteMachine,
  status: RemoteMachineStatus | undefined,
  client: MachineClient | undefined,
) {
  const [agents, setAgents] = useState<readonly MachineAgent[]>();
  const [error, setError] = useState("");
  const online = status?.state === "online";
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-list after each check.
  useEffect(() => {
    if (!client || !online) return;
    const controller = new AbortController();
    client
      .call(
        "list",
        {},
        { machineId: machine.id, signal: controller.signal, timeoutMs: 20000 },
      )
      .then(
        (raw) => {
          if (controller.signal.aborted) return;
          setAgents(machineAgentsFrom(raw));
          setError("");
        },
        (reason: unknown) => {
          if (!controller.signal.aborted)
            setError(reason instanceof Error ? reason.message : String(reason));
        },
      );
    return () => controller.abort();
  }, [client, machine.id, online, status?.checkedAt]);
  return { agents, error };
}

/** Who a machine is shared with (admin) or who shared it (guest). */
function useSharingState(
  machine: RemoteMachine,
  online: boolean,
  revision: number,
) {
  const { sharing } = useMachineServices();
  const [state, setState] = useState<MachineSharingState>();
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision re-reads after the Share dialog closes.
  useEffect(() => {
    if (!sharing || !online) return;
    const controller = new AbortController();
    sharing.read(machine, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        setState(next);
        setFailed(false);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [sharing, machine, online, revision]);
  return { sharing: state, sharingFailed: failed };
}

/** Everything the card and the inspector show for one machine, read once. */
export type MachineView = Readonly<{
  agents: readonly MachineAgent[] | undefined;
  agentsError: string;
  sharing: MachineSharingState | undefined;
  /** Reading who it's shared with failed. */
  sharingFailed: boolean;
  /** Re-read sharing, after the Share dialog closes. */
  reloadSharing(): void;
  update: MachineUpdate | undefined;
  /** Relay profiles of the agents and the people it's shared with. */
  profiles: ReadonlyMap<string, Profile>;
  nameOf(pubkey: string | null | undefined, fallback?: string): string;
}>;

export function useMachineView(
  machine: RemoteMachine,
  status: RemoteMachineStatus | undefined,
  session: RelaySession,
  client: MachineClient | undefined,
): MachineView {
  const online = status?.state === "online";
  const guest = machine.role === "guest";
  const [revision, setRevision] = useState(0);
  const { sharing, sharingFailed } = useSharingState(machine, online, revision);
  const { agents, error } = useMachineAgents(machine, status, client);
  const update = useMachineUpdate(
    machine.id,
    client,
    !guest && online,
    status?.checkedAt,
  );
  const ids = [
    sharing?.sharedBy ?? "",
    ...(sharing?.people.flatMap((p) => (p.pubkey ? [p.pubkey] : [])) ?? []),
    ...(agents?.map((agent) => agent.pubkey) ?? []),
  ].filter((id) => /^[0-9a-f]{64}$/.test(id));
  const profiles = useProfiles(session, ids);
  return {
    agents,
    agentsError: error,
    sharing,
    sharingFailed,
    reloadSharing: () => setRevision((r) => r + 1),
    update,
    profiles,
    nameOf: (pubkey, fallback) =>
      (pubkey && profiles.get(pubkey)?.name) ||
      fallback ||
      (pubkey ? (abbreviatedPublicKey(pubkey) ?? pubkey) : "Someone"),
  };
}

function hostLabel(machine: RemoteMachine): string {
  if (machine.host) return machine.host;
  const url = primaryWssUrl(machine);
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-1">
      <h3 className="m-0 mt-3 text-label font-medium">{title}</h3>
      {children}
    </section>
  );
}

function StatusValue({ status }: { status: RemoteMachineStatus | undefined }) {
  const state = status?.state;
  return (
    <>
      <span
        className={styles.dot}
        data-off={state === "offline" ? "" : undefined}
        data-checking={
          state !== "online" && state !== "offline" ? "" : undefined
        }
      />
      {state === "online"
        ? "Online"
        : state === "offline"
          ? "Can't reach"
          : "Checking…"}
    </>
  );
}

function pathLabel(status: RemoteMachineStatus | undefined): string {
  if (status?.state === "offline") return "Not connected";
  if (status?.state !== "online") return "Checking…";
  if (status.activePath === "direct")
    return status.activeRoute === "iroh" ? "Direct" : "Direct to the machine";
  if (status.activePath === "relay") return "Via relay";
  if (status.activePath === "none") return "Not measured";
  return "Checking…";
}

function versionValue(update: MachineUpdate | undefined): string | undefined {
  const info = update?.info;
  if (!info) return undefined;
  const installed = versionLabel(info.installed);
  if (!info.managed)
    return installed
      ? `${installed} · updates outside Buzz`
      : "Updates outside Buzz";
  return installed || "Unknown";
}

function InspectorMenu({
  machine,
  canShare,
  onShare,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
  canShare: boolean;
  onShare(): void;
  onEdit?: (() => void) | undefined;
  onRemove(): void;
}) {
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            aria-label={`More for ${machine.name}`}
            title="More"
            variant="ghost"
            size="sm"
            icon={<DotsThreeIcon aria-hidden="true" />}
          />
        }
      />
      <MenuPopup align="end">
        <MenuItem onClick={() => void refreshRemoteMachine(machine.id)}>
          Check now
        </MenuItem>
        {canShare && (
          <MenuItem onClick={onShare}>Invite to this machine…</MenuItem>
        )}
        {onEdit && <MenuItem onClick={onEdit}>Edit configuration</MenuItem>}
        <MenuItem tone="danger" onClick={onRemove}>
          Remove from this app
        </MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}

export function MachineInspector({
  machine,
  status,
  session,
  viewer,
  client,
  navigator,
  view,
  thisComputer,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
  status: RemoteMachineStatus | undefined;
  session: RelaySession;
  viewer: string;
  client: MachineClient | undefined;
  navigator: Navigator;
  view: MachineView;
  thisComputer: boolean;
  onEdit(): void;
  onRemove(): void;
}) {
  const { agents, agentsError, sharing, update, profiles, nameOf } = view;
  const online = status?.state === "online";
  const link = machineLinkLabel(machine, status);
  const guest = machine.role === "guest";
  const { sharing: adapter } = useMachineServices();
  const [sharingOpen, setSharingOpen] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null);
  const desktops = machine.capabilities?.desktop !== false;
  const canShare = !guest && online && !!adapter && sharing?.role === "admin";
  const local = localBuzzHost();
  const here = useSyncExternalStore(
    local.subscribe,
    local.snapshot,
    local.snapshot,
  ).status;
  // A deploy.sh install here knows its commit; buzz-host doesn't report it.
  const version =
    thisComputer && here?.installKind === "external" && here.sourceRevision
      ? `From source (${here.sourceRevision})`
      : versionValue(update);
  const running = agents?.filter(isRunning).length ?? 0;
  const Icon = thisComputer ? LaptopIcon : MonitorIcon;
  return (
    <div className="grid gap-1 px-4 pt-3 pb-6">
      <div className="flex items-center gap-2">
        <Icon size={20} aria-hidden="true" />
        <h2 className="m-0 min-w-0 flex-1 truncate text-body font-medium">
          {machine.name}
        </h2>
        <InspectorMenu
          machine={machine}
          canShare={canShare}
          onShare={() => setSharingOpen(true)}
          onEdit={guest ? undefined : onEdit}
          onRemove={onRemove}
        />
      </div>
      {thisComputer && (
        <p className="m-0 text-caption text-subtle">
          This computer hosts agents, so they keep running after Buzz closes.
        </p>
      )}

      <Section title="Status">
        <Row label="Status">
          <StatusValue status={status} />
        </Row>
        {version && <Row label="Version">{version}</Row>}
        {machine.platform && (
          <Row label="Platform">{formatPlatformLabel(machine.platform)}</Row>
        )}
        {status?.state === "offline" && status.error && (
          <p className="m-0 text-caption text-subtle">{status.error}</p>
        )}
        <MachineCardUpdate
          machineId={machine.id}
          machineName={machine.name}
          update={update}
          client={client}
        />
      </Section>

      {thisComputer ? (
        <LocalBuzzHostSection title="Hosting" subtitle="" compact />
      ) : (
        <Section title="Connection">
          {link && <Row label="Connection">{link}</Row>}
          <Row label="Path">{pathLabel(status)}</Row>
          {online && status?.rttMs !== undefined && (
            <Row label="Round trip">{`${status.rttMs} ms`}</Row>
          )}
          <Accordion
            variant="settings"
            items={[
              {
                value: "connection-details",
                title: "Connection details",
                triggerLabel: "Connection details",
                content: (
                  <div className="grid gap-1">
                    <PreferenceRow
                      title="Address"
                      subtitle={
                        hostLabel(machine) || "Direct connection (Iroh)"
                      }
                    />
                    <PreferenceRow
                      title="Connected"
                      subtitle={
                        status?.state === "online"
                          ? status.activeRoute
                            ? `Yes, over ${ROUTE_LABELS[status.activeRoute]}`
                            : "Yes"
                          : status?.state === "offline"
                            ? `No${status.error ? ` · ${status.error}` : ""}`
                            : "Checking…"
                      }
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        onClick={() => void refreshRemoteMachine(machine.id)}
                      >
                        Check now
                      </Button>
                      {!guest && (
                        <Button size="sm" onClick={onEdit}>
                          Edit configuration
                        </Button>
                      )}
                    </div>
                  </div>
                ),
              },
            ]}
          />
        </Section>
      )}

      <Section title={guest ? "Your agents" : "Agents"}>
        {!online ? (
          <p className="m-0 text-caption text-subtle">
            {status?.state === "offline"
              ? `Can't reach ${machine.name} right now.`
              : "Checking…"}
          </p>
        ) : agentsError ? (
          <p role="alert" className="m-0 text-caption text-danger">
            {agentsError}
          </p>
        ) : !agents ? (
          <p className="m-0 text-caption text-subtle">Loading agents…</p>
        ) : agents.length === 0 ? (
          <p className="m-0 text-caption text-subtle">
            No agents yet. Create one in Agents → New agent and pick{" "}
            {machine.name} under Run on.
          </p>
        ) : (
          <>
            <Row label="Agents">{`${running} running`}</Row>
            <ul className="m-0 grid list-none gap-0.5 p-0">
              {agents.map((agent) => (
                <li key={agent.pubkey} className="flex items-center gap-1">
                  <SurfaceButton
                    className={`${styles.agentButton} text-caption`}
                    title={`Open ${agent.name}`}
                    onClick={() =>
                      void navigator.open(agentTarget(agent.pubkey))
                    }
                  >
                    <Avatar
                      src={profiles.get(agent.pubkey)?.picture}
                      alt=""
                      fallback={agent.name}
                      shape="squircle"
                      size="compact"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {agent.name}
                    </span>
                    <span className="inline-flex items-center gap-1 text-subtle">
                      <span
                        className={styles.dot}
                        data-checking={isRunning(agent) ? undefined : ""}
                      />
                      {isRunning(agent) ? "Running" : "Stopped"}
                    </span>
                  </SurfaceButton>
                  {desktops && (
                    <IconButton
                      aria-label={`Open ${agent.name}'s desktop`}
                      title="Open desktop"
                      variant="ghost"
                      size="xs"
                      icon={<MonitorIcon aria-hidden="true" />}
                      onClick={() =>
                        void navigator.open(desktopTarget(agent.pubkey))
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        <Button
          size="sm"
          variant="subtle"
          onClick={() => void navigator.open(AGENTS_PAGE)}
        >
          Open agents
        </Button>
      </Section>

      {!guest && (
        <MachineDevices
          machineId={machine.id}
          machineName={machine.name}
          client={client}
          online={online}
          // Only hosts that advertise the gateway.devices.* methods.
          supported={machine.capabilities?.gatewayDevices === true}
          pairing={machine.capabilities?.gatewayPairing === true}
          personPairing={machine.capabilities?.gatewayPersonPairing === true}
          section={Section}
        />
      )}

      {!guest && (
        <MachineSectionsSlot
          machine={{ id: machine.id, name: machine.name, online }}
          section={Section}
        />
      )}

      <Section title="Sharing">
        {guest ? (
          <p className="m-0 text-caption text-subtle">
            {sharing?.sharedBy
              ? `${nameOf(sharing.sharedBy)} shared this machine with you`
              : "This machine is shared with you"}
            . You see only your own agents here.
          </p>
        ) : sharing?.role !== "admin" ? (
          <p className="m-0 text-caption text-subtle">
            {!online
              ? "Shown when the machine is online."
              : view.sharingFailed
                ? "Couldn't load who it's shared with."
                : "Loading…"}
          </p>
        ) : sharing.people.length === 0 ? (
          <Row label="Shared with">{muted("No one")}</Row>
        ) : (
          <ul className="m-0 grid list-none gap-1 p-0">
            {sharing.people.map((person) => {
              const name = nameOf(person.pubkey, person.label);
              return (
                <li
                  key={person.id}
                  className="flex items-center gap-2 text-caption"
                  title={personStatus(person, name)}
                >
                  <Avatar
                    src={
                      person.pubkey
                        ? profiles.get(person.pubkey)?.picture
                        : undefined
                    }
                    alt=""
                    fallback={name}
                    shape="circle"
                    size="tiny"
                  />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="text-subtle">
                    {personStatus(person, name)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {canShare && (
          <Button
            ref={shareButton}
            size="sm"
            variant="subtle"
            title={SHARE_HINT}
            onClick={() => setSharingOpen(true)}
          >
            <ShareIcon size={16} aria-hidden="true" />
            Invite to this machine…
          </Button>
        )}
      </Section>
      {sharingOpen && adapter && (
        <MachineShareDialog
          machine={machine}
          sharing={adapter}
          session={session}
          viewer={viewer}
          trigger={shareButton}
          onClose={() => {
            setSharingOpen(false);
            view.reloadSharing();
          }}
        />
      )}
    </div>
  );
}

/** This computer when it doesn't host agents: its hosting controls. */
export function ThisComputerInspector({
  snapshot,
}: {
  snapshot: LocalBuzzHostSnapshot;
}) {
  return (
    <div className="grid gap-2 px-4 pt-3 pb-6">
      <div className="flex items-center gap-2">
        <LaptopIcon size={20} aria-hidden="true" />
        <h2 className="m-0 min-w-0 flex-1 truncate text-body font-medium">
          This computer
        </h2>
      </div>
      {snapshot.desktop ? (
        <LocalBuzzHostSection
          title="Hosting"
          subtitle="Run your agents on this computer too. They keep running after Buzz closes."
          compact
        />
      ) : (
        <p className="m-0 text-caption text-subtle">
          Hosting agents on this computer needs the Buzz desktop app.
        </p>
      )}
    </div>
  );
}
