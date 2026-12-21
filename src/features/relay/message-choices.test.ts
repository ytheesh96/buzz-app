import { assert, expect, it, vi } from "vitest";
import { foldMessages } from "./fold";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";
import type { ProfileQueries } from "./profile-directory";
import {
  MAX_DRAFT_TEXT,
  draftFallback,
  messageOptions,
  optionTags,
  reactionChoice,
} from "./message-choices";
import { keypair, message, signed } from "./testing";

const relay = keypair(),
  agent = keypair(),
  person = keypair();
const channel = "chan-1";
const offer = [
  ["option", "ship", "Ship it"],
  ["option", "hold", "Hold"],
  ["option-style", "ship", "primary"],
];

it("reads options in order: the first of each id, valid ones, at most four", () => {
  expect(
    messageOptions([
      ["option", "a", "  One\n line "],
      ["option", "bad id", "Skipped"],
      ["option", "b", ""],
      ["option", "a", "Repeated"],
      ["option", "c", "x".repeat(41)],
      ["option", "d", "Two"],
      ["option-style", "d", "danger"],
      ["option-style", "a", "loud"],
      ["option", "e", "Three"],
      ["option", "f", "Four"],
      ["option", "g", "Five"],
    ]),
  ).toEqual([
    { id: "a", label: "One line" },
    { id: "d", label: "Two", style: "danger" },
    { id: "e", label: "Three" },
    { id: "f", label: "Four" },
  ]);
});

it("reads a pick's option from its choice tag", () => {
  expect(
    reactionChoice([
      ["e", "a".repeat(64)],
      ["choice", "ship"],
    ]),
  ).toBe("ship");
  expect(reactionChoice([["choice", "no way"]])).toBeUndefined();
  expect(reactionChoice([["e", "a".repeat(64)]])).toBeUndefined();
});

it("refuses an option set a client would not show", () => {
  expect(
    optionTags([{ id: "ship", label: "Ship it", style: "primary" }]),
  ).toEqual([
    ["option", "ship", "Ship it"],
    ["option-style", "ship", "primary"],
  ]);
  expect(() =>
    optionTags(["a", "b", "c", "d", "e"].map((id) => ({ id, label: id }))),
  ).toThrow("at most 4");
  expect(() => optionTags([{ id: "a b", label: "x" }])).toThrow("Option id");
  expect(() =>
    optionTags([
      { id: "a", label: "x" },
      { id: "a", label: "y" },
    ]),
  ).toThrow("repeated");
  expect(() => optionTags([{ id: "a", label: " " }])).toThrow("label");
  expect(() => optionTags([{ id: "a", label: "x", style: "big" }])).toThrow(
    "style",
  );
});

const choiceReaction = (
  key: ReturnType<typeof keypair>,
  target: string,
  label: string,
  optionId: string,
  created_at: number,
) =>
  signed(key, {
    kind: 7,
    content: label,
    created_at,
    tags: [
      ["e", target],
      ["p", agent.pubkey],
      ["h", channel],
      ["choice", optionId],
    ],
  });

it("folds choice reactions into the offer's picks, not its reaction chips", () => {
  const asked = message(agent, channel, "Ready to ship?", 1, offer);
  const rows = foldMessages(channel, relay.pubkey, [
    asked,
    choiceReaction(person, asked.id, "Hold", "hold", 3),
    choiceReaction(agent, asked.id, "Ship it", "ship", 2),
    // An ordinary reaction, and a pick of an option not offered, stay chips.
    signed(person, {
      kind: 7,
      content: "👍",
      created_at: 4,
      tags: [
        ["h", channel],
        ["e", asked.id],
        ["p", agent.pubkey],
      ],
    }),
    choiceReaction(person, asked.id, "Later", "later", 5),
  ]);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  // The text is untouched, so a client that ignores the tags reads it.
  expect(row?.content).toBe("Ready to ship?");
  expect(row?.choices).toEqual([
    { authorId: agent.pubkey, optionId: "ship", createdAt: 2_000 },
    { authorId: person.pubkey, optionId: "hold", createdAt: 3_000 },
  ]);
  expect(row?.reactions.map(({ content }) => content)).toEqual(["👍", "Later"]);
});

