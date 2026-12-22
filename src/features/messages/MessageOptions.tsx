import { useEffect, useState } from "react";
import type { ChannelMessage } from "../relay/contracts";
import {
  type DraftField,
  type DraftText,
  draftLength,
  draftRecord,
  draftValue,
  MAX_DRAFT_TEXT,
  type OptionPick,
  overLimitField,
} from "../relay/message-choices";
import { clearDraftEdits, useDraftEdits } from "./draft-edits";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { CheckIcon } from "../../shared/design-system/icons";
import { formatItemTimestamp } from "../../shared/datetime";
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

/** The chosen pill's hover hint: who chose it, and when. */
export function pickHint(pick: OptionPick, viewer: string | undefined) {
  const who = pick.authorId === viewer ? "You chose this" : "Chosen";
  return `${who} · ${formatItemTimestamp(pick.createdAt / 1000, { withTime: true })}`;
}

/** Whether `values` changes any of `fields`' offered text. */
export function draftChanged(
  fields: readonly DraftField[],
  values: DraftText | undefined,
) {
  return fields.some(({ name, text }) => {
    const value = draftValue(values, name);
    return value !== undefined && value.replace(/\s+$/, "") !== text;
  });
}

/** The field's label: its name, capitalized. */
const fieldLabel = (name: string) =>
  name.charAt(0).toUpperCase() + name.slice(1).replace(/[-_]+/g, " ");

/** `body`, or a field whose text has a line break, takes several lines. */
const multiline = (field: DraftField) =>
  field.name === "body" || field.text.includes("\n");

/** Rows for a body where the field can't size itself to its text: its
 * lines, wrapped at about 60 characters, from 2 to 12. */
const textRows = (text: string) =>
  Math.min(
    12,
    Math.max(
      2,
      text
        .split("\n")
        .reduce(
          (rows, line) => rows + Math.max(1, Math.ceil(line.length / 60)),
          0,
        ),
    ),
  );

/** Who a question the viewer can't answer waits for; undefined when the
 * message addresses nobody else. */
function waitingFor(
  row: ChannelMessage,
  rule: NonNullable<ReturnType<typeof optionRule>>,
  viewer: string | undefined,
  nameOf: ((pubkey: string) => string | undefined) | undefined,
) {
  // The viewer is asked but can't post here: nobody else is holding this up.
  if (viewer && rule.addressed(viewer)) return undefined;
  const people = [...new Set(row.mentions)].filter(rule.addressed);
  const [first, second] = people.map(
    (pubkey) => nameOf?.(pubkey) ?? "someone else",
  );
  if (!first) return undefined;
  const names =
    people.length > 2
      ? `${first} and ${people.length - 1} others`
      : second
        ? `${first} or ${second}`
        : first;
  return `Waiting for ${names} to choose`;
}

/** A message's draft inside its bubble, as one card: editable fields while the viewer may
 * still pick, then the text as it was sent, read-only. */
function MessageDraft({
  id,
  fields,
  values,
  title,
  editable,
  editedBy,
  errors,
  onChange,
}: {
  id: string;
  fields: readonly DraftField[];
  values: DraftText;
  title: string;
  editable: boolean;
  /** Shown when the text differs from the agent's: "Edited", or who edited
   * it. Undefined when it doesn't. */
  editedBy: string | undefined;
  /** What stops a field from being sent, by its name. */
  errors: DraftText;
  onChange: (name: string, text: string) => void;
}) {
  return (
    <div className={styles.draft} data-message-draft>
      <div className={`${styles.draftHeader} text-caption`}>
        <span>{title}</span>
        {editedBy !== undefined ? (
          <span data-draft-edited>{editedBy}</span>
        ) : (
          editable && <span>Tap the text to edit</span>
        )}
      </div>
      {fields.map((field) => {
        const text = draftValue(values, field.name) ?? field.text;
        const label = fieldLabel(field.name);
        if (!editable)
          return (
            <div
              key={field.name}
              className={`${styles.readField} text-body-sm`}
              data-draft-field={field.name}
            >
              {field.name !== "body" && (
                <span className={styles.draftLabel}>{label}</span>
              )}
              <p className={styles.readText}>{text}</p>
            </div>
          );
        const controlId = `draft-${id}-${field.name}`;
        return (
          <div
            key={field.name}
            className={styles.draftField}
            data-draft-field={field.name}
            data-multiline={multiline(field) || undefined}
          >
            <Field
              label={label}
              labelVisibility={field.name === "body" ? "hidden" : "visible"}
              controlId={controlId}
              error={draftValue(errors, field.name)}
            >
              {multiline(field) ? (
                <Textarea
                  id={controlId}
                  surface="panel"
                  value={text}
                  rows={textRows(text)}
                  onChange={(event) => onChange(field.name, event.target.value)}
                />
              ) : (
                <Input
                  id={controlId}
                  controlSize="sm"
                  surface="panel"
                  value={text}
                  onValueChange={(value) => onChange(field.name, value)}
                />
              )}
            </Field>
          </div>
        );
      })}
    </div>
  );
}

/** An agent's tap-to-choose options, as pills in the footer of its message
 * bubble. A tap reacts to the message with the option's label; no reply is
 * posted. The pills then show the pick: the chosen one filled, with a check
 * (its tooltip says who chose it when), and the rest disabled. When the
 * question is for someone else, a line says who it waits for. A message with a
 * draft shows it above the pills, editable by whoever may pick; the pick
 * carries the edited text, and the bubble then shows that text read-only. */
