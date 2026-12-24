import { useState } from "react";
import type { Agents } from "../../features/agents/service";
import { useAgentsSnapshot } from "../../features/agents/react";
import type { RelaySession } from "../../features/relay/session";
import { CloudIcon } from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { AgentRows } from "./AgentRows";
import { type ClaudeState, claudeState, useClaude } from "./claude-state";
import { claudeAgentsElsewhere, claudeAgentsHere, turnOff } from "./turn-off";

/** Asks before Claude stops here, naming who stops and who goes on. */
export function TurnOffDialog({
  agents,
  session,
  onClose,
  state = claudeState(),
}: {
  agents: Agents | undefined;
  session: RelaySession | undefined;
  onClose(): void;
  state?: ClaudeState;
}) {
  const claude = useClaude(state);
  const lists = useAgentsSnapshot(agents);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stopping, setStopping] =
    useState<ReturnType<typeof claudeAgentsHere>>();
  const stops = stopping ?? claudeAgentsHere(claude, lists, { running: true });
  const keeps = claudeAgentsElsewhere(claude);
  return (
    <AlertDialog
      title="Turn off Claude on this computer?"
      description="Replies in progress stop too. Chats, memory and settings are kept."
      pending={pending}
      onClose={onClose}
      actions={
        <>
          <Button disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            loading={pending}
            onClick={() => {
              // The list holds still while they stop one by one.
              setStopping(stops);
              setPending(true);
              setError("");
              turnOff(state, (pubkey) =>
                session?.presence.stopped(pubkey),
              ).then(
                () => {
                  // Their dots would stay green until the relay notices.
                  for (const { pubkey } of stops)
                    session?.presence.stopped(pubkey);
                  onClose();
                },
                (reason: unknown) => {
                  setError(
                    reason instanceof Error ? reason.message : String(reason),
                  );
                  setStopping(undefined);
                  setPending(false);
                },
              );
            }}
          >
            Turn off
          </Button>
        </>
      }
    >
      {stops.length > 0 && (
        <div>
          <InlineHeader title="Stops answering" />
          <SettingsGroup>
            <AgentRows session={session} agents={stops} />
          </SettingsGroup>
        </div>
      )}
      {keeps.agents.length + keeps.unknown.length > 0 && (
        <div>
          <InlineHeader title="Keeps answering" />
          <SettingsGroup>
            <AgentRows session={session} agents={keeps.agents} />
            {keeps.unknown.map((name) => (
              <PreferenceRow
                key={name}
                icon={<CloudIcon size={20} aria-hidden="true" />}
                title={`Agents on ${name}`}
                subtitle="Nothing changes there."
              />
            ))}
          </SettingsGroup>
        </div>
      )}
      {error && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {error}
        </p>
      )}
    </AlertDialog>
  );
}
