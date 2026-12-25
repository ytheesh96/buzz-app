import { useState } from "react";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import type { ClaudeState } from "./claude-state";
import { type ClaudeStatus, names } from "./claude-status";
import { startAgents, SWITCH_TIMEOUT_MS } from "./turn-on";

type Props = {
  machine: RemoteMachine | undefined;
  status: ClaudeStatus | undefined;
  state: ClaudeState;
};

/** Claude agents that don't run while Claude is on: ones that turning it on
 * left behind, and apart from those the ones that are stopped. */
export function NotStarted({ machine, status, state }: Props) {
  const down = status?.on ? status.agents.filter((a) => !a.running) : [];
  return (
    <>
      {[true, false].map((failed) => (
        <Down
          key={String(failed)}
          machine={machine}
          down={down.filter((agent) => Boolean(agent.startFailed) === failed)}
          failed={failed}
          state={state}
        />
      ))}
    </>
  );
}

function Down({
  machine,
  down,
  failed,
  state,
}: Pick<Props, "machine" | "state"> & {
  down: ClaudeStatus["agents"];
  failed: boolean;
}) {
  const [busy, setBusy] = useState(false);
  if (!machine || !down.length) return null;
  const who = names(down.map(({ name }) => name));
  const button = failed ? "Try again" : "Start";
  const start = async () => {
    setBusy(true);
    if (failed)
      await state.calls
        .call(machine, "claude.set", { enabled: true }, SWITCH_TIMEOUT_MS)
        .catch(() => undefined);
    // What still doesn't start stays named here.
    await startAgents(
      state,
      machine.id,
      down.map(({ pubkey }) => pubkey),
    );
    setBusy(false);
  };
  return (
    <PreferenceRow
      title={
        failed
          ? `${who} didn't start`
          : `${who} ${down.length === 1 ? "isn't" : "aren't"} running`
      }
      subtitle={
        down.length === 1
          ? "It can't answer until it starts."
          : "They can't answer until they start."
      }
      trailing={
        <Button
          size="sm"
          aria-label={`${button}: ${who}`}
          loading={busy}
          onClick={() => void start()}
        >
          {button}
        </Button>
      }
    />
  );
}
