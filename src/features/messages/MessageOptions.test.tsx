import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import type { OptionPick } from "../relay/message-choices";
import {
  MessageOptions,
  type OptionAudience,
  pickHint,
} from "./MessageOptions";
import { clearDraftEdits } from "./draft-edits";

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
afterEach(() => {
  cleanup();
  // Draft edits outlive a row's mount, so they outlive a test too.
  for (const who of [viewer, other]) clearDraftEdits(`${who}:${offerId}`);
});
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
  expect(enabled("Ship it")).toBe(false);
  // No "You chose" line: the filled pill is the whole record.
  expect(screen.queryByText(/You chose/)).toBeNull();
});

it("addresses everyone in a DM or Solo chat without a mention", () => {
  show(row({ mentions: [] }), [], { unmentioned: true });
  expect(enabled("Ship it")).toBe(true);
});

it("shows options read-only to people the message isn't for, and who it waits for", () => {
  const names = new Map([
    [other, "Sam Rivera"],
    [agent, "Scout"],
  ]);
  const choose = vi.fn();
  const view = (offer: ChannelMessage, who = audience) => (
    <MessageOptions
      row={offer}
      audience={who}
      choose={choose}
      nameOf={(pubkey) => names.get(pubkey)}
    />
  );
  // The agent that asked is not waited for, though it mentions itself.
  const offer = row({ mentions: [other, agent] });
  const { rerender } = render(view(offer));
  fireEvent.click(button("Ship it"));
  expect(enabled("Ship it")).toBe(false);
  expect(choose).not.toHaveBeenCalled();
  expect(screen.getByText("Waiting for Sam Rivera to choose")).toBeTruthy();
  // Once they choose, nothing is waited for.
  rerender(view({ ...offer, choices: [pick(other, "hold")] }));
  expect(screen.queryByText(/Waiting/)).toBeNull();
  // The person asked is never told they wait for someone else.
  rerender(
    view(row({ mentions: [viewer, other] }), { ...audience, canWrite: false }),
  );
  expect(enabled("Ship it")).toBe(false);
  expect(screen.queryByText(/Waiting/)).toBeNull();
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

it("keeps edits when the timeline unmounts the row mid-edit, and marks them", () => {
  const first = show(drafted);
  expect(screen.queryByText("Edited")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "Hi Sam,\n\nFriday is great." },
  });
  expect(screen.getByText("Edited")).toBeTruthy();
  // Scrolled out of the virtualized list, then back.
  first.unmount();
  const { choose } = show(drafted);
  expect(
    (screen.getByRole("textbox", { name: "Body" }) as HTMLTextAreaElement)
      .value,
  ).toBe("Hi Sam,\n\nFriday is great.");
  expect(screen.getByText("Edited")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(choose).toHaveBeenCalledWith(drafted, "send", {
    body: "Hi Sam,\n\nFriday is great.",
  });
});

it("a field over the limit can't be sent: the pills turn off and say why", () => {
  const { choose } = show(drafted);
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "x".repeat(8003) },
  });
  expect(screen.getByRole("alert").textContent).toMatch(
    /3 characters over the 8,000 limit/,
  );
  expect(enabled("Send")).toBe(false);
  expect(enabled("Discard")).toBe(false);
  fireEvent.click(button("Send"));
  expect(choose).not.toHaveBeenCalled();
  // Back under the limit, it sends again.
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "x".repeat(8000) },
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(enabled("Send")).toBe(true);
});

it("a failed send returns the draft to editable, edits kept", async () => {
  let reject: (error: Error) => void = () => {};
  const choose = vi.fn(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  render(<MessageOptions row={drafted} audience={audience} choose={choose} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Subject" }), {
    target: { value: "Re: Friday" },
  });
  fireEvent.click(button("Send"));
  // While sending: busy and read-only, showing the edit.
  expect(button("Send").getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Re: Friday")).toBeTruthy();
  reject(new Error("offline"));
  expect(await screen.findByText(/Couldn’t send your choice/)).toBeTruthy();
  expect(
    (screen.getByRole("textbox", { name: "Subject" }) as HTMLInputElement)
      .value,
  ).toBe("Re: Friday");
  expect(enabled("Send")).toBe(true);
});

it("stops showing a pick as sending once it is sent", async () => {
  const choose = vi.fn(() => Promise.resolve());
  render(<MessageOptions row={row({})} audience={audience} choose={choose} />);
  fireEvent.click(button("Hold"));
  expect(button("Hold").getAttribute("aria-busy")).toBe("true");
  await waitFor(() =>
    expect(button("Hold").getAttribute("aria-busy")).not.toBe("true"),
  );
  expect(button("Hold").getAttribute("aria-pressed")).toBe("true");
});

it("calls a draft sent only when the main option sent it", () => {
  show(drafted, [pick(viewer, "send")]);
  expect(screen.getByText("Sent text")).toBeTruthy();
  cleanup();
  show(drafted, [pick(viewer, "discard")]);
  expect(screen.queryByText("Sent text")).toBeNull();
  expect(screen.getByText("Draft")).toBeTruthy();
});

it("says who edited a draft they chose, read-only", () => {
  const edited = { ...pick(other, "send"), draft: { body: "Changed" } };
  render(
    <MessageOptions
      row={{ ...drafted, mentions: [other], choices: [edited] }}
      audience={audience}
      choose={vi.fn()}
      nameOf={(pubkey) => (pubkey === other ? "Sam Lee" : undefined)}
    />,
  );
  expect(screen.getByText("Edited by Sam Lee")).toBeTruthy();
  cleanup();
  // The text as offered: no mark.
  const asOffered = {
    ...pick(other, "send"),
    draft: { body: "Hi Sam,\n\nFriday works." },
  };
  render(
    <MessageOptions
      row={{ ...drafted, mentions: [other], choices: [asOffered] }}
      audience={audience}
      choose={vi.fn()}
    />,
  );
  expect(screen.queryByText(/Edited/)).toBeNull();
  cleanup();
  show(drafted, [{ ...pick(viewer, "send"), draft: { body: "Mine" } }]);
  expect(screen.getByText("Edited by you")).toBeTruthy();
});

it("a draft field named like an Object.prototype key shows its own text", () => {
  const odd = {
    ...drafted,
    draft: [{ name: "constructor", text: "Built by hand" }],
  };
  const { choose } = show(odd);
  expect(
    (screen.getByRole("textbox", { name: "Constructor" }) as HTMLInputElement)
      .value,
  ).toBe("Built by hand");
  fireEvent.click(button("Send"));
  expect(choose).toHaveBeenCalledWith(odd, "send", expect.anything());
});
