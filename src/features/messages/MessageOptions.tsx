import { useEffect, useId, useState, useSyncExternalStore } from "react";
import type { ChannelMessage } from "../relay/contracts";
import {
  type DraftField,
  type DraftText,
  draftLength,
  draftRecord,
  draftValue,
  MAX_DRAFT_TEXT,
  type OptionPick,
  optionPicks,
  overLimitField,
  reactionChoice,
} from "../relay/message-choices";
import type { Outbox, OutgoingEvent } from "../relay/outbox";
import { reactionTarget } from "../relay/reaction-target";
import { quotableName } from "../communities/quotable-name";
import { clearDraftEdits, useDraftEdits } from "./draft-edits";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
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

const noSubscribe = () => () => {};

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

type PickOutbox = Pick<Outbox, "snapshot" | "subscribe" | "dismiss">;

/** The viewer's newest pick of `row`'s options still in the outbox. Its
 * delivery is what became of a tap: `choose` only queues it. */
function outgoingPick(
  outbox: PickOutbox | undefined,
  row: ChannelMessage,
): OutgoingEvent | undefined {
  if (!row.options?.length) return undefined;
  return outbox
    ?.snapshot()
    .filter(
      ({ event }) =>
        event.kind === 7 &&
        reactionTarget(event) === row.id &&
        row.options?.some(({ id }) => id === reactionChoice(event.tags)),
    )
    .at(-1);
}

/** The text a pick in the outbox carries. After a restart it is the only copy
 * of the edits a failed pick was sent with. */
function sentDraft(row: ChannelMessage, outgoing: OutgoingEvent | undefined) {
  if (!outgoing || !row.options) return undefined;
  return optionPicks(row.options, [outgoing.event], () => false, row.draft)[0]
    ?.draft;
}

