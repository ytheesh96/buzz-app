const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_NAME = 60;

/** A self-chosen name, safe to show in quotes: it can't seem to close them and
 * go on in the app's own words, or hide or reorder text. Cut at `max`
 * characters, where it ends in `cut`. */
export function quotableName(raw: string, max = MAX_NAME, cut = "") {
  const name = raw
    // Invisible and direction-changing marks, and the letters that are blank
    // (Hangul fillers) or look like an apostrophe: they go first, or one would
    // make the apostrophe before it part of a word.
    .replace(/[\p{C}\u115f\u1160\u3164\uffa0\u1fbe\ua78b\ua78c]/gu, "")
    // An apostrophe stays inside a word (O'Brien) only; two in a row, or one
    // at the end, would read as a quotation mark. No lookbehind here or below:
    // WebKit's fails after characters above U+FFFF.
    .replace(
      /([\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{M}]['\u2019\u02bb\u02bc](?=[\p{Lu}\p{Ll}\p{Lt}\p{Lo}]))|['\u2019\u02bb\u02bc]/gu,
      (_, kept?: string) => kept ?? "",
    )
    // Quotation marks, and the primes, accents and ornaments that look alike.
    .replace(
      /(?!['\u2019])\p{Quotation_Mark}|[`\uff40\u00a8\u00b4\u0374\u02b9\u02ba\u02bd-\u02bf\u02c8\u02ca\u02cb\u02dd\u02ee\u02f5\u02f6\u0384\u0385\u055a\u055d\u05f3\u05f4\u07f4\u07f5\u1cd3\u1fbd-\u1fc1\u1fcd-\u1fcf\u1fdd-\u1fdf\u1fed-\u1fef\u1ffd\u1ffe\u2032-\u2037\u2057\u275b-\u2760\u3003\ua78b\ua78c\u{1f676}-\u{1f678}]/gu,
      "",
    )
    // An accent with nothing under it can draw one too.
    .replace(
      /([\p{L}\p{Emoji}]\p{M}*)|\p{M}+/gu,
      (_, kept?: string) => kept ?? "",
    )
    .replace(/\s+/g, " ")
    .trim();
  let kept = "";
  for (const { segment } of graphemes.segment(name)) {
    if (kept.length + segment.length > max) return kept.trim() + cut;
    kept += segment;
  }
  return kept.trim();
}
