// Machines: every buzz-host machine this app connects to, drawn as a map
// around This computer, with how each one is connected, its agents and who it
// is shared with. Selecting a card shows its details and actions in the
// inspector on the right, or in place of the map when both don't fit. A machine
// someone shared with you shows who shared it and only your own agents. In a
// narrow window the map becomes a list.
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  formatPlatformLabel,
  measureMachinePath,
  removeRemoteMachine,
  type RemoteMachine,
  type RemoteMachineStatus,
  useRemoteMachines,
  useRemoteMachineStatuses,
} from "../../features/agents/remote-machines";
import {
  findLocalAdoptedMachine,
  type LocalBuzzHostSnapshot,
  localBuzzHost,
} from "../../features/agents/local-buzz-host";
import {
  peekMachinePairing,
  subscribeMachinePairing,
  takeMachinePairing,
  type MachinePairing,
} from "../../features/agents/machine-pairing";
import type { RelayData } from "../../features/relay/service";
import { useRelayConnection } from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import { visibleInterval } from "../../shared/visible-interval";
import {
  ArrowLeftIcon,
  CloudIcon,
  CloudOffIcon,
  LaptopIcon,
  LightningIcon,
  MonitorIcon,
  PlusIcon,
  SidebarRightIcon,
} from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { Button } from "../../shared/design-system/ui/Button";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { MachineEditorDialog } from "../../app/RemoteMachinesSettings";
import { MachinesUpdateAction } from "./MachineUpdate";
import {
  isRunning,
  type MachineClient,
  useCheckNewMachines,
  useMachineServices,
} from "./machine-services";
import {
  canOfferUpdate,
  isUpdating,
  type MachineUpdate,
} from "./machine-update";
import {
  DETAILS_WIDTH,
  fitMap,
  layoutMap,
  type MapNode,
  roundedPath,
} from "./machine-map-layout";
import {
  MachineInspector,
  muted,
  Row,
  type Navigator,
  ThisComputerInspector,
  useMachineView,
  type MachineView,
} from "./MachineInspector";
import { machineLinkLabel } from "./machine-link";
import styles from "./MachinesMap.module.css";

const THIS_COMPUTER = "this-computer";
const ADD_MACHINE = "add-machine";
/** How often the page re-reads each Iroh connection's path while open. */
const PATH_POLL_MS = 10_000;

/** What the line to a machine says about its connection. */
export type EdgeState =
  | "direct"
  | "relay"
  | "connected"
  | "checking"
  | "offline";

export function edgeState(status: RemoteMachineStatus | undefined): EdgeState {
  if (status?.state === "offline") return "offline";
  if (status?.state !== "online") return "checking";
  if (status.activePath === "direct") return "direct";
  if (status.activePath === "relay") return "relay";
  // Connected, but the path isn't known (yet): never guess one.
  return status.activePath === "none" ? "connected" : "checking";
}

const EDGE_LABELS: Record<EdgeState, string> = {
  direct: "Direct",
  relay: "Via relay",
  connected: "Connected",
  checking: "Checking…",
  offline: "Can't reach",
};

function EdgeIcon({ state }: { state: EdgeState }) {
  if (state === "direct") return <LightningIcon size={12} aria-hidden="true" />;
  if (state === "relay") return <CloudIcon size={12} aria-hidden="true" />;
  if (state === "offline") return <CloudOffIcon size={12} aria-hidden="true" />;
  return null;
}

function EdgePill({
  state,
  at,
  className = "",
}: {
  state: EdgeState;
  at?: readonly [number, number];
  className?: string | undefined;
}) {
  return (
    <span
      className={`${styles.pill} ${className} text-caption font-medium`}
      data-path={state === "connected" ? "checking" : state}
      style={at ? { left: at[0], top: at[1] } : undefined}
    >
      <EdgeIcon state={state} />
      {EDGE_LABELS[state]}
    </span>
  );
}

