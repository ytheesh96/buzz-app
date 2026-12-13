/** Tap-to-choose options on a message, and the reactions that pick one.
 *
 * A message offers options with signed tags, in order:
 *   ["option", "<id>", "<label>"]
 *   ["option-style", "<id>", "primary" | "danger"]   (optional)
 * A pick is a kind 7 reaction to that message whose content is the label:
 *   ["e", "<message id>"], ["p", "<message author>"], ["h", "<channel>"],
 *   ["choice", "<id>"]
 * No reply message is posted. A client that doesn't know these tags shows
 * the message as plain text and the pick as a reaction with the label. */

/** At most this many options are offered; later ones are ignored. */
export const MAX_MESSAGE_OPTIONS = 4;
/** Longest label, in characters. */
export const MAX_OPTION_LABEL = 40;

export const OPTION_TAG = "option";
export const OPTION_STYLE_TAG = "option-style";
export const CHOICE_TAG = "choice";

const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;

export type OptionStyle = "primary" | "danger";
export type MessageOption = Readonly<{
  id: string;
  label: string;
  style?: OptionStyle;
}>;
/** One pick of an option: a choice reaction to the message offering it. */
export type OptionPick = Readonly<{
  authorId: string;
  optionId: string;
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
export const choiceTags = (optionId: string): string[][] => [
  [CHOICE_TAG, optionId],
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
): (OptionPick & { eventId: string })[] {
  if (!options.length) return [];
  const picks: (OptionPick & { eventId: string })[] = [];
  for (const reaction of reactions) {
    const optionId = reactionChoice(reaction.tags);
    if (!optionId || !options.some((option) => option.id === optionId))
      continue;
    if (deleted(reaction)) continue;
    picks.push({
      eventId: reaction.id,
      authorId: reaction.pubkey,
      optionId,
      createdAt: reaction.created_at * 1000,
    });
  }
  return picks.sort(
    (a, b) => a.createdAt - b.createdAt || (a.eventId < b.eventId ? -1 : 1),
  );
}
