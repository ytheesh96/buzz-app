// Machines: every buzz-host machine this app connects to, as cards, with each
// one's agents, connection, and who it is shared with. Replaces the Self-hosted
// row in Harness defaults and the Self-hosted Agents and Host Sharing settings
// pages. A machine someone shared with you shows who shared it and only your
// own agents, each with its desktop.
import { useEffect, useRef, useState } from "react";
import {
  formatPlatformLabel,
  primaryWssUrl,
  refreshRemoteMachine,
  removeRemoteMachine,
  sshRoute,
  type RemoteMachine,
  type RemoteMachineStatus,
  useRemoteMachines,
  useRemoteMachineStatuses,
} from "../../features/agents/remote-machines";
import {
  peekMachinePairing,
  subscribeMachinePairing,
  takeMachinePairing,
  type MachinePairing,
} from "../../features/agents/machine-pairing";
import type { MachineRouteType } from "../../features/agents/iroh-tunnel";
import type { OpenTarget } from "../../features/navigation/targets";
import type { RelayData } from "../../features/relay/service";
import { useRelayConnection } from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import {
  ArrowLeftIcon,
  CloudIcon,
  CloudOffIcon,
  DotsThreeIcon,
  MonitorIcon,
  PlusIcon,
  ShareIcon,
} from "../../shared/design-system/icons";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { LocalBuzzHostSection } from "../../app/LocalBuzzHostSection";
import { MachineEditorDialog } from "../../app/RemoteMachinesSettings";
import { useProfiles } from "../agents/AgentShareAccess";
import { agentTarget } from "../agents/routes";
import {
  isRunning,
  machineAgentsFrom,
  type MachineAgent,
  type MachineClient,
  type MachineSharingState,
  useCheckNewMachines,
  useMachineServices,
} from "./machine-services";
import { MachineShareDialog, personStatus } from "./MachineShareDialog";
import { MachineCardUpdate, MachineVersionRow } from "./MachineUpdate";
import { useMachineUpdate } from "./machine-update";

export const MACHINES_PAGE_ID = "machines";

const SHARE_HINT = "Let a friend run their own agents on this machine";

const ROUTE_LABELS: Record<MachineRouteType, string> = {
  iroh: "direct connection (Iroh)",
  wss: "web address (WSS)",
  ssh: "SSH",
};

/** An agent's desktop in Viewport; Viewport offers to turn it on when it is off. */
const desktopTarget = (pubkey: string): OpenTarget => ({
  version: 1,
  kind: "page",
  pluginId: "local.buzz-host.viewport",
  pageId: "desktops",
  route: { version: 1, params: { pubkey } },
});

type Navigator = Readonly<{ open(target: OpenTarget): unknown }>;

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
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision re-reads after the Share dialog closes.
  useEffect(() => {
    if (!sharing || !online) return;
    const controller = new AbortController();
    sharing.read(machine, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setState(next);
      },
      () => {},
    );
    return () => controller.abort();
  }, [sharing, machine, online, revision]);
  return state;
}

