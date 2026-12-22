import { namedToolTitle } from "../../buzz-mcp/tool-titles";
import type { ToolItem } from "./activity-transcript";
import { compactDescription, toolLabel } from "./current-activity";

/** The cleaned parts a step's label is made of; never its command, its other
 * arguments or its output. */
type Parts = Partial<
  Pick<ToolItem, "title" | "kind" | "status" | "description">
> & { file?: string };
type Step = Readonly<{
  parts: Parts;
  at: number;
  epoch: number;
  /** The unanswered permission request this step waits on. */
  asks?: string | undefined;
}>;
/** A running turn's unfinished steps, kept apart from the bounded records: one
 * long step can outlive its own record. */
export type TurnSteps = Readonly<{
  running: ReadonlyMap<string, Step>;
  /** Finished steps, so that a late record never brings one back. */
  done: ReadonlyMap<string, number>;
  /** Unknown steps from before this time may be finished ones forgotten. */
  floor: number;
  /** Answered permission requests, so that a late or repeated one never waits. */
  answered: ReadonlySet<string>;
}>;
const RUNNING_LIMIT = 64;
const DONE_LIMIT = 256;
const ANSWERED_LIMIT = 256;
const ID_LIMIT = 256;
const none: TurnSteps = {
  running: new Map(),
  done: new Map(),
  floor: -Infinity,
  answered: new Set(),
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
const str = (value: unknown) => (typeof value === "string" ? value : "");

function stepParts(update: Json): Parts {
  const title = str(update.title);
  // Only these tools' names decide a label; any other title may hold a command.
  const local = /^buzz-dev-mcp__\w{1,40}$/.test(title);
  const description = compactDescription(
    str(object(object(update._meta).buzz).description),
  );
  const [place] = Array.isArray(update.locations)
    ? update.locations.flatMap((value) => str(object(value).path) || [])
    : [];
  const file = (place ?? (local ? str(object(update.rawInput).path) : ""))
    .split(/[\\/]/)
    .pop()
    ?.slice(0, 256);
  const kind = str(update.kind).slice(0, 40);
  const status = str(update.status);
  return {
    ...(title
      ? { title: local || namedToolTitle(title) ? title : "tool" }
      : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(description ? { description } : {}),
    ...(file ? { file } : {}),
  };
}

/** `previous` after one record of its turn, in whatever order records arrive;
 * the same object when the record changes no step. */
export function foldSteps(
  previous: TurnSteps | undefined,
  item: Json,
  at: number,
  epoch: number,
): TurnSteps | undefined {
  if (item.kind !== "acp_read" && item.kind !== "acp_write") return previous;
  const payload = object(item.payload);
  const request = JSON.stringify([item.agentIndex, payload.id]);
  if (item.kind === "acp_write") {
    // Our answer to a permission request, which may arrive before the request.
    if (
      payload.method ||
      !object(payload.result).outcome ||
      request.length > ID_LIMIT ||
      previous?.answered.has(request)
    )
      return previous;
    const { running: before, ...rest } = previous ?? none;
    const answered = new Set(rest.answered).add(request);
    for (const oldest of answered) {
      if (answered.size <= ANSWERED_LIMIT) break;
      answered.delete(oldest);
    }
    const running = new Map(before);
    for (const [id, step] of before)
      if (step.asks === request) {
        if (id === request) running.delete(id);
        else running.set(id, { ...step, asks: undefined });
      }
    return { ...rest, running, answered };
  }
  const params = object(payload.params);
  const update = object(params.update);
  const asks = payload.method === "session/request_permission";
  if (
    !asks &&
    !(
      payload.method === "session/update" &&
      (update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update")
    )
  )
    return previous;
  const call = object(params.toolCall);
  // A request that names no call is a step of its own until it is answered.
  const id = asks ? str(call.toolCallId) || request : str(update.toolCallId);
  const steps = previous ?? none;
  const step = steps.running.get(id);
  if (!id || id.length > ID_LIMIT || (!step && at <= steps.floor))
    return previous;
  if (asks && (request.length > ID_LIMIT || steps.answered.has(request)))
    return previous;
  // Only a newer start reopens a finished step; its older records stay out.
  const ended = steps.done.get(id);
  if (
    ended !== undefined &&
    (at <= ended || (!step && update.sessionUpdate !== "tool_call"))
  )
    return previous;
  const parts = stepParts(asks ? { title: call.title } : update);
  const running = new Map(steps.running);
  const done = new Map(steps.done);
  let floor = steps.floor;
  if (
    parts.status &&
    parts.status !== "pending" &&
    parts.status !== "in_progress"
  ) {
    running.delete(id);
    done.delete(id);
    done.set(id, at);
  } else {
    // After a gap in the connection a step's end may have been missed: the
    // turn starting another step then drops it.
    if (!step)
      for (const [key, other] of running)
        if (other.epoch !== epoch) running.delete(key);
    const older = !!step && at < step.at;
    const late = asks || older;
    running.set(id, {
      parts: late ? { ...parts, ...step?.parts } : { ...step?.parts, ...parts },
      at: Math.max(at, step?.at ?? at),
      epoch,
      // A step reported since has its answer.
      asks: asks && !older ? request : step?.asks,
    });
  }
  for (const [key, { at }] of running) {
    if (running.size <= RUNNING_LIMIT) break;
    running.delete(key);
    done.set(key, at);
  }
  for (const [key, at] of done) {
    if (done.size <= DONE_LIMIT) break;
    done.delete(key);
    floor = Math.max(floor, at);
  }
  return { ...steps, running, done, floor };
}

/** The label of each running step, in the order they started. */
export const stepLabels = (steps: TurnSteps): string[] =>
  [...steps.running.values()].flatMap(({ parts, asks }) =>
    parts.title || parts.kind
      ? toolLabel({
          id: "",
          at: 0,
          type: "tool",
          toolCallId: "",
          title: parts.title ?? "",
          kind: parts.kind ?? "",
          status: parts.status ?? "pending",
          input: "",
          output: "",
          diffs: [],
          paths: parts.file ? [parts.file] : [],
          truncated: false,
          ...(parts.description ? { description: parts.description } : {}),
          ...(asks ? { permission: { options: [] } } : {}),
        })
      : [],
  );
