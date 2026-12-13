// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import type { Contribution } from "../../plugins/contributions";
import type { ComposerCompletion } from "../conversation/contracts";
import { EmojiCompletion } from "../../bundled/emoji/EmojiCompletion";
import * as emojiSearch from "../../bundled/emoji/emoji-search";
import { emojiQuery } from "../../bundled/emoji/emoji-query";
import type { ComposerInputElement } from "./composer-dom";
import { first, mount } from "./MessageComposer.test-helpers";

// Pass-through spies: the real renderers run; tests count chip redraws.
vi.mock("./MessageMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageMarkdown")>();
  return { ...actual, MessageMarkdown: vi.fn(actual.MessageMarkdown) };
});
vi.mock("../../shared/design-system/ui/InlineChip", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../shared/design-system/ui/InlineChip")
    >();
  return { ...actual, InlineChip: vi.fn(actual.InlineChip) };
});

vi.mock(
  "./solo-model-picks-storage",
  () => import("./solo-model-picks-storage-testing"),
);

it.each([
  ["  :party: \n\t :party:  ", true],
  [":party:".repeat(24), true],
  [`${Array(24).fill(":party:").join(" ")} 😀`, false],
])(
  "classifies images-only emoji drafts without changing their text: %s",
  (draft, imagesOnly) => {
    const h = mount();
    h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
    h.fill(draft);
    expect(h.input()).toHaveValue(draft);
    expect(h.input()).toHaveAttribute("data-single-emoji", "true");
    if (imagesOnly)
      expect(h.input()).toHaveAttribute("data-emoji-images-only", "true");
    else expect(h.input()).not.toHaveAttribute("data-emoji-images-only");
  },
);

it("renders a leading custom emoji inline without changing trailing text", () => {
  const h = mount();
  h.setEmoji([{ shortcode: "bufo", url: "https://emoji.test/bufo.png" }]);
  h.fill(":bufo:lakjsdlkjflakjsdf");
  expect(h.input()).not.toHaveAttribute("data-single-emoji");
  expect(h.input()).toHaveValue(":bufo:lakjsdlkjflakjsdf");
  // The editor adds its own empty-alt spacer image before a leading emoji.
  expect(within(h.container).getAllByRole("img")).toHaveLength(1);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    ":bufo:lakjsdlkjflakjsdf",
    [],
    [],
  );
});

it("keeps time fragments literal beside numeric and overlapping emoji", () => {
  const h = mount();
  h.setEmoji(
    ["25", "30", "party"].map((shortcode) => ({
      shortcode,
      url: `https://example.org/emoji/${shortcode}.png`,
    })),
  );
  const text = "12:25:30: :25: 10:30:party:";
  h.fill(text);
  expect(h.input()).toHaveValue(text);
  expect(
    within(h.input())
      .getAllByRole("img")
      .map((image) => image.getAttribute("alt")),
  ).toEqual([":25:", ":party:"]);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    text,
    [],
    [],
  );
});

/** The real Emoji provider; the fixture provider above never publishes an exact match. */
function mountEmojiTypeahead() {
  // jsdom has no canvas; previews fall back to the uncentred glyph.
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(() => null);
  onTestFinished(() => context.mockRestore());
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const completions: readonly Contribution<ComposerCompletion>[] = [
    {
      id: "typeahead",
      key: "buzz.emoji/typeahead",
      pluginId: "buzz.emoji",
      endKeys: [":"],
      style: "emoji",
      revision: "1",
      title: "Emoji",
      match: ({ text, start }) => emojiQuery(text, start),
      component: EmojiCompletion,
    },
  ];
  return mount({
    extensions: {
      tools: none,
      inline: none,
      completions: { snapshot: () => completions, subscribe: () => () => {} },
    },
  });
}
// ":" is Shift+; on US layouts, so the typed colon arrives with shiftKey set.
const colon = (input: ComposerInputElement) =>
  fireEvent.keyDown(input, { key: ":", shiftKey: true });

it.each([
  ["hello :-1", "hello 👎 "],
  [":+1", "👍 "],
  ["say :SMILE", "say 😄 "],
  // The second shortcode may follow a converted emoji with no space between them.
  ["😄:wave", "😄👋 "],
])(
  "replaces an exact shortcode with its emoji and a space on the closing colon: %s",
  async (typed, expected) => {
    const h = mountEmojiTypeahead();
    h.fill(typed);
    const label = `:${typed.slice(typed.lastIndexOf(":") + 1).toLowerCase()}:`;
    await screen.findByRole("option", { name: label });
    expect(colon(h.input())).toBe(false);
    expect(h.input()).toHaveValue(expected);
    expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([
      expected.length,
      expected.length,
    ]);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  },
);

