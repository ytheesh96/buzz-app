import {
  localActivity,
  localWorkLabel,
  localWorkMatchesThread,
  localWorkRoot,
} from "./local-activity";
import { ownsIndicator } from "./request-activity";
import type { RelaySession } from "../relay/session";
import type { TypingEntry } from "../relay/typing";
import {
  activityTranscript,
  buzzToolTitle,
  turnScope,
  type ToolItem,
} from "./activity-transcript";

type Snapshot = ReturnType<RelaySession["agentActivity"]["snapshot"]>;
const verbs: Record<string, string> = {
  read: "Reading",
  edit: "Editing",
  delete: "Deleting",
  move: "Moving",
  search: "Searching",
  fetch: "Fetching",
  execute: "Running a command",
  think: "Working",
};

/** Kinds whose description is the model's own summary of the step (a
 * command, a sub-agent); hosts send no other, and the app shows no other. */
const describedKinds = new Set(["execute", "think"]);
const DESCRIPTION_MAX = 80;
const UNSAFE_TEXT =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip control characters from untrusted tool descriptions.
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** Untrusted text on one line, without control, zero-width and bidi
 * characters. */
export const withoutControls = (value: string) =>
  value.replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim();

/** A tool's own description for compact UI: control, zero-width and bidi
 * characters removed, whitespace collapsed, capped at 80 characters. */
export function compactDescription(value: string | undefined): string {
  const text = withoutControls(value ?? "");
  const chars = [...text];
  return chars.length > DESCRIPTION_MAX
    ? `${chars
        .slice(0, DESCRIPTION_MAX - 1)
        .join("")
        .trimEnd()}…`
    : text;
}

/** The step's own plain-English description, never its command or arguments;
 * empty for a kind hosts send none for. */
export const stepDescription = (tool: ToolItem, kind = tool.kind) =>
  describedKinds.has(kind) ? compactDescription(tool.description) : "";

/** A running step as one compact line, without its command or arguments. */
export function toolLabel(tool: ToolItem): string {
  if (tool.permission && !tool.permission.outcome)
    return "Waiting for permission";
  if (tool.status === "pending") return "Preparing a tool";
  // These local MCP tools publish kind=other. Recognize only their exact names;
  // never infer an action by parsing an arbitrary shell command or tool title.
  const localKind: Record<string, string> = {
    "buzz-dev-mcp__read_file": "read",
    "buzz-dev-mcp__str_replace": "edit",
    "buzz-dev-mcp__shell": "execute",
  };
  const local = Object.hasOwn(localKind, tool.title)
    ? localKind[tool.title]
    : undefined;
  const kind = local ?? tool.kind;
  const description = stepDescription(tool, kind);
  if (description) return description;
  const verb =
    (Object.hasOwn(verbs, kind) ? verbs[kind] : undefined) ??
    // A Buzz tool is the one kind=other tool with a label of its own.
    buzzToolTitle(tool) ??
    "Running a tool";
  // Compact UI never displays raw arguments, commands, or full local paths.
  let path = tool.paths[0];
  if (!path && local && kind !== "execute") {
    try {
      const input: unknown = JSON.parse(tool.input);
      if (
        input &&
        typeof input === "object" &&
        "path" in input &&
        typeof input.path === "string"
      )
        path = input.path;
    } catch {
      /* Missing or elided tool input keeps the generic label. */
    }
  }
  const file = path
    ?.split(/[\\/]/)
    .pop()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip control characters from untrusted file labels.
    ?.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, 80);
  return file && ["read", "edit", "delete", "move"].includes(kind)
    ? `${verb} ${file}`
    : verb;
}

export type CurrentActivity = {
  label: string;
  detailAvailability: "available" | "no-current-step" | "typing-only";
  /** Null is the channel conversation; undefined is genuinely unknown. */
  roots: (string | null | undefined)[];
};

