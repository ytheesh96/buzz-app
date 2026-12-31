import { type CardLayout, cardStatus, httpsUrl, nonempty } from "./card-layout";

export const INCIDENT_TITLE = "PagerDuty incident";

const statuses = {
  triggered: { label: "Triggered", accent: "danger" },
  acknowledged: { label: "Acknowledged", accent: "warning" },
  resolved: { label: "Resolved", accent: "success" },
} as const;

export function incidentLayout(
  payload: Record<string, unknown>,
): CardLayout | undefined {
  const { incidentId, title, service, status } = payload;
  if (!nonempty(incidentId) || !nonempty(title) || !nonempty(service)) return;
  const state = cardStatus(statuses, status);
  if (!state) return;
  const {
    url,
    incidentType,
    urgency,
    serviceUrl,
    triggeredVia,
    triggeredViaUrl,
  } = payload;
  return {
    label: INCIDENT_TITLE,
    accent: state.accent,
    settled: status === "resolved",
    blocks: [
      {
        type: "header",
        icon: "pagerduty",
        text: "PagerDuty",
        reference: `#${incidentId}`,
        status: state.label,
      },
      { type: "title", text: title, url: httpsUrl(url) },
      {
        type: "fields",
        items: [
          { label: "Service", value: service, url: httpsUrl(serviceUrl) },
          ...(nonempty(urgency) ? [{ label: "Urgency", value: urgency }] : []),
          ...(nonempty(incidentType)
            ? [{ label: "Incident type", value: incidentType }]
            : []),
          ...(nonempty(triggeredVia)
            ? [
                {
                  label: "Triggered via",
                  value: triggeredVia,
                  url: httpsUrl(triggeredViaUrl),
                },
              ]
            : []),
        ],
      },
    ],
  };
}
