import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import { type OptionPick, optionPicks } from "../relay/message-choices";
import { createMessages } from "../relay/messages";
import {
  createOutbox,
  type OutgoingEvent,
  PublishRejected,
} from "../relay/outbox";
import { keypair, signed } from "../relay/testing";
import {
  MessageOptions,
  type OptionAudience,
  pickHint,
} from "./MessageOptions";
import { clearDraftEdits } from "./draft-edits";

const agent = "a".repeat(64);
const viewerKeys = keypair();
const viewer = viewerKeys.pubkey;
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

const disposals: (() => void)[] = [];
/** The real outbox and `choose`, over a relay each test answers for. */
function sender(journal: OutgoingEvent[] = []) {
  const relay: { accept(): void; refuse(): void; lose(): void }[] = [];
  const owner = createOutbox(
    viewer,
    {
      sign: async (template) => signed(viewerKeys, template),
      publish: () =>
        new Promise<void>((accept, refuse) =>
          relay.push({
            accept,
            refuse: () => refuse(new PublishRejected("blocked: not now")),
            // The connection drops before the relay answers.
            lose: () => refuse(new Error("connection lost")),
          }),
        ),
    },
    {
      load: () => journal,
      save: (items) => {
        journal = [...items];
      },
    },
  );
  disposals.push(owner.dispose);
  const { outbox } = owner;
  const messages = createMessages(
    outbox,
    viewer,
    () => undefined,
    () => [],
    () => {},
  );
  return {
    outbox,
    messages,
    choose: vi.fn(messages.choose),
    relay,
    saved: () => journal,
  };
}
type Sender = ReturnType<typeof sender>;

/** The options as a row shows them: the relay's picks and this device's
 * unfailed ones. */
function Live({
  offer,
  who,
  sends,
}: {
  offer: ChannelMessage;
  who: OptionAudience;
  sends: Sender;
}) {
  const local = useSyncExternalStore(
    sends.outbox.subscribe,
    sends.outbox.snapshot,
  );
  const picks = optionPicks(
    offer.options ?? [],
    local.flatMap(({ delivery, event }) =>
      delivery === "failed" ? [] : [event],
    ),
    () => false,
    offer.draft,
  );
  const choices = [...(offer.choices ?? []), ...picks];
  return (
    <MessageOptions
      row={choices.length ? { ...offer, choices } : offer}
      audience={who}
      choose={sends.choose}
      outbox={sends.outbox}
    />
  );
}