/** `sent` with the fields edited since on top. */
function withEdits(sent: DraftText | undefined, edited: DraftText): DraftText {
  if (!sent) return edited;
  const values = draftRecord([]);
  for (const from of [sent, edited])
    for (const name of Object.keys(from))
      values[name] = draftValue(from, name) ?? "";
  return values;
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

const CANNOT_CHOOSE = "You can’t choose here";

/** Why the viewer can't choose: the question waits for someone else, or
 * nobody here can answer it. */
function waitingFor(
  row: ChannelMessage,
  rule: NonNullable<ReturnType<typeof optionRule>>,
  viewer: string | undefined,
  nameOf: ((pubkey: string) => string | undefined) | undefined,
) {
  // The viewer is asked but can't post here: nobody else is holding this up.
  if (viewer && rule.addressed(viewer)) return CANNOT_CHOOSE;
  const people = [...new Set(row.mentions)].filter(rule.addressed);
  const [first, second] = people.map((pubkey) => {
    const name = quotableName(nameOf?.(pubkey) ?? "");
    return name ? `"${name}"` : "someone else";
  });
  if (!first) return CANNOT_CHOOSE;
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
  fields,
  values,
  title,
  editable,
  editedBy,
  errors,
  onChange,
}: {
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
  // The same message can be open twice, in the channel and in its thread.
  const id = useId();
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
        const controlId = `${id}-${field.name}`;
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
  scope,
  choose,
  outbox,
  nameOf,
}: {
  row: ChannelMessage;
  audience: OptionAudience;
  /** Where the viewer's edits to a draft are kept. */
  scope?: string | undefined;
  /** Queues the pick in `outbox` and returns its event ID. */
  choose?:
    | ((row: ChannelMessage, optionId: string, draft?: DraftText) => string)
    | undefined;
  outbox?: PickOutbox | undefined;
  /** A person's display name, for "Edited by" and "Waiting for". */
  nameOf?: ((pubkey: string) => string | undefined) | undefined;
}) {
  // Edits outlive this row's mount and a restart.
  const editScope = scope ?? audience.viewer ?? "";
  const [unsent, edit] = useDraftEdits(editScope, row.id);
  // The pick could not even be queued.
  const [refused, setRefused] = useState(false);
  const [hinted, setHinted] = useState(false);
  const selectPick = () => outgoingPick(outbox, row);
  const outgoing = useSyncExternalStore(
    outbox?.subscribe ?? noSubscribe,
    selectPick,
    selectPick,
  );
  const edited = withEdits(sentDraft(row, outgoing), unsent);
  const rule = optionRule(row, audience);
  const picked =
    rule && row.options
      ? pickedOption(row.choices ?? [], row, rule, audience.viewer)
      : undefined;
  // Once the viewer's pick is in, it is the record of the text: drop the edits.
  // Until the relay has it, it can still fail, and the edits are needed again.
  const pickedMine =
    !!picked &&
    picked.authorId === audience.viewer &&
    (!outgoing ||
      outgoing.delivery === "accepted" ||
      outgoing.delivery === "seen");
  useEffect(() => {
    if (pickedMine) clearDraftEdits(editScope, row.id);
  }, [pickedMine, editScope, row.id]);
  if (!rule || !row.options) return null;
  const interactive = rule.interactive && !!choose;
  const failed =
    refused || (interactive && !picked && outgoing?.delivery === "failed");
  // A tap shows as picked at once; the published reaction then keeps it so.
  const chosen =
    picked ??
    (interactive && outgoing && outgoing.delivery !== "failed"
      ? {
          authorId: audience.viewer ?? "",
          optionId: reactionChoice(outgoing.event.tags) ?? "",
          createdAt: outgoing.event.created_at * 1000,
        }
      : undefined);
  // Nobody knows whether it arrived, so it stays locked: a second tap could
  // choose twice.
  const unconfirmed =
    interactive && !!chosen && outgoing?.delivery === "unknown";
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
    !interactive && !chosen
      ? waitingFor(row, rule, audience.viewer, nameOf)
      : undefined;
  // A profile name is self-chosen, so it is cleaned and in quotes.
  const pickerName =
    chosen && chosen.authorId !== audience.viewer
      ? quotableName(nameOf?.(chosen.authorId) ?? "")
      : "";
  const editedBy = !draftChanged(fields, draftValues)
    ? undefined
    : !picked || picked.authorId === audience.viewer
      ? picked
        ? "Edited by you"
        : "Edited"
      : `Edited by ${pickerName ? `"${pickerName}"` : "the person who chose"}`;
  return (
    <div className={styles.options} data-message-options>
      {row.draft?.length ? (
        <MessageDraft
          fields={row.draft}
          values={draftValues}
          // Which option sends the draft is the agent's to know, so the title
          // only says whose text this is.
          title={
            !chosen
              ? "Draft"
              : chosen.authorId === audience.viewer
                ? "Your version"
                : pickerName
                  ? `Version by "${pickerName}"`
                  : "Chosen version"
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
          const isChosen = !!chosen && option.id === chosen.optionId;
          return (
            <span key={option.id} className={styles.pill}>
              {/* Every pill has the hint's wrapper, so the button that was
                  pressed is the one that stays, with the focus on it. */}
              <Tooltip
                content={isChosen ? pickHint(chosen, audience.viewer) : ""}
                open={isChosen && hinted}
                // Only the pick has a hint: a pointer already resting on the
                // pill, or its focus, doesn't open it as it is chosen.
                onOpenChange={(open) => setHinted(isChosen && open)}
                disableHoverablePopup
              >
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
                  loading={isChosen && outgoing?.delivery === "sending"}
                  aria-pressed={chosen ? isChosen : undefined}
                  // The chosen pill stays readable, not greyed; tapping it
                  // again does nothing.
                  disabled={
                    !isChosen && (!interactive || !!chosen || !!tooLong)
                  }
                  onClick={() => {
                    if (!choose || !interactive || chosen || tooLong) return;
                    try {
                      if (row.draft?.length) choose(row, option.id, edited);
                      else choose(row, option.id);
                      setRefused(false);
                    } catch {
                      setRefused(true);
                      return;
                    }
                    // The new pick replaces the one that failed.
                    if (outgoing?.delivery === "failed")
                      void outbox?.dismiss(outgoing.event.id).catch(() => {});
                  }}
                >
                  {isChosen && <CheckIcon size={16} aria-hidden="true" />}
                  {option.label}
                </Button>
              </Tooltip>
            </span>
          );
        })}
      </div>
      {waiting && (
        <p className={`${styles.note} text-caption text-subtle`}>{waiting}</p>
      )}
      {unconfirmed && (
        <p role="status" className={`${styles.note} text-caption text-subtle`}>
          Not confirmed yet
        </p>
      )}
      {failed && (
        <p role="alert" className={`${styles.note} text-caption text-danger`}>
          Couldn’t send your choice. Try again.
        </p>
      )}
    </div>
  );
}
