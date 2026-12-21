import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import type { OptionPick } from "../relay/message-choices";
import {
  MessageOptions,
  type OptionAudience,
  pickHint,
} from "./MessageOptions";

const agent = "a".repeat(64);
const viewer = "b".repeat(64);
const other = "c".repeat(64);
const offerId = "d".repeat(64);

const row = (fields: Partial<ChannelMessage>): ChannelMessage => ({
  id: offerId,
  channelId: "chan",
  authorId: agent,
  createdAt: 1,
  content: "Ready to ship?",
  mentions: [viewer],
  attachments: [],
  reactions: [],
  replyCount: 0,
  participants: [],
  options: [
    { id: "ship", label: "Ship it", style: "primary" },
    { id: "hold", label: "Hold" },
  ],
  ...fields,
});
const pick = (authorId: string, optionId: string): OptionPick => ({
  authorId,
  optionId,
  createdAt: 2_000,
});

const audience: OptionAudience = {
  agentAuthor: true,
  viewer,
  unmentioned: false,
  canWrite: true,
};

function show(
  offer: ChannelMessage,
  choices: readonly OptionPick[] = [],
  overrides: Partial<OptionAudience> = {},
) {
  const choose = vi.fn();
  const view = render(
    <MessageOptions
      row={choices.length ? { ...offer, choices } : offer}
      audience={{ ...audience, ...overrides }}
      choose={choose}
    />,
  );
  return { choose, ...view };
}
afterEach(cleanup);
const button = (name: string) => screen.getByRole("button", { name });
const enabled = (name: string) => {
  const element = button(name);
  return (
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true"
  );
};

it("lets the person an agent's message mentions tap an option", () => {
  const { choose } = show(row({}));
  expect(enabled("Ship it")).toBe(true);
  fireEvent.click(button("Hold"));
  expect(choose).toHaveBeenCalledWith(
    expect.objectContaining({ id: offerId }),
    "hold",
  );
  // The tap shows as picked before its reaction arrives.
  expect(button("Hold").getAttribute("aria-pressed")).toBe("true");
  expect(button("Hold").hasAttribute("data-option-chosen")).toBe(true);
  expect(button("Ship it").hasAttribute("data-option-dimmed")).toBe(true);
  expect(enabled("Ship it")).toBe(false);
  // No "You chose" line: the check on the pill is the whole record.
  expect(screen.queryByText(/You chose/)).toBeNull();
});

it("addresses everyone in a DM or Solo chat without a mention", () => {
  show(row({ mentions: [] }), [], { unmentioned: true });
  expect(enabled("Ship it")).toBe(true);
});

it("shows options read-only to people the message isn't for", () => {
  const { choose } = show(row({ mentions: [other] }));
  fireEvent.click(button("Ship it"));
  expect(enabled("Ship it")).toBe(false);
  expect(choose).not.toHaveBeenCalled();
});

it("shows no options on a person's message", () => {
  show(row({}), [], { agentAuthor: false });
  expect(screen.queryByRole("group", { name: /Options/ })).toBeNull();
});

it("greys out the rest once the viewer picked, from any device", () => {
  const { choose } = show(row({}), [pick(viewer, "ship")]);
  expect(button("Ship it").getAttribute("aria-pressed")).toBe("true");
  expect(button("Hold").getAttribute("aria-pressed")).toBe("false");
  expect(enabled("Hold")).toBe(false);
  fireEvent.click(button("Hold"));
  fireEvent.click(button("Ship it"));
  expect(choose).not.toHaveBeenCalled();
  expect(screen.queryByText(/You chose/)).toBeNull();
});

it("counts only picks by people the message is for", () => {
  // Someone it isn't for can't pick for the viewer.
  show(row({}), [pick(other, "hold")]);
  expect(enabled("Hold")).toBe(true);
  expect(button("Hold").hasAttribute("aria-pressed")).toBe(false);
});

it("shows a read-only viewer what the addressed person picked", () => {
  show(row({ mentions: [other] }), [pick(other, "hold")]);
  expect(button("Hold").getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByText(/Chosen/)).toBeNull();
});

it("says in the chosen pill's hint who chose it", () => {
  expect(pickHint(pick(viewer, "hold"), viewer)).toMatch(/^You chose this · /);
  expect(pickHint(pick(other, "hold"), viewer)).toMatch(/^Chosen · /);
});

const drafted = row({
  options: [
    { id: "send", label: "Send", style: "primary" },
    { id: "discard", label: "Discard" },
  ],
  draft: [
    { name: "subject", text: "Re: Friday lunch" },
    { name: "body", text: "Hi Sam,\n\nFriday works." },
  ],
});

it("the person a draft is for edits it and sends the edited text with the pick", () => {
  const { choose } = show(drafted);
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "Hi Sam,\n\nFriday is great." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(choose).toHaveBeenCalledWith(drafted, "send", {
    body: "Hi Sam,\n\nFriday is great.",
  });
  // The draft then reads as it was sent, no longer editable.
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText(/Friday is great\./)).toBeTruthy();
});

it("after a pick the draft shows the text that pick sent, read-only", () => {
  show(drafted, [
    { ...pick(viewer, "send"), draft: { body: "Edited elsewhere" } },
  ]);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Edited elsewhere")).toBeTruthy();
  // A field the pick didn't carry shows as offered.
  expect(screen.getByText("Re: Friday lunch")).toBeTruthy();
});

it("someone the draft isn't for sees it read-only", () => {
  show(drafted, [], { viewer: other });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText(/Friday works\./)).toBeTruthy();
});