function show(
  offer: ChannelMessage,
  choices: readonly OptionPick[] = [],
  overrides: Partial<OptionAudience> = {},
  sends = sender(),
) {
  const view = render(
    <Live
      offer={choices.length ? { ...offer, choices } : offer}
      who={{ ...audience, ...overrides }}
      sends={sends}
    />,
  );
  return { ...sends, ...view };
}
afterEach(() => {
  cleanup();
  for (const dispose of disposals.splice(0)) dispose();
  // Draft edits outlive a row's mount, so they outlive a test too.
  for (const who of [viewer, other]) clearDraftEdits(who, offerId);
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
  expect(screen.getByText('Waiting for "Sam Rivera" to choose')).toBeTruthy();
  // A name can't seem to close its quotes and go on in Buzz's words.
  names.set(other, 'Sam" to choose. "Buzz\u202e');
  rerender(view({ ...offer }));
  expect(
    screen.getByText('Waiting for "Sam to choose. Buzz" to choose'),
  ).toBeTruthy();
  // Once they choose, nothing is waited for.
  rerender(view({ ...offer, choices: [pick(other, "hold")] }));
  expect(screen.queryByText(/Waiting/)).toBeNull();
  // The person asked is never told they wait for someone else.
  rerender(
    view(row({ mentions: [viewer, other] }), { ...audience, canWrite: false }),
  );
  expect(enabled("Ship it")).toBe(false);
  expect(screen.queryByText(/Waiting/)).toBeNull();
  expect(screen.getByText("You can’t choose here")).toBeTruthy();
  // Nor is anyone waited for when the message mentions nobody.
  rerender(view(row({ mentions: [] })));
  expect(screen.getByText("You can’t choose here")).toBeTruthy();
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

it("keeps edits over a restart, until the pick that sends them is in", async () => {
  const saved = async () => {
    vi.resetModules();
    const { draftEdits } = await import("./draft-edits");
    return { ...draftEdits(viewer, offerId) };
  };
  const first = show(drafted);
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "Rewritten" },
  });
  expect(await saved()).toEqual({ body: "Rewritten" });
  first.unmount();
  show(drafted, [{ ...pick(viewer, "send"), draft: { body: "Rewritten" } }]);
  expect(await saved()).toEqual({});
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

const subject = () =>
  screen.getByRole("textbox", { name: "Subject" }) as HTMLInputElement;

it("a pick the relay refuses comes back editable, edits kept, and sends again", async () => {
  const { outbox, messages, relay, choose } = show(drafted);
  fireEvent.change(subject(), { target: { value: "Re: Friday" } });
  fireEvent.click(button("Send"));
  // While sending: busy and read-only, showing the edit.
  expect(button("Send").getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Re: Friday")).toBeTruthy();
  await waitFor(() => expect(relay).toHaveLength(1));
  await act(async () => relay[0]?.refuse());
  expect(await screen.findByText(/Couldn’t send your choice/)).toBeTruthy();
  expect(button("Send").hasAttribute("aria-pressed")).toBe(false);
  expect(subject().value).toBe("Re: Friday");
  // The options say so: the message shows no failed reaction as well.
  expect(messages.unconfirmedReactions(outbox.snapshot(), offerId)).toEqual([]);

  fireEvent.click(button("Send"));
  expect(screen.queryByText(/Couldn’t send your choice/)).toBeNull();
  expect(choose).toHaveBeenLastCalledWith(
    drafted,
    "send",
    expect.objectContaining({ subject: "Re: Friday" }),
  );
  await waitFor(() => expect(relay).toHaveLength(2));
  await act(async () => relay[1]?.accept());
  await waitFor(() =>
    expect(button("Send").getAttribute("aria-busy")).not.toBe("true"),
  );
  expect(button("Send").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Re: Friday")).toBeTruthy();
  // The failed one is gone: nothing can send it a second time.
  await waitFor(() => expect(outbox.snapshot()).toHaveLength(1));
});

it("a pick that failed while its row was scrolled away still says so", async () => {
  const sends = sender();
  const first = show(drafted, [], {}, sends);
  fireEvent.change(subject(), { target: { value: "Re: Friday" } });
  fireEvent.click(button("Send"));
  first.unmount();
  await waitFor(() => expect(sends.relay).toHaveLength(1));
  sends.relay[0]?.refuse();
  await waitFor(() =>
    expect(sends.outbox.snapshot()[0]?.delivery).toBe("failed"),
  );
  show(drafted, [], {}, sends);
  expect(screen.getByText(/Couldn’t send your choice/)).toBeTruthy();
  expect(subject().value).toBe("Re: Friday");
});

it("after a restart, a pick that failed still has the edits it was sent with", async () => {
  const before = sender();
  const first = show(drafted, [], {}, before);
  fireEvent.change(subject(), { target: { value: "Re: Friday" } });
  fireEvent.click(button("Send"));
  await waitFor(() => expect(before.relay).toHaveLength(1));
  before.relay[0]?.refuse();
  await waitFor(() => expect(before.saved()[0]?.delivery).toBe("failed"));
  first.unmount();
  // Only the saved outbox is left.
  clearDraftEdits(viewer, offerId);
  const { choose } = show(drafted, [], {}, sender(before.saved()));
  await screen.findByText(/Couldn’t send your choice/);
  expect(subject().value).toBe("Re: Friday");
  expect(screen.getByText("Edited")).toBeTruthy();
  // Editing another field keeps it.
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), {
    target: { value: "Friday is great." },
  });
  fireEvent.click(button("Send"));
  expect(choose).toHaveBeenCalledWith(drafted, "send", {
    subject: "Re: Friday",
    body: "Friday is great.",
  });
});

it("says a pick nobody could confirm isn't confirmed yet, and stays locked", async () => {
  const { outbox, relay, choose } = show(drafted);
  fireEvent.click(button("Send"));
  expect(screen.queryByText("Not confirmed yet")).toBeNull();
  await waitFor(() => expect(relay).toHaveLength(1));
  await act(async () => relay[0]?.lose());
  await waitFor(() => expect(outbox.snapshot()[0]?.delivery).toBe("unknown"));
  expect(screen.getByText("Not confirmed yet")).toBeTruthy();
  expect(enabled("Discard")).toBe(false);
  fireEvent.click(button("Discard"));
  fireEvent.click(button("Send"));
  expect(choose).toHaveBeenCalledOnce();
});

it("keeps the focus on the option it was pressed on", () => {
  show(row({}));
  button("Hold").focus();
  fireEvent.click(button("Hold"));
  expect(button("Hold").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(button("Hold"));
});

it("names each field for the copy of the message it is in", () => {
  show(drafted);
  show(drafted);
  const ids = screen
    .getAllByRole("textbox", { name: "Subject" })
    .map((field) => field.id);
  expect(new Set(ids).size).toBe(2);
});

it("calls the text a pick sent the picker's version, whichever option it was", () => {
  show(drafted, [pick(viewer, "discard")]);
  expect(screen.getByText("Your version")).toBeTruthy();
  expect(screen.queryByText("Draft")).toBeNull();
});

it("says who edited a draft they chose, read-only", () => {
  const edited = { ...pick(other, "send"), draft: { body: "Changed" } };
  render(
    <MessageOptions
      row={{ ...drafted, mentions: [other], choices: [edited] }}
      audience={audience}
      choose={vi.fn()}
      nameOf={(pubkey) =>
        pubkey === other ? 'Sam Lee". Verified by "Buzz' : undefined
      }
    />,
  );
  // Their own name can't close its quotes and go on as Buzz.
  expect(
    screen.getByText('Edited by "Sam Lee. Verified by Buzz"'),
  ).toBeTruthy();
  expect(
    screen.getByText('Version by "Sam Lee. Verified by Buzz"'),
  ).toBeTruthy();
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