it("shows choice reactions as chips on a message without options", () => {
  const plain = message(agent, channel, "Hi", 1);
  const [row] = foldMessages(channel, relay.pubkey, [
    plain,
    choiceReaction(person, plain.id, "Hold", "hold", 2),
  ]);
  expect(row?.choices).toBeUndefined();
  expect(row?.reactions.map(({ content }) => content)).toEqual(["Hold"]);
});

it("drops a deleted pick", () => {
  const asked = message(agent, channel, "Ready to ship?", 1, offer);
  const picked = choiceReaction(person, asked.id, "Hold", "hold", 2);
  const [row] = foldMessages(channel, relay.pubkey, [
    asked,
    picked,
    signed(person, {
      kind: 5,
      content: "",
      created_at: 3,
      tags: [
        ["e", picked.id],
        ["h", channel],
      ],
    }),
  ]);
  expect(row?.choices).toBeUndefined();
  expect(row?.reactions).toEqual([]);
});

function sender() {
  const send = vi.fn(
    (_template: { content: string; tags: string[][] }) => "id",
  );
  const outbox = { supports: () => true, send } as unknown as Outbox;
  const profiles = {
    snapshot: () => new Map([[agent.pubkey, { name: "Agent", isAgent: true }]]),
  } as unknown as ProfileQueries;
  const messages = createMessages(
    outbox,
    person.pubkey,
    () => undefined,
    () => [],
    () => {},
    () => true,
    undefined,
    undefined,
    undefined,
    profiles,
    () => [agent.pubkey],
  );
  return { messages, sent: () => send.mock.calls.at(-1)?.[0] };
}

it("a tap reacts to the message with the label and the option's choice tag", () => {
  const asked = message(agent, channel, "Ready to ship?", 1, offer);
  const [row] = foldMessages(channel, relay.pubkey, [asked]);
  assert(row);
  const { messages, sent } = sender();
  messages.choose(row, "hold");
  // A reaction, not a reply: the signers accept exactly one bare e tag.
  expect(sent()).toEqual({
    kind: 7,
    content: "Hold",
    tags: [
      ["e", asked.id],
      ["p", agent.pubkey],
      ["h", channel],
      ["choice", "hold"],
    ],
  });
  expect(() => messages.choose(row, "gone")).toThrow("no longer offered");
});

it("a tap on a thread message reacts to it, posting nothing in the thread", () => {
  const root = message(person, channel, "Plan?", 1);
  const asked = message(agent, channel, "Ready to ship?", 2, [
    ["e", root.id, "", "reply"],
    ...offer,
  ]);
  const [, row] = foldMessages(channel, relay.pubkey, [root, asked], {
    includeReplies: true,
  });
  assert(row);
  const { messages, sent } = sender();
  messages.choose(row, "ship");
  expect(sent()?.tags.filter(([name]) => name === "e")).toEqual([
    ["e", asked.id],
  ]);
});

const draftOffer = [
  ...offer,
  ["draft", "subject", "Re: Friday lunch"],
  ["draft", "body", "Hi Sam,\n\nFriday works.\n\nThanks"],
];
const draftFields = [
  { name: "subject", text: "Re: Friday lunch" },
  { name: "body", text: "Hi Sam,\n\nFriday works.\n\nThanks" },
];

it("writes a draft's fallback quote as the buzz-host CLI does", () => {
  // The CLI appends exactly this text; a change here must change it too.
  expect(draftFallback(draftFields)).toBe(
    "\n\n> **subject:** Re: Friday lunch\n>\n> Hi Sam,\n>\n> Friday works.\n>\n> Thanks",
  );
});

