import { assert, expect, it, vi } from "vitest";
import { foldMessages } from "./fold";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";
import type { ProfileQueries } from "./profile-directory";
import { messageOptions, optionTags, reactionChoice } from "./message-choices";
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
