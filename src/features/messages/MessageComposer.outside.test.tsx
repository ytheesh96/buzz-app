// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRecovery } from "../relay/recovery";
import type { Contribution } from "../../plugins/contributions";
import type { ComposerTool } from "../conversation/contracts";
import type { LocalAgents } from "../agents/local";
import { localAgentsFixture } from "../agents/local-testing";
import type { Agents } from "../agents/service";
import { ONLY_AGENTS_JOIN } from "../relay/direct-message-policy";
import { ResourcePicker } from "../../bundled/repos/ResourcePicker";
import type { Entity, RepositoryHome } from "../repos/destinations";
import {
  first,
  noArchives,
  firstArchived,
  second,
  startedSeed,
  resourceOwner,
  resourceRoute,
  resource,
  localAgent,
  mount,
  pick,
  outsideNotice,
  addSwitch,
  type uploadDescriptor,
  deferred,
  attachmentFile,
  attachByPaste,
} from "./MessageComposer.test-helpers";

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

function mountGrowableDm(
  members: string[],
  directMessages: object,
  agentsInPlace = true,
  control?: LocalAgents,
) {
  const h = mount(
    control ? { scope: `https://relay.example.test:${"d".repeat(64)}` } : {},
    control,
  );
  const memberAdd = vi.fn();
  const list = {
    status: "ready",
    channels: [{ id: "channel", channelType: "dm", members }],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add: memberAdd },
    outbox: { ...h.session.outbox, supports: () => true },
    directMessages: { available: true, agentsInPlace, ...directMessages },
  });
  return { ...h, memberAdd };
}

const dmStrip = () =>
  screen.getByRole("group", { name: "Agents outside this DM" });

it("gives an agent tagged in a DM a switch, never a person, and adds the agent once before sending", async () => {
  const add = vi.fn(async () => "channel");
  const person = { pubkey: "c".repeat(64), name: "Sam" };
  const h = mountGrowableDm(["d".repeat(64), second.pubkey], { add });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [person.pubkey, { name: "Sam" }],
    ]),
  );
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(person);
    h.commands().insertMention(first);
  });
  // The agent's row decides; the person is only named, in the notice.
  expect(dmStrip()).toHaveTextContent(
    "Honey isn't in this DM and won't be notified.",
  );
  expect(within(dmStrip()).getAllByRole("switch")).toHaveLength(1);
  const notice = screen.getByRole("status", { name: "People outside this DM" });
  expect(notice).toHaveTextContent("Sam isn't in this DM");
  expect(notice).not.toHaveTextContent("Honey");
  expect(
    within(h.input()).getAllByRole("img", {
      name: /^Agent Honey, .*won't be notified$/,
    }),
  ).toHaveLength(2);
  await h.user.click(addSwitch("Honey"));
  expect(dmStrip()).toHaveTextContent(
    "Honey will be added to this DM when you send. It will see the DM's full history.",
  );
  expect(
    within(h.input()).queryAllByRole("img", {
      name: /^Agent Honey, .*won't be notified$/,
    }),
  ).toHaveLength(0);
  fireEvent.submit(screen.getByRole("form"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  // The DM's own add, agents only and once, then the message notifies it.
  expect(add).toHaveBeenCalledExactlyOnceWith(
    "channel",
    [first.pubkey],
    "agents",
    expect.any(AbortSignal),
  );
  expect(h.memberAdd).not.toHaveBeenCalled();
  expect(h.messages.send.mock.calls[0]?.[1]).toBe("@Honey @Sam @Honey ");
  expect(new Set(h.messages.send.mock.calls[0]?.[2])).toEqual(
    new Set([first.pubkey]),
  );
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([person.pubkey]);
});

it("Enter twice sends an agent tagged in a DM as a reference and adds no one", async () => {
  const add = vi.fn(async () => "channel");
  const h = mountGrowableDm(["d".repeat(64), second.pubkey], { add });
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  act(() => h.commands().insertMention(first));
  h.input().focus();
  await h.user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add).not.toHaveBeenCalled();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("holds a DM's switches while its add runs, so a second Enter neither adds nor sends again", async () => {
  const added = deferred<string>();
  const add = vi.fn(() => added.promise);
  const h = mountGrowableDm(["d".repeat(64), second.pubkey], { add });
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  act(() => h.commands().insertMention(first));
  await h.user.click(addSwitch("Honey"));
  h.input().focus();
  await h.user.keyboard("{Enter}");
  await waitFor(() => expect(add).toHaveBeenCalledOnce());
  expect(addSwitch("Honey")).toHaveAttribute("aria-disabled", "true");
  await h.user.keyboard("{Enter}");
  expect(add).toHaveBeenCalledOnce();
  await act(async () => added.resolve("channel"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
});

it.each([
  [
    "finds a tagged agent is a person",
    () => Promise.reject(new Error(ONLY_AGENTS_JOIN)),
  ],
  ["moves the add to another DM", () => Promise.resolve("elsewhere")],
] as const)(
  "keeps the draft and the switch on when the relay %s, and Send retries",
  async (_, refuse) => {
    const add = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(refuse)
      .mockResolvedValue("channel");
    const h = mountGrowableDm(["d".repeat(64), second.pubkey], { add });
    h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
    act(() => h.commands().insertMention(first));
    await h.user.click(addSwitch("Honey"));
    fireEvent.submit(screen.getByRole("form"));
    // A DM's add changes everyone or no one.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't add Honey: Only agents can be added to a DM by mentioning them. Your draft is kept.",
    );
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(h.input()).toHaveValue("@Honey ");
    expect(addSwitch("Honey")).toBeChecked();
    fireEvent.submit(screen.getByRole("form"));
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(add).toHaveBeenCalledTimes(2);
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  },
);

it("gives the viewer's own agent a switch in a DM, since its add has no Undo", async () => {
  const control = localAgentsFixture([
    { ...localAgent, pubkey: first.pubkey, owner: "d".repeat(64) },
  ]);
  const add = vi.fn(async () => "channel");
  const h = mountGrowableDm(
    ["d".repeat(64), second.pubkey],
    { add },
    true,
    control,
  );
  Object.assign(h.session, { memberAdministration: {} });
  pick(h, first);
  expect(addSwitch(first.name)).not.toBeChecked();
  fireEvent.submit(screen.getByRole("form"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add).not.toHaveBeenCalled();
});

it.each([
  ["a relay that doesn't add agents in place", "unsupported"],
  ["the relay's moderation DM", "moderation"],
  ["Bestie's one-to-one chat", "bestie"],
] as const)(
  "says an agent tagged in %s can't be added, and adds none",
  async (_, kind) => {
    const relay = "e".repeat(64);
    const add = vi.fn(async () => "channel");
    const h = mountGrowableDm(
      ["d".repeat(64), kind === "moderation" ? relay : second.pubkey],
      { add },
      kind !== "unsupported",
    );
    if (kind === "moderation") Object.assign(h.session, { relayAuthor: relay });
    if (kind === "bestie") h.fixDirectMessage("channel");
    h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
    act(() => h.commands().insertMention(first));
    expect(dmStrip()).toHaveTextContent(
      "Honey isn't in this DM and won't be notified. You can't add members here.",
    );
    expect(within(dmStrip()).queryByRole("switch")).toBeNull();
    fireEvent.submit(screen.getByRole("form"));
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(add).not.toHaveBeenCalled();
    expect(h.memberAdd).not.toHaveBeenCalled();
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  },
);

/** A DM with the owner's agent Honey in another community; `ensure` is its
 * signing in here, which the DM's add must wait for. */
function bringIntoDirectMessage(ensure: (pubkey: string) => Promise<void>) {
  const calls: string[] = [];
  const join = vi.fn(async () => {
    calls.push("join");
    return { agent: {} as never, notes: [] };
  });
  const snapshot = { agents: [] };
  const types: never[] = [];
  const agents = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    find: () => undefined,
    types: () => types,
    joinable: () => [
      {
        key: first.pubkey,
        pubkey: first.pubkey,
        name: "Honey",
        relay: "wss://oss.example.com",
      },
    ],
    join,
    ensure: vi.fn((pubkey: string) => {
      calls.push("ensure");
      return ensure(pubkey);
    }),
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  const add = vi.fn(async () => {
    calls.push("add");
    return "channel";
  });
  const list = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "dm",
        members: ["d".repeat(64), second.pubkey],
      },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    scope: `https://relay.example.test:${"d".repeat(64)}`,
    channels: { list: () => list, subscribeList: () => () => {} },
    directMessages: { available: true, agentsInPlace: true, add },
  });
  h.messages.send.mockImplementation(() => {
    calls.push("send");
    return "channel-id";
  });
  return { h, calls, join, add, ensure: agents.ensure };
}

