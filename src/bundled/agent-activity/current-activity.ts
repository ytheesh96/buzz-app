import type { ActivityRecord } from "../../features/agents/activity-records";
import {
  activityTranscript,
  type TranscriptItem,
} from "../../features/agents/activity-transcript";
import {
  stepDescription,
  toolLabel,
} from "../../features/agents/current-activity";
import { activityPresentation } from "./activity-presentation";

/** Compact preview of an agent's current turn from its activity records. */
export function currentActivity(
  records: readonly ActivityRecord[],
  turns: readonly { turnId: string; state: string }[],
) {
  const agent = records[0]?.agent;
  if (!agent) return;
  const live = new Set(
    turns.filter((turn) => turn.state === "working").map((turn) => turn.turnId),
  );
  const entries = activityTranscript(records, { agent })
    .turns.filter((turn) => live.has(turn.turnId))
    .flatMap((turn) => turn.items)
    .filter((item) =>
      ["tool", "thought", "message", "plan"].includes(item.type),
    )
    // Newest first, also among steps of the same moment.
    .reverse()
    .sort((a, b) => b.at - a.at);
  const latest = entries.find((item) => item.type === "tool") ?? entries[0];
  if (!latest) return;
  // An open request to approve the step is what it waits on, whatever it does.
  if (
    latest.type === "tool" &&
    latest.permission &&
    !latest.permission.outcome &&
    latest.status !== "completed" &&
    latest.status !== "failed"
  )
    return { title: "Waiting for permission", detail: "" };
  const described = latest.type === "tool" ? stepDescription(latest) : "";
  if (described)
    return {
      title: `${described}${latest.type === "tool" && latest.status === "failed" ? " · Failed" : ""}`,
      detail: "",
    };
  // Opened mid-step: the host's repeat of the step carries no title.
  if (latest.type === "tool" && !latest.title)
    return {
      title: `${toolLabel(latest)}${latest.status === "failed" ? " · Failed" : latest.status === "completed" ? " · Completed" : ""}`,
      detail: "",
    };
  const presentation =
    latest.type === "tool" ? activityPresentation(latest) : undefined;
  const title =
    presentation?.title ??
    (latest.type === "thought"
      ? "Thinking"
      : latest.type === "plan"
        ? "Plan"
        : "Response");
  const status =
    latest.type === "tool"
      ? presentation?.shellOutput?.failed || latest.status === "failed"
        ? " · Failed"
        : latest.status === "completed"
          ? " · Completed"
          : latest.status === "pending"
            ? " · Pending"
            : latest.status === "in_progress"
              ? " · Running"
              : ""
      : "";
  const detail = presentation?.target ?? text(latest);
  return {
    title: `${title}${status}`,
    detail: detail.length > 240 ? `${detail.slice(0, 240)}…` : detail,
  };
}

function text(item: TranscriptItem): string {
  if (item.type === "message" || item.type === "thought") return item.text;
  if (item.type === "plan")
    return item.entries.map((entry) => entry.content).join("\n");
  return "";
}
