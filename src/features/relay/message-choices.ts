/** Tap-to-choose options on a message, and the reactions that pick one.
 *
 * A message offers options with signed tags, in order:
 *   ["option", "<id>", "<label>"]
 *   ["option-style", "<id>", "primary" | "danger"]   (optional)
 * A pick is a kind 7 reaction to that message whose content is the label:
 *   ["e", "<message id>"], ["p", "<message author>"], ["h", "<channel>"],
 *   ["choice", "<id>"]
 * No reply message is posted. A client that doesn't know these tags shows
 * the message as plain text and the pick as a reaction with the label.
 *
 * A message with options may also offer an editable draft, one tag per field:
 *   ["draft", "<field>", "<initial text>"]
 * and ends its content with `draftFallback` of those fields, so a client that
 * doesn't know drafts still shows the text. A pick then carries the text as
 * the picker left it, one tag per offered field:
 *   ["draft", "<field>", "<edited text>"] */

import type { ChannelMessage } from "./contracts";

/** At most this many options are offered; later ones are ignored. */
export const MAX_MESSAGE_OPTIONS = 4;
/** Longest label, in characters. */
export const MAX_OPTION_LABEL = 40;

export const OPTION_TAG = "option";
export const OPTION_STYLE_TAG = "option-style";
export const CHOICE_TAG = "choice";
export const DRAFT_TAG = "draft";
/** At most this many draft fields are offered; later ones are ignored. */
export const MAX_DRAFT_FIELDS = 4;
/** Longest draft field text, in characters. */
export const MAX_DRAFT_TEXT = 8000;

const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;

export type OptionStyle = "primary" | "danger";
export type MessageOption = Readonly<{
  id: string;
  label: string;
  style?: OptionStyle;
}>;
/** One editable field of a message's draft, with its initial text. */
export type DraftField = Readonly<{ name: string; text: string }>;
/** One pick of an option: a choice reaction to the message offering it. */
export type OptionPick = Readonly<{
  authorId: string;
  optionId: string;
  /** The draft's text as the picker sent it, by field name: only offered
   * fields. Absent when the pick carried no draft (an older client). */
  draft?: Readonly<Record<string, string>>;
  /** Unix milliseconds. */
  createdAt: number;
}>;

type Tags = readonly (readonly string[])[];

/** A label as it is shown: one line, trimmed, never empty or overlong. */
export function optionLabel(value: unknown) {
  if (typeof value !== "string") return undefined;
  const label = value.replace(/\s+/g, " ").trim();
  return label && Array.from(label).length <= MAX_OPTION_LABEL
    ? label
    : undefined;
}

export const isOptionId = (value: unknown): value is string =>
  typeof value === "string" && OPTION_ID.test(value);

/** The options a message's tags offer, in order: valid ones only, the first
 * of each id, at most `MAX_MESSAGE_OPTIONS`. */
export function messageOptions(tags: Tags): readonly MessageOption[] {
  const styles = new Map<string, OptionStyle>();
  for (const [name, id, style] of tags)
    if (
      name === OPTION_STYLE_TAG &&
      id &&
      !styles.has(id) &&
      (style === "primary" || style === "danger")
    )
      styles.set(id, style);
  const options: MessageOption[] = [];
  for (const [name, id, rawLabel] of tags) {
    if (options.length >= MAX_MESSAGE_OPTIONS) break;
    if (name !== OPTION_TAG || !isOptionId(id)) continue;
    const label = optionLabel(rawLabel);
    if (!label || options.some((option) => option.id === id)) continue;
    const style = styles.get(id);
    options.push(Object.freeze({ id, label, ...(style ? { style } : {}) }));
  }
  return Object.freeze(options);
}

/** Draft text by field name. Field names come from signed tags, so a name
 * like `constructor` must never reach `Object.prototype`: build these with
 * `draftRecord` and read them with `draftValue`. */
export type DraftText = Readonly<Record<string, string>>;

/** A draft record without a prototype, from `[field, text]` entries. */
export function draftRecord(
  entries: Iterable<readonly [string, string]>,
): Record<string, string> {
  const record: Record<string, string> = Object.create(null);
  for (const [field, text] of entries) record[field] = text;
  return record;
}

/** The text a draft record holds for `field`: its own entry only. */
export const draftValue = (
  draft: DraftText | undefined,
  field: string,
): string | undefined =>
  draft && Object.hasOwn(draft, field) ? draft[field] : undefined;

/** Code points in `text`, the unit `MAX_DRAFT_TEXT` counts. */
export const draftLength = (text: string) => Array.from(text).length;

/** The first field of `draft` (by offer order) whose text is over the limit. */
export function overLimitField(
  fields: readonly DraftField[],
  draft: DraftText | undefined,
): DraftField | undefined {
  return fields.find(
    ({ name, text }) =>
      draftLength(draftValue(draft, name) ?? text) > MAX_DRAFT_TEXT,
  );
}

const draftText = (value: unknown) =>
  typeof value === "string" && Array.from(value).length <= MAX_DRAFT_TEXT
    ? value.replace(/\s+$/, "")
    : undefined;

/** The draft fields a message's tags offer, in order: valid ones only, the
 * first of each name, at most `MAX_DRAFT_FIELDS`. */
export function messageDraft(tags: Tags): readonly DraftField[] {
  const fields: DraftField[] = [];
  for (const [name, field, raw] of tags) {
    if (fields.length >= MAX_DRAFT_FIELDS) break;
    if (name !== DRAFT_TAG || !isOptionId(field)) continue;
    const text = draftText(raw);
    if (text === undefined || fields.some((item) => item.name === field))
      continue;
    fields.push(Object.freeze({ name: field, text }));
  }
  return Object.freeze(fields);
}

