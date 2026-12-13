import { assert, expect, it, vi } from "vitest";
import { foldMessages } from "./fold";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";
import type { ProfileQueries } from "./profile-directory";
import { messageChoice, messageOptions, optionTags } from "./message-choices";
import { keypair, message } from "./testing";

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

it("reads a pick from its choice tag, or else from its reply e-tag", () => {
  const target = "a".repeat(64);
  expect(messageChoice([["choice", "ship", target]])).toEqual({
    messageId: target,
    optionId: "ship",
  });
  expect(
    messageChoice([
      ["e", target, "", "reply"],
      ["choice", "hold"],
    ]),
  ).toEqual({ messageId: target, optionId: "hold" });
  expect(messageChoice([["choice", "hold"]])).toBeUndefined();
  expect(messageChoice([["choice", "no way", target]])).toBeUndefined();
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

it("folds an offer and its pick as ordinary text messages", () => {
  const asked = message(agent, channel, "Ready to ship?", 1, offer);
  const picked = message(person, channel, "Ship it", 2, [
    ["e", asked.id, "", "mention"],
    ["choice", "ship", asked.id],
  ]);
  const [offerRow, pickRow] = foldMessages(channel, relay.pubkey, [
    asked,
    picked,
  ]);
  // The text is untouched, so a client that ignores the tags reads both.
  expect(offerRow?.content).toBe("Ready to ship?");
  expect(offerRow?.options?.map(({ label }) => label)).toEqual([
    "Ship it",
    "Hold",
  ]);
  // A mention-marked e-tag keeps the pick at the top level.
  expect(pickRow?.content).toBe("Ship it");
  expect(pickRow?.threadRootId).toBeUndefined();
  expect(pickRow?.choice).toEqual({ messageId: asked.id, optionId: "ship" });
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

it("a tap posts the label at the top level, naming the message and option", () => {
  const asked = message(agent, channel, "Ready to ship?", 1, offer);
  const [row] = foldMessages(channel, relay.pubkey, [asked]);
  assert(row);
  const { messages, sent } = sender();
  messages.choose(row, "hold");
  expect(sent()?.content).toBe("Hold");
  expect(sent()?.tags).toEqual(
    expect.arrayContaining([
      ["h", channel],
      ["p", agent.pubkey],
      ["e", asked.id, "", "mention"],
      ["choice", "hold", asked.id],
    ]),
  );
  expect(
    sent()?.tags.some(
      ([name, , , marker]) => name === "e" && marker === "reply",
    ),
  ).toBe(false);
  expect(() => messages.choose(row, "gone")).toThrow("no longer offered");
});

it("a tap on a thread message replies in that thread", () => {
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
  expect(sent()?.tags).toEqual(
    expect.arrayContaining([
      ["e", root.id, "", "reply"],
      ["e", asked.id, "", "mention"],
      ["choice", "ship", asked.id],
    ]),
  );
});