it("keeps the typed colon after a partial shortcode and never accepts emoji on Space", async () => {
  const h = mountEmojiTypeahead();
  h.fill("hello :smil");
  await screen.findByRole("option", { name: ":smile:" });
  expect(colon(h.input())).toBe(true);
  expect(h.input()).toHaveValue("hello :smil");
  h.fill("hello :-1");
  await screen.findByRole("option", { name: ":-1:" });
  expect(fireEvent.keyDown(h.input(), { key: " " })).toBe(true);
  expect(h.input()).toHaveValue("hello :-1");
});

// Option may close a mention, never a shortcode.
it.each([{ altKey: true }, { altKey: true, shiftKey: true }])(
  "leaves an Option colon to the editor after an exact shortcode: %j",
  async (keys) => {
    const h = mountEmojiTypeahead();
    h.fill("hello :-1");
    await screen.findByRole("option", { name: ":-1:" });
    expect(fireEvent.keyDown(h.input(), { key: ":", ...keys })).toBe(true);
    expect(h.input()).toHaveValue("hello :-1");
    expect(colon(h.input())).toBe(false);
    expect(h.input()).toHaveValue("hello 👎 ");
  },
);

it.each(["at 10:30"])(
  "leaves the colon in times and URLs alone: %s",
  (typed) => {
    const h = mountEmojiTypeahead();
    h.fill(typed);
    // No syntax match means no provider mounts, so no asynchronous search is pending.
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(colon(h.input())).toBe(true);
    expect(h.input()).toHaveValue(typed);
  },
);

it("keeps a shortcode literal inside inline code", async () => {
  const h = mountEmojiTypeahead();
  h.fill("run :-1");
  act(() => {
    h.input().setSelectionRange(0, 7);
    h.input().toggleFormat("code");
    h.input().setSelectionRange(7, 7);
  });
  fireEvent(document, new Event("selectionchange"));
  await screen.findByRole("option", { name: ":-1:" });
  expect(colon(h.input())).toBe(true);
  expect(h.input()).toHaveValue("run :-1");
});

it("waits for the community catalog before authorizing a Unicode replacement", async () => {
  const h = mountEmojiTypeahead();
  h.setEmoji([], "loading");
  h.fill(":smile");
  await screen.findByRole("option", { name: ":smile:" });
  expect(colon(h.input())).toBe(true);
  expect(h.input()).toHaveValue(":smile");
  // Release the pending catalog with a namesake after Unicode has settled.
  h.setEmoji([{ shortcode: "smile", url: "https://emoji.test/smile.png" }]);
  await screen.findByRole("option", { name: ":smile: Unicode emoji" });
  expect(colon(h.input())).toBe(true);
  // A later complete, unambiguous catalog permits the same query without typing.
  h.setEmoji([]);
  await screen.findByRole("option", { name: ":smile:" });
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue("😄 ");
});

it("keeps Unicode suggestions and retry without replacement after a community failure", async () => {
  const h = mountEmojiTypeahead();
  h.setEmoji([], "error");
  h.fill(":smile");
  await screen.findByText(
    "Community emoji unavailable; Unicode results shown.",
  );
  expect(screen.getByRole("option", { name: ":smile:" })).toBeInTheDocument();
  expect(colon(h.input())).toBe(true);
  await h.user.click(screen.getByRole("option", { name: "Retry suggestions" }));
  expect(h.session.emoji.refresh).toHaveBeenCalledOnce();
  h.setEmoji([]);
  await screen.findByRole("option", { name: ":smile:" });
  expect(colon(h.input())).toBe(false);
});

it("keeps custom suggestions and retry without replacement after a Unicode failure", async () => {
  const search = vi
    .spyOn(emojiSearch, "searchEmoji")
    .mockRejectedValue(new Error("chunk unavailable"));
  onTestFinished(() => search.mockRestore());
  const h = mountEmojiTypeahead();
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
  h.fill(":party");
  await screen.findByText("Unicode emoji unavailable. Custom matches shown.");
  expect(screen.getByRole("option", { name: ":party:" })).toBeInTheDocument();
  expect(colon(h.input())).toBe(true);
  search.mockRestore();
  await h.user.click(screen.getByRole("option", { name: "Retry suggestions" }));
  await waitFor(() =>
    expect(
      screen.queryByText("Unicode emoji unavailable. Custom matches shown."),
    ).toBeNull(),
  );
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue(":party: ");
});

