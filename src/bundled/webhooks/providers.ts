import type { Expressions, UpdateBehaviour } from "./gateway";

export type WebhookProvider = Readonly<{
  id: string;
  name: string;
  secret: "required" | "optional" | "after" | "none";
  preset?: Expressions & { behaviour: UpdateBehaviour };
  sample: Record<string, unknown>;
}>;

const DEFAULT_CHANNEL_EXPRESSION = "payload.data.channel";

const PAGERDUTY_CARD_LAYOUT = `{
  "schema": "card-layout",
  "version": "2",
  "payload": {
    "label": "PagerDuty incident",
    "accent": payload.event.data.status == "triggered" ? "danger"
      : payload.event.data.status == "acknowledged" ? "warning"
      : payload.event.data.status == "resolved" ? "success" : "neutral",
    "settled": payload.event.data.status == "resolved",
    "blocks": [
      {
        "type": "header",
        "text": "PagerDuty",
        "icon": "pagerduty",
        "reference": "#" + payload.event.data.id,
        "status": payload.event.data.status == "triggered" ? "Triggered"
          : payload.event.data.status == "acknowledged" ? "Acknowledged"
          : payload.event.data.status == "resolved" ? "Resolved" : payload.event.data.status
      },
      {
        "type": "title",
        "text": payload.event.data.title,
        "url": has(payload.event.data.html_url) ? payload.event.data.html_url : null
      },
      {
        "type": "fields",
        "items": [{
          "label": "Service",
          "value": payload.event.data.service.summary,
          "url": has(payload.event.data.service.html_url) ? payload.event.data.service.html_url : null
        }] + (has(payload.event.data.urgency) && type(payload.event.data.urgency) == string
          ? [{"label": "Urgency", "value": payload.event.data.urgency}] : [])
      },
      {
        "type": "actions",
        "items": payload.event.data.status == "triggered" ? [{
          "type": "button",
          "label": "Acknowledge",
          "action": {
            "id": "pagerduty.incident.acknowledge",
            "payload": {"incidentId": payload.event.data.id}
          }
        }] : payload.event.data.status == "acknowledged" ? [{
          "type": "button",
          "label": "Resolve",
          "action": {
            "id": "pagerduty.incident.resolve",
            "payload": {"incidentId": payload.event.data.id}
          }
        }] : []
      }
    ]
  }
}`;

// Buildkite can report a paused build as passed with blocked set to true.
// Share the CEL predicates so the card and its plain-text fallback agree.
const buildBlocked =
  '(has(payload.build.blocked) && payload.build.blocked || payload.build.state == "blocked")';
const pipelineName =
  '(has(payload.pipeline.name) && type(payload.pipeline.name) == string && payload.pipeline.name != "" ? payload.pipeline.name : payload.pipeline.slug)';
const hasBuildNumber =
  "has(payload.build.number) && payload.build.number != null";
const hasBranch =
  'has(payload.build.branch) && type(payload.build.branch) == string && payload.build.branch != ""';
const hasBuildUrl =
  'has(payload.build.web_url) && type(payload.build.web_url) == string && payload.build.web_url != ""';

const BUILDKITE_CARD_LAYOUT = `{
  "schema": "card-layout",
  "version": "1",
  "payload": {
    "label": "Buildkite build",
    "accent": ${buildBlocked} ? "warning"
      : payload.build.state == "failed" ? "danger"
      : payload.build.state == "passed" ? "success" : "neutral",
    "settled": !${buildBlocked} && payload.build.state in ["passed", "canceled", "skipped"],
    "blocks": [
      {
        "type": "header",
        "text": "Buildkite",
        "reference": ${hasBuildNumber} ? "#" + string(payload.build.number) : dyn(null),
        "status": ${buildBlocked} ? "Blocked"
          : payload.build.state == "failed" ? "Failed"
          : payload.build.state == "passed" ? "Passed"
          : payload.build.state == "canceled" ? "Canceled"
          : payload.build.state == "skipped" ? "Skipped" : payload.build.state
      },
      {
        "type": "title",
        "text": ${pipelineName},
        "url": ${hasBuildUrl} ? payload.build.web_url : null
      },
      {
        "type": "fields",
        "items": ${hasBranch} ? [{"label": "Branch", "value": payload.build.branch}] : []
      }
    ]
  }
}`;

