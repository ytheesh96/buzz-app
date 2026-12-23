import { useState } from "react";
import type { RemoteMachine } from "../../features/agents/remote-machines";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import type { ClaudeState } from "./claude-state";
import { type ClaudeStatus, names } from "./claude-status";
import { SWITCH_TIMEOUT_MS } from "./turn-on";

/** Agents that turning Claude on left behind, with another try. */
export function NotStarted({
  machine,
  status,
  state,
}: {
  machine: RemoteMachine | undefined;
  status: ClaudeStatus | undefined;
  state: ClaudeState;
}) {
  const [busy, setBusy] = useState(false);
  const failed = status?.agents.filter((agent) => agent.startFailed) ?? [];
  if (!machine || !failed.length) return null;
  const who = names(failed.map(({ name }) => name));
  const again = async () => {
    setBusy(true);
    // What still doesn't start stays named here.
    await state.calls
      .call(machine, "claude.set", { enabled: true }, SWITCH_TIMEOUT_MS)
      .catch(() => undefined);
    await state.read(machine.id);
    setBusy(false);
  };
  return (
    <PreferenceRow
      title={`${who} didn't start`}
      subtitle={
        failed.length === 1
          ? "It can't answer until it starts."
          : "They can't answer until they start."
      }
      trailing={
        <Button
          size="sm"
          aria-label={`Try again: ${who}`}
          loading={busy}
          onClick={() => void again()}
        >
          Try again
        </Button>
      }
    />
  );
}
