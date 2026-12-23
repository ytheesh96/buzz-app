// Settings → Claude: Claude on this computer and on the person's other
// machines. Shown whether Claude is on or off (`index.tsx` registers it).
import {
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { Agents } from "../../features/agents/service";
import { useAgentsSnapshot } from "../../features/agents/react";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import type { RelaySession } from "../../features/relay/session";
import { CaretRightIcon, CloudIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Header, InlineHeader } from "../../shared/design-system/ui/Header";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { Select } from "../../shared/design-system/ui/Select";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { AgentRows } from "./AgentRows";
import {
  type ClaudeHere,
  type ClaudeSnapshot,
  type ClaudeState,
  claudeState,
  saved,
  useClaude,
} from "./claude-state";
import { agentCount, names, signInLabel } from "./claude-status";
import { setNewAgentModel, useNewAgentModel } from "./new-agent-model";
import { type NamedAgent, claudeAgentsHere } from "./turn-off";
import { turnOnHere, turnOnWindow } from "./turn-on";
import { UpdateMachineRow } from "./UpdateMachine";
import { openTurnOff } from "./windows";

const SUBTITLES: Partial<Record<ClaudeHere["state"], string>> = {
  on: "Your agents answer even when Buzz is closed, as long as this computer is on.",
  app: "Your agents here answer only while Buzz is open.",
  off: "Off on this computer.",
};

const noSubscribe = () => () => {};
const nothing = () => undefined;

/** Turning on goes on without its window; this row brings it back. */
function useTurningOn() {
  const flow = turnOnHere();
  const step = useSyncExternalStore(
    flow?.subscribe ?? noSubscribe,
    () => flow?.snapshot().step,
    nothing,
  );
  return step === "working" || step === "waiting" || step === "opening"
    ? step
    : undefined;
}

type Model = Readonly<{ id: string; name?: string }>;

/** What new Claude agents start on; its choices are this computer's Claude's. */
function ModelRow({
  machine,
  state,
}: {
  machine: RemoteMachine;
  state: ClaudeState;
}) {
  const chosen = useNewAgentModel();
  const [models, setModels] = useState<readonly Model[]>([]);
  const { id } = machine;
  useEffect(() => {
    let current = true;
    const here = saved(id);
    if (here)
      state.calls.call(here, "models", { runtime: "claude" }, 60_000).then(
        (answer) => {
          const list = (answer as { models?: unknown } | null)?.models;
          if (current && Array.isArray(list))
            setModels(
              list.filter(
                (item): item is Model =>
                  typeof item?.id === "string" && item.id !== "default",
              ),
            );
        },
        // Recommended stays, and is what an agent gets then.
        () => {},
      );
    return () => {
      current = false;
    };
  }, [id, state]);
  const options = [
    { value: "", label: "Recommended" },
    ...models.map(({ id, name }) => ({ value: id, label: name || id })),
  ];
  if (!options.some(({ value }) => value === chosen))
    options.push({ value: chosen, label: chosen });
  return (
    <Select
      label="Model for new agents"
      variant="preference"
      value={chosen}
      groups={[{ label: "", options }]}
      onValueChange={setNewAgentModel}
    />
  );
}

function ThisComputer({
  here,
  agents,
  state,
}: {
  here: ClaudeHere;
  agents: readonly NamedAgent[];
  state: ClaudeState;
}) {
  const turning = useTurningOn();
  if (here.state === "checking")
    return <PreferenceRow title="Claude" subtitle="Checking…" />;
  if (here.state === "offline")
    return (
      <PreferenceRow
        title="Claude"
        subtitle="Buzz's background program doesn't answer."
        trailing={
          <Button size="sm" onClick={() => void state.refresh()}>
            Try again
          </Button>
        }
      />
    );
  if (here.state === "old" && here.machine)
    return (
      <>
        <PreferenceRow
          title="Update this machine"
          subtitle="Buzz's background program here is too old to set Claude up."
        />
        <UpdateMachineRow machine={here.machine} />
      </>
    );
  const { status } = here;
  const on = here.state === "on";
  const checked = on || here.state === "app";
  const list = agents.map(({ name }) => name);
  return (
    <>
      <SwitchPreferenceRow
        label="Claude"
        description={
          checked
            ? `On · ${agentCount(on && status ? status.agents.length : list.length)}`
            : list.length
              ? `${agentCount(list.length)} ${list.length === 1 ? "is" : "are"} waiting: ${names(list)}.`
              : "Off"
        }
        checked={checked}
        disabled={Boolean(turning) && !checked}
        onCheckedChange={(next) => {
          if (next) turnOnWindow.open();
          else openTurnOff();
        }}
      />
      {here.state === "app" && !turning && (
        <PreferenceRow
          title="Answers only while Buzz is open."
          subtitle="Turn it on for this computer, and your agents answer after you close Buzz too."
          trailing={
            <Button
              size="sm"
              variant="primary"
              onClick={() => turnOnWindow.open()}
            >
              Turn on
            </Button>
          }
        />
      )}
      {turning && (
        <PreferenceRow
          title={turning === "working" ? "Turning on…" : "Signing in…"}
          subtitle={
            turning === "working"
              ? "You can keep using Buzz."
              : "Finish in your browser."
          }
          trailing={
            <Button size="sm" onClick={() => turnOnWindow.open()}>
              Show
            </Button>
          }
        />
      )}
      {on && <NotStarted here={here} state={state} />}
      {on &&
        status &&
        !turning &&
        (status.signedIn ? (
          <PreferenceRow
            title="Signed in"
            subtitle={signInLabel(status)}
            trailing={
              <Button
                size="sm"
                aria-label="Change sign-in"
                onClick={() =>
                  turnOnWindow.open(undefined, { goal: "sign-in" })
                }
              >
                Change
              </Button>
            }
          />
        ) : (
          <PreferenceRow
            title="Not signed in"
            subtitle="Agents here can't answer until you sign in."
            trailing={
              <Button
                size="sm"
                variant="primary"
                onClick={() =>
                  turnOnWindow.open(undefined, { goal: "sign-in" })
                }
              >
                Sign in
              </Button>
            }
          />
        ))}
      {on && here.machine && <ModelRow machine={here.machine} state={state} />}
    </>
  );
}

/** Agents that turning Claude on left behind, with another try. */
function NotStarted({ here, state }: { here: ClaudeHere; state: ClaudeState }) {
  const [busy, setBusy] = useState(false);
  const { machine, status } = here;
  const failed = status?.agents.filter((agent) => agent.startFailed) ?? [];
  if (!machine || !failed.length) return null;
  const again = async () => {
    setBusy(true);
    // What still doesn't start stays named here.
    await state.calls
      .call(machine, "claude.set", { enabled: true }, 60_000)
      .catch(() => undefined);
    await state.read(machine.id);
    setBusy(false);
  };
  return (
    <PreferenceRow
      title={`${names(failed.map(({ name }) => name))} didn't start`}
      subtitle={
        failed.length === 1
          ? "It can't answer until it starts."
          : "They can't answer until they start."
      }
      trailing={
        <Button size="sm" loading={busy} onClick={() => void again()}>
          Try again
        </Button>
      }
    />
  );
}

function OtherMachine({
  machine,
  claude: { state, status },
}: ClaudeSnapshot["others"][number]) {
  const action = (label: string, open: () => void) => (
    <Button size="sm" aria-label={`${label}: ${machine.name}`} onClick={open}>
      {label}
    </Button>
  );
  const row = (subtitle: string, trailing?: ReactNode) => (
    <PreferenceRow
      icon={<CloudIcon size={20} aria-hidden="true" />}
      title={machine.name}
      subtitle={subtitle}
      trailing={trailing}
    />
  );
  if (state === "old")
    return row(
      "Update this machine to set up Claude there.",
      action("Update…", () => turnOnWindow.open(machine.id)),
    );
  if (state === "offline") return row("Offline");
  if (!status) return row("Checking…");
  if (!status.on)
    return row(
      "Off",
      action("Turn on", () => turnOnWindow.open(machine.id)),
    );
  if (!status.signedIn)
    return row(
      "Not signed in",
      action("Sign in", () =>
        turnOnWindow.open(machine.id, { goal: "sign-in" }),
      ),
    );
  return row(`Signed in · ${agentCount(status.agents.length)}`);
}

export function ClaudePage({
  agents,
  session,
  openMachines,
  credentials,
  onShown,
  state = claudeState(),
}: {
  agents: Agents | undefined;
  session: RelaySession | undefined;
  openMachines?: (() => void) | undefined;
  /** What the original plugin keeps itself: the key of agents Buzz runs. */
  credentials?: ((embedded: boolean) => ReactNode) | undefined;
  /** Told while this is on screen (`index.tsx`). */
  onShown?: (() => () => void) | undefined;
  state?: ClaudeState;
}) {
  const claude = useClaude(state);
  const lists = useAgentsSnapshot(agents);
  useEffect(() => onShown?.(), [onShown]);
  // Read again on opening: a change made in a terminal tells nobody.
  const [opened] = useState(() => state);
  useEffect(() => void opened.refresh(), [opened]);
  const { here, others } = claude;
  const everyone = claudeAgentsHere(claude, lists);
  const always = new Set(here.status?.agents.map(({ pubkey }) => pubkey));
  const whileOpen = everyone.filter(({ pubkey }) => !always.has(pubkey));
  // Buzz can't run anything in the background here, so the original page is
  // all there is for this computer.
  const alone = here.state === "unavailable";
  return (
    <section>
      {alone && credentials ? (
        credentials(false)
      ) : (
        <Header title="Claude" subtitle={SUBTITLES[here.state]} />
      )}
      <div className="mt-section-gap grid gap-section-gap">
        {!alone && (
          <div>
            <InlineHeader title="This computer" />
            <SettingsGroup>
              <ThisComputer here={here} agents={everyone} state={state} />
            </SettingsGroup>
          </div>
        )}
        {here.state === "on" && whileOpen.length > 0 && (
          <div>
            <InlineHeader title="Answers only while Buzz is open" />
            <SettingsGroup>
              <AgentRows session={session} agents={whileOpen} />
            </SettingsGroup>
          </div>
        )}
        {!alone && credentials?.(true)}
        <div>
          <InlineHeader title="Other machines" />
          <SettingsGroup>
            {others.map((other) => (
              <OtherMachine key={other.machine.id} {...other} />
            ))}
            {openMachines && (
              <PreferenceRow
                title="All machines"
                onClick={openMachines}
                trailing={<CaretRightIcon size={16} aria-hidden="true" />}
              />
            )}
          </SettingsGroup>
        </div>
      </div>
    </section>
  );
}
