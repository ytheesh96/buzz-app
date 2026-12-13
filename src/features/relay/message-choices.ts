/** Tap-to-choose options on a message, and the replies that pick one.
 *
 * A message offers options with signed tags, in order:
 *   ["option", "<id>", "<label>"]
 *   ["option-style", "<id>", "primary" | "danger"]   (optional)
 * A pick is an ordinary kind 9 message whose text is the label, posted where
 * the message is (top level, or its thread), with
 *   ["choice", "<id>", "<message id>"]
 * Clients that don't know these tags show both messages as plain text. */

/** At most this many options are offered; later ones are ignored. */
export const MAX_MESSAGE_OPTIONS = 4;
/** Longest label, in characters. */
export const MAX_OPTION_LABEL = 40;

export const OPTION_TAG = "option";
export const OPTION_STYLE_TAG = "option-style";
export const CHOICE_TAG = "choice";

const OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type OptionStyle = "primary" | "danger";
export type MessageOption = Readonly<{
  id: string;
  label: string;
  style?: OptionStyle;
}>;
/** One pick of an option, read from the reply that made it. */
export type MessageChoice = Readonly<{
  /** The message whose option was picked. */
  messageId: string;
  optionId: string;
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

/** The pick a message's tags make, if any: its `choice` tag's option, for
 * the message the tag names, or else the message its `reply` e-tag names. */
export function messageChoice(tags: Tags): MessageChoice | undefined {
  const tag = tags.find(([name]) => name === CHOICE_TAG);
  if (!tag || !isOptionId(tag[1])) return undefined;
  const named = tag[2]?.toLowerCase();
  const messageId =
    named && HEX64.test(named)
      ? named
      : tags
          .find(
            ([name, id, , marker]) =>
              name === "e" && marker === "reply" && !!id && HEX64.test(id),
          )?.[1]
          ?.toLowerCase();
  return messageId ? Object.freeze({ messageId, optionId: tag[1] }) : undefined;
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

/** The tag that makes a message a pick of `optionId` on `messageId`. It is
 * the pick's only reference to that message: the app's signers accept only
 * the canonical thread `e` tags on a message, and a `reply` e-tag would put a
 * pick of a top-level message in a thread. */
export const choiceTags = (messageId: string, optionId: string): string[][] => [
  [CHOICE_TAG, optionId, messageId],
];
