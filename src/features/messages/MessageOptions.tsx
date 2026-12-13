import { useState } from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { OptionPick } from "../relay/message-choices";
import { Button } from "../../shared/design-system/ui/Button";
import { CheckIcon } from "../../shared/design-system/icons";
import {
  formatFullTimestamp,
  formatItemTimestamp,
} from "../../shared/datetime";
import styles from "./MessageOptions.module.css";

export type OptionAudience = Readonly<{
  /** The message's author is an agent. Only agents' options are shown. */
  agentAuthor: boolean;
  viewer: string | undefined;
  /** The conversation addresses everyone in it without a mention: a DM, or
   * a Solo chat. */
  unmentioned: boolean;
  /** The viewer can post here. */
  canWrite: boolean;
}>;

/** Who may pick `row`'s options: the people it addresses, never its author.
 * Undefined when it shows no options at all. */
export function optionRule(row: ChannelMessage, audience: OptionAudience) {
  if (!row.options?.length || !audience.agentAuthor) return undefined;
  const addressed = (pubkey: string) =>
    pubkey !== row.authorId &&
    (audience.unmentioned || row.mentions.includes(pubkey));
  const { viewer } = audience;
  return {
    addressed,
    /** The viewer may tap; anyone else sees the options read-only. */
    interactive: !!viewer && addressed(viewer) && audience.canWrite,
  };
}

/** The pick shown: the viewer's own first pick, from any device; for a
 * read-only viewer, the first pick by anyone the message addresses. */
export function pickedOption(
  picks: readonly OptionPick[],
  row: ChannelMessage,
  rule: NonNullable<ReturnType<typeof optionRule>>,
  viewer: string | undefined,
): OptionPick | undefined {
  const offered = (pick: OptionPick) =>
    !!row.options?.some((option) => option.id === pick.optionId);
  return rule.interactive
    ? picks.find((pick) => pick.authorId === viewer && offered(pick))
    : picks.find((pick) => rule.addressed(pick.authorId) && offered(pick));
}

/** An agent's tap-to-choose options, as pills in the footer of its message
 * bubble. A tap reacts to the message with the option's label; no reply is
 * posted. The pills then show the pick: a check on the chosen one, the rest
 * dimmed, and who chose it when. */
export function MessageOptions({
  row,
  audience,
  choose,
}: {
  row: ChannelMessage;
  audience: OptionAudience;
  choose?: ((row: ChannelMessage, optionId: string) => unknown) | undefined;
}) {
  const [sending, setSending] =
    useState<Readonly<{ id: string; at: number }>>();
  const [failed, setFailed] = useState(false);
  const rule = optionRule(row, audience);
  if (!rule || !row.options) return null;
  const picked = pickedOption(row.choices ?? [], row, rule, audience.viewer);
  const interactive = rule.interactive && !!choose;
  // A tap shows as picked at once; the published reaction then keeps it so.
  const chosen =
    picked ??
    (interactive && sending
      ? {
          authorId: audience.viewer ?? "",
          optionId: sending.id,
          createdAt: sending.at,
        }
      : undefined);
  const chosenOption = row.options.find(({ id }) => id === chosen?.optionId);
  return (
    <div className={styles.options} data-message-options>
      {/* biome-ignore lint/a11y/useSemanticElements: a group of buttons, not a form fieldset */}
      <div
        role="group"
        aria-label={chosenOption ? "Options, one chosen" : "Options"}
        className={styles.row}
      >
        {row.options.map((option) => {
          const isChosen = option.id === chosen?.optionId;
          return (
            <Button
              key={option.id}
              size="xs"
              variant={
                chosen
                  ? "outline"
                  : option.style === "primary"
                    ? "prominent"
                    : option.style === "danger"
                      ? "destructive"
                      : "outline"
              }
              data-option-chosen={isChosen || undefined}
              data-option-dimmed={(!!chosen && !isChosen) || undefined}
              aria-pressed={chosen ? isChosen : undefined}
              // The chosen pill stays readable, not greyed; tapping it again
              // does nothing.
              disabled={!isChosen && (!interactive || !!chosen)}
              title={
                interactive || chosen
                  ? undefined
                  : "Only the people this message is for can choose"
              }
              onClick={() => {
                if (!choose || !interactive || chosen) return;
                setFailed(false);
                setSending({ id: option.id, at: Date.now() });
                const fail = () => {
                  setSending(undefined);
                  setFailed(true);
                };
                try {
                  const sent = choose(row, option.id);
                  if (sent instanceof Promise) sent.catch(fail);
                } catch {
                  fail();
                }
              }}
            >
              {isChosen && (
                <CheckIcon
                  size={12}
                  aria-hidden="true"
                  className={styles.check}
                />
              )}
              {option.label}
            </Button>
          );
        })}
      </div>
      {chosen && chosenOption && (
        <p className={styles.chosen}>
          {chosen.authorId === audience.viewer ? "You chose" : "Chosen:"}{" "}
          <span className={styles.chosenLabel}>{chosenOption.label}</span>
          {" · "}
          <time
            dateTime={new Date(chosen.createdAt).toISOString()}
            title={formatFullTimestamp(chosen.createdAt / 1000)}
          >
            {formatItemTimestamp(chosen.createdAt / 1000, { withTime: true })}
          </time>
        </p>
      )}
      {failed && (
        <p role="alert" className={styles.chosen}>
          Couldn’t send your choice. Try again.
        </p>
      )}
    </div>
  );
}
