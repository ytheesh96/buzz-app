// Create agent's first two rows: its harness, then where it runs. Claude on this
// computer is the start. An always-on agent is the self-hosted type with a
// runtime and a machine; an agent Buzz runs itself keeps its own type and has
// no place to choose. `AgentCreateDialog` keeps the rest of the form.
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  activeMachineIdSnapshot,
  type RemoteMachine,
  SELF_HOSTED_TYPE_KEY,
  selectActiveMachine,
  useRemoteMachineStatuses,
  useRemoteMachines,
} from "../../features/agents/remote-machines";
import type { RegisteredAgentType } from "../../features/agents/service";
import {
  ClaudeLogoIcon,
  CloudIcon,
  LaptopIcon,
  PlusIcon,
  RobotIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { Select } from "../../shared/design-system/ui/Select";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { MachineEditorDialog } from "../machines/lazy";
import {
  type ClaudeHere,
  type ClaudeState,
  claudeState,
  useClaude,
} from "./claude-state";
import { needsSignIn } from "./claude-status";
import { useOffered } from "./plugin-list";
import { newAgentModel } from "./new-agent-model";
import { APP_CLAUDE_TYPE } from "./plugin-switch";
import { turnOnWindow } from "./turn-on";

const CLAUDE = "claude";
const HERE = "here";
const ADD = "add";
const TITLES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  hermes: "Hermes",
  antigravity: "Antigravity",
};
const titleOf = (runtime: string) =>
  (Object.hasOwn(TITLES, runtime) ? TITLES[runtime] : undefined) ??
  runtime.replace(/^custom:/, "");

/** The Claude agents Buzz runs itself, where they are all there is. */
const appClaude = (types: readonly RegisteredAgentType[]) =>
  types.find(({ key }) => key === APP_CLAUDE_TYPE);

const runtimeOf = (config: unknown) => {
  const { runtime } = (config ?? {}) as { runtime?: unknown };
  return typeof runtime === "string" && runtime ? runtime : CLAUDE;
};
const machineOf = (config: unknown) => {
  const { machineId } = (config ?? {}) as { machineId?: unknown };
  return typeof machineId === "string" ? machineId : "";
};

/** Where Create agent starts, before the person chooses: the type's key, and
 * its settings for an always-on one. Undefined without always-on agents. */
export function startingPlace(
  types: readonly RegisteredAgentType[],
  state: ClaudeState = claudeState(),
): Readonly<{ typeKey: string; config: Record<string, string> }> | undefined {
  if (!types.some((item) => item.key === SELF_HOSTED_TYPE_KEY))
    return undefined;
  const always = (machineId: string) => ({
    typeKey: SELF_HOSTED_TYPE_KEY,
    config: { runtime: CLAUDE, model: newAgentModel(), machineId },
  });
  const machineId = state.hereMachine()?.id;
  const { here } = state.snapshot();
  if (here.state !== "unavailable" || machineId) return always(machineId ?? "");
  const app = appClaude(types);
  return app
    ? { typeKey: app.key, config: {} }
    : always(activeMachineIdSnapshot() ?? "");
}

/** What choosing this computer for Claude means now. */
function hereLine(here: ClaudeHere, name = "Claude"): string {
  switch (here.state) {
    case "off":
    case "app":
      return `${name} is off here. Buzz turns it on first.`;
    case "checking":
      return "Checking…";
    case "unavailable":
      return "Buzz can't run agents in the background here. Add a Linux or Mac computer to run them on.";
    case "offline":
      return "Claude on this computer doesn't answer.";
    default:
      return here.status && needsSignIn(here.status)
        ? `${name} needs a sign-in here. Buzz asks for it first.`
        : "Answers while this computer is on, even with Buzz closed.";
  }
}

type Choose = (
  item: RegisteredAgentType,
  config: unknown,
  options?: { suggested?: boolean },
) => void;

export type AgentPlace = Readonly<{
  /** Harness and Runs on, for the top of the agent's settings group. */
  rows: ReactNode;
  /** Add machine, kept outside the agent's form. */
  dialog?: ReactNode;
  /** In place of the type's own settings while Claude isn't ready here. */
  body?: ReactNode;
  /** The machine an always-on agent goes to. */
  machine?: RemoteMachine;
  /** A remote agent introduces itself first; this computer needs no meeting. */
  introduces: boolean;
  /** Why the chosen machine can't take the agent now, beside a disabled
   * Create button. */
  refused?: string;
  /** What the Create button does first. */
  first?: Readonly<{
    label: string;
    /** Calls `then` with this computer's machine once Claude is ready. */
    run(then: (machineId: string) => void): void;
  }>;
}>;