function agentsValue(
  view: MachineView,
  status: RemoteMachineStatus | undefined,
) {
  const { agents, profiles } = view;
  if (!agents) {
    if (status?.state === "online")
      return muted(view.agentsError ? "Couldn't load" : "Loading…");
    return status?.agentCount === undefined
      ? muted("Unknown")
      : `${status.agentCount} ${status.agentCount === 1 ? "agent" : "agents"}`;
  }
  if (!agents.length) return muted("None yet");
  const running = agents.filter(isRunning).length;
  return (
    <>
      <AvatarStack
        // Three faces and a "+N" keep the count readable on a 216px card.
        max={3}
        items={agents.map((agent) => ({
          id: agent.pubkey,
          name: agent.name,
          src: profiles.get(agent.pubkey)?.picture,
          shape: "squircle" as const,
        }))}
      />
      <span>
        {running === agents.length
          ? `${running} running`
          : `${running} of ${agents.length} running`}
      </span>
    </>
  );
}

function sharedValue(view: MachineView, guest: boolean) {
  const { sharing, nameOf } = view;
  if (guest)
    return sharing?.sharedBy ? nameOf(sharing.sharedBy) : muted("Someone");
  if (sharing?.role !== "admin")
    return muted(view.sharingFailed ? "Unknown" : "…");
  if (!sharing.people.length) return muted("No one");
  const people = sharing.people;
  return (
    <>
      {people.slice(0, 2).map((person) => {
        const name = nameOf(person.pubkey, person.label);
        return (
          <span key={person.id} className={styles.chip}>
            <Avatar
              src={
                person.pubkey
                  ? view.profiles.get(person.pubkey)?.picture
                  : undefined
              }
              alt=""
              fallback={name}
              shape="circle"
              size="tiny"
            />
            {name}
          </span>
        );
      })}
      {people.length > 2 && <span>+{people.length - 2}</span>}
    </>
  );
}

function updateTag(update: MachineUpdate | undefined) {
  if (!canOfferUpdate(update)) return null;
  return (
    <span className={`${styles.tag} text-caption font-medium`}>
      {isUpdating(update) ? "Updating…" : "Update ready"}
    </span>
  );
}

function lastSeen(
  machine: RemoteMachine,
  status: RemoteMachineStatus | undefined,
) {
  const at = machine.lastSeen ?? status?.checkedAt;
  return at ? relativeTimestamp(at / 1000) : "Not yet";
}

/** A machine's card and, while it is selected, its inspector. */
function MachineNode({
  machine,
  status,
  session,
  viewer,
  client,
  navigator,
  node,
  thisComputer,
  selected,
  inspector,
  list,
  onSelect,
  onEdit,
  onRemove,
}: {
  machine: RemoteMachine;
  status: RemoteMachineStatus | undefined;
  session: RelaySession;
  viewer: string;
  client: MachineClient | undefined;
  navigator: Navigator;
  node: MapNode | undefined;
  thisComputer: boolean;
  selected: boolean;
  inspector: HTMLElement | null;
  list: boolean;
  onSelect(): void;
  onEdit(): void;
  onRemove(): void;
}) {
  const view = useMachineView(machine, status, session, client);
  const guest = machine.role === "guest";
  const state = edgeState(status);
  const offline = status?.state === "offline";
  const Icon = thisComputer ? LaptopIcon : offline ? CloudOffIcon : MonitorIcon;
  const link = thisComputer ? undefined : machineLinkLabel(machine, status);
  return (
    <>
      <SurfaceButton
        className={styles.card}
        style={
          node
            ? {
                left: node.x,
                top: node.y,
                width: node.width,
                height: node.height,
              }
            : undefined
        }
        aria-pressed={selected}
        aria-label={`${machine.name}${thisComputer ? ", this computer" : ""}, ${
          thisComputer ? "hosting on" : EDGE_LABELS[state]
        }${link ? `, ${link}` : ""}`}
        title={link ? `Connection: ${link}` : undefined}
        data-this={thisComputer ? "" : undefined}
        data-dim={offline && !thisComputer ? "" : undefined}
        onClick={onSelect}
      >
        {thisComputer && (
          <span className={`${styles.band} text-caption`}>This computer</span>
        )}
        <span className={styles.body}>
          <Icon size={22} aria-hidden="true" />
          <span className={`${styles.title} text-body font-medium`}>
            <span className="truncate">{machine.name}</span>
            {updateTag(view.update)}
          </span>
          {offline && !thisComputer ? (
            <>
              <Row label="Agents">{agentsValue(view, status)}</Row>
              <Row label="Platform">
                {formatPlatformLabel(machine.platform) || muted("Unknown")}
              </Row>
              <Row label="Last seen">{lastSeen(machine, status)}</Row>
            </>
          ) : (
            <>
              <Row label={guest ? "Your agents" : "Agents"}>
                {agentsValue(view, status)}
              </Row>
              {thisComputer ? (
                <Row label="Hosting">On</Row>
              ) : (
                <Row label="Platform">
                  {formatPlatformLabel(machine.platform) || muted("Unknown")}
                </Row>
              )}
              <Row label={guest ? "Shared by" : "Shared with"}>
                {sharedValue(view, guest)}
              </Row>
            </>
          )}
          {list && !thisComputer && (
            <EdgePill state={state} className={styles.listPath} />
          )}
        </span>
      </SurfaceButton>
      {selected &&
        inspector &&
        createPortal(
          <MachineInspector
            machine={machine}
            status={status}
            session={session}
            viewer={viewer}
            client={client}
            navigator={navigator}
            view={view}
            thisComputer={thisComputer}
            onEdit={onEdit}
            onRemove={onRemove}
          />,
          inspector,
        )}
    </>
  );
}

