import { turnPlace } from "./activity";
import type { RelaySession } from "../relay/session";
import type { Agents } from "./service";
import type { RequestWork } from "./request-work";
import type { LocalWork } from "./local-activity";
import { localWorkMatchesThread, localWorkRoot } from "./local-activity";
import { activityTranscript } from "./activity-transcript";
import type { TypingEntry } from "../relay/typing";

export type WorkStopAgents = Pick<Agents, "interruptible" | "interrupt"> &
  Partial<Pick<Agents, "snapshot">>;
export type WorkStop = {
  key: string;
  lifecycle: boolean;
  interrupt: () => Promise<boolean> | Promise<void>;
};
type Scope = {
  channelId: string;
  messageId: string;
  /** null: the turn is confirmed to run at the channel's top level, so its
   * Stop names no thread. */
  threadRootId?: string | null | undefined;
};
type Activity = RelaySession["agentActivity"];

/** Capability and exact scope are shared by request and conversation popovers. */
export function workStop(
  work: Pick<
    RequestWork,
    "agent" | "lifecycle" | "stoppable" | "state" | "working"
  >,
  scope: Scope,
  activity: Activity | undefined,
  agents: WorkStopAgents | undefined,
): WorkStop | undefined {
  const key = JSON.stringify([work.agent, scope.channelId, scope.messageId]);
  if (work.lifecycle) {
    if (
      !activity ||
      !work.stoppable ||
      (work.state !== "working" && work.state !== "waiting")
    )
      return;
    return {
      key,
      lifecycle: true,
      interrupt: () =>
        activity.interrupt(work.agent, scope.channelId, scope.messageId),
    };
  }
  const root =
    scope.threadRootId === null
      ? null
      : (scope.threadRootId ?? scope.messageId);
  if (
    root === "" ||
    !work.working ||
    !agents ||
    !(root === null
      ? agents.interruptible(work.agent, activity, scope.channelId)
      : agents.interruptible(work.agent, activity))
  )
    return;
  return {
    key,
    lifecycle: false,
    interrupt: () =>
      agents.interrupt(
        work.agent,
        { channelId: scope.channelId, threadRootId: root },
        activity,
      ),
  };
}

/** The root a request's Stop names: null when its agent runs the live turn
 * at the channel's top level, by its telemetry. */
export function requestStopRoot(
  work: Pick<RequestWork, "agent" | "lifecycle" | "turns">,
  records: Parameters<typeof activityTranscript>[0],
  channelId: string,
  root: string,
): string | null {
  if (work.lifecycle) return root;
  const live = work.turns.filter(
    (turn) => turn.state === "working" && !turn.threadRootId,
  );
  if (!live.length) return root;
  if (live.some((turn) => turn.topLevel)) return null;
  const { turns } = activityTranscript(records, {
    agent: work.agent,
    channelId,
  });
  return live.some((turn) =>
    turns.some(
      (raw) => raw.turnId === turn.turnId && raw.threadRootId === null,
    ),
  )
    ? null
    : root;
}

export function conversationWorkStops(
  snapshot: ReturnType<Activity["snapshot"]> | undefined,
  agent: string,
  channelId: string,
  threadRootId: string | undefined,
  activity: Activity | undefined,
  agents: WorkStopAgents | undefined,
  /** Who is typing now; an agent the owner runs on another device can be
   * stopped where it types, even when its telemetry doesn't reach here. */
  typing: readonly TypingEntry[] = [],
): {
  control: WorkStop;
  work?: LocalWork;
  threadRootId?: string | undefined;
}[] {
  if (!snapshot) return [];
  const local = (snapshot.local ?? []).filter(
    (work) =>
      work.agent === agent &&
      work.channelId === channelId &&
      (!threadRootId || localWorkMatchesThread(work, threadRootId)),
  );
  const result = local.flatMap((work) => {
    const control = workStop(
      { ...work, lifecycle: true, working: work.state === "working" },
      work,
      activity,
      agents,
    );
    return control
      ? [{ control, work, threadRootId: localWorkRoot(work) }]
      : [];
  });
  // Local lifecycle evidence owns this agent's state, including settled work.
  if (local.length) return result;
  const turns =
    snapshot.status === "listening"
      ? activityTranscript(snapshot.records, { agent, channelId }).turns
      : [];
  const live = snapshot.turns.filter(
    (turn) =>
      turn.agent === agent &&
      turn.channelId === channelId &&
      turn.state === "working",
  );
  // The record naming its place may be dropped while the turn still runs.
  const placeOf = (turn: (typeof live)[number]) => {
    const known = turns.find((raw) => raw.turnId === turn.turnId);
    return known?.threadRootId === undefined
      ? turnPlace(turn)
      : known.threadRootId;
  };
  // A turn confirmed at the channel's top level (null) stops there, naming
  // no thread; one of unknown scope names nowhere to stop.
  const roots = new Set<string | null>();
  if (snapshot.status === "listening")
    for (const turn of live) {
      const place = placeOf(turn);
      if (
        place !== undefined &&
        (!threadRootId || place === threadRootId) &&
        !turns.some((raw) => raw.turnId === turn.turnId && raw.endedAt)
      )
        roots.add(place);
    }
  // An owner's agent on another device: where it types is where it works,
  // even when its telemetry doesn't reach here, its thread or the channel's
  // top level. Hosted agents stop by their telemetry.
  const elsewhere = agents
    ?.snapshot?.()
    ?.agents.some(
      (entry) => entry.pubkey === agent && entry.place === "elsewhere",
    );
  if (elsewhere)
    for (const entry of typing)
      if (
        entry.pubkey === agent &&
        entry.channelId === channelId &&
        (!threadRootId || entry.threadRootId === threadRootId)
      )
        roots.add(entry.threadRootId ?? null);
  // A Stop pending on one turn is not pending on the next one there.
  const turnsAt = (root: string | null) =>
    live
      .filter((turn) => {
        const place = placeOf(turn);
        return place === undefined || place === root;
      })
      .map((turn) => turn.turnId)
      .sort();
  return [...roots].flatMap((root) => {
    const control = workStop(
      { agent, lifecycle: false, working: true, state: "working" },
      { channelId, messageId: root ?? "", threadRootId: root },
      activity,
      agents,
    );
    return control
      ? [
          {
            control: {
              ...control,
              key: JSON.stringify([control.key, ...turnsAt(root)]),
            },
            threadRootId: root ?? undefined,
          },
        ]
      : [];
  });
}