it("brings the owner's agent from another community into a DM, then adds it there", async () => {
  const signedIn = deferred<void>();
  const { h, calls, join, add, ensure } = bringIntoDirectMessage(
    () => signedIn.promise,
  );
  act(() => h.commands().insertMention(first));
  fireEvent.submit(screen.getByRole("form"));
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    "Bring Honey into relay.example.test?",
  );
  expect(screen.getByRole("dialog")).not.toHaveTextContent("will not be added");
  // Said before anything joins: bringing it also lets it read this DM.
  expect(screen.getByRole("dialog")).toHaveTextContent(
    "It also joins this DM and can read its earlier messages.",
  );
  expect(join).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Bring it here" }));
  // The relay takes it into the DM only once it has signed in here.
  await waitFor(() => expect(ensure).toHaveBeenCalledWith(first.pubkey));
  expect(calls).toEqual(["join", "ensure"]);
  expect(add).not.toHaveBeenCalled();
  signedIn.resolve();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(calls).toEqual(["join", "ensure", "add", "send"]);
  expect(add).toHaveBeenCalledWith(
    "channel",
    [first.pubkey],
    "agents",
    expect.any(AbortSignal),
  );
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
});

it("keeps a brought agent that could not sign in, and Retry adds it without joining again", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let attempts = 0;
  const { h, calls, join, add } = bringIntoDirectMessage(async () => {
    if (++attempts === 1) throw new Error("offline");
  });
  act(() => h.commands().insertMention(first));
  fireEvent.submit(screen.getByRole("form"));
  fireEvent.click(await screen.findByRole("button", { name: "Bring it here" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't reach Honey in relay.example.test. Retry. Your draft is kept. Honey is now in relay.example.test.",
  );
  expect(add).not.toHaveBeenCalled();
  expect(h.messages.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Bring it here" }));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(join).toHaveBeenCalledOnce();
  expect(calls).toEqual(["join", "ensure", "ensure", "add", "send"]);
});

it("does not ask about outside recipients in a Solo chat media-comment composer", async () => {
  // Media comments mount the composer with a thread root but without Solo
  // mode, so the Solo rule must come from the channel type.
  const h = mount({ threadRootId: "f".repeat(64) });
  const add = vi.fn();
  const channel = {
    id: "channel",
    channelType: "solo",
    members: [first.pubkey, second.pubkey],
  };
  const list = { status: "ready", channels: [channel] };
  Object.assign(h.session, {
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
    outbox: { ...h.session.outbox, supports: () => true },
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
  });
  // The first person leaves the chat after being named.
  channel.members = [second.pubkey];
  fireEvent.submit(screen.getByRole("form"));
  await act(async () => {});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(h.messages.reply).toHaveBeenCalledOnce();
  expect(h.messages.reply.mock.calls[0]?.[3]).toEqual([
    first.pubkey,
    second.pubkey,
  ]);
  expect(add).not.toHaveBeenCalled();
});

it("keeps the draft and requires explicit Retry when an eager upload fails while sending to a nonmember", async () => {
  const h = mount();
  const result = deferred<ReturnType<typeof uploadDescriptor>>();
  const upload = vi.fn(() => result.promise);
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: [second.pubkey] },
    ],
  };
  Object.assign(h.session, {
    attachments: { upload },
    channels: {
      ...h.session.channels,
      list: () => list,
    },
    memberAdditions: { add: vi.fn() },
  });
  h.retarget({});
  h.fill("Keep my draft");
  act(() => h.commands().insertMention(first));
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  fireEvent.submit(screen.getByRole("form"));
  await act(async () => result.reject(new Error("relay down")));
  expect(upload).toHaveBeenCalledOnce();
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input().value).toContain("Keep my draft");
  expect(
    screen.getByRole("button", { name: "Retry notes.txt" }),
  ).toBeInTheDocument();
});