export function useAgentPlace({
  enabled,
  types,
  type,
  config,
  disabled,
  carried,
  choose,
  onEdit,
  state = claudeState(),
}: {
  /** Off where there are no always-on agents, or an agent is being edited. */
  enabled: boolean;
  types: readonly RegisteredAgentType[];
  type: RegisteredAgentType | undefined;
  config: unknown;
  disabled: boolean;
  /** `item`'s settings, with what was typed so far. */
  carried(item: RegisteredAgentType): unknown;
  choose: Choose;
  /** Another type was chosen, whose setup isn't known yet. */
  onEdit(): void;
  state?: ClaudeState;
}): AgentPlace {
  const claude = useClaude(state);
  const offered = useOffered();
  const machines = useRemoteMachines();
  const statuses = useRemoteMachineStatuses();
  const { here } = claude;
  const hosted = types.find((item) => item.key === SELF_HOSTED_TYPE_KEY);
  const onMachine = enabled && type?.key === SELF_HOSTED_TYPE_KEY;
  const runtime = runtimeOf(config);
  const chosen = machineOf(config);
  // This computer until another machine is chosen; its machine appears once
  // Claude is turned on.
  const [place, setPlace] = useState(() =>
    chosen && chosen !== state.hereMachine()?.id ? chosen : HERE,
  );
  const [adding, setAdding] = useState(false);
  const machine = onMachine
    ? place === HERE
      ? here.machine
      : machines.find(({ id }) => id === place)
    : undefined;

  const put = useCallback(
    (
      change: { runtime?: string; machineId: string },
      options?: { suggested?: boolean },
    ) => {
      if (!hosted) return;
      const base = (
        type?.key === hosted.key ? config : carried(hosted)
      ) as Record<string, unknown>;
      const next = change.runtime ?? runtimeOf(base);
      if (type?.key !== hosted.key) onEdit();
      if (change.machineId) selectActiveMachine(change.machineId);
      choose(
        hosted,
        {
          ...base,
          machineId: change.machineId,
          ...(next !== runtimeOf(base) || type?.key !== hosted.key
            ? {
                runtime: next,
                model: next === CLAUDE ? newAgentModel() : "",
                effort: "",
                profile: "",
              }
            : {}),
        },
        options,
      );
    },
    [hosted, type, config, carried, choose, onEdit],
  );

  // This computer's machine is known a moment later, or changes.
  const hereId = here.machine?.id ?? "";
  useEffect(() => {
    if (onMachine && place === HERE && chosen !== hereId)
      put({ machineId: hereId }, { suggested: true });
  }, [onMachine, place, chosen, hereId, put]);
  // Nothing can run in the background here after all.
  const app = appClaude(types);
  const nowhere = onMachine && place === HERE && here.state === "unavailable";
  useEffect(() => {
    if (!nowhere) return;
    if (app) choose(app, carried(app), { suggested: true });
    else {
      const first = activeMachineIdSnapshot();
      if (first) setPlace(first);
    }
  }, [nowhere, app, choose, carried]);

  /** Whether `at` offers `ai`; a machine that doesn't list its AIs may. */
  const offers = (at: RemoteMachine, ai: string) =>
    !at.runtimes || at.runtimes.includes(ai);
  const placesFor = (ai: string) => {
    const local = here.machine;
    return {
      here:
        here.state !== "unavailable" &&
        (ai === CLAUDE || (local?.runtimes?.includes(ai) ?? false)),
      machines: machines.filter(
        (item) => item.id !== hereId && offers(item, ai),
      ),
    };
  };

  // The form can go while Claude is being turned on; nothing is made then.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const focus = useRef<"ai" | "place" | undefined>(undefined);
  const aiRow = useId();
  const placeRow = useId();
  // Choosing remounts the settings these rows sit in; keyboard focus stays.
  useLayoutEffect(() => {
    const row =
      focus.current &&
      document.getElementById(focus.current === "ai" ? aiRow : placeRow);
    if (!row) return;
    focus.current = undefined;
    row.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  });

  if (!enabled || !type) return { rows: undefined, introduces: true };

  // ----- Harness -----
  const isApp = !onMachine;
  const appIsClaude = isApp && type.key === app?.key;
  const others = [
    ...new Set(
      machines
        .flatMap((item) => item.runtimes ?? [])
        .filter((id) => id !== CLAUDE && id !== "codex"),
    ),
  ].sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
  const where = (ai: string) => {
    const names = machines
      .filter((item) => item.runtimes?.includes(ai))
      .map(({ id, name }) => (id === hereId ? "this computer" : name));
    return names.length === 1
      ? `On ${names[0]}`
      : `On ${names.length} machines`;
  };
  const icon = (id: string) =>
    id === CLAUDE ? (
      <ClaudeLogoIcon size={20} aria-hidden="true" />
    ) : (
      <RobotIcon size={20} aria-hidden="true" />
    );
  const typeIcon = (item: RegisteredAgentType) => {
    const Icon = item.icon;
    return typeof Icon === "function" || typeof Icon === "object" ? (
      <Icon size={20} aria-hidden="true" />
    ) : (
      <RobotIcon size={20} aria-hidden="true" />
    );
  };
  const aiValue = onMachine
    ? `runtime:${runtime}`
    : appIsClaude
      ? `runtime:${CLAUDE}`
      : `type:${type.key}`;
  const chooseAi = (value: string) => {
    if (value === aiValue) return;
    focus.current = "ai";
    const [kind, id] = [
      value.slice(0, value.indexOf(":")),
      value.slice(value.indexOf(":") + 1),
    ];
    if (kind === "type") {
      const item = types.find(({ key }) => key === id);
      if (!item) return;
      onEdit();
      choose(item, carried(item));
      return;
    }
    const open = placesFor(id);
    if (id === CLAUDE && !open.here && app) {
      onEdit();
      choose(app, carried(app));
      return;
    }
    const kept = open.machines.some((item) => item.id === place);
    const next =
      open.here && (place === HERE || !kept)
        ? HERE
        : kept
          ? place
          : (open.machines.find(({ id }) => statuses[id]?.state !== "offline")
              ?.id ??
            open.machines[0]?.id ??
            HERE);
    setPlace(next);
    put({ runtime: id, machineId: next === HERE ? hereId : next });
  };

  // ----- Runs on -----
  const claudeOn = (id: string) =>
    claude.others.find((other) => other.machine.id === id)?.claude.status;
  /** Why `item` can't take this agent now. */
  const refusal = (item: RemoteMachine) => {
    if (statuses[item.id]?.state === "offline") return "Offline";
    const status = runtime === CLAUDE ? claudeOn(item.id) : undefined;
    if (!status) return undefined;
    if (!status.on) return "Claude is off there";
    return needsSignIn(status) ? "Claude needs a sign-in there" : undefined;
  };
  const hereReady =
    runtime !== CLAUDE ||
    here.state === "old" ||
    (here.state === "on" &&
      here.status !== undefined &&
      !needsSignIn(here.status));
  const open = placesFor(runtime);
  const placeOptions = [
    ...(open.here || place === HERE
      ? [
          {
            value: HERE,
            label: "This computer",
            description: hereReady
              ? "Answers while it's on"
              : here.state === "on"
                ? "Claude needs a sign-in here"
                : here.state === "offline"
                  ? "Doesn't answer"
                  : here.state === "checking"
                    ? "Checking…"
                    : here.state === "unavailable"
                      ? "Can't run agents in the background"
                      : "Claude is off here",
            disabled: here.state === "offline" || here.state === "unavailable",
            leading: <LaptopIcon size={20} aria-hidden="true" />,
          },
        ]
      : []),
    ...(app && here.state === "unavailable" && runtime === CLAUDE
      ? [
          {
            value: "app",
            label: "This computer",
            description: "Only while Buzz is open",
            leading: <LaptopIcon size={20} aria-hidden="true" />,
          },
        ]
      : []),
    ...open.machines.map((item) => {
      const why = refusal(item);
      return {
        value: item.id,
        label: item.name,
        description: why ?? "Answers while it's on",
        disabled: why !== undefined,
        leading: <CloudIcon size={20} aria-hidden="true" />,
      };
    }),
  ];
  const choosePlace = (value: string) => {
    if (value === ADD) {
      setAdding(true);
      return;
    }
    focus.current = "place";
    if (value === "app") {
      if (!app) return;
      onEdit();
      choose(app, carried(app));
      return;
    }
    setPlace(value);
    put({ machineId: value === HERE ? hereId : value });
  };
  const placeLine = isApp
    ? type.remote
      ? undefined
      : "This computer, only while Buzz is open."
    : place === HERE
      ? runtime === CLAUDE
        ? hereLine(here)
        : "Answers while this computer is on, even with Buzz closed."
      : machine
        ? (refusal(machine) ??
          `Answers while ${machine.name} is on. It has its own files.`)
        : "Add a Linux or Mac computer to run agents on it.";
  const refused =
    onMachine && place !== HERE && machine ? refusal(machine) : undefined;
  // An agent Buzz runs itself has one place; Claude may have others.
  const canChoose = onMachine || appIsClaude;

  const rows = (
    <>
      <PreferenceRow
        id={aiRow}
        title="Harness"
        trailing={
          <Select
            label="Harness"
            variant="compact"
            align="end"
            value={aiValue}
            disabled={disabled}
            leading={
              onMachine
                ? icon(runtime)
                : appIsClaude
                  ? icon(CLAUDE)
                  : typeIcon(type)
            }
            groups={[
              {
                label: "",
                options: [
                  {
                    value: `runtime:${CLAUDE}`,
                    label: titleOf(CLAUDE),
                    leading: icon(CLAUDE),
                  },
                  ...others.map((id) => ({
                    value: `runtime:${id}`,
                    label: titleOf(id),
                    description: where(id),
                    leading: icon(id),
                  })),
                  ...types
                    .filter(
                      (item) =>
                        item !== hosted &&
                        item !== app &&
                        (item === type || offered(item.key)),
                    )
                    .map((item) => ({
                      value: `type:${item.key}`,
                      label: item.title,
                      ...(item.remote
                        ? {}
                        : { description: "Only while Buzz is open" }),
                      leading: typeIcon(item),
                    })),
                ],
              },
            ]}
            onValueChange={chooseAi}
          />
        }
      />
      {(canChoose || !type.remote) && (
        <PreferenceRow
          id={placeRow}
          title="Runs on"
          subtitle={placeLine}
          trailing={
            canChoose && (
              <Select
                label="Runs on"
                variant="compact"
                align="end"
                value={appIsClaude ? "app" : place}
                disabled={disabled}
                leading={
                  place === HERE || appIsClaude ? (
                    <LaptopIcon size={20} aria-hidden="true" />
                  ) : (
                    <CloudIcon size={20} aria-hidden="true" />
                  )
                }
                groups={[
                  { label: "", options: placeOptions },
                  {
                    label: "",
                    separator: true,
                    options: [
                      {
                        value: ADD,
                        label: "Add machine…",
                        leading: <PlusIcon size={20} aria-hidden="true" />,
                      },
                    ],
                  },
                ]}
                onValueChange={choosePlace}
              />
            )
          }
        />
      )}
    </>
  );

  const waits = onMachine && place === HERE && !hereReady;
  const signIn = here.state === "on";
  const body = onMachine && (waits || !machine) && (
    <SettingsGroup>
      {rows}
      {here.state === "unavailable" ? (
        <PreferenceRow
          title="No machine added"
          trailing={
            <Button type="button" size="sm" onClick={() => setAdding(true)}>
              Add machine
            </Button>
          }
        />
      ) : (
        <>
          <PreferenceRow
            title="Model"
            trailing={newAgentModel() || "Default"}
          />
          <PreferenceRow title="Effort" trailing="Default" />
        </>
      )}
    </SettingsGroup>
  );
  return {
    rows,
    dialog: adding && (
      <MachineEditorDialog
        onClose={() => setAdding(false)}
        onSaved={(added) => {
          setPlace(added.id);
          put({ machineId: added.id });
        }}
      />
    ),
    ...(body ? { body } : {}),
    ...(machine ? { machine } : {}),
    ...(refused ? { refused } : {}),
    introduces: !onMachine || place !== HERE,
    ...(waits && ["on", "off", "app"].includes(here.state)
      ? {
          first: {
            label: signIn ? "Sign in and create" : "Turn on Claude and create",
            run: (then) =>
              turnOnWindow.open(undefined, {
                goal: signIn ? "sign-in" : "turn-on",
                onReady: () =>
                  void state.reachHere().then((here) => {
                    if (here && shown.current) then(here.id);
                  }),
              }),
          },
        }
      : {}),
  };
}
