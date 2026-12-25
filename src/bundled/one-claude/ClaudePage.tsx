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
import { useMachineServices } from "../machines/machine-services";
import {
  canOfferUpdate,
  updateLine,
  useMachineUpdate,
  versionLabel,
} from "../machines/machine-update";
import { MachineVersionRow } from "../machines/MachineUpdate";
import { AgentRows } from "./AgentRows";
import { useReviewsWith } from "./agent-lists";
import {
  type ClaudeHere,
  type ClaudeSnapshot,
  type ClaudeState,
  claudeState,
  saved,
  useClaude,
} from "./claude-state";
import {
  agentCount,
  type ClaudeStatus,
  insteadOfSubscription,
  names,
  needsSignIn,
  signInLabel,
} from "./claude-status";
import { setNewAgentModel, useNewAgentModel } from "./new-agent-model";
import { NotStarted } from "./NotStarted";
import { CLAUDE_PLUGIN } from "./plugin-switch";
import { type NamedAgent, claudeAgentsHere } from "./turn-off";
import { RUNNING_STEPS, turnOnHere, turnOnWindow } from "./turn-on";
import { UpdateMachineRow } from "./UpdateMachine";
import { openTurnOff } from "./windows";

const SUBTITLES: Partial<Record<ClaudeHere["state"], string>> = {
  on: "Your agents answer even when Buzz is closed, as long as this computer is on.",
  app: "Your agents here answer only while Buzz is open.",
  off: "Off on this computer.",
};

/** What Claude uses, and that it isn't the subscription that is there too. */
const signInLine = (status: ClaudeStatus) => {
  const instead = insteadOfSubscription(status);
  return instead ? `${signInLabel(status)}. ${instead}` : signInLabel(status);
};

/** What runs Claude here, with its version. */
const NAME = "Claude on this computer";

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
  return step && RUNNING_STEPS.has(step) ? step : undefined;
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
        // Default stays, and is what an agent gets then.
        () => {},
      );
    return () => {
      current = false;
    };
  }, [id, state]);
  const options = [
    { value: "", label: "Default" },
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
  const { client } = useMachineServices();
  const id = here.machine?.id ?? "";
  const update = useMachineUpdate(id, client, here.status !== undefined);
  const version = versionLabel(
    update?.info?.installed ?? state.host.snapshot().status?.version,
  );
  const withVersion = (line: string) =>
    version ? `${line} · ${version}` : line;
  if (here.state === "checking")
    return <PreferenceRow title={NAME} subtitle="Checking…" />;
  if (here.state === "offline")
    return (
      <PreferenceRow
        title={NAME}
        subtitle="It doesn't answer."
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
        {state.plugin.enabled() && (
          <SwitchPreferenceRow
            label={NAME}
            description="On · Answers only while Buzz is open."
            checked
            onCheckedChange={openTurnOff}
          />
        )}
        <PreferenceRow
          title="Update this machine"
          subtitle="Then your agents can answer when Buzz is closed too."
        />
        <UpdateMachineRow machine={here.machine} />
      </>
    );
  const { status } = here;
  const on = here.state === "on";
  const checked = on || here.state === "app";
  const list = agents.map(({ name }) => name);
  // Turned off, but these didn't stop.
  const left = checked ? [] : (status?.agents ?? []).filter((a) => a.running);
  const waiting = agents
    .filter(({ pubkey }) => !left.some((agent) => agent.pubkey === pubkey))
    .map(({ name }) => name);
  return (
    <>
      <SwitchPreferenceRow
        label={NAME}
        description={
          checked
            ? withVersion(
                `On · ${agentCount(on && status ? status.agents.length : list.length)}`,
              )
            : waiting.length
              ? `${agentCount(waiting.length)} ${waiting.length === 1 ? "is" : "are"} waiting: ${names(waiting)}.`
              : withVersion("Off")
        }
        checked={checked}
        disabled={Boolean(turning) && !checked}
        onCheckedChange={(next) => {
          if (next) turnOnWindow.open();
          else openTurnOff();
        }}
      />
      {here.machine &&
        client &&
        (updateLine(update) || canOfferUpdate(update)) && (
          <MachineVersionRow
            machineId={here.machine.id}
            machineName={NAME}
            update={update}
            client={client}
          />
        )}
      {left.length > 0 && (
        <PreferenceRow
          title={`${names(left.map(({ name }) => name))} didn't stop`}
          subtitle={
            left.length === 1
              ? "It still answers with Claude."
              : "They still answer with Claude."
          }
          trailing={
            <Button size="sm" onClick={openTurnOff}>
              Turn off…
            </Button>
          }
        />
      )}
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
          title={turning === "working" ? "Getting Claude ready" : "Signing in…"}
          subtitle={
            turning === "working"
              ? "You can keep using Buzz."
              : turning === "finishing"
                ? "Almost done."
                : "Finish in your browser."
          }
          trailing={
            <Button size="sm" onClick={() => turnOnWindow.open()}>
              Show
            </Button>
          }
        />
      )}
      {on && (
        <NotStarted machine={here.machine} status={status} state={state} />
      )}
      {on &&
        status &&
        !turning &&
        (status.signedIn ? (
          <PreferenceRow
            title="Signed in"
            subtitle={signInLine(status)}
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
        ) : !needsSignIn(status) ? (
          <PreferenceRow
            title="Couldn't check the sign-in"
            subtitle="Claude here didn't say how it is signed in."
            trailing={
              <Button size="sm" onClick={() => void state.refresh()}>
                Check again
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

function OtherMachine({
  machine,
  claude: { state, status },
  view,
}: ClaudeSnapshot["others"][number] & { view: ClaudeState }) {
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
      action("Update", () => turnOnWindow.open(machine.id, { update: true })),
    );
  if (state === "offline") return row("Offline");
  if (!status) return row("Checking…");
  if (!status.on)
    return row(
      "Off",
      action("Turn on", () => turnOnWindow.open(machine.id)),
    );
  if (needsSignIn(status))
    return row(
      "Not signed in",
      action("Sign in", () =>
        turnOnWindow.open(machine.id, { goal: "sign-in" }),
      ),
    );
  return (
    <>
      {row(
        `${status.signedIn ? "Signed in" : "On"} · ${agentCount(status.agents.length)}`,
      )}
      <NotStarted machine={machine} status={status} state={view} />
    </>
  );
}

export function ClaudePage({
  agents,
  session,
  openMachines,
  credentials,
  keyAsked = false,
  onShown,
  state = claudeState(),
}: {
  agents: Agents | undefined;
  session: RelaySession | undefined;
  openMachines?: (() => void) | undefined;
  /** What the original plugin keeps itself: the key of agents Buzz runs. */
  credentials?: ((embedded: boolean) => ReactNode) | undefined;
  /** Opened to add or change that key, whoever uses it. */
  keyAsked?: boolean | undefined;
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
  const reviews = useReviewsWith(CLAUDE_PLUGIN);
  // Beside a sign-in for agents that are always on it looks like the same key.
  const [asked, setAsked] = useState(keyAsked);
  if (keyAsked && !asked) setAsked(true);
  const usesKey = whileOpen.length > 0 || reviews || asked;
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
        {!alone && usesKey && credentials?.(true)}
        <div>
          <InlineHeader title="Other machines" />
          <SettingsGroup>
            {others.map((other) => (
              <OtherMachine key={other.machine.id} {...other} view={state} />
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
