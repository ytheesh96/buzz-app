// Claude's windows, over whichever page is open.
import { useSyncExternalStore } from "react";
import { useAgents } from "../../features/agents/react";
import type { Agents } from "../../features/agents/service";
import type { Navigation } from "../../features/navigation/controller";
import type { RelayData } from "../../features/relay/service";
import { AgentCreateDialog } from "../agents/AgentCreateDialog";
import { agentTarget } from "../agents/routes";
import { TurnOffDialog } from "./TurnOffDialog";
import { TurnOnDialog } from "./TurnOnDialog";
import { turnOnWindow } from "./turn-on";
import { showClaudeWindow, useClaudeWindow } from "./windows";

const close = () => showClaudeWindow(undefined);

function CreateAgent({
  agents,
  community,
  navigation,
}: {
  agents: Agents;
  community: string | undefined;
  navigation: Navigation;
}) {
  const { types } = useAgents(agents);
  return (
    <AgentCreateDialog
      agents={agents}
      types={types}
      community={community}
      onClose={close}
      onCreated={(agent) => {
        close();
        void navigation.open(agentTarget(agent.pubkey));
      }}
    />
  );
}

export function ClaudeWindows({
  agents,
  connection,
  navigation,
}: {
  agents: Agents | undefined;
  connection: ReturnType<RelayData["snapshot"]> | undefined;
  navigation: Navigation;
}) {
  const turningOn = useSyncExternalStore(
    turnOnWindow.subscribe,
    turnOnWindow.snapshot,
    turnOnWindow.snapshot,
  );
  const shown = useClaudeWindow();
  const ready = connection?.status === "ready" ? connection : undefined;
  return (
    <>
      {turningOn && (
        <TurnOnDialog
          key={turningOn.flow.machineId ?? ""}
          window={turningOn}
          onClose={turnOnWindow.close}
          onCreateAgent={
            agents && ready ? () => showClaudeWindow("create-agent") : undefined
          }
        />
      )}
      {shown === "turn-off" && (
        <TurnOffDialog
          agents={agents}
          session={ready?.session}
          onClose={close}
        />
      )}
      {shown === "create-agent" && agents && (
        <CreateAgent
          agents={agents}
          community={ready?.origin}
          navigation={navigation}
        />
      )}
    </>
  );
}