const quoted = (text: string) =>
  text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

/** What a sender appends to the content of a message with a draft, so a
 * client without drafts shows it as a quote: the `body` field as is, any
 * other as `**name:** text`. The buzz-host CLI writes the same text. */
export function draftFallback(fields: readonly DraftField[]) {
  if (!fields.length) return "";
  return `\n\n${fields
    .map(({ name, text }) =>
      quoted(name === "body" ? text : `**${name}:** ${text}`),
    )
    .join("\n>\n")}`;
}

/** `content` without the draft's fallback quote, when it ends with it. */
export function withoutDraftFallback(
  content: string,
  fields: readonly DraftField[],
) {
  const fallback = draftFallback(fields);
  const trimmed = content.replace(/\s+$/, "");
  return fallback && trimmed.endsWith(fallback)
    ? trimmed.slice(0, -fallback.length)
    : content;
}

/** `row` with the draft its card shows as text again, for places without the
 * card. `viewer` takes the version they chose, or one the message asked. */
export function withDraftText<
  Row extends Pick<
    ChannelMessage,
    "authorId" | "content" | "sourceContent" | "mentions" | "draft" | "choices"
  >,
>(row: Row, viewer?: string): Row {
  if (!row.draft?.length) return row;
  const chosen = (own: boolean) =>
    row.choices?.find(({ authorId }) =>
      own
        ? authorId === viewer
        : authorId !== row.authorId && row.mentions.includes(authorId),
    );
  const pick = chosen(true) ?? chosen(false);
  const text = draftFallback(
    row.draft.map((field) => ({
      ...field,
      text: draftValue(pick?.draft, field.name) ?? field.text,
    })),
  );
  const add = (content: string) =>
    content ? content + text : text.trimStart();
  return {
    ...row,
    content: add(row.content),
    ...(row.sourceContent !== undefined
      ? { sourceContent: add(row.sourceContent) }
      : {}),
  };
}

/** The text a pick's tags carry for the `fields` its message offers. */
function pickDraft(tags: Tags, fields: readonly DraftField[]) {
  if (!fields.length) return undefined;
  const draft = draftRecord([]);
  for (const [name, field, raw] of tags) {
    if (name !== DRAFT_TAG || !field || Object.hasOwn(draft, field)) continue;
    if (!fields.some((item) => item.name === field)) continue;
    const text = draftText(raw);
    if (text !== undefined) draft[field] = text;
  }
  return Object.keys(draft).length ? Object.freeze(draft) : undefined;
}

/** The option a reaction's tags pick, if it is a choice reaction. */
export function reactionChoice(tags: Tags): string | undefined {
  const id = tags.find(([name]) => name === CHOICE_TAG)?.[1];
  return isOptionId(id) ? id : undefined;
}

/** The tags that offer `options`, for a sender. Throws on an invalid set, so
 * an agent learns what to fix instead of posting buttons that never show. */
export function optionTags(
  options: readonly Readonly<{ id: string; label: string; style?: string }>[],
): string[][] {
  if (options.length > MAX_MESSAGE_OPTIONS)
    throw new Error(`Give at most ${MAX_MESSAGE_OPTIONS} options.`);
  const seen = new Set<string>();
  const tags: string[][] = [];
  for (const { id, label: raw, style } of options) {
    if (!isOptionId(id))
      throw new Error(
        `Option id "${id}" must be 1-32 letters, digits, "-" or "_".`,
      );
    if (seen.has(id)) throw new Error(`Option id "${id}" is repeated.`);
    seen.add(id);
    const label = optionLabel(raw);
    if (!label)
      throw new Error(
        `Option "${id}" needs a label of 1-${MAX_OPTION_LABEL} characters.`,
      );
    tags.push([OPTION_TAG, id, label]);
    if (style !== undefined && style !== "") {
      if (style !== "primary" && style !== "danger")
        throw new Error(`Option "${id}" style must be primary or danger.`);
      tags.push([OPTION_STYLE_TAG, id, style]);
    }
  }
  return tags;
}

/** The tag that makes a reaction a pick of `optionId`. The reaction's own
 * `e` tag names the message, so both signers accept it as a reaction. */
export const choiceTags = (
  optionId: string,
  draft?: Readonly<Record<string, string>>,
): string[][] => [
  [CHOICE_TAG, optionId],
  ...Object.keys(draft ?? {}).map((field) => [
    DRAFT_TAG,
    field,
    (draftValue(draft, field) ?? "").replace(/\s+$/, ""),
  ]),
];

type PickReaction = Readonly<{
  id: string;
  pubkey: string;
  created_at: number;
  tags: Tags;
}>;

/** The picks among a message's reactions of the `options` it offers,
 * earliest first: each live choice reaction naming one of them. Who may pick
 * is the renderer's call. */
export function optionPicks<Reaction extends PickReaction>(
  options: readonly MessageOption[],
  reactions: readonly Reaction[],
  deleted: (reaction: Reaction) => boolean,
  fields: readonly DraftField[] = [],
): (OptionPick & { eventId: string })[] {
  if (!options.length) return [];
  const picks: (OptionPick & { eventId: string })[] = [];
  for (const reaction of reactions) {
    const optionId = reactionChoice(reaction.tags);
    if (!optionId || !options.some((option) => option.id === optionId))
      continue;
    if (deleted(reaction)) continue;
    const draft = pickDraft(reaction.tags, fields);
    picks.push({
      eventId: reaction.id,
      authorId: reaction.pubkey,
      optionId,
      createdAt: reaction.created_at * 1000,
      ...(draft ? { draft } : {}),
    });
  }
  return picks.sort(
    (a, b) => a.createdAt - b.createdAt || (a.eventId < b.eventId ? -1 : 1),
  );
}