/** This computer when it doesn't host agents (or Buzz can't tell yet). */
function ThisComputerNode({
  snapshot,
  node,
  selected,
  inspector,
  onSelect,
}: {
  snapshot: LocalBuzzHostSnapshot;
  node: MapNode | undefined;
  selected: boolean;
  inspector: HTMLElement | null;
  onSelect(): void;
}) {
  const { status } = snapshot;
  const hosting = !snapshot.desktop
    ? "Desktop app only"
    : status?.running
      ? "On"
      : snapshot.enabled
        ? "Starting…"
        : "Off";
  const agents = status?.running ? status.agents.length : 0;
  return (
    <>
      <SurfaceButton
        className={styles.card}
        style={
          node
            ? {
                left: node.x,
                top: node.y,
                width: node.width,
                height: node.height,
              }
            : undefined
        }
        aria-pressed={selected}
        aria-label={`This computer, hosting ${hosting.toLowerCase()}`}
        data-this=""
        onClick={onSelect}
      >
        <span className={`${styles.band} text-caption`}>This computer</span>
        <span className={styles.body}>
          <LaptopIcon size={22} aria-hidden="true" />
          <span className={`${styles.title} text-body font-medium`}>
            Your computer
          </span>
          <Row label="Hosting">
            {hosting === "Off" || !snapshot.desktop ? muted(hosting) : hosting}
          </Row>
          <Row label="Agents">
            {agents
              ? `${agents} ${agents === 1 ? "agent" : "agents"}`
              : muted("None here")}
          </Row>
        </span>
      </SurfaceButton>
      {selected &&
        inspector &&
        createPortal(<ThisComputerInspector snapshot={snapshot} />, inspector)}
    </>
  );
}

function AddMachineNode({
  node,
  onAdd,
}: {
  node: MapNode | undefined;
  onAdd(): void;
}) {
  return (
    <SurfaceButton
      className={`${styles.ghost} ${node ? "absolute" : ""}`}
      style={
        node
          ? {
              left: node.x,
              top: node.y,
              width: node.width,
              height: node.height,
            }
          : undefined
      }
      onClick={onAdd}
    >
      <span className={styles.plus}>
        <PlusIcon size={20} aria-hidden="true" />
      </span>
      <span className="text-body font-medium">Add a machine</span>
      <span className="text-caption text-subtle">
        Connect another computer to run agents on, even while this one is off.
      </span>
    </SurfaceButton>
  );
}