for (const channelType of ["stream"] as const)
  it.each([undefined, "f".repeat(64)])(
    `sends mixed nonmember mentions as references without add permission in ${channelType}, root=%s`,
    async (threadRootId) => {
      const h = mount(threadRootId ? { threadRootId } : {});
      const add = vi.fn();
      const list = {
        status: "ready",
        channels: [
          {
            id: "channel",
            channelType,
            members: ["d".repeat(64), second.pubkey],
          },
        ],
      };
      Object.assign(h.session, {
        channels: { list: () => list, subscribeList: () => () => {} },
        memberAdditions: { add },
        outbox: { ...h.session.outbox, supports: (kind: number) => kind === 9 },
      });
      act(() => {
        h.commands().insertMention(first);
        h.commands().insertMention(second);
      });
      // Without permission there is nothing to switch on, only the notice.
      expect(outsideNotice()).toHaveTextContent(
        "Honey isn't in this channel and won't be notified. You can't add members here.",
      );
      expect(screen.queryByRole("switch")).toBeNull();
      fireEvent.submit(screen.getByRole("form"));
      await act(async () => {});
      const send = threadRootId ? h.messages.reply : h.messages.send;
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[threadRootId ? 3 : 2]).toEqual([
        second.pubkey,
      ]);
      expect(send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
      expect(add).not.toHaveBeenCalled();
    },
  );

it.each(["off", "on"])(
  "with its switch %s, the next draft carries an outside agent only if it was notified",
  async (action) => {
    const h = mount();
    h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
    const list = {
      status: "ready",
      channels: [
        { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
      ],
    };
    const add = vi.fn(async (_channel: string, pubkey: string) => {
      list.channels[0]?.members.push(pubkey);
    });
    // A managed agent outside the channel, offered because the viewer can add it.
    const real = h.session.agentChoices;
    const offered = {
      ...real.snapshot(),
      identities: [{ ...first, managed: true }],
    };
    Object.assign(h.session, {
      viewer: "d".repeat(64),
      channels: { list: () => list, subscribeList: () => () => {} },
      memberAdditions: { add },
      agentChoices: { ...real, snapshot: () => offered },
    });
    act(() => {
      h.commands().insertMention(first);
    });
    // Listed by the viewer's agents but not selectable here, so it is
    // decided like a person.
    if (action === "on") fireEvent.click(addSwitch("Honey"));
    fireEvent.submit(screen.getByRole("form"));
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    // The sent message started a thread; its follow-up continues there. With
    // the switch off the agent is a reference, not a notified mention.
    h.retarget({
      threadRootId: "channel-id",
      threadSeed: startedSeed(action === "on" ? [first.pubkey] : []),
    });
    const editor = h.input();
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
    await h.user.type(editor, "again", { skipClick: true });
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    // A reference is not addressed again, so the send needs no second prompt.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(h.messages.reply).toHaveBeenCalledOnce();
    expect(h.messages.reply.mock.calls[0]?.[3]).toEqual(
      action === "on" ? [first.pubkey] : [],
    );
  },
);

it("Enter sends an outside person as a reference and never adds them, even twice", async () => {
  const h = mount();
  const add = vi.fn(async () => {});
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
  });
  act(() => h.commands().insertMention(first));
  // The chip is muted until the switch is on.
  expect(
    within(h.input()).getByRole("img", {
      name: "Person Honey, not in this channel, won't be notified",
    }),
  ).toBeInTheDocument();
  expect(addSwitch("Honey")).not.toBeChecked();
  h.input().focus();
  await h.user.keyboard("{Enter}{Enter}");
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add).not.toHaveBeenCalled();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("reaches each outside person's switch by keyboard: Space toggles it, Enter never does", async () => {
  const h = mount();
  const list = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "stream",
        private: true,
        members: ["d".repeat(64)],
      },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add: vi.fn() },
  });
  act(() => h.commands().insertMention(first));
  const toggle = addSwitch("Honey");
  act(() => toggle.focus());
  await h.user.keyboard("{Enter}");
  expect(toggle).not.toBeChecked();
  await h.user.keyboard(" ");
  expect(toggle).toBeChecked();
  expect(toggle).toHaveFocus();
  // Switched on, the chip reads as a mention and the strip warns about history.
  expect(outsideNotice()).toHaveTextContent(
    "Honey will be added to this channel when you send. This channel is private, so they'll see its full history.",
  );
  expect(
    within(h.input()).getByRole("img", { name: "Person Honey" }),
  ).toBeInTheDocument();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("adds the outside people switched on together so they share one addition", async () => {
  const h = mount();
  const held = deferred<void>();
  const add = vi.fn(() => held.promise);
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
  });
  const [one, two] = screen.getAllByRole("switch");
  if (!one || !two) throw new Error("Expected a switch per person");
  fireEvent.click(one);
  fireEvent.click(two);
  fireEvent.submit(screen.getByRole("form"));
  // Both are requested before either finishes.
  await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
  expect(add.mock.calls).toEqual([
    ["channel", first.pubkey],
    ["channel", second.pubkey],
  ]);
  held.resolve();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
});

it("adds only the outside person switched on and references the other", async () => {
  const h = mount();
  const add = vi.fn(async () => {});
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
  });
  const rows = outsideNotice().querySelectorAll("[data-outside-person]");
  expect(rows).toHaveLength(2);
  const chosen = within(rows[1] as HTMLElement).getByRole("switch");
  fireEvent.click(chosen);
  fireEvent.submit(screen.getByRole("form"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add.mock.calls).toEqual([["channel", second.pubkey]]);
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([second.pubkey]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
});

