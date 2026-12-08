import { fromMarkdown } from "mdast-util-from-markdown";
import { assert, describe, expect, it, vi } from "vitest";
import { shareMessageRows } from "../relay/row-identity";
import { foldMessages } from "../relay/fold";
import { profileTarget } from "../profiles/target";
import { messageEditText, validateMessageEdit } from "./message-edit";
import type { EventData } from "../relay/events";

const author = "a".repeat(64),
  person = "b".repeat(64);
const original: EventData = {
  id: "c".repeat(64),
  pubkey: author,
  kind: 9,
  created_at: 1,
  content: "Hello @Sam\n\n![photo](https://example.com/photo.png)",
  tags: [
    ["h", "room"],
    ["p", person],
    ["imeta", "url https://example.com/photo.png", "m image/png"],
  ],
};
function firstRow(events: EventData[]) {
  const row = foldMessages("room", author, events)[0];
  assert.exists(row);
  return row;
}
const profiles = new Map([[person, { id: person, name: "Sam" }]]);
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

describe("message edit round trips", () => {
  it("retains attachment Markdown and binds existing exact mention identities", () => {
    const row = firstRow([original]);
    expect(row.content).not.toContain("![photo]");
    const draft = messageEditText(row, profiles);
    expect(draft).toContain(`[@Sam](${profileTarget(person)})`);
    expect(draft).toContain("![photo](https://example.com/photo.png)");
    const edit = {
      ...original,
      id: "d".repeat(64),
      kind: 40003,
      created_at: 2,
      content: draft.replace("Hello", "Hi"),
      tags: [
        ["h", "room"],
        ["e", original.id],
      ],
    };
    const edited = firstRow([original, edit]);
    expect(edited.attachments).toEqual(row.attachments);
    expect(edited.mentions).toEqual([person]);
    expect(messageEditText(edited, profiles)).toBe(edit.content);
  });
  it("keeps the source of a body past the parse limits", () => {
    // Chat shows such a body as its text, and the scan has no tree to find
    // code, comments or definitions in.
    const content = `${"- ".repeat(51)}x\n\n>     @Sam\n\n<!-- @Sam -->\n\n[ref]: <https://example.com/a @Sam>`;
    const row = firstRow([
      {
        ...original,
        content,
        tags: [
          ["h", "room"],
          ["p", person],
        ],
      },
    ]);
    expect(messageEditText(row, profiles)).toBe(content);
  });
  it.each([
    // 73 × 137 = 10,001 cells, one over the budget.
    ["tables over the cell budget", table(73, 136), false],
    ["tables at the cell budget", table(100, 99), true],
    // CommonMark reads the label as text, so only GFM nests the quotes.
    ["GFM nested too deep", `[^1]\n\n[^1]: ${"> ".repeat(98)}x`, false],
    ["GFM nested to the limit", `[^1]\n\n[^1]: ${"> ".repeat(97)}x`, true],
    // GFM reads `[x]` as a checkbox, not as a reference link.
    [
      "a task item under the limit",
      `[^1]\n\n[^1]: ${"> ".repeat(94)}+ [x] hi\n\n[x]: u`,
      true,
    ],
    [
      "a task item at the limit",
      `[^1]\n\n[^1]: ${"> ".repeat(95)}+ [x] hi\n\n[x]: u`,
      true,
    ],
    [
      "a task item past the limit",
      `[^1]\n\n[^1]: ${"> ".repeat(96)}+ [x] hi\n\n[x]: u`,
      false,
    ],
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
  ])("links names only where chat shows chips: %s", (_, rest, links) => {
    const content = `Hello @Sam\n\n${rest}`;
    const tags = [
      ["h", "room"],
      ["p", person],
    ];
    expect(
      messageEditText(firstRow([{ ...original, content, tags }]), profiles),
    ).toBe(
      links
        ? content.replace("@Sam", `[@Sam](${profileTarget(person)})`)
        : content,
    );
  });
  it("parses a body past the scan cache's entry limit once", () => {
    // The scan cache keeps no scan this large, so each scan parses again.
    const content = `Hello @Sam\n\n${"a *b* c\n".repeat(9_000)}`;
    const tags = [
      ["h", "room"],
      ["p", person],
    ];
    const row = firstRow([{ ...original, content, tags }]);
    vi.mocked(fromMarkdown).mockClear();
    expect(messageEditText(row, profiles)).toContain(
      `[@Sam](${profileTarget(person)})`,
    );
    expect(parses(content)).toBe(1);
  });
  it("parses the source and the shown body once each", () => {
    // Projection takes the attachment out of the shown body.
    const content = `Hello @Sam\n\n${"a *b* d\n".repeat(9_000)}\n![photo](https://example.com/photo.png)`;
    const row = firstRow([{ ...original, content }]);
    assert(row.sourceContent === content && row.content !== content);
    vi.mocked(fromMarkdown).mockClear();
    expect(messageEditText(row, profiles)).toContain(
      `[@Sam](${profileTarget(person)})`,
    );
    expect([parses(content), parses(row.content)]).toEqual([1, 1]);
  });
  it("starts from the latest edit rather than the original body", () => {
    const edit = {
      ...original,
      id: "d".repeat(64),
      kind: 40003,
      created_at: 2,
      content: "New text",
      tags: [
        ["h", "room"],
        ["e", original.id],
      ],
    };
    expect(messageEditText(firstRow([original, edit]), profiles)).toBe(
      "New text",
    );
  });
  it("never binds names in an old edit using original recipients", () => {
    const row = firstRow([original]);
    expect(messageEditText({ ...row, edited: true }, profiles)).toBe(
      original.content,
    );
  });
  it("parses nothing to edit a body that binds no names", () => {
    // Over the cell budget: a body that binds names needs the GFM parse.
    const content = `Hello @Sam\n\n${table(73, 136)}`;
    const unbound = firstRow([{ ...original, content, tags: [["h", "room"]] }]);
    const tags = [
      ["h", "room"],
      ["p", person],
    ];
    const other = content.replace("Hello", "Hi");
    const edited = {
      ...firstRow([{ ...original, content: other, tags }]),
      edited: true as const,
    };
    vi.mocked(fromMarkdown).mockClear();
    expect(messageEditText(unbound, profiles)).toBe(content);
    expect(messageEditText(edited, profiles)).toBe(other);
    expect(fromMarkdown).not.toHaveBeenCalled();
  });
  it("never infers a recipient from unbound prose", () => {
    const row = firstRow([{ ...original, tags: [["h", "room"]] }]);
    expect(messageEditText(row, profiles)).toBe(original.content);
  });
  it.each([
    "[ref]: <https://example.com/a @Sam>",
    '[ref]: https://example.com "Ask @Sam"',
    "<!-- @Sam -->",
    '<span title="@Sam">Hi</span>',
    '[[a]](https://example.com "See @Sam")',
    '[a](https://example.com\n "See @Sam")',
    "[hello\n@Sam](https://example.com)",
    ">     @Sam",
  ])("links a name beside literal Markdown, not inside it: %s", (literal) => {
    const content = `<b>@Sam</b>\n\n${literal}`;
    const tags = [
      ["h", "room"],
      ["p", person],
    ];
    expect(
      messageEditText(firstRow([{ ...original, content, tags }]), profiles),
    ).toBe(`<b>[@Sam](${profileTarget(person)})</b>\n\n${literal}`);
  });
});