/** "● 3 machines online · 1 can't be reached" */
function StatusPill({
  statuses,
  machines,
}: {
  statuses: Readonly<Record<string, RemoteMachineStatus>>;
  machines: readonly RemoteMachine[];
}) {
  const online = machines.filter(
    (m) => statuses[m.id]?.state === "online",
  ).length;
  const offline = machines.filter(
    (m) => statuses[m.id]?.state === "offline",
  ).length;
  return (
    <span
      role="status"
      className="pointer-events-auto inline-flex items-center gap-2 rounded-[var(--radius-pill)] border border-[var(--border-standard)] bg-[var(--surface-popover)] px-4 py-1 text-caption shadow-[var(--shadow-xs)]"
    >
      <span className={styles.dot} data-off={online ? undefined : ""} />
      {`${online} ${online === 1 ? "machine" : "machines"} online`}
      {offline > 0 && (
        <span className="text-subtle">{`· ${offline} can't be reached`}</span>
      )}
    </span>
  );
}

/** Re-reads each online Iroh machine's path while the page is on screen. */
function usePathPolling(
  machines: readonly RemoteMachine[],
  statuses: Readonly<Record<string, RemoteMachineStatus>>,
) {
  const ids = machines
    .filter((m) => {
      const status = statuses[m.id];
      return status?.state === "online" && status.activeRoute === "iroh";
    })
    .map((m) => m.id)
    .join(" ");
  useEffect(() => {
    if (!ids) return;
    const measure = () => {
      for (const id of ids.split(" ")) void measureMachinePath(id);
    };
    measure();
    return visibleInterval(measure, PATH_POLL_MS);
  }, [ids]);
}

