import {
  type CardBlock,
  type CardLayout,
  cardStatus,
  httpsUrl,
  nonempty,
} from "./card-layout";

export const MONITOR_TITLE = "Datadog monitor";

const statuses = {
  triggered: { label: "Triggered", accent: "danger" },
  warning: { label: "Warning", accent: "warning" },
  recovered: { label: "Recovered", accent: "success" },
  "no-data": { label: "No Data", accent: "neutral" },
} as const;

export function monitorLayout(
  payload: Record<string, unknown>,
): CardLayout | undefined {
  const { title, status, description, url, tags, notified } = payload;
  if (!nonempty(title)) return;
  const state = cardStatus(statuses, status);
  if (!state) return;

  const blocks: CardBlock[] = [
    { type: "header", icon: "datadog", text: "Datadog", status: state.label },
    { type: "title", text: title, url: httpsUrl(url) },
  ];
  if (nonempty(description))
    blocks.push({ type: "text", text: description.trim() });
  const items = [];
  for (const [label, values] of [
    ["Tags", tags],
    ["Notified", notified],
  ] as const) {
    const value = Array.isArray(values) && values.filter(nonempty).join(", ");
    if (value) items.push({ label, value });
  }
  if (items.length) blocks.push({ type: "fields", items });
  return {
    label: MONITOR_TITLE,
    accent: state.accent,
    settled: status === "recovered",
    blocks,
  };
}
