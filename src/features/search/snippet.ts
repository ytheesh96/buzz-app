/**
 * The words a message search looks for, for highlighting: quoted phrases and
 * plain words, without `-` exclusions or `or`. The relay matches the last
 * word as a prefix, so every word highlights as a word start.
 */
export function searchTerms(text: string): string[] {
  const terms: string[] = [];
  const parts = text.split('"');
  parts.forEach((part, index) => {
    if (index % 2) {
      if (part.trim()) terms.push(part.trim().toLowerCase());
      return;
    }
    for (const word of part.split(/\s+/)) {
      const clean = word.replace(/^[^\p{L}\p{N}-]+|[^\p{L}\p{N}]+$/gu, "");
      if (!clean || clean.startsWith("-") || clean.toLowerCase() === "or")
        continue;
      terms.push(clean.toLowerCase());
    }
  });
  return [...new Set(terms)].sort((a, b) => b.length - a.length);
}

const isWordChar = (char: string | undefined) =>
  !!char && /[\p{L}\p{N}]/u.test(char);

/** Words, and the parts of a camelCase one: search finds "Outbox" in
 * "SearchOutboxBatch". */
const WORDS = /(?:(?!\p{Ll}\p{Lu})[\p{L}\p{N}])*[\p{L}\p{N}]/gu;

/** `text` in lowercase without Latin accents, as search compares it. It keeps
 * its length, so offsets found in it are offsets in `text`. */
function fold(text: string) {
  if (/^\p{ASCII}*$/u.test(text)) return text.toLowerCase();
  return Array.from(text, (char) => {
    // A capital sigma lowercases to "ς" only at the end of a word.
    const lower = char.toLowerCase().replace("ς", "σ");
    const folded = /\p{Script=Latin}/u.test(char)
      ? lower.normalize("NFD").replace(/\p{M}/gu, "")
      : lower;
    return folded.length === char.length ? folded : char;
  }).join("");
}

/** The words `word` may be an English ending of, itself included. Search
 * matches "deploying" with "deployed"; they share "deploy". */
function wordForms(word: string): string[] {
  const forms = [word];
  if (word.length > 3 && /[^su]s$/.test(word)) forms.push(word.slice(0, -1));
  if (/..ies$/.test(word)) forms.push(`${word.slice(0, -3)}y`);
  if (/(?:[sxz]|ch|sh)es$/.test(word)) forms.push(word.slice(0, -2));
  // Cut the ending first: one pattern for both costs the square of the length.
  const base = word.replace(/(?:ed|ing)$/, "");
  if (base !== word && base.length > 1 && /[aeiouy]/.test(base)) {
    forms.push(base, `${base}e`);
    if (/([^aeiou])\1$/.test(base)) forms.push(base.slice(0, -1));
    if (base.endsWith("i")) forms.push(`${base.slice(0, -1)}y`);
  }
  return forms;
}

/** Where `terms` match `text`, as UTF-16 `[start, end)` ranges: where they
 * start a word or, for a term that starts none, words that are another form
 * of it. */
function termRanges(text: string, terms: readonly string[]) {
  const folded = fold(text);
  const words = Array.from(text.matchAll(WORDS), ({ 0: word, index }) => ({
    start: index,
    end: index + word.length,
  }));
  const starts = new Set(words.map(({ start }) => start));
  const ranges: [number, number][] = [];
  const add = (from: number, to: number) => {
    if (!ranges.some(([start, end]) => from < end && to > start))
      ranges.push([from, to]);
  };
  // Each term as typed and composed: `fold` keeps a mark typed after its
  // letter, and composing splits some letters ("য়") that `text` may hold whole.
  const wanted = new Set(
    terms.flatMap((term) => [fold(term), fold(term.normalize("NFC"))]),
  );
  for (const term of wanted) {
    let found = false;
    for (
      let at = folded.indexOf(term);
      at >= 0;
      at = folded.indexOf(term, at + term.length)
    )
      if (starts.has(at) || !isWordChar(folded[at - 1])) {
        found = true;
        add(at, at + term.length);
      }
    if (found || !/^[a-z]{3,}$/.test(term)) continue;
    const forms = wordForms(term);
    for (const { start, end } of words)
      if (
        folded.startsWith(term.slice(0, 2), start) &&
        wordForms(folded.slice(start, end)).some((form) => forms.includes(form))
      )
        add(start, end);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Code point positions in `text` covered by `ranges`, as MatchedLabel takes. */
function codePoints(text: string, ranges: readonly [number, number][]) {
  const positions: number[] = [];
  let point = 0;
  for (let unit = 0; unit < text.length; point++) {
    if (ranges.some(([start, end]) => unit >= start && unit < end))
      positions.push(point);
    unit += (text.codePointAt(unit) ?? 0) > 0xffff ? 2 : 1;
  }
  return positions;
}

/**
 * A window of `text` about `width` characters long, starting a little before
 * the first matched word, with the code points of every match in it, and
 * where the window starts in `text` with whitespace runs collapsed and
 * trimmed.
 */
export function snippet(
  text: string,
  terms: readonly string[],
  width = 180,
): { text: string; matches: number[]; start: number } {
  const flat = text.replace(/\s+/g, " ").trim();
  const ranges = termRanges(flat, terms);
  const first = ranges[0]?.[0] ?? 0;
  let start = first < width / 3 ? 0 : first - Math.floor(width / 3);
  // Start at a word.
  if (start > 0) {
    const space = flat.lastIndexOf(" ", start);
    start = space >= 0 && first - space < width / 2 ? space + 1 : start;
  }
  let end = Math.min(flat.length, start + width);
  if (end < flat.length) {
    const space = flat.lastIndexOf(" ", end);
    if (space > first) end = space;
  }
  const lead = start > 0 ? "…" : "";
  const tail = end < flat.length ? "…" : "";
  const body = flat.slice(start, end);
  const shifted = ranges
    .filter(([s, e]) => s >= start && e <= end)
    .map(([s, e]): [number, number] => [
      s - start + lead.length,
      e - start + lead.length,
    ]);
  const shown = `${lead}${body}${tail}`;
  return { text: shown, matches: codePoints(shown, shifted), start };
}

/** Code points of `text` that match `terms`, for highlighting it whole. */
export function termMatches(text: string, terms: readonly string[]) {
  return codePoints(text, termRanges(text, terms));
}