function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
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
  usePathPolling(machines, statuses);
  const { client } = useMachineServices();
  const connection = useRelayConnection(relay);
  const session =
    connection.status === "ready" ? connection.session : undefined;
  const viewer = connection.status === "ready" ? connection.viewer : undefined;
  const local = localBuzzHost();
  const snapshot = useSyncExternalStore(
    local.subscribe,
    local.snapshot,
    local.snapshot,
  );
  // Passive: reads the state, never installs or starts anything.
  useEffect(() => {
    if (local.snapshot().desktop) void local.refresh();
  }, [local]);
  const [selected, setSelected] = useState<string>(THIS_COMPUTER);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  // Without room beside the map, the details replace it until Back.
  const [detailsOnly, setDetailsOnly] = useState(false);
  const [inspector, setInspector] = useState<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<Dialog>();
  const content = useRef<HTMLDivElement>(null);
  const width = useWidth(content);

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

  // The host running here, when it is one of the machines: it is This computer.
  const here =
    snapshot.desktop &&
    snapshot.status &&
    snapshot.status.installKind !== "none"
      ? findLocalAdoptedMachine(
          {
            machineId: snapshot.status.machineId,
            url: snapshot.status.url,
            loopbackUrl: snapshot.status.loopbackUrl,
            publicGuestUrl: snapshot.status.publicGuestUrl,
          },
          machines,
        )
      : undefined;
  const others = machines.filter((m) => m.id !== here?.id);
  const centerId = here?.id ?? THIS_COMPUTER;
  const selectedId =
    selected !== THIS_COMPUTER && machines.some((m) => m.id === selected)
      ? selected
      : centerId;
  const layout = layoutMap(centerId, [...others.map((m) => m.id), ADD_MACHINE]);
  const { list, beside, scale } = fitMap(width, layout.width, inspectorOpen);
  const nodeOf = (id: string) =>
    list
      ? undefined
      : id === centerId
        ? layout.center
        : layout.nodes.find((node) => node.id === id);
  const showInspector = beside ? inspectorOpen : detailsOnly;
  const select = (id: string) => {
    setSelected(id === centerId ? THIS_COMPUTER : id);
    if (beside) setInspectorOpen(true);
    else setDetailsOnly(true);
  };

  const renderMachine = (machine: RemoteMachine) =>
    session && viewer ? (
      <MachineNode
        key={machine.id}
        machine={machine}
        status={statuses[machine.id]}
        session={session}
        viewer={viewer}
        client={client}
        navigator={navigator}
        node={nodeOf(machine.id)}
        thisComputer={machine.id === here?.id}
        selected={selectedId === machine.id}
        inspector={showInspector ? inspector : null}
        list={list}
        onSelect={() => select(machine.id)}
        onEdit={() => setDialog({ kind: "edit", machine })}
        onRemove={() => setDialog({ kind: "remove", machine })}
      />
    ) : null;
  const center = here ? (
    renderMachine(here)
  ) : (
    <ThisComputerNode
      snapshot={snapshot}
      node={nodeOf(THIS_COMPUTER)}
      selected={selectedId === THIS_COMPUTER}
      inspector={showInspector ? inspector : null}
      onSelect={() => select(THIS_COMPUTER)}
    />
  );
  const add = (
    <AddMachineNode
      node={nodeOf(ADD_MACHINE)}
      onAdd={() => setDialog({ kind: "add" })}
    />
  );

  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Machines">
        <div className="flex h-full min-h-0 flex-col">
          <div className="relative">
            <PanelHeader
              title={
                <PanelHeaderLabel
                  title="Machines"
                  icon={<CloudIcon size={16} />}
                >
                  {!list && (
                    <span className="text-caption text-subtle">
                      Computers that run your agents
                    </span>
                  )}
                </PanelHeaderLabel>
              }
              actions={
                <>
                  <MachinesUpdateAction machines={machines} client={client} />
                  {beside && (
                    <IconButton
                      aria-label={
                        inspectorOpen ? "Hide details" : "Show details"
                      }
                      title={inspectorOpen ? "Hide details" : "Show details"}
                      aria-pressed={inspectorOpen}
                      variant="ghost"
                      size="sm"
                      icon={<SidebarRightIcon aria-hidden="true" />}
                      onClick={() => setInspectorOpen((open) => !open)}
                    />
                  )}
                </>
              }
            />
            {!list && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <StatusPill statuses={statuses} machines={machines} />
              </div>
            )}
          </div>
          <div ref={content} className="flex min-h-0 flex-1">
            <div
              className="min-h-0 min-w-0 flex-1 overflow-auto"
              hidden={showInspector && !beside}
            >
              <div className={styles.canvas}>
                {!session || !viewer ? (
                  <p className="m-0 p-6 text-body-sm text-subtle">
                    Connecting…
                  </p>
                ) : list ? (
                  <div className={styles.list}>
                    <StatusPill statuses={statuses} machines={machines} />
                    {center}
                    {others.map(renderMachine)}
                    {add}
                  </div>
                ) : (
                  <div
                    className="mx-auto"
                    style={{
                      width: layout.width * scale,
                      height: layout.height * scale,
                    }}
                  >
                    <div
                      className={styles.map}
                      style={{
                        width: layout.width,
                        height: layout.height,
                        transform: scale < 1 ? `scale(${scale})` : undefined,
                      }}
                    >
                      <svg
                        className={styles.edges}
                        width={layout.width}
                        height={layout.height}
                        aria-hidden="true"
                      >
                        {layout.edges.map((edge) => (
                          <path
                            key={edge.id}
                            className={styles.edge}
                            data-path={
                              edge.id === ADD_MACHINE
                                ? "add"
                                : edgeState(statuses[edge.id])
                            }
                            d={roundedPath(edge.points)}
                          />
                        ))}
                      </svg>
                      {layout.edges
                        .filter((edge) => edge.id !== ADD_MACHINE)
                        .map((edge) => (
                          <EdgePill
                            key={edge.id}
                            state={edgeState(statuses[edge.id])}
                            at={edge.label}
                          />
                        ))}
                      {center}
                      {others.map(renderMachine)}
                      {add}
                    </div>
                  </div>
                )}
              </div>
            </div>
            {showInspector && (
              <aside
                aria-label="Details"
                className={styles.inspector}
                style={beside ? { width: DETAILS_WIDTH } : undefined}
                data-beside={beside ? "" : undefined}
              >
                {!beside && (
                  <div className="px-3 pt-3">
                    <Button
                      size="sm"
                      variant="subtle"
                      onClick={() => setDetailsOnly(false)}
                    >
                      <ArrowLeftIcon size={16} aria-hidden="true" />
                      All machines
                    </Button>
                  </div>
                )}
                <div ref={setInspector} />
              </aside>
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
          // Hosting here was turned on instead: show its progress.
          onUseThisComputer={() => select(centerId)}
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
                  if (selected === dialog.machine.id)
                    setSelected(THIS_COMPUTER);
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