it("rejects changed attachment links while allowing text-only edits", () => {
  const row = firstRow([original]);
  assert.exists(row);
  const initial = row.sourceContent ?? row.content;
  expect(
    validateMessageEdit(row, initial, initial.replace("Hello", "Corrected")),
  ).toContain("Corrected");
  expect(() => validateMessageEdit(row, initial, "Removed the image")).toThrow(
    "Keep attachment links unchanged",
  );
  expect(() =>
    validateMessageEdit(
      row,
      initial,
      initial.replace("photo.png", "other.png"),
    ),
  ).toThrow("Keep attachment links unchanged");
});

it("row sharing retains latest editable source even when attachment rendering is unchanged", () => {
  const edit = {
    ...original,
    id: "d".repeat(64),
    kind: 40003,
    created_at: 2,
    tags: [
      ["h", "room"],
      ["e", original.id],
    ],
    content: "Updated ![photo](https://example.com/photo.png)",
  };
  const previous = foldMessages("room", author, [original, edit]);
  const next = foldMessages("room", author, [
    original,
    {
      ...edit,
      id: "e".repeat(64),
      created_at: 3,
      content: "Updated ![photo](<https://example.com/photo.png>)",
    },
  ]);
  const shared = shareMessageRows(previous, next);
  assert.exists(shared[0]);
  expect(messageEditText(shared[0], profiles)).toBe(
    "Updated ![photo](<https://example.com/photo.png>)",
  );
  expect(shareMessageRows(next, next)[0]).toBe(next[0]);
});
