// Module-level helpers of the Codex runtime (runtime.ts).
import { COMMUNITY_SESSION } from "../../features/agent-harness/session-scope";
import type { AgentProtection } from "../../features/agent-protection/service";
import type { Facts } from "../../features/agent-harness/sections";
import type { AgentHandle } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import { threadReference } from "../../features/relay/thread-reference";
import { RESUMED_PROMPT } from "../../buzz-mcp/prompt";
import {
  type AddedTool,
  sessionHint,
  sessionTools,
  turnNote,
} from "../../buzz-mcp/session-tools";
import type { Config } from "./config";
import type { AppServer } from "./rpc";
import {
  bindSession,
  type GatewayBinding,
} from "../../features/agents/gateway/contract";
import type { CodexGateway } from "./gateway";
import type {
  Request,
  Place,
  Entry,
  Saved,
  TurnError,
  Item,
  SessionView,
} from "./runtime-types";

export const scopedKey = (
  scope: Config["scope"],
  channel: string,
  root?: string,
) =>
  JSON.stringify([
    scope === "community" ? COMMUNITY_SESSION : channel,
    scope === "thread" && root ? root : "channel",
  ]);

/** The community request a send answers: the one its ID names, else the one
 * at its explicit destination, else a wake with no destination of its own.
 * An unknown ID needs an explicit destination. */
export function addressed(
  args: Record<string, unknown>,
  answering: readonly Request[],
  strict: boolean,
  place: Place,
) {
  const id =
    typeof args.request === "string" ? args.request.trim().toLowerCase() : "";
  const named = id && answering.find((pending) => pending.event?.id === id);
  if (named) return named;
  const channel =
    typeof args.channel === "string" ? args.channel : place.channel;
  if (typeof channel !== "string") {
    if (id && strict)
      throw new Error(
        `Request ${id} is not part of this turn. Pass channel, and reply for a thread, to say where this goes.`,
      );
    return undefined;
  }
  const scope = place.thread ?? channel;
  return (
    answering.find(
      (pending) =>
        pending.conversation.channelId === channel &&
        pending.activityScope === scope,
    ) ??
    answering.find((pending) => pending.unaddressed) ??
    null
  );
}

/** Where a send's `reply` or `parent` posts: a reply to any message in a
 * thread is in the thread, and a subthread in its parent's channel, as the
 * tools post them. */
export async function placeOf(
  agent: AgentHandle,
  args: Record<string, unknown>,
  answering: readonly Request[],
): Promise<Place> {
  const id = [args.reply, args.parent]
    .find((id): id is string => typeof id === "string")
    ?.trim()
    .toLowerCase();
  if (!id) return {};
  // A reply to a request's own message, or in its thread, answers it there,
  // a DM's at its top level included.
  const known = answering.find(
    ({ activityScope, event }) => activityScope === id || event?.id === id,
  );
  if (known)
    return {
      channel: known.conversation.channelId,
      thread: known.activityScope,
    };
  const [event] = await agent.query([{ ids: [id], limit: 1 }]).catch(() => []);
  if (!event) return { thread: id };
  const channel = event.tags.find(([name]) => name === "h")?.[1];
  return {
    ...(channel ? { channel } : {}),
    thread: threadReference(event)?.rootId ?? event.id,
  };
}

/** The conversation's lane. A new community lane waits for every other lane. */
export function laneFor(entry: Entry, key: string, community: boolean) {
  let lane = entry.lanes.get(key);
  if (!lane) {
    lane = {
      tail: community
        ? Promise.all([
            entry.after,
            ...[...entry.lanes.values()].map((other) => other.tail),
          ]).then(() => {})
        : entry.after,
      queued: [],
      steering: Promise.resolve(),
      behind: 0,
    };
    entry.lanes.set(key, lane);
  }
  return lane;
}
/** How long a stopped turn's shells are looked for, and how often. Codex hands
 * one over about 50ms after the turn ends. */
export const STOP_LINGER_MS = 1_000;
// An acknowledged interrupt may never produce its completion notification.
export const INTERRUPTED_TURN_COMPLETION_MS = 30_000;
export const LINGER_POLL_MS = 100;
/** The binding a run under `protection` may resume: threads never cross
 * protection state keys, protected or not. */
export const resumable = (
  saved: Saved | undefined,
  protection: Pick<AgentProtection, "stateKey"> | undefined,
) => (saved?.protection === protection?.stateKey ? saved : undefined);
/** What picks a thread's base sections: `home` is the agent's workspace when
 * the thread runs in a folder of the conversation's own. */
export const baseFacts = (
  settings: Config,
  home?: string,
  place?: Facts["place"],
): Facts => ({
  scope: settings.scope,
  ownFolder: home,
  place,
});
export const input = (text: string) => [
  { type: "text", text, text_elements: [] },
];
/** Codex's own small model for titles, and its title rules. */
export const TITLE_MODEL = "gpt-5.6-luna";
export const TITLE_SCHEMA = {
  type: "object",
  properties: { title: { type: "string", minLength: 1, maxLength: 36 } },
  required: ["title"],
  additionalProperties: false,
};
export const titlePrompt = (text: string) =>
  `Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.\n\nUser prompt:\n${[...text].slice(0, 800).join("")}`;