/** Existing live evidence only. Channel views include threads; thread views do not. */
export function currentActivity(
  snapshot: Snapshot | undefined,
  entries: readonly TypingEntry[],
  knownAgents: ReadonlySet<string>,
  channelId: string,
  threadRootId?: string,
  includeThreads = true,
  channelThreadRoots?: ReadonlySet<string>,
  requireKnownScope = false,
): ReadonlyMap<string, CurrentActivity> {
  const agents = new Map<string, CurrentActivity>();
  const add = (agent: string, root: string | null | undefined) => {
    const activity: CurrentActivity = agents.get(agent) ?? {
      label: "Working",
      detailAvailability: "typing-only",
      roots: [],
    };
    if (!activity.roots.includes(root)) activity.roots.push(root);
    agents.set(agent, activity);
    return activity;
  };
  const matches = (channel: string | null, root?: string) =>
    channel === channelId &&
    (threadRootId ? root === threadRootId : includeThreads || !root);
  const listening = snapshot?.status === "listening";
  const working = listening
    ? snapshot.turns.filter(
        (turn) => turn.channelId === channelId && turn.state === "working",
      )
    : [];
  const ownerTyping = listening
    ? snapshot.typing.filter(
        (entry) =>
          entry.working && matches(entry.channelId, entry.threadRootId),
      )
    : [];
  for (const entry of ownerTyping) add(entry.agent, entry.threadRootId ?? null);
  for (const entry of entries) {
    if (
      matches(entry.channelId, entry.threadRootId) &&
      (knownAgents.has(entry.pubkey) ||
        ownerTyping.some((owner) => owner.agent === entry.pubkey) ||
        working.some((turn) => turn.agent === entry.pubkey))
    )
      add(entry.pubkey, entry.threadRootId ?? null);
  }
  const records = snapshot?.records ?? [];
  for (const agent of new Set(working.map((turn) => turn.agent))) {
    const transcript = activityTranscript(records, { agent, channelId }).turns;
    const steps: string[] = [];
    for (const evidence of working.filter((turn) => turn.agent === agent)) {
      const turn = transcript.find((turn) => turn.turnId === evidence.turnId);
      const root = turnScope(evidence.threadRootId, turn?.threadRootId);
      if (
        turn?.endedAt ||
        (requireKnownScope && root === undefined) ||
        (threadRootId ? root !== threadRootId : !includeThreads && !!root)
      )
        continue;
      const detail = add(agent, root);
      detail.detailAvailability = "no-current-step";
      // A step that may be a thread's is not the channel's to show.
      if (!threadRootId && !includeThreads && root === undefined) continue;
      // A long step's own record may be dropped before the step ends.
      steps.push(
        ...(evidence.steps ??
          turn?.items
            .filter(
              (item): item is ToolItem =>
                item.type === "tool" &&
                !!(item.title || item.kind) &&
                (item.status === "in_progress" || item.status === "pending"),
            )
            .map(toolLabel) ??
          []),
      );
    }
    const activity = agents.get(agent);
    const [firstStep] = steps;
    if (activity && firstStep) {
      activity.detailAvailability = "available";
      activity.label =
        steps.length > 1 ? `Running ${steps.length} tools` : firstStep;
    }
  }
  const localSnapshot =
    !threadRootId && !includeThreads
      ? {
          local: (snapshot?.local ?? []).filter(
            (row) => !row.thread && !channelThreadRoots?.has(row.threadRootId),
          ),
        }
      : snapshot;
  const local = localActivity(localSnapshot, channelId, threadRootId);
  for (const [agent, work] of local) {
    agents.delete(agent);
    if (work.state !== "working" && work.state !== "waiting") continue;
    const roots = [
      ...new Set(
        (localSnapshot?.local ?? [])
          .filter(
            (row) =>
              row.agent === agent &&
              row.channelId === channelId &&
              (!threadRootId || localWorkMatchesThread(row, threadRootId)) &&
              (row.state === "working" || row.state === "waiting"),
          )
          .map((row) => localWorkRoot(row) ?? null),
      ),
    ];
    agents.set(agent, {
      label: localWorkLabel(work),
      detailAvailability: "available",
      roots,
    });
  }
  return agents;
}

/** Each request an agent is working on in one conversation, as its exact
 * trigger IDs. As in currentActivity, the agent's local requests here
 * supersede its remote turns. */
export function workingRequests(
  snapshot: Snapshot | undefined,
  agent: string,
  channelId: string,
  threadRootId?: string,
  includeThreads = true,
): string[][] {
  const local = (snapshot?.local ?? []).filter(
    (row) =>
      row.agent === agent &&
      row.channelId === channelId &&
      (threadRootId
        ? localWorkMatchesThread(row, threadRootId)
        : includeThreads || !row.thread),
  );
  if (local.length)
    return local
      .filter((row) => row.state === "working" || row.state === "waiting")
      .map((row) => [row.messageId]);
  if (snapshot?.status !== "listening") return [];
  return snapshot.turns
    .filter(
      (turn) =>
        turn.agent === agent &&
        turn.state === "working" &&
        turn.channelId === channelId &&
        (threadRootId
          ? turn.threadRootId === threadRootId
          : includeThreads || !turn.threadRootId),
    )
    .map((turn) => [...(turn.triggeringEventIds ?? [])]);
}

/** A turn with no known triggers still needs the conversation's cue. */
export function workingIndicators(...args: Parameters<typeof workingRequests>) {
  const [snapshot, agent, channelId] = args;
  if (!snapshot) return [];
  return workingRequests(...args).flatMap((ids) => {
    const visible = ids.filter((id) =>
      ownsIndicator(snapshot, channelId, agent, id),
    );
    return ids.length && !visible.length ? [] : [visible];
  });
}

/** Live unpresented remote turn IDs covered by a conversation's remote Stop,
 * before indicator deduplication, so inline Stop moves focus whenever the set
 * of turns Stop can interrupt changes. */
export function remoteStopTurnsKey(
  snapshot: Snapshot | undefined,
  agent: string,
  channelId: string,
  threadRootId?: string,
  presentedRequests?: ReadonlySet<string>,
): string {
  if (snapshot?.status !== "listening") return "";
  if (
    (snapshot.local ?? []).some(
      (row) =>
        row.agent === agent &&
        row.channelId === channelId &&
        (!threadRootId || localWorkMatchesThread(row, threadRootId)),
    )
  )
    return "";
  return snapshot.turns
    .filter((turn) => {
      if (
        turn.agent !== agent ||
        turn.state !== "working" ||
        turn.channelId !== channelId ||
        (threadRootId ? turn.threadRootId !== threadRootId : false)
      )
        return false;
      const ids = turn.triggeringEventIds ?? [];
      return !ids.some((id) => presentedRequests?.has(`${agent}\n${id}`));
    })
    .map((turn) => turn.turnId)
    .sort()
    .join("\n");
}
