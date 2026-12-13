import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import {
  MessageOptions,
  MessageOptionsScope,
  type OptionAudience,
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
const pick = (authorId: string, optionId: string): ChannelMessage => {
  const { options: _, ...reply } = row({
    id: "e".repeat(64),
    authorId,
    createdAt: 2,
    content: optionId,
    mentions: [agent],
    choice: { messageId: offerId, optionId },
  });
  return reply;
};

const audience: OptionAudience = {
  agentAuthor: true,
  viewer,
  unmentioned: false,
  canWrite: true,
};

function show(
  offer: ChannelMessage,
  rows: readonly ChannelMessage[] = [],
  overrides: Partial<OptionAudience> = {},
) {
  const choose = vi.fn();
  const view = render(
    <MessageOptionsScope rows={[offer, ...rows]}>
      <MessageOptions
        row={offer}
        audience={{ ...audience, ...overrides }}
        choose={choose}
      />
    </MessageOptionsScope>,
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
  // The tap shows as picked before its reply arrives.
  expect(button("Hold").getAttribute("aria-pressed")).toBe("true");
  expect(enabled("Ship it")).toBe(false);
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
});
