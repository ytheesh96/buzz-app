import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useAgentOwnerEvidence } from "../../features/profiles/useAgentOwnerEvidence";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { authorOf, findAuthor } from "./message";

/** Agents this session has verified as the reader's. A row that scrolls back
 * in needn't wait for the check it already passed. */
const verified = new WeakMap<RelaySession, Set<string>>();

/** Whether one of the reader's own agents wrote message `id`. It rests on the
 * owner's signature in the agent's profile, as elsewhere in Buzz. What a
 * profile says of itself only decides whether to look (`agent`). */
export function useOwn(relay: RelayData, id: string | undefined) {
  const session = useSyncExternalStore(
    relay.subscribe,
    () => relay.snapshot().session,
  );
  // Known at once in the usual case, so the row has its height from the start.
  const [, again] = useReducer((times: number) => times + 1, 0);
  const author = id && authorOf(session, id);
  useEffect(() => {
    if (id && !author) return findAuthor(session, id, again);
  }, [session, id, author]);
  const hinted = () =>
    !!author &&
    (!!session.profiles.snapshot().get(author)?.isAgent ||
      session.agentChoices
        .snapshot()
        .identities.some(({ pubkey }) => pubkey === author));
  const profiled = useSyncExternalStore(session.profiles.subscribe, hinted);
  const agent =
    useSyncExternalStore(session.agentChoices.subscribe, hinted) || profiled;
  const evidence = useAgentOwnerEvidence(
    session,
    agent && author ? author : undefined,
  );
  const { viewer } = session;
  const settled = agent && evidence.status === "ready";
  const mine = !!viewer && evidence.owner === viewer;
  const before = !!author && !!verified.get(session)?.has(author);
  useEffect(() => {
    if (!settled || !author) return;
    const known = verified.get(session) ?? new Set();
    verified.set(session, known);
    if (mine) known.add(author);
    else known.delete(author);
  }, [session, author, settled, mine]);
  const own = agent && (settled ? mine : before);
  return {
    own,
    /** An agent whose owner isn't known yet. */
    unsure: agent && !settled && !own,
  };
}