export const DEFAULT_EXPRESSIONS: Expressions = {
  channel: DEFAULT_CHANNEL_EXPRESSION,
  message: "",
  messageData: "",
  groupId: "",
};

const customSample = {
  message: "Deployment complete",
  data: { channel: "releases" },
};

// Keep each provider's sample next to the expressions it exercises.
const providers: readonly WebhookProvider[] = [
  {
    id: "pagerduty",
    name: "PagerDuty",
    secret: "optional",
    preset: {
      channel: DEFAULT_CHANNEL_EXPRESSION,
      message:
        '"PagerDuty " + payload.event.data.status + ": " + payload.event.data.title',
      messageData: PAGERDUTY_CARD_LAYOUT,
      groupId: "payload.event.data.id",
      behaviour: "update_message",
    },
    sample: {
      event: {
        event_type: "incident.triggered",
        data: {
          id: "PABC123",
          status: "triggered",
          title: "Elevated error rate",
          html_url: "https://example.org/incidents/PABC123",
          service: {
            summary: "Checkout",
            html_url: "https://example.org/services/checkout",
          },
          urgency: "high",
        },
      },
    },
  },
  {
    id: "github",
    name: "GitHub",
    secret: "required",
    sample: {
      action: "opened",
      repository: { full_name: "example-org/app" },
      pull_request: {
        title: "Update the checkout page",
        html_url: "https://example.org/pulls/42",
        number: 42,
      },
      sender: { login: "alex" },
    },
  },
  {
    id: "buildkite",
    name: "Buildkite",
    secret: "after",
    preset: {
      channel: "",
      message: `'Build ' + ${pipelineName}
      + (${hasBuildNumber} ? ' #' + string(payload.build.number) : '')
      + ' ' + (${buildBlocked} ? 'blocked' : payload.build.state)
      + (${hasBranch} ? ' on ' + payload.build.branch : '')
      + (${hasBuildUrl} ? '\\n' + payload.build.web_url : '')`,
      messageData: BUILDKITE_CARD_LAYOUT,
      groupId: "",
      behaviour: "new_message",
    },
    sample: {
      event: "build.finished",
      pipeline: { id: "pipeline-1", name: "Deploy checkout", slug: "checkout" },
      build: {
        id: "build-42",
        number: 42,
        state: "failed",
        branch: "main",
        web_url: "https://example.org/builds/42",
      },
    },
  },
  {
    id: "internal",
    name: "Custom",
    secret: "optional",
    preset: {
      channel: DEFAULT_CHANNEL_EXPRESSION,
      message: "payload.message",
      messageData: "",
      groupId: "",
      behaviour: "new_message",
    },
    sample: customSample,
  },
];

export function providerFor(id: string | undefined) {
  return providers.find((provider) => provider.id === id);
}

export function samplePayload(id: string) {
  return providerFor(id)?.sample ?? customSample;
}

/** Discovery currently tells us the gateway origin only. Limit creation
 * to enabled relays while keeping existing webhooks editable everywhere. */
export function providersForCreation(relay: string) {
  const buildkiteEnabled = (import.meta.env.VITE_BUZZ_BUILDKITE_RELAYS ?? "")
    .split(" ")
    .includes(relay);
  return providers.filter(({ id }) => id !== "buildkite" || buildkiteEnabled);
}

/** A custom sender has no product of its own to name in setup steps. */
export function isVendor(provider: WebhookProvider) {
  return provider.id !== "internal";
}
