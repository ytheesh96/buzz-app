// Module-level helpers of the agent runner (runner.ts).
import { onAutomatic } from "./recommended";
import { bytesToHex } from "nostr-tools/utils";
import type { Agent, AgentHandle, RegisteredAgentType, Trigger } from "./types";
import { channelOf } from "./runner-handle";
import { actualTurnNotes } from "./mention-context";
import type { RelayEvent } from "../relay/events";
import { type ConversationWake, unframed } from "../agent-harness/plugin-wake";
import { STANDALONE_DEADLINE_MS } from "../agent-harness/standalone";
import { EFFORT_TAG, MODEL_TAG } from "../relay/messages";
import { CHANNEL_KINDS } from "../relay/live";
import type { WakeSummary } from "./attention-objects";
import type { Decisions } from "../decisions/service";
import { readErrorKind } from "../relay/errors";
import type { AgentKey } from "./membership";
import { POLL_OVERLAP, streamKey, type Stream } from "./catch-up";
import { DELIVERED_LIMIT, SEEN_LIMIT } from "./runner-limits";
import type {
  StartupContext,
  TurnNote,
  Lane,
  WatchTrigger,
} from "./runner-types";

/** The id wake_list gives a timer occurrence, which its turn keeps. */
export const timerWakeId = (slug: string, due: number) =>
  `${slug.replace(/^watch\//, "timer/")}@${due}`;
export const remember = (ids: Set<string>, id: string) => {
  ids.add(id);
  if (ids.size > DELIVERED_LIMIT)
    ids.delete(ids.values().next().value as string);
};

/** `handle` for one turn whose own `notes` come first, whatever
 * conversation its harness asks for, and come back to it, not to that
 * conversation, when the harness puts them back. */
export function withNotes(
  handle: AgentHandle,
  notes: readonly string[],
  startup?: {
    state: StartupContext;
    read(
      channel: string,
      replyRoot?: string,
      restored?: string,
    ): string | undefined;
  },
) {
  // A plugin's note cannot pose as the turn's event or steer section.
  let pending: TurnNote[] = notes.map((text) => ({ text: unframed(text) }));
  const taken: TurnNote[] = [];
  let restoredContext: string | undefined;
  const take = (channelId: string, root?: string, replyRoot?: string) => {
    const own = pending;
    pending = [];
    if (startup && !startup.state.taken) {
      const context = startup.read(channelId, replyRoot, restoredContext);
      if (context) {
        const token = Symbol();
        startup.state.taken = token;
        own.push({
          text: restoredContext ?? unframed(context),
          startup: token,
        });
        restoredContext = undefined;
      }
    }
    taken.push(...own);
    return [
      ...own.map(({ text }) => text),
      ...(handle.notes?.(channelId, root) ?? []),
    ];
  };
  return Object.freeze({
    ...handle,
    notes: (channelId: string, root?: string) => take(channelId, root),
    [actualTurnNotes]: take,
    restoreNotes: (
      channelId: string,
      back: readonly string[],
      root?: string,
    ) => {
      const others: string[] = [];
      const own: TurnNote[] = [];
      for (const text of back) {
        const at = taken.findIndex((note) => note.text === text);
        const note = taken[at];
        if (!note) others.push(text);
        else {
          taken.splice(at, 1);
          if (!note.startup) own.push(note);
          // Only returning this take can make the request eligible again.
          else if (startup?.state.taken === note.startup) {
            delete startup.state.taken;
            restoredContext = note.text;
          }
        }
      }
      pending = [...own, ...pending];
      handle.restoreNotes?.(channelId, others, root);
    },
  });
}

export const bounded = (set: Set<string>, id: string, limit = SEEN_LIMIT) => {
  set.add(id);
  if (set.size > limit) set.delete(set.values().next().value as string);
};

/** The model and effort the triggering message asks of this agent. Only the
 * owner picks them, so nobody else in a channel can run the agent at their
 * level, and only ones the type lists: effort from the model the run uses. */
export async function pickFor(
  trigger: Trigger,
  agent: Agent,
  type: RegisteredAgentType,
): Promise<{ model?: string; effort?: string }> {
  if (
    (trigger.type !== "mention" && trigger.type !== "watch") ||
    trigger.event.pubkey !== agent.owner
  )
    return {};
  // An agent on Automatic runs on the recommendation; a pick for it, as one
  // saved before it switched, is ignored.
  if (onAutomatic(agent.config, type.id)) return {};
  const asked = (name: string) =>
    trigger.event.tags.find(
      (tag) => tag[0] === name && tag[1] === agent.pubkey,
    )?.[2];
  const model = asked(MODEL_TAG);
  const effort = asked(EFFORT_TAG);
  if (!model && !effort) return {};
  try {
    const offered = await type.models?.(agent);
    const picked = offered?.models.find((item) => item.id === model);
    const runs =
      picked ?? offered?.models.find((item) => item.id === offered.current);
    return {
      ...(picked ? { model: picked.id } : {}),
      ...(effort && runs?.efforts.some((level) => level.id === effort)
        ? { effort }
        : {}),
    };
  } catch (error) {
    console.warn(`Agent type ${type.key} could not list its models`, error);
    return {};
  }
}
export const addressed = (trigger: Trigger) =>
  trigger.type === "mention" ||
  trigger.type === "plugin" ||
  trigger.type === "attention";
