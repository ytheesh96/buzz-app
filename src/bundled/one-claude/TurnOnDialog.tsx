// The window that turns Claude on: what Buzz adds, how far it is, the sign-in
// and what went wrong. `turn-on.ts` does the work; this only shows it.
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiKeyForm } from "../../features/settings/ApiKeyForm";
import {
  CaretRightIcon,
  CheckIcon,
  CircleNotchIcon,
  ClaudeLogoIcon,
  CpuIcon,
  LockIcon,
  RobotIcon,
  UserIcon,
  WarningCircleIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import {
  type ClaudeState,
  claudeState,
  saved,
  useClaude,
} from "./claude-state";
import {
  insteadOfSubscription,
  names,
  sentence,
  signInLabel,
} from "./claude-status";
import { NotStarted } from "./NotStarted";
import type { TurnOnSnapshot, TurnOnWindow } from "./turn-on";
import { UpdateMachineRows } from "./UpdateMachine";

const CONSOLE_KEYS = "https://console.anthropic.com/settings/keys";

const Working = () => (
  <CircleNotchIcon
    size={20}
    aria-hidden="true"
    className="motion-safe:animate-spin"
  />
);
const Ready = () => (
  <CheckIcon size={20} role="img" aria-label="Ready" className="text-success" />
);
const Failed = () => (
  <WarningCircleIcon size={20} aria-hidden="true" className="text-danger" />
);

function programLine({ program }: TurnOnSnapshot): string | undefined {
  if (program.ready) return undefined;
  switch (program.phase) {
    case "downloading":
      return program.percent === undefined
        ? "Downloading"
        : `Downloading · ${program.percent}%`;
    case "verifying":
    case "installing":
      return "Installing";
    default:
      return "Starting";
  }
}

function claudeLine({
  install,
  program,
  starting,
}: TurnOnSnapshot): string | undefined {
  if (!program.ready) return "Next";
  if (starting) return "Starting";
  switch (install?.state) {
    case "downloading":
      return install.percent === undefined
        ? "Downloading"
        : `Downloading · ${install.percent}%`;
    case "installing":
      return "Installing";
    case "done":
      return undefined;
    default:
      return "Checking";
  }
}

export function TurnOnDialog({
  window: { flow, onReady, update },
  onClose: hide,
  onCreateAgent,
  state = claudeState(),
}: {
  window: TurnOnWindow;
  onClose(): void;
  onCreateAgent?: (() => void) | undefined;
  state?: ClaudeState;
}) {
  const now = useSyncExternalStore(
    flow.subscribe,
    flow.snapshot,
    flow.snapshot,
  );
  const claude = useClaude(state);
  // The only place the key is held; gone with the step, saved or not.
  const [key, setKey] = useState("");
  useEffect(() => {
    if (now.step !== "key") setKey("");
  }, [now.step]);
  const keyField = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (now.step === "key") keyField.current?.querySelector("input")?.focus();
  }, [now.step]);
  const error = now.error && sentence(now.error);
  const { machineId } = flow;
  const other = machineId ? saved(machineId) : undefined;
  const here = !machineId;
  const place = here ? "this computer" : (other?.name ?? "that machine");
  const live = here
    ? claude.here
    : claude.others.find(({ machine }) => machine.id === machineId)?.claude;
  const seen = live?.state;

  const onClose = useCallback(() => {
    hide();
    void flow.close();
  }, [hide, flow]);

  // Updated: go on from where it was held up.
  const { step } = now;
  useEffect(() => {
    if (
      step === "old" &&
      seen &&
      !["old", "offline", "checking"].includes(seen)
    )
      flow.open(flow.goal());
  }, [step, seen, flow]);
  // Whoever asked for Claude goes on by itself once it is ready.
  useEffect(() => {
    if (step !== "done" || !onReady) return;
    onClose();
    onReady();
  }, [step, onReady, onClose]);

  const cancel = () => {
    hide();
    void flow.cancel();
  };
  const frame = (
    title: string,
    description: string | undefined,
    children: ReactNode,
    actions: ReactNode,
    leadingActions?: ReactNode,
  ) => (
    <Dialog
      open
      size="compact"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      {...(description ? { description } : {})}
      actions={actions}
      {...(leadingActions ? { leadingActions } : {})}
    >
      {children}
    </Dialog>
  );

  switch (step) {
    case "ask": {
      const downloads = !now.status?.installed;
      return frame(
        `Turn on Claude on ${place}?`,
        `Your agents keep answering after you close Buzz, as long as ${place} is on.`,
        <SettingsGroup>
          {here && downloads && (
            <PreferenceRow
              icon={<CpuIcon size={20} aria-hidden="true" />}
              title="A small background program"
              subtitle="Keeps your agents running. About 65 MB. Turn it off any time in Settings → Claude."
            />
          )}
          {downloads && (
            <PreferenceRow
              icon={<ClaudeLogoIcon size={20} aria-hidden="true" />}
              title="Claude, from Anthropic"
              subtitle={`About 330 MB. Skipped if it's already ${here ? "here" : "there"}.`}
            />
          )}
          {now.starts?.length ? (
            <PreferenceRow
              icon={<RobotIcon size={20} aria-hidden="true" />}
              title={`Also starts: ${names(now.starts)}`}
              subtitle={
                now.startsStopped === undefined
                  ? undefined
                  : now.startsStopped
                    ? "This can include one you stopped yourself."
                    : "One you stopped yourself stays off."
              }
            />
          ) : null}
        </SettingsGroup>,
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void flow.turnOn()}>
            Turn on
          </Button>
        </>,
      );
    }
    case "working":
      return frame(
        "Turning on Claude",
        "You can keep using Buzz.",
        <div role="status">
          <SettingsGroup>
            {here && (
              <PreferenceRow
                title="Background program"
                subtitle={programLine(now)}
                trailing={now.program.ready ? <Ready /> : <Working />}
              />
            )}
            <PreferenceRow
              title="Claude"
              subtitle={claudeLine(now)}
              trailing={
                now.install?.state === "done" && !now.starting ? (
                  <Ready />
                ) : now.program.ready ? (
                  <Working />
                ) : undefined
              }
            />
            <PreferenceRow title="Sign in" subtitle="Next" />
          </SettingsGroup>
        </div>,
        <Button onClick={cancel}>Cancel</Button>,
      );
    case "program-failed":
      return frame(
        here && !now.program.ready
          ? "Couldn't start the background program"
          : "Couldn't turn on Claude",
        error ?? "Try again.",
        undefined,
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={() => void flow.turnOn()}>
            Try again
          </Button>
        </>,
      );
    case "download-failed":
      return frame(
        "Couldn't download Claude",
        error ?? "Check your internet connection, then try again.",
        <SettingsGroup>
          {here && (
            <PreferenceRow title="Background program" trailing={<Ready />} />
          )}
          <PreferenceRow
            title="Claude"
            subtitle={
              now.install?.percent === undefined
                ? "Not installed"
                : `Stopped at ${now.install.percent}%`
            }
            trailing={<Failed />}
          />
        </SettingsGroup>,
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={() => void flow.turnOn()}>
            Try again
          </Button>
        </>,
      );
    case "old": {
      const machine = here ? claude.here.machine : other;
      return frame(
        "Update this machine",
        `Buzz on ${place} is too old to set Claude up from here.`,
        machine && <UpdateMachineRows machine={machine} start={update} />,
        <>
          {here && state.plugin.enabled() === false && (
            <Button
              onClick={() => {
                onClose();
                void state.plugin.set(true);
              }}
            >
              Use only while Buzz is open
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>,
      );
    }
    case "opening":
    case "waiting":
      return frame(
        "Finish in your browser",
        "Sign in to Claude there, then come back here.",
        <div role="status">
          <SettingsGroup>
            <PreferenceRow
              icon={<Working />}
              title={step === "opening" ? "Opening…" : "Waiting…"}
              trailing={
                <Button
                  size="sm"
                  disabled={step === "opening"}
                  onClick={() => void flow.openAgain().catch(() => undefined)}
                >
                  Open again
                </Button>
              }
            />
          </SettingsGroup>
        </div>,
        <Button onClick={() => void flow.cancel()}>Cancel</Button>,
      );
    case "finishing":
      return frame(
        "Signing in to Claude",
        undefined,
        <div role="status">
          <SettingsGroup>
            <PreferenceRow
              icon={<Working />}
              title="Almost done…"
              subtitle={
                now.status?.keySaved
                  ? "Buzz removes the saved API key, so Claude uses your subscription."
                  : "Claude switches to your subscription."
              }
            />
          </SettingsGroup>
        </div>,
        <Button onClick={onClose}>Close</Button>,
      );
    case "sign-in":
      return frame(
        here ? "Sign in to Claude" : `Sign in to Claude on ${place}`,
        "Claude needs your own account.",
        <SettingsGroup>
          {here ? (
            <PreferenceRow
              icon={<UserIcon size={20} aria-hidden="true" />}
              title="Claude subscription"
              subtitle="Pro, Max, Team or Enterprise. Opens Claude's sign-in page."
              onClick={() => void flow.subscription()}
              trailing={<CaretRightIcon size={16} aria-hidden="true" />}
            />
          ) : (
            // A sign-in finishes on the computer it is for, so there is
            // nothing to press here.
            <PreferenceRow
              icon={<UserIcon size={20} aria-hidden="true" />}
              title="Claude subscription"
              subtitle={`Sign in on ${place} itself: in Buzz there, or run “claude auth login” in its terminal.`}
              trailing={
                <Button
                  size="sm"
                  loading={now.busy}
                  onClick={() => void flow.checkAgain()}
                >
                  Check again
                </Button>
              }
              feedback={
                error && (
                  <p role="status" className="m-0 text-body-sm text-subtle">
                    {error}
                  </p>
                )
              }
            />
          )}
          <PreferenceRow
            icon={<LockIcon size={20} aria-hidden="true" />}
            title="API key"
            subtitle="Pay for what you use."
            onClick={flow.useKey}
            trailing={<CaretRightIcon size={16} aria-hidden="true" />}
          />
        </SettingsGroup>,
        <Button onClick={onClose}>Not now</Button>,
      );
    case "sign-in-failed":
      return frame(
        "Sign-in didn't finish",
        error ??
          "The page was closed, or the code ran out. Everything else is ready.",
        <SettingsGroup>
          <PreferenceRow
            icon={<Failed />}
            title="Not signed in yet"
            subtitle={`Claude agents ${here ? "here" : "there"} can't answer until you sign in.`}
          />
        </SettingsGroup>,
        <>
          <Button onClick={flow.useKey}>Use an API key</Button>
          <Button
            variant="primary"
            onClick={() =>
              void (here ? flow.subscription() : flow.checkAgain())
            }
          >
            Try again
          </Button>
        </>,
      );
    case "key":
      return frame(
        "Use an API key",
        "Create one in the Claude Console, then paste it here.",
        <div ref={keyField}>
          <ApiKeyForm
            label="Anthropic API key"
            description={`Kept on ${place}. Only Claude gets it.`}
            value={key}
            onValueChange={setKey}
            saving={now.busy}
            onSave={() => {
              if (key.trim() && !now.busy) void flow.saveKey(key);
            }}
            feedback={
              error && (
                <p role="alert" className="buzz-field-error m-0">
                  {error}
                </p>
              )
            }
          />
        </div>,
        <Button disabled={now.busy} onClick={flow.back}>
          Back
        </Button>,
        <Button
          variant="link"
          size="text"
          nativeButton={false}
          role="link"
          render={<a href={CONSOLE_KEYS} target="_blank" rel="noreferrer" />}
        >
          Open Claude Console
        </Button>,
      );
    case "done": {
      const signIn = flow.goal() === "sign-in";
      const label = now.status && signInLabel(now.status);
      const instead =
        now.status && insteadOfSubscription(now.status, now.viaSubscription);
      const machine = here ? claude.here.machine : other;
      return frame(
        signIn ? "Signed in to Claude" : "Claude is on",
        here
          ? "Your agents now answer even when Buzz is closed, as long as this computer is on."
          : `Agents on ${place} answer as long as it is on.`,
        <SettingsGroup>
          <PreferenceRow
            icon={<ClaudeLogoIcon size={20} aria-hidden="true" />}
            title="Signed in"
            subtitle={
              now.alreadySignedIn && now.status?.method === "subscription"
                ? `${label}, the same as Claude in your terminal`
                : instead
                  ? `${label}. ${instead}`
                  : label
            }
            trailing={<Ready />}
          />
          <NotStarted
            machine={machine}
            status={live?.status ?? now.status}
            state={state}
          />
        </SettingsGroup>,
        signIn || !onCreateAgent ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Done</Button>
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                onCreateAgent();
              }}
            >
              Create agent
            </Button>
          </>
        ),
      );
    }
  }
}
