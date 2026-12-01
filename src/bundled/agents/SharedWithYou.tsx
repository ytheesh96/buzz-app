import { useEffect, useId, useMemo } from "react";
import { useAgentChoices } from "../../features/agents/use-choices";
import { soloDraftTarget } from "../../features/channel-navigation/routes";
import { useIdentityNames } from "../../features/identity-names/react";
import type { Navigation } from "../../features/navigation/controller";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { AgentCard } from "./AgentCard";
import cardStyles from "./AgentCard.module.css";

/** Agents other members share with the viewer, each with a way to start a
 * New chat with it. Their settings, memory and activity stay with their
 * owners, so a card offers nothing else. Says so when none are shared. */
export function SharedWithYou({
  session,
  scope,
  community,
  navigator,
}: {
  session: RelaySession;
  scope: string;
  community: string | undefined;
  navigator: Navigation | undefined;
}) {
  const heading = useId();
  const choices = useAgentChoices(session, true);
  const shared = useMemo(
    () =>
      choices.selectable.flatMap((agent) =>
        agent.sharedBy ? [{ ...agent, owner: agent.sharedBy }] : [],
      ),
    [choices.selectable],
  );
  const owners = useMemo(
    () => [...new Set(shared.map((agent) => agent.owner))].join(":"),
    [shared],
  );
  useEffect(() => {
    if (owners)
      void session.profiles
        .ensure(owners.split(":"), "background")
        .catch(() => {});
  }, [session, owners]);
  const resolveName = useIdentityNames(session.names);
  return (
    <section aria-labelledby={heading} className="grid gap-3">
      <h2 id={heading} className="m-0 text-label">
        Shared with you
      </h2>
      {!shared.length && (
        <p className="m-0 text-body-sm text-secondary">
          {choices.status === "loading" || choices.status === "idle"
            ? "Looking for agents shared with you…"
            : "No one has shared an agent with you yet."}
        </p>
      )}
      <ul
        hidden={!shared.length}
        className={cardStyles.grid}
        aria-labelledby={heading}
      >
        {shared.map((agent) => {
          const owner = resolveName(
            agent.owner,
            abbreviatedPublicKey(agent.owner) ?? agent.owner,
          );
          return (
            <li key={agent.pubkey} className="contents">
              <AgentCard
                aria-label={agent.name}
                agent={{ name: agent.name, picture: agent.avatar }}
                community={community}
                detail={`from ${owner}`}
              >
                <Button
                  size="sm"
                  shape="control"
                  variant="glass"
                  disabled={!navigator}
                  onClick={() =>
                    void navigator?.open(
                      soloDraftTarget(scope, { agent: agent.pubkey }),
                    )
                  }
                >
                  Start chat
                </Button>
              </AgentCard>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