it("folds a draft out of the text, and each pick's edited draft", () => {
  const asked = message(
    agent,
    channel,
    `Here is a reply.${draftFallback(draftFields)}`,
    1,
    draftOffer,
  );
  const [row] = foldMessages(channel, relay.pubkey, [
    asked,
    signed(person, {
      kind: 7,
      content: "Ship it",
      created_at: 2,
      tags: [
        ["e", asked.id],
        ["p", agent.pubkey],
        ["h", channel],
        ["choice", "ship"],
        ["draft", "body", "Hi Sam,\n\nFriday is great.  \n"],
        // A field the message doesn't offer is not read.
        ["draft", "cc", "someone"],
      ],
    }),
    // A pick from a client without drafts carries none.
    choiceReaction(agent, asked.id, "Hold", "hold", 3),
  ]);
  // The card shows the draft, so the quote older clients read is not shown.
  expect(row?.content).toBe("Here is a reply.");
  expect(row?.draft).toEqual(draftFields);
  expect(row?.choices).toEqual([
    {
      authorId: person.pubkey,
      optionId: "ship",
      createdAt: 2_000,
      draft: { body: "Hi Sam,\n\nFriday is great." },
    },
    { authorId: agent.pubkey, optionId: "hold", createdAt: 3_000 },
  ]);
});

it("keeps a draft's text when the message has no options, or no fallback", () => {
  const [plain] = foldMessages(channel, relay.pubkey, [
    message(agent, channel, `Note${draftFallback(draftFields)}`, 1, [
      ["draft", "body", draftFields[1]?.text ?? ""],
    ]),
  ]);
  expect(plain?.draft).toBeUndefined();
  expect(plain?.content).toBe(`Note${draftFallback(draftFields)}`);
  const [edited] = foldMessages(channel, relay.pubkey, [
    message(agent, channel, "Rewritten by hand", 1, draftOffer),
  ]);
  expect(edited?.content).toBe("Rewritten by hand");
  expect(edited?.draft).toEqual(draftFields);
});

it("a tap on a draft message sends every field, edited or as offered", () => {
  const asked = message(agent, channel, "Here is a reply.", 1, draftOffer);
  const [row] = foldMessages(channel, relay.pubkey, [asked]);
  assert(row);
  const { messages, sent } = sender();
  messages.choose(row, "ship", { body: "Hi Sam,\n\nSee you Friday.\n" });
  expect(sent()?.tags).toEqual([
    ["e", asked.id],
    ["p", agent.pubkey],
    ["h", channel],
    ["choice", "ship"],
    ["draft", "subject", "Re: Friday lunch"],
    ["draft", "body", "Hi Sam,\n\nSee you Friday."],
  ]);
});

it("a draft field named like an Object.prototype key is read and sent as any other", () => {
  const tags = [
    ...offer,
    ["draft", "constructor", "Built by hand"],
    ["draft", "toString", "Spoken"],
  ];
  const asked = message(agent, channel, "Odd names.", 1, tags);
  const [row] = foldMessages(channel, relay.pubkey, [
    asked,
    signed(person, {
      kind: 7,
      content: "Ship it",
      created_at: 2,
      tags: [
        ["e", asked.id],
        ["p", agent.pubkey],
        ["h", channel],
        ["choice", "ship"],
        ["draft", "constructor", "Rebuilt"],
      ],
    }),
  ]);
  assert(row);
  expect(row.draft?.map(({ name }) => name)).toEqual([
    "constructor",
    "toString",
  ]);
  // Not skipped as if already read: `"constructor" in {}` is true.
  expect(row.choices?.[0]?.draft?.constructor).toBe("Rebuilt");
  const { messages, sent } = sender();
  // An edit for one field; the other goes as offered, not as Object.prototype.toString.
  messages.choose(row, "ship", { constructor: "Mine" } as Record<
    string,
    string
  >);
  expect(sent()?.tags.slice(4)).toEqual([
    ["draft", "constructor", "Mine"],
    ["draft", "toString", "Spoken"],
  ]);
});

it("a tap refuses to send a draft field over the limit", () => {
  const asked = message(agent, channel, "Here is a reply.", 1, draftOffer);
  const [row] = foldMessages(channel, relay.pubkey, [asked]);
  assert(row);
  const { messages, sent } = sender();
  expect(() =>
    messages.choose(row, "ship", { body: "x".repeat(MAX_DRAFT_TEXT + 1) }),
  ).toThrow(/body is over 8000 characters/);
  expect(sent()).toBeUndefined();
  // The limit counts code points, not UTF-16 units.
  messages.choose(row, "ship", { body: "😀".repeat(MAX_DRAFT_TEXT) });
  expect(sent()?.tags.at(-1)?.[2]).toHaveLength(MAX_DRAFT_TEXT * 2);
});
