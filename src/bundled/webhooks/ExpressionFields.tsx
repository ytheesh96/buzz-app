import { Select } from "../../shared/design-system/ui/Select";
import { choices, CodeField } from "./fields";
import {
  type DeliveryMode,
  type Expressions,
  UPDATE_BEHAVIOURS,
  type UpdateBehaviour,
} from "./gateway";
import { MessageDataPreview } from "./MessageDataPreview";

export function ExpressionFields({
  provider,
  mode,
  behaviour,
  expressions,
  disabled,
  onChange,
  creation,
}: {
  provider: string;
  mode: DeliveryMode;
  behaviour: UpdateBehaviour;
  expressions: Expressions;
  disabled: boolean;
  onChange: (expressions: Expressions) => void;
  // After registration the gateway fixes the group action. Leaving a field
  // empty then clears its override instead of blocking creation.
  creation?: {
    advanced: boolean;
    setBehaviour: (behaviour: UpdateBehaviour) => void;
  };
}) {
  const field = (key: keyof Expressions) => ({
    value: expressions[key],
    disabled,
    onChange: (value: string) => onChange({ ...expressions, [key]: value }),
  });
  const callerSelects = mode === "caller_selects_channel";
  const grouping = UPDATE_BEHAVIOURS.find(
    ([action]) => action === behaviour,
  )?.[1];
  return (
    <>
      {(callerSelects || !creation) && (
        <CodeField
          label="Channel expression"
          description={
            callerSelects
              ? "Required. Resolves each delivery to a channel ID."
              : "Used when the provider selects the destination channel."
          }
          {...field("channel")}
        />
      )}
      {creation && (
        <Select
          label="Updates"
          variant="field"
          value={behaviour}
          disabled={disabled}
          groups={choices(UPDATE_BEHAVIOURS)}
          onValueChange={(next) =>
            creation.setBehaviour(next as UpdateBehaviour)
          }
        />
      )}
      <CodeField
        label="Message expression"
        description={
          creation
            ? undefined
            : "Leave blank to use the gateway's default message."
        }
        {...field("message")}
      />
      <CodeField
        label="Message data expression"
        description="Optional. A CEL expression that returns a card layout."
        rows={expressions.messageData ? 10 : 2}
        {...field("messageData")}
      />
      <MessageDataPreview
        key={provider}
        provider={provider}
        active={creation?.advanced ?? true}
        expression={expressions.messageData}
      />
      {behaviour !== "new_message" && (
        <CodeField
          label="Group id expression"
          description={
            creation
              ? "Required for grouped updates. Deliveries with the same id update one message."
              : `Leave blank to post each delivery as a new message. For a repeated group ID, this webhook uses “${grouping}”.`
          }
          {...field("groupId")}
        />
      )}
    </>
  );
}