export const laneOf = (trigger: Trigger): Lane =>
  addressed(trigger) ? "mention" : "watch";
/** The Interest whose lane runs the attention job, or undefined for a mention. */
export const interestOf = (trigger: Trigger) =>
  addressed(trigger)
    ? undefined
    : (trigger.type === "timer" ? trigger.timer : trigger.watch).interest_id;
/** Conversation delivery is independent of what produced the wake. */
export function conversationWake(
  trigger: Trigger,
  text: string,
): ConversationWake | undefined {
  if (trigger.type === "plugin" || trigger.type === "attention") return trigger;
  const target =
    trigger.type === "timer"
      ? trigger.timer
      : !addressed(trigger)
        ? trigger.watch
        : undefined;
  if (!target?.channel) return;
  return {
    type: "attention",
    channel: target.channel,
    ...(target.root ? { root: target.root } : { topLevel: true }),
    text,
    id: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    at: Date.now(),
  };
}
/** The key of the catch-up stream that `trigger`'s event is in. */
export const streamOf = (
  key: AgentKey,
  { watch, slug, event }: Pick<WatchTrigger, "watch" | "slug" | "event">,
) =>
  streamKey(key, slug, watch.channels === "all" ? undefined : channelOf(event));
/** Classifier calls a trigger's job makes before it queues. */
export const classifications = (trigger: Trigger) =>
  trigger.type === "watch" && trigger.watch.classifier
    ? 1
    : trigger.type === "catch-up" && trigger.watch.classifier
      ? trigger.events.length
      : 0;
export const sizeOf = (event: RelayEvent) => JSON.stringify(event).length;
/** What wake_list says of a watch or timer job, or undefined for others. */
export const summary = (
  trigger: Trigger,
): Omit<WakeSummary, "id" | "state"> | undefined => {
  if (addressed(trigger)) return undefined;
  const { slug, interest_id } =
    trigger.type === "timer"
      ? { slug: trigger.slug, interest_id: trigger.timer.interest_id }
      : { slug: trigger.slug, interest_id: trigger.watch.interest_id };
  const watch = slug.replace(/^watch\//, "");
  switch (trigger.type) {
    case "watch":
      return { watch, interest_id, kind: "event", events: [trigger.event.id] };
    case "catch-up":
      return {
        watch,
        interest_id,
        kind: "catch-up",
        events: trigger.events.map(({ event }) => event.id),
      };
    case "source":
      return { watch, interest_id, kind: "source" };
    default:
      return { watch, interest_id, kind: "timer" };
  }
};

/** Since when live events have covered `stream`, or undefined when they do
 * not: it names one channel, whose route is live, and live hears all of its
 * kinds. A tick moves only such a stream's checkpoint, once it was read up to
 * then; any other is read again, or an event live never heard could be
 * passed over. */
export const coveredSince = (
  stream: Stream,
  live: ReadonlyMap<string, number>,
) =>
  stream.channel !== undefined &&
  stream.kinds.every((kind) => CHANNEL_KINDS.includes(kind))
    ? live.get(stream.channel)
    : undefined;

/** How much of its last window each stream reads again: one live does not
 * cover could still get an event the relay stores late. */
export const overlapOf =
  (live: ReadonlyMap<string, number>) => (stream: Stream) =>
    coveredSince(stream, live) === undefined ? POLL_OVERLAP : 0;

/** Never publish the relay's response text or error cause to plugins. */
export function watchReadErrorSummary(error: unknown): string {
  switch (readErrorKind(error)) {
    case "denied":
      return "Channel history access was denied";
    case "invalid-response":
      return "The relay returned invalid channel history";
    case "cancelled":
      return "The channel history read was interrupted";
    default:
      return "Channel history could not be read";
  }
}

/** The key of an agent's mention or watch catch-up pass. */
/** Catch-up lanes, each its own pass: neither mentions nor private mentions
 * wait behind the other's backlog, nor behind watch work. */
export const PASSES = ["mentions", "private", "watches"] as const;
export type PassLane = (typeof PASSES)[number];
export const passOf = (stream: Stream): PassLane =>
  stream.private ? "private" : stream.mentions ? "mentions" : "watches";
export const passKey = (agent: AgentKey, lane: PassLane) => `${agent}:${lane}`;
export const message = (error: unknown) =>
  String(error instanceof Error ? error.message : error);

/** Runs a standalone turn with a signal that also aborts
 * STANDALONE_DEADLINE_MS after it starts, so the deadline covers the
 * harness's readiness wait as well as the turn. */
export async function standalone<T>(
  lifetime: AbortSignal,
  turn: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new Error(
          `The turn ran past its ${STANDALONE_DEADLINE_MS / 1000}s deadline and was stopped`,
        ),
      ),
    STANDALONE_DEADLINE_MS,
  );
  try {
    return await turn(AbortSignal.any([lifetime, deadline.signal]));
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once the selected provider's status is not `checking`. */
export function statusKnown(decisions: Decisions): Promise<void> {
  if (decisions.status() !== "checking") return Promise.resolve();
  return new Promise((resolve) => {
    const stop = decisions.subscribe(() => {
      if (decisions.status() === "checking") return;
      stop();
      resolve();
    });
  });
}