export const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** A Codex turn that ended failed, keeping Codex's error. */
export class TurnFailed extends Error {
  constructor(readonly turnError: TurnError) {
    super(turnError.message ?? "Codex turn failed");
  }
}
/** Whether the provider refused the thread's request itself. Codex resends
 * the whole thread each turn, so the same history fails the same way and only
 * a fresh thread recovers. Codex 0.171.0 reports an HTTP 400 with an error
 * code it doesn't know as `InvalidRequest`, which `protocol/src/error.rs` maps
 * to `other`, not `badRequest`; until Codex maps it, the provider's
 * `invalid_request_error` in the message marks it. */
export function shouldResetCodexThread(turnError: TurnError) {
  const info = turnError.codexErrorInfo;
  if (info === "badRequest") return true;
  return (
    info === "other" &&
    (turnError.message ?? "").includes("invalid_request_error")
  );
}
/** Puts back the notes a request took, for a turn that never took it in. */
export function restoreNotes(request: Request) {
  if (!request.notes || !request.agent.restoreNotes) return;
  request.agent.restoreNotes(
    request.conversation.channelId,
    request.notes,
    request.conversation.root,
  );
  delete request.notes;
}
/** The note at the end of a request's turn input, if any. */
export function noteOf(request: Request) {
  request.notes ??=
    request.agent.notes?.(
      request.conversation.channelId,
      request.conversation.root,
    ) ?? [];
  const notes = [
    request.sessionContext,
    request.invocationContext,
    request.resumed ? RESUMED_PROMPT : undefined,
    ...request.notes,
    turnNote(
      request.agent,
      request.conversation.channelId,
      request.conversation.root,
      request.settings.scope === "community",
    ),
  ].filter(Boolean);
  return notes.length ? notes.join("\n\n") : undefined;
}
export function textOf(event: EventData, name: string) {
  let text = event.content.trim().replace(/^🤖\s+/, "");
  if (text.startsWith(`@${name}`)) text = text.slice(name.length + 1).trim();
  return text;
}

/** A turn's run returns once Codex has it, so this bounds only the hand-over. */
export const HANDOVER_MS = 2 * 60_000;
/** Follows `turn`'s thread on `rpc`: notes its turn id, passes its items to
 * `onItem`, and settles `completed` with the turn's status. Rejects when the
 * turn fails, `signal` aborts or the connection closes. */
export function follow(
  rpc: AppServer,
  signal: AbortSignal | undefined,
  turn: { threadId?: string; turnId?: string; finished: boolean },
  onItem?: (method: string, item: Item, turnId?: string) => void,
) {
  let finish!: (status: string) => void;
  let fail!: (error: Error) => void;
  let sawCompletion = false;
  const completed = new Promise<string>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  void completed.catch(() => undefined);
  const abort = () => fail(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const off = rpc.onMessage((wire) => {
    const p = wire.params as
      | {
          threadId?: string;
          turnId?: string;
          message?: string;
          turn?: { id: string; status: string; error?: TurnError };
          item?: Item;
        }
      | undefined;
    if (wire.method === "connection/closed") {
      fail(new Error(p?.message ?? "Codex connection closed"));
      return;
    }
    if (!p || !turn.threadId || p.threadId !== turn.threadId) return;
    if (p.turn && turn.turnId && p.turn.id !== turn.turnId) return;
    if (p.turnId && turn.turnId && p.turnId !== turn.turnId) return;
    const terminalTurn = wire.method === "turn/completed" ? p.turn : undefined;
    // Local failure can settle the caller before Codex settles the turn.
    if (terminalTurn) sawCompletion = true;
    if (turn.finished) return;
    if (wire.method === "turn/started" && p.turn) turn.turnId = p.turn.id;
    if (p.item && wire.method) onItem?.(wire.method, p.item, p.turnId);
    if (terminalTurn) {
      turn.finished = true;
      if (terminalTurn.status === "failed")
        fail(new TurnFailed(terminalTurn.error ?? {}));
      else finish(terminalTurn.status);
    }
  });
  return {
    completed,
    get sawCompletion() {
      return sawCompletion;
    },
    stop() {
      signal?.removeEventListener("abort", abort);
      off();
    },
  };
}
/** The Buzz tools, with those plugins add, that a new thread gets. Codex
 * keeps a deferred tool from the model until its tool search finds it. Every
 * model in Codex's catalog has tool search (supports_search_tool); one
 * without it would not see deferred tools. */
export const dynamicTools = (added: readonly AddedTool[]) => [
  {
    type: "namespace",
    name: "buzz",
    description: sessionHint(added),
    tools: sessionTools(added).map(({ load, ...tool }) => ({
      type: "function",
      ...tool,
      ...(load === "search" ? { deferLoading: true } : {}),
    })),
  },
];
export const EMPTY: readonly SessionView[] = Object.freeze([]);
/** Community-scoped turns share a gateway route across conversations.
 * Their headers still identify the input that opened the turn. */
export const gatewayMark = (
  gateway: CodexGateway | undefined,
  community: boolean,
) =>
  gateway &&
  JSON.stringify(
    community
      ? [gateway.route.revision]
      : [
          gateway.route.revision,
          gateway.turn.channel_id,
          gateway.turn.thread_id,
        ],
  );
/** The Buzz session that continues `saved` for `route`: a new one where there
 * is none, or it can't continue (unreadable, or minted for another owner,
 * agent or community), so attribution never stops a conversation. */
export function continueSession(
  route: Readonly<{ identity: GatewayBinding["identity"] }>,
  saved: unknown,
): Readonly<{ binding: GatewayBinding; persist: boolean }> {
  const bound = bindSession(route, saved, "resume");
  if (bound.ok) return bound;
  const fresh = bindSession(route, undefined, "new_generation");
  if (!fresh.ok) throw new Error(fresh.message);
  return fresh;
}