function hostLabel(machine: RemoteMachine): string {
  const ssh = sshRoute(machine);
  if (ssh) return ssh.target;
  if (machine.host) return machine.host;
  const url = primaryWssUrl(machine);
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function agentsLine(
  agents: readonly MachineAgent[] | undefined,
  status: RemoteMachineStatus | undefined,
) {
  if (agents) {
    const running = agents.filter(isRunning).length;
    const total = agents.length;
    return `${total} ${total === 1 ? "agent" : "agents"} · ${running} running`;
  }
  const count = status?.agentCount;
  return count === undefined
    ? ""
    : `${count} ${count === 1 ? "agent" : "agents"}`;
}

function StatusBadge({ status }: { status: RemoteMachineStatus | undefined }) {
  if (status?.state === "online") return <Badge tone="success">Online</Badge>;
  if (status?.state === "offline") return <Badge>Offline</Badge>;
  return <Badge>Checking…</Badge>;
}

function MachineMenu({
  machine,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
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
        {onEdit && <MenuItem onClick={onEdit}>Edit configuration</MenuItem>}
        <MenuItem tone="danger" onClick={onRemove}>
          Remove from this app
        </MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}

function sharedLine(
  machine: RemoteMachine,
  sharing: MachineSharingState | undefined,
  nameOf: (pubkey: string | null | undefined, fallback?: string) => string,
) {
  if (machine.role === "guest") {
    return sharing?.sharedBy
      ? `Shared with you by ${nameOf(sharing.sharedBy)}`
      : "Shared with you";
  }
  if (sharing?.role !== "admin") return "";
  if (!sharing.people.length) return "Not shared · only you use it";
  const names = sharing.people.map((p) => nameOf(p.pubkey, p.label));
  return `Shared with ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`;
}

function MachineCard({
  machine,
  status,
  session,
  viewer,
  client,
  onOpen,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
  status: RemoteMachineStatus | undefined;
  session: RelaySession;
  viewer: string;
  client: MachineClient | undefined;
  onOpen(): void;
  onEdit(): void;
  onRemove(): void;
}) {
  const online = status?.state === "online";
  const [revision, setRevision] = useState(0);
  const sharing = useSharingState(machine, online, revision);
  const { sharing: adapter } = useMachineServices();
  const { agents } = useMachineAgents(machine, status, client);
  const nameOf = useNames(session, [
    sharing?.sharedBy ?? "",
    ...(sharing?.people.flatMap((p) => (p.pubkey ? [p.pubkey] : [])) ?? []),
  ]);
  const [sharingOpen, setSharingOpen] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null);
  const guest = machine.role === "guest";
  const platform = formatPlatformLabel(machine.platform);
  const canShare = !guest && online && !!adapter && sharing?.role === "admin";
  const update = useMachineUpdate(
    machine.id,
    client,
    !guest && online,
    status?.checkedAt,
  );
  return (
    <li className="grid content-start gap-3 rounded-[var(--radius-card,12px)] border border-[var(--border-standard)] p-4">
      <SurfaceButton
        className="grid gap-1 text-start"
        aria-label={`Open ${machine.name}`}
        onClick={onOpen}
      >
        <span className="flex items-center gap-2">
          {status?.state === "offline" ? (
            <CloudOffIcon size={20} aria-hidden="true" />
          ) : (
            <CloudIcon size={20} aria-hidden="true" />
          )}
          <span className="truncate text-body font-medium">{machine.name}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          <StatusBadge status={status} />
          {platform && <Badge>{platform}</Badge>}
          {guest && <Badge>Guest</Badge>}
        </span>
        <span className="truncate text-caption text-subtle">
          {agentsLine(agents, status)}
        </span>
        <span className="truncate text-caption text-subtle">
          {sharedLine(machine, sharing, nameOf)}
        </span>
      </SurfaceButton>
      <MachineCardUpdate
        machineId={machine.id}
        machineName={machine.name}
        update={update}
        client={client}
      />
      <div className="flex items-center justify-end gap-1">
        {canShare && (
          <Button
            ref={shareButton}
            size="sm"
            variant="subtle"
            title={SHARE_HINT}
            onClick={() => setSharingOpen(true)}
          >
            <ShareIcon size={16} aria-hidden="true" />
            Share
          </Button>
        )}
        <MachineMenu
          machine={machine}
          onEdit={guest ? undefined : onEdit}
          onRemove={onRemove}
        />
      </div>
      {sharingOpen && adapter && (
        <MachineShareDialog
          machine={machine}
          sharing={adapter}
          session={session}
          viewer={viewer}
          trigger={shareButton}
          onClose={() => {
            setSharingOpen(false);
            setRevision((r) => r + 1);
          }}
        />
      )}
    </li>
  );
}

/** Display names for pubkeys from the relay's profiles, else a short key. */
function useNames(session: RelaySession, ids: readonly string[]) {
  const profiles = useProfiles(
    session,
    ids.filter((id) => /^[0-9a-f]{64}$/.test(id)),
  );
  return (pubkey: string | null | undefined, fallback?: string) =>
    (pubkey && profiles.get(pubkey)?.name) ||
    fallback ||
    (pubkey ? (abbreviatedPublicKey(pubkey) ?? pubkey) : "Someone");
}

function MachineDetail({
  machine,
  status,
  session,
  viewer,
  client,
  navigator,
  onBack,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
  status: RemoteMachineStatus | undefined;
  session: RelaySession;
  viewer: string;
  client: MachineClient | undefined;
  navigator: Navigator;
  onBack(): void;
  onEdit(): void;
  onRemove(): void;
}) {
  const online = status?.state === "online";
  const guest = machine.role === "guest";
  const [revision, setRevision] = useState(0);
  const sharing = useSharingState(machine, online, revision);
  const { sharing: adapter } = useMachineServices();
  const { agents, error } = useMachineAgents(machine, status, client);
  const nameOf = useNames(session, [
    sharing?.sharedBy ?? "",
    ...(sharing?.people.flatMap((p) => (p.pubkey ? [p.pubkey] : [])) ?? []),
  ]);
  const [sharingOpen, setSharingOpen] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null);
  const desktops = machine.capabilities?.desktop !== false;
  const canShare = !guest && online && !!adapter && sharing?.role === "admin";
  const update = useMachineUpdate(
    machine.id,
    client,
    !guest && online,
    status?.checkedAt,
  );
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <IconButton
          aria-label="All machines"
          title="All machines"
          variant="ghost"
          size="sm"
          icon={<ArrowLeftIcon aria-hidden="true" />}
          onClick={onBack}
        />
        <h2 className="m-0 min-w-0 flex-1 truncate text-heading">
          {machine.name}
        </h2>
        <StatusBadge status={status} />
        {canShare && (
          <Button
            ref={shareButton}
            size="sm"
            variant="subtle"
            title={SHARE_HINT}
            onClick={() => setSharingOpen(true)}
          >
            <ShareIcon size={16} aria-hidden="true" />
            Share
          </Button>
        )}
        <MachineMenu
          machine={machine}
          onEdit={guest ? undefined : onEdit}
          onRemove={onRemove}
        />
      </div>
      {guest && (
        <p className="m-0 text-body-sm text-subtle">
          {sharing?.sharedBy
            ? `${nameOf(sharing.sharedBy)} shared this machine with you`
            : "This machine is shared with you"}
          . You see only your own agents here, and each one has its own private
          desktop for its files.
        </p>
      )}
      <section className="grid gap-2">
        <InlineHeader
          title={guest ? "Your agents" : "Agents"}
          subtitle={agentsLine(agents, status) || undefined}
        />
        {!online ? (
          <p className="m-0 text-body-sm text-subtle">
            {status?.state === "offline"
              ? `${machine.name} is offline${status.error ? ` (${status.error})` : ""}.`
              : "Checking…"}
          </p>
        ) : error ? (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {error}
          </p>
        ) : !agents ? (
          <p className="m-0 text-body-sm text-subtle">Loading agents…</p>
        ) : agents.length === 0 ? (
          <p className="m-0 text-body-sm text-subtle">
            No agents yet. Create one in Agents → New agent and pick{" "}
            {machine.name} under Run on.
          </p>
        ) : (
          <SettingsGroup>
            {agents.map((agent) => (
              <PreferenceRow
                key={agent.pubkey}
                title={agent.name}
                subtitle={[
                  isRunning(agent) ? "Running" : "Stopped",
                  agent.runtime,
                  agent.runner && agent.runner !== "host"
                    ? "Sandboxed"
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                trailing={
                  <div className="flex items-center gap-1">
                    {desktops && (
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={() =>
                          void navigator.open(desktopTarget(agent.pubkey))
                        }
                      >
                        <MonitorIcon size={16} aria-hidden="true" />
                        Open desktop
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="subtle"
                      onClick={() =>
                        void navigator.open(agentTarget(agent.pubkey))
                      }
                    >
                      Profile
                    </Button>
                  </div>
                }
              />
            ))}
          </SettingsGroup>
        )}
      </section>
      {!guest && sharing?.role === "admin" && (
        <section className="grid gap-2">
          <InlineHeader
            title="Shared with"
            subtitle="People you share with run their own agents here, each in a separate sandbox. They see only their own agents, not yours."
          />
          {sharing.people.length === 0 ? (
            <p className="m-0 text-body-sm text-subtle">
              {canShare
                ? "Only you. Choose Share to let a friend run their own agents here."
                : "Only you."}
            </p>
          ) : (
            <SettingsGroup>
              {sharing.people.map((person) => {
                const name = nameOf(person.pubkey, person.label);
                return (
                  <PreferenceRow
                    key={person.id}
                    title={name}
                    subtitle={personStatus(person, name)}
                  />
                );
              })}
            </SettingsGroup>
          )}
        </section>
      )}
      <section className="grid gap-2">
        <InlineHeader title="About this machine" />
        <SettingsGroup>
          <MachineVersionRow
            machineId={machine.id}
            machineName={machine.name}
            update={update}
            client={client}
          />
          {machine.platform && (
            <PreferenceRow
              title="System"
              subtitle={formatPlatformLabel(machine.platform)}
            />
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
                      trailing={
                        guest ? undefined : (
                          <Button size="sm" onClick={onEdit}>
                            Edit configuration
                          </Button>
                        )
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
                      trailing={
                        <Button
                          size="sm"
                          onClick={() => void refreshRemoteMachine(machine.id)}
                        >
                          Check now
                        </Button>
                      }
                    />
                  </div>
                ),
              },
            ]}
          />
        </SettingsGroup>
      </section>
      {sharingOpen && adapter && (
        <MachineShareDialog
          machine={machine}
          sharing={adapter}
          session={session}
          viewer={viewer}
          trigger={shareButton}
          onClose={() => {
            setSharingOpen(false);
            setRevision((r) => r + 1);
          }}
        />
      )}
    </div>
  );
}

type Dialog =
  | Readonly<{ kind: "add"; pairing?: MachinePairing }>
  | Readonly<{ kind: "edit"; machine: RemoteMachine }>
  | Readonly<{ kind: "remove"; machine: RemoteMachine }>;

export function MachinesPage({
  relay,
  navigator,
}: {
  relay: RelayData;
  navigator: Navigator;
}) {
  const machines = useRemoteMachines();
  const statuses = useRemoteMachineStatuses();
  useCheckNewMachines(machines, statuses);
  const { client } = useMachineServices();
  const connection = useRelayConnection(relay);
  const session =
    connection.status === "ready" ? connection.session : undefined;
  const viewer = connection.status === "ready" ? connection.viewer : undefined;
  const [selected, setSelected] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();

  // A `buzz://pair` link opens Add machine, prefilled, once.
  useEffect(() => {
    const show = () => {
      const next = peekMachinePairing();
      if (!next) return;
      takeMachinePairing(next.id);
      setDialog({ kind: "add", pairing: next });
    };
    show();
    return subscribeMachinePairing(show);
  }, []);

  const current = machines.find((m) => m.id === selected);
  const add = (
    <Button
      size="sm"
      variant="prominent"
      onClick={() => setDialog({ kind: "add" })}
    >
      <PlusIcon size={16} aria-hidden="true" />
      Add machine
    </Button>
  );
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Machines">
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader
            title={
              <PanelHeaderLabel
                title="Machines"
                icon={<CloudIcon size={16} />}
              />
            }
            actions={add}
          />
          <div className="min-h-0 flex-1 overflow-auto p-6">
            {!session || !viewer ? (
              <p className="m-0 text-body-sm text-subtle">Connecting…</p>
            ) : current ? (
              <MachineDetail
                machine={current}
                status={statuses[current.id]}
                session={session}
                viewer={viewer}
                client={client}
                navigator={navigator}
                onBack={() => setSelected(undefined)}
                onEdit={() => setDialog({ kind: "edit", machine: current })}
                onRemove={() => setDialog({ kind: "remove", machine: current })}
              />
            ) : (
              <div className="grid gap-6">
                {machines.length === 0 ? (
                  <EmptyState
                    icon={<CloudIcon size={24} aria-hidden="true" />}
                    title="No machines yet"
                    description="A machine is a computer that runs your agents, so they keep working while this one is off. Add a Linux or Mac computer that runs buzz-host, and share it with friends if you like."
                    action={add}
                  />
                ) : (
                  <p className="m-0 text-body-sm text-subtle">
                    A machine is a computer that runs your agents, so they keep
                    working while this one is off. Share one to let a friend run
                    their own agents on it.
                  </p>
                )}
                {machines.length > 0 && (
                  <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0">
                    {machines.map((machine) => (
                      <MachineCard
                        key={machine.id}
                        machine={machine}
                        status={statuses[machine.id]}
                        session={session}
                        viewer={viewer}
                        client={client}
                        onOpen={() => setSelected(machine.id)}
                        onEdit={() => setDialog({ kind: "edit", machine })}
                        onRemove={() => setDialog({ kind: "remove", machine })}
                      />
                    ))}
                  </ul>
                )}
                <LocalBuzzHostSection />
              </div>
            )}
          </div>
        </div>
      </FullPageSurface>
      {(dialog?.kind === "add" || dialog?.kind === "edit") && (
        <MachineEditorDialog
          key={
            dialog.kind === "edit"
              ? dialog.machine.id
              : (dialog.pairing?.id ?? "add")
          }
          machine={dialog.kind === "edit" ? dialog.machine : undefined}
          {...(dialog.kind === "add" && dialog.pairing
            ? { pairing: dialog.pairing }
            : {})}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === "remove" && (
        <AlertDialog
          title={`Remove ${dialog.machine.name}?`}
          description="Buzz disconnects from this machine. Agents already running on it keep running until they are removed there."
          onClose={() => setDialog(undefined)}
          actions={
            <>
              <Button onClick={() => setDialog(undefined)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  removeRemoteMachine(dialog.machine.id);
                  if (selected === dialog.machine.id) setSelected(undefined);
                  setDialog(undefined);
                }}
              >
                Remove
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