it.each([
  ["```\n:-1\n```", 7],
  ["~~~\n:-1", 7],
  ["`run :-1`", 8],
  ["    :-1", 7],
])(
  "keeps a shortcode literal inside raw Markdown code: %s",
  async (text, caret) => {
    const h = mountEmojiTypeahead();
    h.fill(text);
    act(() => h.input().setSelectionRange(caret, caret));
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("option", { name: ":-1:" });
    expect(colon(h.input())).toBe(true);
    expect(h.input()).toHaveValue(text);
  },
);

it("accepts an emoji with Tab in a list item without nesting it, then Tab nests", async () => {
  const h = mountEmojiTypeahead();
  await h.user.type(h.input(), "- one{Enter}:smil");
  await screen.findByRole("option", { name: ":smile:" });
  await h.user.keyboard("{Tab}");
  expect(h.input()).toHaveValue("one\n😄 ");
  expect(h.input().querySelector("ul ul")).toBeNull();
  expect(h.input()).toHaveFocus();
  await h.user.keyboard("{Tab}");
  expect(h.input().querySelector("ul ul > li")).toHaveTextContent("😄");
  await h.user.keyboard("{Shift>}{Tab}{/Shift}");
  expect(h.input().querySelector("ul ul")).toBeNull();
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
  expect(h.input()).toHaveFocus();
});

it("keeps a failed custom emoji preview to a glyph beside its shortcode label", async () => {
  const h = mountEmojiTypeahead();
  // Failed sources are remembered per URL; keep this one out of other tests.
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/broken.png" }]);
  h.fill(":party");
  const option = await screen.findByRole("option", { name: ":party:" });
  const image = option.querySelector("img");
  if (!image) throw new Error("Emoji preview missing");
  fireEvent.error(image);
  expect(option.querySelector("img")).toBeNull();
  expect(option.querySelector("svg")).toBeInTheDocument();
  expect(option).toHaveTextContent(/^:party:$/);
});

it("types on after a custom shortcode as a separate word", async () => {
  const h = mountEmojiTypeahead();
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
  h.fill("go :party");
  await screen.findByRole("option", { name: ":party:" });
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue("go :party: ");
  await h.user.keyboard("hi");
  expect(h.input()).toHaveValue("go :party: hi");
});

it.each([
  [
    "Tab",
    (h: ReturnType<typeof mountEmojiTypeahead>) =>
      fireEvent.keyDown(h.input(), { key: "Tab" }),
  ],
  [
    "Enter",
    (h: ReturnType<typeof mountEmojiTypeahead>) =>
      fireEvent.keyDown(h.input(), { key: "Enter" }),
  ],
  [
    "click",
    (h: ReturnType<typeof mountEmojiTypeahead>) =>
      h.user.click(screen.getByRole("option", { name: ":smile:" })),
  ],
])("adds a space after an emoji chosen by %s", async (_, choose) => {
  const h = mountEmojiTypeahead();
  h.fill("say :smil");
  await screen.findByRole("option", { name: ":smile:" });
  await act(async () => {
    await choose(h);
  });
  expect(h.input()).toHaveValue("say 😄 ");
  await h.user.keyboard("hi");
  expect(h.input()).toHaveValue("say 😄 hi");
});

it.each([
  // Text after the caret keeps its place; the caret follows the new space.
  ["a :-1b", 5, "a 👎 b", 5],
  // An existing space or tab is reused; the caret moves past it.
  ["a :-1 b", 5, "a 👎 b", 5],
  ["a :-1\tb", 5, "a 👎\tb", 5],
  // A line break is not a word separator on the same line.
  ["a :-1\nb", 5, "a 👎 \nb", 5],
])(
  "spaces an emoji completed within text: %j",
  async (text, caret, expected, after) => {
    const h = mountEmojiTypeahead();
    h.fill(text);
    act(() => h.input().setSelectionRange(caret, caret));
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("option", { name: ":-1:" });
    expect(colon(h.input())).toBe(false);
    expect(h.input()).toHaveValue(expected);
    expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([
      after,
      after,
    ]);
    await h.user.keyboard("hi");
    expect(h.input()).toHaveValue(
      `${expected.slice(0, after)}hi${expected.slice(after)}`,
    );
  },
);

