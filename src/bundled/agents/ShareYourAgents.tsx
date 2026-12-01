import { useId, useRef, useState } from "react";
import type { Agent, RegisteredAgentType } from "../../features/agents/service";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { AgentCard } from "./AgentCard";
import cardStyles from "./AgentCard.module.css";

/** The viewer's own agents whose type supplies ShareAccess, each with a way
 * to choose who in the community may talk to it. The choice and its save
 * belong to the type; this only lists the agents and opens it. */
export function ShareYourAgents({
  agents,
  typeOf,
  community,
}: {
  agents: readonly Agent[];
  typeOf: (agent: Agent) => RegisteredAgentType | undefined;
  community: string | undefined;
}) {
  const heading = useId();
  const [open, setOpen] = useState<string>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const shareable = agents.flatMap((agent) => {
    const type = typeOf(agent);
    return type?.ShareAccess && agent.place !== "elsewhere" && !agent.unfinished
      ? [{ agent, type, ShareAccess: type.ShareAccess }]
      : [];
  });
  const current = shareable.find(({ agent }) => agent.pubkey === open);
  return (
    <section aria-labelledby={heading} className="grid gap-3">
      <div className="grid gap-1">
        <h2 id={heading} className="m-0 text-label">
          Share your agents
        </h2>
        <p className="m-0 text-body-sm text-secondary">
          Choose who in this community can talk to each of your agents. They use
          your agent as it is; its settings stay with you.
        </p>
      </div>
      {!shareable.length && (
        <p className="m-0 text-body-sm text-secondary">
          None of your agents can be shared from here. Self-hosted agents can.
        </p>
      )}
      <ul
        hidden={!shareable.length}
        className={cardStyles.grid}
        aria-labelledby={heading}
      >
        {shareable.map(({ agent, type }) => (
          <li key={agent.pubkey} className="contents">
            <AgentCard
              aria-label={agent.name}
              agent={{ name: agent.name, picture: agent.picture }}
              community={community}
              detail={type.title}
            >
              <Button
                size="sm"
                shape="control"
                variant="glass"
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  setOpen(agent.pubkey);
                }}
              >
                Manage access
              </Button>
            </AgentCard>
          </li>
        ))}
      </ul>
      {current && (
        <Dialog
          open
          title={`Share ${current.agent.name}`}
          size="wide"
          finalFocus={trigger}
          onOpenChange={(next) => {
            if (!next) setOpen(undefined);
          }}
        >
          <current.ShareAccess
            key={current.agent.pubkey}
            agent={current.agent}
          />
        </Dialog>
      )}
    </section>
  );
}