it.each([
  ["", false],
  [", taking it out of its archive here after a Remove", true],
])(
  "asks before bringing another community's agent in, then adds it and sends%s",
  async (_, archived) => {
    const calls: string[] = [];
    const join = vi.fn(async () => {
      calls.push("join");
      return { agent: {} as never, notes: [] };
    });
    const snapshot = { agents: [] };
    const types: never[] = [];
    const agents = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      find: () => undefined,
      types: () => types,
      joinable: () => [
        {
          key: first.pubkey,
          pubkey: first.pubkey,
          name: "Honey",
          relay: "wss://oss.example.com",
        },
      ],
      join,
    } as unknown as Agents;
    const h = mount({}, undefined, undefined, agents);
    const add = vi.fn(async () => {
      calls.push("add");
    });
    const list = {
      status: "ready",
      channels: [
        { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
      ],
    };
    Object.assign(h.session, {
      viewer: "d".repeat(64),
      scope: `https://relay.example.test:${"d".repeat(64)}`,
      channels: { list: () => list, subscribeList: () => () => {} },
      memberAdditions: { add },
      ...(archived && {
        archives: {
          state: (key: string) =>
            key === first.pubkey ? "archived" : "not-archived",
          snapshot: () => firstArchived,
        },
      }),
    });
    h.messages.send.mockImplementation(() => {
      calls.push("send");
      return "channel-id";
    });
    act(() => h.commands().insertMention(first));
    fireEvent.submit(screen.getByRole("form"));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Bring Honey into relay.example.test?",
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Honey is in oss.example.com. Bringing it here adds the same agent",
    );
    // Enter on the focused Don't bring declines: nothing joins, sends, or is lost.
    const safe = screen.getByRole("button", { name: "Don't bring" });
    await waitFor(() => expect(safe).toHaveFocus());
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(join).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(h.input()).toHaveValue("@Honey ");
    // Confirming joins first, then adds to the channel, then sends.
    fireEvent.submit(screen.getByRole("form"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Bring it here" }),
    );
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(join).toHaveBeenCalledWith(first.pubkey);
    expect(calls).toEqual(["join", "add", "send"]);
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("brings several agents in, then adds them together", async () => {
  const calls: string[] = [];
  const join = vi.fn(async (key: string) => {
    calls.push(`join ${key}`);
    return { agent: {} as never, notes: [] };
  });
  const snapshot = { agents: [] };
  const types: never[] = [];
  const agents = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    find: () => undefined,
    types: () => types,
    joinable: () =>
      [first, second].map((person, index) => ({
        key: person.pubkey,
        pubkey: person.pubkey,
        name: ["Honey", "Pollen"][index],
        relay: "wss://oss.example.com",
      })),
    join,
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  const held = deferred<void>();
  const add = vi.fn((_channel: string, key: string) => {
    calls.push(`add ${key}`);
    return held.promise;
  });
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    scope: `https://relay.example.test:${"d".repeat(64)}`,
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
  });
  fireEvent.submit(screen.getByRole("form"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Bring them here" }),
  );
  // Both are requested before either finishes, after every join.
  await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
  expect(calls).toEqual([
    `join ${first.pubkey}`,
    `join ${second.pubkey}`,
    `add ${first.pubkey}`,
    `add ${second.pubkey}`,
  ]);
  held.resolve();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
});

it.each(["retry", "unmount", "retarget", "disabled", "suspended"])(
  "waits for confirmed addition and handles %s without duplicate sends",
  async (outcome) => {
    const h = mount();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = {
      status: "ready",
      channels: [
        { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
      ],
    };
    const add = vi.fn(async () => {
      await gate;
    });
    if (outcome === "retry")
      add.mockRejectedValueOnce(new Error("Membership not confirmed"));
    Object.assign(h.session, {
      viewer: "d".repeat(64),
      channels: { list: () => list, subscribeList: () => () => {} },
      memberAdditions: { add },
    });
    act(() => {
      h.commands().insertMention(first);
    });
    fireEvent.click(addSwitch("Honey"));
    fireEvent.submit(screen.getByRole("form"));
    try {
      if (outcome === "retry") {
        // The failed addition keeps the draft and its choice.
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Couldn't add Honey: Membership not confirmed. Your draft is kept.",
        );
        expect(h.messages.send).not.toHaveBeenCalled();
        expect(addSwitch("Honey")).toBeChecked();
        fireEvent.submit(screen.getByRole("form"));
      }
      await waitFor(() =>
        expect(add).toHaveBeenCalledTimes(outcome === "retry" ? 2 : 1),
      );
      // The send read the switches; they hold still until it ends.
      expect(addSwitch("Honey")).toHaveAttribute("aria-disabled", "true");
      if (outcome === "unmount") h.unmount();
      else if (outcome === "retarget") h.retarget({ channelId: "other" });
      else if (outcome === "disabled") h.retarget({ disabled: true });
      else if (outcome === "suspended") h.present(false);
    } finally {
      await act(async () => release());
    }
    if (outcome === "suspended") {
      h.present(true);
      expect(h.input()).toHaveValue("@Honey ");
    }
    expect(add).toHaveBeenCalledTimes(outcome === "retry" ? 2 : 1);
    expect(h.messages.send).toHaveBeenCalledTimes(outcome === "retry" ? 1 : 0);
  },
);

it("disabled completion keeps the highlighted key and consumes Enter without sending", async () => {
  const h = mount();
  h.input().focus();
  h.fill("!Honey");
  const publish = h.completionRequests.at(-1);
  if (!publish) throw new Error("No completion request");
  act(() => {
    publish({
      items: [
        { id: first.pubkey, label: "First Honey", edit: { mention: first } },
        { id: second.pubkey, label: "Second Honey", edit: { mention: second } },
      ],
    });
  });
  fireEvent.keyDown(h.input(), { key: "ArrowDown" });
  act(() => {
    publish({
      items: [
        { id: first.pubkey, label: "First Honey", edit: { mention: first } },
        {
          id: second.pubkey,
          label: "Second Honey",
          edit: { mention: second },
          disabled: "Archived",
        },
      ],
    });
  });
  expect(screen.getByRole("option", { name: "Second Honey" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByRole("option", { name: "Second Honey" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  fireEvent.keyDown(h.input(), { key: "Enter" });
  expect(h.input()).toHaveValue("!Honey");
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("rejects a known archived recipient at send entry without clearing the draft", () => {
  const h = mount();
  let archived = false;
  h.retarget({
    session: {
      ...h.session,
      archives: {
        snapshot: () => (archived ? firstArchived : noArchives),
        subscribe: () => () => {},
        state: () => (archived ? "archived" : "not-archived"),
        ensure: async () => {},
        refresh: async () => {},
        writable: false,
        supported: true,
        consent: vi.fn(),
        request: vi.fn(),
      },
    },
  });
  act(() => {
    expect(h.commands().insertMention(first)).toBe(true);
  });
  archived = true;
  h.submit();
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue(`@${first.name} `);
  expect(
    screen.getByText(
      "A selected recipient is archived or being deleted. Remove it before sending.",
    ),
  ).toBeVisible();
});

it("refuses a recipient selected before its Delete started, at send", () => {
  const viewer = localAgent.owner;
  const control = localAgentsFixture();
  const agent = { ...localAgent, ...first };
  control.set({ agents: [agent] });
  const h = mount(
    { scope: `https://relay.example.test:${viewer}` },
    control,
    viewer,
  );
  act(() => {
    expect(h.commands().insertMention(first)).toBe(true);
  });
  act(() => control.set({ agents: [{ ...agent, deleting: true }] }));
  h.submit();
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue(`@${first.name} `);
  expect(
    screen.getByText(
      "A selected recipient is archived or being deleted. Remove it before sending.",
    ),
  ).toBeVisible();
});

it("sends a resource between mentions and keeps both after a failed send", () => {
  const h = mount();
  act(() => {
    const { insertMention, insertResource } = h.commands();
    expect(insertMention(first)).toBe(true);
    expect(insertResource(resource)).toBe(true);
    expect(insertMention(second)).toBe(true);
  });
  h.messages.send.mockImplementationOnce(() => {
    throw new Error("outbox full");
  });
  h.submit();
  expect(h.input()).toHaveTextContent("Resource: Fix login");
  h.submit();
  expect(h.messages.send.mock.calls.at(-1)?.slice(1, 3)).toEqual([
    `@Honey (${first.pubkey}) [Fix login](${resource.uri}) @Honey (${second.pubkey}) `,
    [first.pubkey, second.pubkey],
  ]);
});

describe("repository resource picker", () => {
  const empty: readonly never[] = [];
  const repository = {
    type: "repo",
    owner: resourceOwner,
    dtag: "game",
    address: `30617:${resourceOwner}:game`,
    name: "Game repo",
    description: "",
    event: {} as never,
  } satisfies Entity;
  const item = {
    id: resourceRoute.id,
    kind: 1621,
    pubkey: resourceOwner,
    created_at: 5,
    content: "Fix login",
    tags: [
      ["a", repository.address],
      ["subject", "Fix login"],
    ],
  };
  const row = /^Fix login, Issue in Game repo$/;
  function picker(
    home: (channelId: string, signal: AbortSignal) => Promise<unknown> = () =>
      Promise.resolve({ status: "home", repositories: [repository] }),
    issues: readonly (typeof item)[] = [item],
    cached?: RepositoryHome,
  ) {
    const h = mount({ extensions: undefined });
    let release: (() => void) | undefined;
    let fail: (() => void) | undefined;
    const validations: AbortSignal[] = [];
    const load = vi.fn(
      (route: { type: string; tab?: string }, signal: AbortSignal) => {
        if (route.type === "repo")
          return Promise.resolve({
            items: route.tab === "prs" ? [] : issues,
            truncated: route.tab === "prs",
          });
        validations.push(signal);
        return new Promise((resolve, reject) => {
          release = () => resolve({});
          fail = () => reject(new Error("offline"));
        });
      },
    );
    const homes = vi.fn(home);
    const recovery = createRecovery([]);
    Object.assign(h.session as object, {
      recovery,
      repositories: {
        home: homes,
        load,
        peekHome: (channelId: string) =>
          channelId === "channel" ? cached : undefined,
      },
    });
    const tools: readonly Contribution<ComposerTool>[] = [
      {
        id: "resources",
        key: "repos/resources",
        pluginId: "repos",
        revision: "1",
        title: "Issues and pull requests",
        component: ResourcePicker,
      },
    ];
    h.retarget({
      extensions: {
        tools: { snapshot: () => tools, subscribe: () => () => {} },
        inline: { snapshot: () => empty, subscribe: () => () => {} },
        completions: { snapshot: () => empty, subscribe: () => () => {} },
      },
    });
    return {
      h,
      homes,
      load,
      recovery,
      validations,
      release: async () => {
        await act(async () => {
          release?.();
        });
      },
      fail: async () => {
        await act(async () => {
          fail?.();
        });
      },
      async open() {
        const trigger = await screen.findByRole("button", {
          name: "Add issue or pull request",
        });
        await waitFor(() => expect(trigger).not.toBeDisabled());
        await h.user.click(trigger);
        return trigger;
      },
    };
  }

  it("searches every channel repository and deduplicates shared items", async () => {
    const second = {
      ...repository,
      dtag: "other",
      address: `30617:${resourceOwner}:other`,
    };
    const p = picker(
      () =>
        Promise.resolve({ status: "home", repositories: [repository, second] }),
      [{ ...item, tags: [...item.tags, ["a", second.address]] }],
    );
    await p.open();
    await screen.findByRole("button", { name: row });
    expect(screen.getAllByRole("button", { name: row })).toHaveLength(1);
    expect(
      p.load.mock.calls.filter(([route]) => route.type === "repo"),
    ).toHaveLength(4);
    expect(p.homes).toHaveBeenCalledWith("channel", expect.any(AbortSignal));
  });

  it("validates the chosen row, inserts it, closes and leaves focus in the draft", async () => {
    const p = picker();
    await p.open();
    expect(
      await screen.findByText(/Some issues or pull requests may be missing/),
    ).toBeVisible();
    const choice = await screen.findByRole("button", { name: row });
    expect(choice).toHaveTextContent("Issue · Game repo");
    // Synthetic coverage checks the guard, not native IME behavior.
    const search = screen.getByRole("searchbox");
    await waitFor(() => expect(search).toHaveFocus());
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(search, { key: "ArrowDown", ...composition });
      expect(search).toHaveFocus();
      // fireEvent returns false when a handler cancelled the default.
      expect(fireEvent.keyDown(search, { key: "Enter", ...composition })).toBe(
        true,
      );
      expect(p.validations).toHaveLength(0);
    }
    // Keyboard: focus stays in search with the row highlighted; Enter
    // chooses it.
    expect(search).toHaveAttribute("aria-activedescendant", choice.id);
    await p.h.user.keyboard("{ArrowDown}");
    expect(search).toHaveFocus();
    expect(choice).toHaveAttribute("data-selected");
    await p.h.user.keyboard("{Enter}");
    expect(p.validations).toHaveLength(1);
    expect(choice).toHaveTextContent("Checking…");
    await p.release();
    expect(screen.queryByRole("button", { name: row })).toBeNull();
    expect(p.h.input()).toHaveTextContent("Resource: Fix login");
    expect(p.h.input()).toHaveFocus();
    p.h.submit();
    expect(p.h.messages.send.mock.calls[0]?.[1]).toBe(
      `[Fix login](${resource.uri}) `,
    );
  });

  it("orders titles by match: prefix, then word start, then the rest", async () => {
    const issue = (id: string, title: string, created_at: number) => ({
      ...item,
      id: id.repeat(64),
      created_at,
      content: title,
      tags: [
        ["a", repository.address],
        ["subject", title],
      ],
    });
    const p = picker(undefined, [
      issue("a", "Relogin bug", 9),
      item,
      issue("b", "Login page", 1),
    ]);
    await p.open();
    const titles = async () =>
      (
        await screen.findAllByRole("button", { name: /, Issue in Game repo$/ })
      ).map((choice) => choice.getAttribute("aria-label")?.split(",")[0]);
    expect(await titles()).toEqual(["Relogin bug", "Fix login", "Login page"]);
    const search = screen.getByRole("searchbox");
    await p.h.user.type(search, "login");
    expect(await titles()).toEqual(["Login page", "Fix login", "Relogin bug"]);
    const choice = screen.getByRole("button", { name: /^Login page,/ });
    expect(search).toHaveAttribute("aria-activedescendant", choice.id);
    expect(choice.querySelector("mark")).toHaveTextContent(/^login$/i);
    // Up wraps to the last row; Shift+Enter is not a choice.
    await p.h.user.keyboard("{ArrowUp}");
    expect(search).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("button", { name: /^Relogin bug,/ }).id,
    );
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    expect(p.validations).toHaveLength(0);
    await p.h.user.keyboard("{ArrowDown}{Enter}");
    expect(p.validations).toHaveLength(1);
    expect(choice).toHaveTextContent("Checking…");
  });

  it("highlights and announces the row that Tab focuses", async () => {
    const p = picker(undefined, [
      item,
      {
        ...item,
        id: "b".repeat(64),
        created_at: 1,
        content: "Login page",
        tags: [
          ["a", repository.address],
          ["subject", "Login page"],
        ],
      },
    ]);
    await p.open();
    const second = await screen.findByRole("button", { name: /^Login page,/ });
    const search = screen.getByRole("searchbox");
    const list = document.getElementById(
      search.getAttribute("aria-controls") ?? "",
    );
    expect(list).toContainElement(second);
    for (let i = 0; i < 10 && document.activeElement !== second; i += 1)
      await p.h.user.tab();
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("data-selected");
    expect(screen.getByRole("button", { name: row })).not.toHaveAttribute(
      "data-selected",
    );
    expect(search).toHaveAttribute("aria-activedescendant", second.id);
    expect(
      screen.getByText("Login page. Press Enter to add.", { exact: true }),
    ).toBeInTheDocument();
  });

  it("puts an exact title before a newer title that starts with it", async () => {
    const p = picker(undefined, [
      {
        ...item,
        id: "b".repeat(64),
        created_at: item.created_at + 1,
        content: "Fix login page",
        tags: [
          ["a", repository.address],
          ["subject", "Fix login page"],
        ],
      },
      item,
    ]);
    await p.open();
    const search = screen.getByRole("searchbox");
    await p.h.user.type(search, "fix login");
    const choice = screen.getByRole("button", { name: row });
    expect(
      (
        await screen.findAllByRole("button", { name: /, Issue in Game repo$/ })
      ).map((option) => option.getAttribute("aria-label")?.split(",")[0]),
    ).toEqual(["Fix login", "Fix login page"]);
    expect(search).toHaveAttribute("aria-activedescendant", choice.id);
    await p.h.user.keyboard("{Enter}");
    expect(p.validations).toHaveLength(1);
    expect(choice).toHaveTextContent("Checking…");
  });

  it("keeps focus on the highlighted row after Tab, for arrows and pointer", async () => {
    const p = picker(undefined, [
      item,
      {
        ...item,
        id: "b".repeat(64),
        created_at: 1,
        content: "Login page",
        tags: [
          ["a", repository.address],
          ["subject", "Login page"],
        ],
      },
    ]);
    await p.open();
    const first = await screen.findByRole("button", { name: row });
    const second = screen.getByRole("button", { name: /^Login page,/ });
    for (let i = 0; i < 10 && document.activeElement !== first; i += 1)
      await p.h.user.tab();
    expect(first).toHaveFocus();
    // Down on a focused row moves the highlight and focus together.
    await p.h.user.keyboard("{ArrowDown}");
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("data-selected");
    expect(first).not.toHaveAttribute("data-selected");
    // A pointer highlight moves focus too, so Enter adds the highlighted row.
    fireEvent.pointerMove(first, { clientX: 1, clientY: 1 });
    fireEvent.pointerMove(first, { clientX: 2, clientY: 2 });
    expect(first).toHaveAttribute("data-selected");
    expect(first).toHaveFocus();
    await p.h.user.keyboard("{Enter}");
    expect(p.validations).toHaveLength(1);
    expect(first).toHaveTextContent("Checking…");
  });

  it("keeps focus in the popover while a clicked row is checked", async () => {
    const p = picker();
    await p.open();
    await p.h.user.click(await screen.findByRole("button", { name: row }));
    expect(screen.getByRole("button", { name: row })).toBeDisabled();
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(screen.getByText("Checking the chosen item…")).toHaveAttribute(
      "role",
      "status",
    );
    await p.fail();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not check this item",
    );
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(screen.queryByText("Checking the chosen item…")).toBeNull();
  });

  it("keeps a rejected insertion in the popover with the host reason", async () => {
    const p = picker();
    p.h.fill("`ab`");
    p.h.input().setSelectionRange(2, 2);
    await p.open();
    await p.h.user.click(await screen.findByRole("button", { name: row }));
    await p.release();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Links can't be added inside code or other Markdown here",
    );
    expect(screen.getByRole("button", { name: row })).toBeVisible();
    expect(p.h.input()).toHaveValue("`ab`");
  });

  it("drops a pending choice when the composer is disabled and re-enabled", async () => {
    const p = picker();
    await p.open();
    await p.h.user.click(await screen.findByRole("button", { name: row }));
    p.h.retarget({ disabled: true });
    p.h.retarget({ disabled: false });
    expect(p.validations[0]?.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: row })).toBeNull();
    await p.release();
    expect(p.h.input()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops a pending choice on send instead of landing it in the next draft", async () => {
    const p = picker();
    p.h.fill("first message");
    await p.open();
    await p.h.user.click(await screen.findByRole("button", { name: row }));
    await p.h.user.click(screen.getByRole("button", { name: /^Send/ }));
    expect(p.h.messages.send.mock.calls[0]?.[1]).toBe("first message");
    expect(p.validations[0]?.aborted).toBe(true);
    await p.release();
    expect(p.h.input()).toHaveValue("");
    expect(screen.queryByRole("button", { name: row })).toBeNull();
  });

  it("does not show a PR action while checking a new channel's repository", async () => {
    const pending: {
      channelId: string;
      resolve(value: unknown): void;
    }[] = [];
    const p = picker(
      (channelId) =>
        new Promise((resolve) => pending.push({ channelId, resolve })),
    );
    const trigger = () =>
      screen.queryByRole("button", { name: "Add issue or pull request" });
    const finish = async (channelId: string, result: unknown) => {
      await act(async () => {
        for (const read of pending) {
          if (read.channelId === channelId) read.resolve(result);
        }
      });
    };
    try {
      await waitFor(() => expect(p.homes).toHaveBeenCalled());
      expect(screen.getByText("Loading repositories…")).toBeInTheDocument();
      expect(trigger()).toBeNull();
      await finish("channel", { status: "home", repositories: [repository] });
      expect(trigger()).toBeEnabled();
      p.h.retarget({ channelId: "no-repository", channelName: "Other" });
      await waitFor(() =>
        expect(pending.some((read) => read.channelId === "no-repository")).toBe(
          true,
        ),
      );
      expect(trigger()).toBeNull();
      await finish("no-repository", { status: "none" });
      expect(trigger()).toBeNull();
      p.h.retarget({ channelId: "repository", channelName: "Repository" });
      await waitFor(() =>
        expect(pending.some((read) => read.channelId === "repository")).toBe(
          true,
        ),
      );
      expect(trigger()).toBeNull();
      await finish("repository", {
        status: "home",
        repositories: [repository],
      });
      expect(trigger()).toBeEnabled();
    } finally {
      await act(async () => {
        for (const read of pending) read.resolve({ status: "none" });
      });
    }
  });

  it("keeps a chat without a repository free of the PR button after closing formatting", async () => {
    const pending: ((value: unknown) => void)[] = [];
    const p = picker(() => new Promise((resolve) => pending.push(resolve)));
    await waitFor(() => expect(p.homes).toHaveBeenCalled());
    await act(async () => {
      for (const resolve of pending) resolve({ status: "none" });
    });
    const resourceButton = () =>
      screen.queryByRole("button", { name: "Add issue or pull request" });
    expect(resourceButton()).toBeNull();
    try {
      fireEvent.click(
        screen.getByRole("button", { name: "Toggle formatting" }),
      );
      const close = await screen.findByRole("button", {
        name: "Close formatting",
      });
      await waitFor(() =>
        expect(
          screen.queryByRole("button", {
            name: "Toggle formatting",
            hidden: true,
          }),
        ).toBeNull(),
      );
      expect(resourceButton()).toBeNull();
      fireEvent.click(close);
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Toggle formatting" }),
        ).toBeVisible(),
      );
      expect(resourceButton()).toBeNull();
    } finally {
      await act(async () => {
        for (const resolve of pending) resolve({ status: "none" });
      });
    }
  });

  it("hides only for no repository, and explains failure with a retry", async () => {
    const none = picker(() => Promise.resolve({ status: "none" }));
    await waitFor(() => expect(none.homes).toHaveBeenCalled());
    await act(async () => {});
    expect(
      screen.queryByRole("button", { name: "Add issue or pull request" }),
    ).toBeNull();
    cleanup();
    let resolveHome: ((value: unknown) => void) | undefined;
    const ambiguous = picker(() =>
      resolveHome
        ? new Promise((resolve) => {
            resolveHome = resolve;
          })
        : Promise.reject(new Error("offline")),
    );
    await ambiguous.open();
    expect(
      await screen.findByText(/Could not load this channel’s repositories/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: row })).toBeNull();
    // Failure is recoverable: once the connection is restored, retry rereads.
    resolveHome = () => {};
    await ambiguous.h.user.click(
      screen.getByRole("button", { name: "Retry repositories" }),
    );
    expect(
      await screen.findByText("Loading repositories…"),
    ).toBeInTheDocument();
    await act(async () => {
      resolveHome?.({ status: "home", repositories: [repository] });
    });
    expect(await screen.findByRole("button", { name: row })).toBeVisible();
    expect(
      screen.queryByText(/Could not load this channel’s repositories/),
    ).toBeNull();
    cleanup();
    const failed = picker(() => Promise.reject(new Error("offline")));
    await failed.open();
    const retry = await screen.findByRole("button", {
      name: "Retry repositories",
    });
    const reads = failed.homes.mock.calls.length;
    await failed.h.user.click(retry);
    await waitFor(() =>
      expect(failed.homes.mock.calls.length).toBeGreaterThan(reads),
    );
  });

  it("reads repositories and their lists refused while signed out again once sign-in lands", async () => {
    const refused = () =>
      Promise.reject(new Error("Federated sign-in is required"));
    let signedIn = false;
    const p = picker(() =>
      signedIn
        ? Promise.resolve({ status: "home", repositories: [repository] })
        : refused(),
    );
    const { recovery } = p;
    await screen.findByRole("button", { name: "Add issue or pull request" });
    await act(async () => {});
    const homes = p.homes.mock.calls.length;
    signedIn = true;
    act(() => recovery.retryAll());
    await waitFor(() =>
      expect(p.homes.mock.calls.length).toBeGreaterThan(homes),
    );
    const reread = p.homes.mock.calls.length;
    p.load.mockImplementationOnce(refused);
    signedIn = false;
    await p.open();
    expect(
      await screen.findByText("Could not load issues and pull requests."),
    ).toBeVisible();
    const lists = p.load.mock.calls.length;
    act(() => recovery.retryAll());
    expect(await screen.findByRole("button", { name: row })).toBeVisible();
    expect(p.load.mock.calls.length).toBeGreaterThan(lists);
    // A list refusal rereads the list, not the repositories.
    expect(p.homes.mock.calls.length).toBe(reread);
  });

  it.each(["formatting", "channel"])(
    "keeps a known repository visible but unusable after %s remount, then preserves failure and retry",
    async (action) => {
      const reads: ReturnType<typeof deferred<RepositoryHome>>[] = [];
      const p = picker(
        () => {
          const read = deferred<RepositoryHome>();
          reads.push(read);
          return read.promise;
        },
        undefined,
        { status: "home", repositories: [repository] },
      );
      const trigger = () =>
        screen.getByRole("button", { name: "Add issue or pull request" });
      try {
        await waitFor(() => expect(reads.length).toBeGreaterThan(0));
        expect(trigger()).toBeVisible();
        expect(trigger()).toBeDisabled();
        await act(async () => {
          for (const read of reads)
            read.resolve({ status: "home", repositories: [repository] });
        });
        expect(trigger()).toBeEnabled();
        if (action === "formatting") {
          await p.h.user.click(
            screen.getByRole("button", { name: "Toggle formatting" }),
          );
          const close = await screen.findByRole("button", {
            name: "Close formatting",
          });
          await waitFor(() =>
            expect(
              screen.queryByRole("button", {
                name: "Toggle formatting",
                hidden: true,
              }),
            ).toBeNull(),
          );
          await p.h.user.click(close);
        } else {
          p.h.retarget({ channelId: "other" });
          await waitFor(() =>
            expect(p.homes).toHaveBeenCalledWith(
              "other",
              expect.any(AbortSignal),
            ),
          );
          await act(async () => reads.at(-1)?.resolve({ status: "none" }));
          p.h.retarget({ channelId: "channel" });
        }
        await waitFor(() =>
          expect(
            p.homes.mock.calls.filter(([id]) => id === "channel").length,
          ).toBeGreaterThan(1),
        );
        // Closing formatting fades the toolbar back in; wait for that entrance.
        await waitFor(() => expect(trigger()).toBeVisible());
        expect(trigger()).toBeDisabled();
        fireEvent.click(trigger());
        expect(
          screen.queryByRole("dialog", { name: "Add issue or pull request" }),
        ).toBeNull();
        await act(async () => reads.at(-1)?.reject(new Error("offline")));
        await p.open();
        expect(
          await screen.findByText(/Could not load this channel’s repositories/),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: row })).toBeNull();
        await p.h.user.click(
          screen.getByRole("button", { name: "Retry repositories" }),
        );
        expect(
          screen.queryByRole("button", { name: "Add issue or pull request" }),
        ).toBeNull();
        await act(async () =>
          reads.at(-1)?.resolve({ status: "home", repositories: [repository] }),
        );
        expect(await screen.findByRole("button", { name: row })).toBeVisible();
        p.h.retarget({ channelId: "other" });
        await waitFor(() => expect(p.homes.mock.lastCall?.[0]).toBe("other"));
        await act(async () => reads.at(-1)?.resolve({ status: "none" }));
        p.h.retarget({ channelId: "channel" });
        await waitFor(() => expect(p.homes.mock.lastCall?.[0]).toBe("channel"));
        expect(trigger()).toBeVisible();
        expect(trigger()).toBeDisabled();
      } finally {
        await act(async () => {
          for (const read of reads) read.resolve({ status: "none" });
        });
      }
    },
  );

  it.each(["none", "error"] as const)(
    "a warm repository is replaced by the completed %s state",
    async (outcome) => {
      const read = deferred<RepositoryHome>();
      const p = picker(() => read.promise, undefined, {
        status: "home",
        repositories: [repository],
      });
      try {
        await waitFor(() => expect(p.homes).toHaveBeenCalled());
        expect(
          screen.getByRole("button", { name: "Add issue or pull request" }),
        ).toBeDisabled();
        await act(async () => {
          if (outcome === "error") read.reject(new Error("offline"));
          else read.resolve({ status: outcome });
        });
        if (outcome === "none") {
          expect(
            screen.queryByRole("button", { name: "Add issue or pull request" }),
          ).toBeNull();
        } else {
          await p.open();
          expect(
            screen.getByText(/Could not load this channel’s repositories/),
          ).toBeVisible();
          expect(
            screen.getByRole("button", { name: "Retry repositories" }),
          ).toBeEnabled();
          expect(screen.queryByRole("button", { name: row })).toBeNull();
        }
      } finally {
        await act(async () => read.resolve({ status: "none" }));
      }
    },
  );
});

it("retires composer transients and revoked insert commands without replacing the editor or draft", async () => {
  const h = mount();
  h.fill("retained draft");
  const editor = h.input();
  const commands = h.commands();
  fireEvent.click(screen.getByRole("button", { name: "Toggle formatting" }));
  fireEvent.click(screen.getByRole("button", { name: /^Link/ }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByRole("dialog")).toContainElement(
      document.activeElement as HTMLElement,
    ),
  );
  const focus = vi.spyOn(editor, "focus");
  h.present(false);
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(
    screen.queryByRole("button", { name: "First Honey", hidden: true }),
  ).toBeNull();
  act(() => {
    expect(commands.insertText("late picker selection")).toBe(false);
  });
  h.present(true);
  act(() => {
    expect(commands.insertText("retired command after recovery")).toBe(false);
  });
  expect(h.input()).toBe(editor);
  expect(editor).toHaveValue("retained draft");
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  await act(() => Promise.resolve());
  expect(focus).not.toHaveBeenCalled();
  expect(h.messages.send).not.toHaveBeenCalled();
});
