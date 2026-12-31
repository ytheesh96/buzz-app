import { expect, it } from "vitest";
import { searchTerms, snippet, termMatches } from "./snippet";

const marked = (text: string, positions: readonly number[]) =>
  [...text].filter((_, index) => positions.includes(index)).join("");

it("searches words and phrases, not exclusions or OR", () => {
  expect(searchTerms('remote agent -staging OR "pull request"')).toEqual([
    "pull request",
    "remote",
    "agent",
  ]);
});

it("highlights word starts only", () => {
  const text = "Remote agents, not premote";
  expect(marked(text, termMatches(text, ["remote", "agent"]))).toBe(
    "Remoteagent",
  );
});

it.each([
  ["cafe", "the café menu", "café"],
  ["café", "the cafe menu", "cafe"],
  ["outbox", "see SearchOutboxBatch", "Outbox"],
  ["deploying", "we deployed it", "deployed"],
  ["queries", "one slow query", "query"],
  ["news", "new news", "news"],
  ["the", "a thing", ""],
  // Letters typed as a base and a mark, and one that composing splits in two.
  ["nai\u0308ve", "so nai\u0308ve", "nai\u0308ve"],
  ["nai\u0308ve", "so naïve", "naïve"],
  ["সম\u09df", "এই সম\u09df", "সম\u09df"],
])("highlights what a search for %s finds in %j", (query, text, expected) => {
  expect(marked(text, termMatches(text, searchTerms(query)))).toBe(expected);
});

it("windows a long message around its first match, on word boundaries", () => {
  const text = `${"early words ".repeat(30)}the remote agent shipped ${"late words ".repeat(30)}`;
  const shown = snippet(text, ["remote"], 80);
  expect(shown.text.startsWith("…")).toBe(true);
  expect(shown.text.endsWith("…")).toBe(true);
  expect(shown.text).toContain("remote agent");
  expect(marked(shown.text, shown.matches)).toBe("remote");
  // The same passage, found by another form of the word.
  expect(snippet(text, ["shipping"], 80).text).toContain("agent shipped");
});

it("reads a very long word once, not once per letter", () => {
  const text = `deploying de${"e".repeat(200_000)}`;
  expect(snippet(text, ["deployed"]).text).toContain("deploying");
});

it("highlights where the match is when lowercasing lengthens earlier text", () => {
  const text = "İİ remote";
  expect(marked(text, termMatches(text, ["remote"]))).toBe("remote");
});

it.each(["ΟΔΟΣ", "οδος"])(
  "highlights a word ending in a capital sigma when searching %s",
  (query) => {
    const text = "ΟΔΟΣ τώρα";
    expect(marked(text, termMatches(text, searchTerms(query)))).toBe("ΟΔΟΣ");
  },
);
