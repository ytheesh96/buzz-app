import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import { deepLinkStep } from "../navigation/deep-links";
import { profileTarget } from "../profiles/target";
import { messageCopyText, messageCopyLink } from "./message-copy";
const person = "a".repeat(64);
const row: ChannelMessage = {
  id: "b".repeat(64),
  channelId: "general",
  authorId: person,
  content: "Hello @Morgan",
  mentions: [person],
  attachments: [],
  participants: [],
  reactions: [],
  replyCount: 0,
  createdAt: 1,
};
const profiles = new Map([[person, { name: "Morgan" }]]);
vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("mdast-util-from-markdown")>();
  return { ...actual, fromMarkdown: vi.fn(actual.fromMarkdown) };
});
/** How many times the text was parsed since the last clear. */
const parses = (text: string) =>
  vi.mocked(fromMarkdown).mock.calls.filter(([value]) => value === text).length;
/** A GFM table of `columns × (rows + 1)` cells once rows are padded. */
const table = (columns: number, rows: number) =>
  `|${"h|".repeat(columns)}\n|${"-|".repeat(columns)}\n${"|x|\n".repeat(rows)}`;
it("copies prose mentions as exact profile links and retains Markdown and attachments", () => {
  expect(
    messageCopyText(
      {
        ...row,
        content: "**Hello @Morgan**",
        attachments: [{ kind: "image", url: "https://example.com/a.png" }],
      },
      profiles,
      [],
    ),
  ).toBe(
    `**Hello [@Morgan](${profileTarget(person)})**\n\nhttps://example.com/a.png`,
  );
});
it.each([
  // 73 × 137 = 10,001 cells, one over the budget.
  ["tables over the cell budget", table(73, 136), false],
  ["tables at the cell budget", table(100, 99), true],
  // CommonMark reads the label as text, so only GFM nests the quotes.
  ["GFM nested too deep", `[^1]\n\n[^1]: ${"> ".repeat(98)}x`, false],
  ["GFM nested to the limit", `[^1]\n\n[^1]: ${"> ".repeat(97)}x`, true],
  // A literal autolink takes the emphasis opener: GFM stays within the
  // limit, but GFM without literal autolinks goes past it.
  [
    "an autolink that keeps GFM within the limit",
    `[^1]\n\n[^1]: ${"> ".repeat(96)}www.example.com/*a **b***`,
    true,
  ],
  // Literal autolinks do not change tables, so tables over the budget show
  // as text at any depth.
  [
    "an autolink past the limit with tables over the budget",
    `[^1]\n\n[^1]: ${"> ".repeat(96)}www.example.com/*a **b***\n\n${table(73, 136)}`,
    false,
  ],
  [
    "an autolink past the limit with tables at the budget",
    `[^1]\n\n[^1]: ${"> ".repeat(96)}www.example.com/*a **b***\n\n${table(100, 99)}`,
    true,
  ],
  // Chat's parse has the same cost check.
  [
    "strikethrough too costly to parse",
    `www.example.com ${"~a ".repeat(1000)}b${" a~".repeat(1000)}`,
    false,
  ],
])(
  "copies names as links only where chat shows chips: %s",
  (_, rest, links) => {
    const content = `Hello @Morgan\n\n${rest}`;
    expect(messageCopyText({ ...row, content }, profiles, [])).toBe(
      links
        ? content.replace("@Morgan", `[@Morgan](${profileTarget(person)})`)
        : content,
    );
  },
);
it.each([
  "`@Morgan`",
  "```\n@Morgan\n```",
  "[x][@Morgan]\n\n[@Morgan]: https://example.com",
  "<!-- @Morgan -->",
  "[hello @Morgan](https://example.com)",
  "    @Morgan",
  "\\@Morgan",
])("does not manufacture mentions in literal Markdown: %s", (content) => {
  expect(messageCopyText({ ...row, content }, profiles, [])).toBe(content);
});
it("does not guess edited, stripped, unsigned, or ambiguous mentions", () => {
  for (const change of [
    { edited: true as const },
    { attachmentSeams: [9] },
    { mentions: [] },
  ])
    expect(messageCopyText({ ...row, ...change }, profiles, [])).toBe(
      row.content,
    );
  const other = "c".repeat(64);
  expect(
    messageCopyText(
      { ...row, mentions: [person, other] },
      new Map([...profiles, [other, { name: "Morgan" }]]),
      [],
    ),
  ).toBe(row.content);
});
it("parses nothing to copy a body that binds no names", () => {
  // Over the cell budget: a body that binds names needs the GFM parse.
  const content = `Hello @Morgan\n\n${table(73, 136)}`;
  for (const change of [{ edited: true as const }, { mentions: [] }]) {
    vi.mocked(fromMarkdown).mockClear();
    expect(messageCopyText({ ...row, ...change, content }, profiles, [])).toBe(
      content,
    );
    expect(fromMarkdown).not.toHaveBeenCalled();
  }
  // A signed reference alone binds the name.
  expect(
    messageCopyText(
      { ...row, mentions: [], mentionReferences: [person] },
      profiles,
      [],
    ),
  ).toBe(`Hello [@Morgan](${profileTarget(person)})`);
});
it("copies an original-Buzz message link that opens with the recipient's community and thread hint", () => {
  const link = messageCopyLink(
    { ...row, threadRootId: "d".repeat(64) },
    `https://relay.test:${person}`,
  );
  if (!link) throw new Error("Expected a message link");
  expect(link).toBe(
    `buzz://message?channel=general&id=${row.id}&thread=${"d".repeat(64)}`,
  );
  expect(
    deepLinkStep(link, { viewer: person, selected: "https://recipient.test" }),
  ).toEqual({
    open: {
      version: 1,
      kind: "conversation",
      scope: { communityOrigin: "https://recipient.test", viewer: person },
      channelId: "general",
      messageId: row.id,
      threadRootId: "d".repeat(64),
      messageLink: true,
    },
  });
  expect(link).not.toContain(person);
  expect(link).not.toContain("relay.test");
});
it("does not create links for pending, failed, unavailable or malformed targets", () => {
  for (const delivery of ["unknown", "failed", "sending"] as const)
    expect(
      messageCopyLink({ ...row, delivery }, `https://relay.test:${person}`),
    ).toBeUndefined();
  expect(messageCopyLink(row, undefined)).toBeUndefined();
  expect(messageCopyLink(row, "invalid")).toBeUndefined();
});

it("parses a body past the scan cache's entry limit once", () => {
  // The scan cache keeps no scan this large, so each scan parses again.
  const content = `Hello @Morgan\n\n${"a *b* c\n".repeat(9_000)}`;
  vi.mocked(fromMarkdown).mockClear();
  expect(messageCopyText({ ...row, content }, profiles, [])).toContain(
    `[@Morgan](${profileTarget(person)})`,
  );
  expect(parses(content)).toBe(1);
});
