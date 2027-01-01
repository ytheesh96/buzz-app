import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import {
  type CardLayout,
  MAX_MESSAGE_DATA,
  validateCardLayout,
} from "./card-layout";
import { monitorLayout, MONITOR_TITLE } from "./datadog";
import { incidentLayout, INCIDENT_TITLE } from "./pagerduty";

export type Message = ChannelMessage;

type CardSchema = {
  id: string;
  title: string;
  versions: readonly string[];
  maxLength?: number;
  decode: (
    payload: Record<string, unknown>,
    version: string,
  ) => CardLayout | undefined;
};

// Both the editor and the channel render the same layouts. Older envelopes
// keep their own validation rules, including dropping unsafe optional links.
export const CARD_SCHEMAS: readonly CardSchema[] = [
  {
    id: "pagerduty-incident",
    title: INCIDENT_TITLE,
    versions: ["1"],
    decode: incidentLayout,
  },
  {
    id: "datadog-monitor",
    title: MONITOR_TITLE,
    versions: ["1"],
    decode: monitorLayout,
  },
  {
    id: "card-layout",
    title: "Integration card",
    versions: ["1", "2"],
    decode: validateCardLayout,
    maxLength: MAX_MESSAGE_DATA,
  },
];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function decodeCard(messageData: string) {
  let data: unknown;
  try {
    data = JSON.parse(messageData);
  } catch {
    return;
  }
  if (
    !record(data) ||
    typeof data.version !== "string" ||
    !record(data.payload)
  )
    return;
  const schema = CARD_SCHEMAS.find(({ id }) => id === data.schema);
  if (
    !schema?.versions.includes(data.version) ||
    (schema.maxLength !== undefined && messageData.length > schema.maxLength)
  )
    return;
  const layout = schema.decode(data.payload, data.version);
  return layout && { id: schema.id, layout };
}

// The host checks each schema and then renders the match. Share only decoded
// data for that immutable message. Ownership and trust can change independently.
const decoded = new WeakMap<Message, ReturnType<typeof decodeCard>>();

export function messageCard(message: Message) {
  if (!message.messageData || message.forward) return;
  if (!decoded.has(message))
    decoded.set(message, decodeCard(message.messageData));
  return decoded.get(message);
}

export const INTEGRATION_SOURCE_TAG = "buzz:integration-source";

export function fromIntegrationSource(relay: Pick<RelayData, "snapshot">) {
  return (message: Message) => {
    const connection = relay.snapshot();
    if (connection.status !== "ready") return false;
    const source = message.signerId ?? message.authorId;
    const { profiles } = connection.session;
    return (
      !!profiles.owner?.(source) &&
      !!profiles
        .event?.(source)
        ?.tags.some(
          ([name, value]) => name === "t" && value === INTEGRATION_SOURCE_TAG,
        )
    );
  };
}