it("keeps the caret after a typed colon whose conversion exceeds the limit", async () => {
  const h = mountEmojiTypeahead();
  // The flag is two units longer than its shortcode: the colon fits, the
  // conversion does not.
  const typed = `${"x".repeat(15999 - 14)} :flag-wales `;
  h.fill(typed);
  const caret = typed.length - 1;
  act(() => h.input().setSelectionRange(caret, caret));
  fireEvent(document, new Event("selectionchange"));
  await screen.findByRole("option", { name: ":flag-wales:" });
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue(`${typed.slice(0, caret)}: `);
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([
    caret + 1,
    caret + 1,
  ]);
});

it("undoes an emoji completed before an existing space in one step", async () => {
  const h = mountEmojiTypeahead();
  h.fill("a :-1 b");
  act(() => h.input().setSelectionRange(5, 5));
  fireEvent(document, new Event("selectionchange"));
  await screen.findByRole("option", { name: ":-1:" });
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue("a 👎 b");
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("a :-1: b");
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([6, 6]);
  act(() => h.input().undo(true));
  expect(h.input()).toHaveValue("a 👎 b");
});

it.each([
  ["ab", 1, 1, "😀", "a😀 b", 4],
  ["a b", 1, 1, "😀", "a😀 b", 4],
  ["a\tb", 1, 1, "😀", "a😀\tb", 4],
  // A replaced selection reuses the space after it.
  ["ax b", 1, 2, "😀", "a😀 b", 4],
  ["5x", 1, 1, ":25:", "5 :25: x", 7],
  ["5x", 1, 1, ":25::30:", "5 :25::30: x", 11],
  ["5 x", 1, 1, ":25:", "5 :25: x", 7],
  ["5xx z", 1, 3, ":25:", "5 :25: z", 7],
  ["5x", 0, 1, ":25:", ":25: x", 5],
  ["ab", 1, 1, ":25:", "a:25: b", 6],
  // Other tool text is inserted exactly as given.
  ["ab", 1, 1, "x", "axb", 2],
])(
  "spaces emoji a composer tool inserts: %j",
  async (text, start, end, inserted, expected, after) => {
    const h = mount();
    h.setEmoji(
      ["party", "25", "30"].map((shortcode) => ({
        shortcode,
        url: `https://example.org/emoji/${shortcode}.png`,
      })),
    );
    h.fill(text);
    act(() => h.input().setSelectionRange(start, end));
    act(() => {
      expect(h.commands().insertText(inserted)).toBe(true);
    });
    expect(h.input()).toHaveValue(expected);
    if (inserted.startsWith(":25:"))
      expect(
        within(h.input()).getByRole("img", { name: ":25:" }),
      ).toBeVisible();
    expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([
      after,
      after,
    ]);
    await h.user.keyboard("hi");
    expect(h.input()).toHaveValue(
      `${expected.slice(0, after)}hi${expected.slice(after)}`,
    );
  },
);

it("restores the typed colon and collapsed caret with one undo, and isolates subsequent typing", async () => {
  const h = mountEmojiTypeahead();
  h.fill("hello :-1");
  await screen.findByRole("option", { name: ":-1:" });
  expect(colon(h.input())).toBe(false);
  expect(h.input()).toHaveValue("hello 👎 ");
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("hello :-1:");
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([10, 10]);
  act(() => h.input().undo(true));
  expect(h.input()).toHaveValue("hello 👎 ");
  await h.user.type(h.input(), "!", { skipClick: true });
  expect(h.input()).toHaveValue("hello 👎 !");
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("hello 👎 ");
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("hello :-1:");
});

it("rejects overlong and over-limit tool edits without changing accepted intent", () => {
  const h = mount();
  h.fill("x".repeat(15999));
  act(() => {
    expect(h.commands().insertMention(first)).toBe(false);
  });
  expect(h.input()).toHaveValue("x".repeat(15999));
  expect(screen.getByRole("alert")).toHaveTextContent("too long");
  h.fill("");
  act(() => {
    for (let i = 0; i < 32; i++)
      expect(h.commands().insertMention(first)).toBe(true);
  });
  const before = h.input().value;
  act(() => {
    expect(h.commands().insertMention(first)).toBe(false);
  });
  expect(h.input()).toHaveValue(before);
  expect(screen.getByRole("alert")).toHaveTextContent("at most 32 recipients");
});
