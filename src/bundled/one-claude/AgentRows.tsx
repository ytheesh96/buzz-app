import type { RelaySession } from "../../features/relay/session";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { useProfiles } from "../agents/AgentShareAccess";
import type { NamedAgent } from "./turn-off";

const row = (agent: NamedAgent, picture?: string) => (
  <PreferenceRow
    key={`${agent.pubkey}:${agent.place ?? ""}`}
    icon={
      <Avatar
        src={picture}
        fallback={agent.name}
        shape="squircle"
        size="compact"
        alt=""
      />
    }
    title={agent.name}
    subtitle={agent.place && `On ${agent.place}`}
  />
);

function PicturedRows({
  session,
  agents,
}: {
  session: RelaySession;
  agents: readonly NamedAgent[];
}) {
  const profiles = useProfiles(
    session,
    agents.map(({ pubkey }) => pubkey),
  );
  return agents.map((agent) => row(agent, profiles.get(agent.pubkey)?.picture));
}

/** Agents by name, with their pictures once a community is connected. */
export const AgentRows = ({
  session,
  agents,
}: {
  session: RelaySession | undefined;
  agents: readonly NamedAgent[];
}) =>
  session ? (
    <PicturedRows session={session} agents={agents} />
  ) : (
    agents.map((agent) => row(agent))
  );