export function MessageOptions({
  row,
  audience,
  choose,
  nameOf,
}: {
  row: ChannelMessage;
  audience: OptionAudience;
  choose?:
    | ((row: ChannelMessage, optionId: string, draft?: DraftText) => unknown)
    | undefined;
  /** A person's display name, for "Edited by" and "Waiting for". */
  nameOf?: ((pubkey: string) => string | undefined) | undefined;
}) {
  const [sending, setSending] =
    useState<Readonly<{ id: string; at: number; settled?: boolean }>>();
  // Edits outlive this row's mount: the timeline unmounts rows scrolled away.
  const editKey = `${audience.viewer ?? ""}:${row.id}`;
  const [edited, edit] = useDraftEdits(editKey);
  const [failed, setFailed] = useState(false);
  const rule = optionRule(row, audience);
  const picked =
    rule && row.options
      ? pickedOption(row.choices ?? [], row, rule, audience.viewer)
      : undefined;
  // Once the viewer's pick is in, it is the record of the text: drop the edits.
  const pickedMine = !!picked && picked.authorId === audience.viewer;
  useEffect(() => {
    if (pickedMine) clearDraftEdits(editKey);
  }, [pickedMine, editKey]);
  if (!rule || !row.options) return null;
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
  // After a pick, the text it sent; a pick without one sent the draft as is.
  const draftValues: DraftText = picked
    ? (picked.draft ?? {})
    : interactive
      ? edited
      : {};
  const fields = row.draft ?? [];
  const editable = interactive && !chosen;
  // The pick would send a field over the limit: say so, and don't offer it.
  const tooLong = editable ? overLimitField(fields, edited) : undefined;
  const waiting =
    !rule.interactive && !chosen
      ? waitingFor(row, rule, audience.viewer, nameOf)
      : undefined;
  const editedBy = !draftChanged(fields, draftValues)
    ? undefined
    : !picked || picked.authorId === audience.viewer
      ? picked
        ? "Edited by you"
        : "Edited"
      : `Edited by ${nameOf?.(picked.authorId) ?? "the person who chose"}`;
  return (
    <div className={styles.options} data-message-options>
      {row.draft?.length ? (
        <MessageDraft
          id={row.id}
          fields={row.draft}
          values={draftValues}
          // Only the main option is known to send it: a draft picked with
          // another, such as "Don't send", stays a draft.
          title={
            picked && chosenOption?.style === "primary" ? "Sent text" : "Draft"
          }
          editable={editable}
          editedBy={editedBy}
          errors={
            tooLong
              ? draftRecord([
                  [
                    tooLong.name,
                    `${(
                      draftLength(
                        draftValue(edited, tooLong.name) ?? tooLong.text,
                      ) - MAX_DRAFT_TEXT
                    ).toLocaleString()} characters over the ${MAX_DRAFT_TEXT.toLocaleString()} limit. Shorten it to choose.`,
                  ],
                ])
              : draftRecord([])
          }
          onChange={edit}
        />
      ) : null}
      {/* biome-ignore lint/a11y/useSemanticElements: a group of buttons, not a form fieldset */}
      <div
        role="group"
        aria-label={chosenOption ? "Options, one chosen" : "Options"}
        className={styles.row}
      >
        {row.options.map((option) => {
          const isChosen = option.id === chosen?.optionId;
          return (
            <span key={option.id} className={styles.pill}>
              <Button
                size="sm"
                variant={
                  chosen || !interactive
                    ? "outline"
                    : option.style === "primary"
                      ? "prominent"
                      : option.style === "danger"
                        ? "destructive"
                        : "outline"
                }
                data-option-chosen={isChosen || undefined}
                loading={isChosen && !picked && !!sending && !sending.settled}
                aria-pressed={chosen ? isChosen : undefined}
                // The chosen pill stays readable, not greyed; tapping it again
                // does nothing.
                disabled={!isChosen && (!interactive || !!chosen || !!tooLong)}
                title={
                  isChosen && chosen
                    ? pickHint(chosen, audience.viewer)
                    : undefined
                }
                onClick={() => {
                  if (!choose || !interactive || chosen || tooLong) return;
                  setFailed(false);
                  setSending({ id: option.id, at: Date.now() });
                  const fail = () => {
                    setSending(undefined);
                    setFailed(true);
                  };
                  try {
                    const sent = row.draft?.length
                      ? choose(row, option.id, edited)
                      : choose(row, option.id);
                    if (sent instanceof Promise)
                      sent.then(
                        () =>
                          setSending((now) => now && { ...now, settled: true }),
                        fail,
                      );
                    else setSending((now) => now && { ...now, settled: true });
                  } catch {
                    fail();
                  }
                }}
              >
                {isChosen && <CheckIcon size={16} aria-hidden="true" />}
                {option.label}
              </Button>
            </span>
          );
        })}
      </div>
      {waiting && (
        <p className={`${styles.note} text-caption text-subtle`}>{waiting}</p>
      )}
      {failed && (
        <p role="alert" className={`${styles.note} text-caption text-danger`}>
          Couldn’t send your choice. Try again.
        </p>
      )}
    </div>
  );
}
