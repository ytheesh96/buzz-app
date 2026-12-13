// @vitest-environment jsdom
import { createMemberAdditions } from "../channel-members/operations";
import { addChannelMember } from "../channel-members/members";
import "@testing-library/jest-dom/vitest";
import { typedDraft } from "./composer-testing";
import { bindNames } from "../identity-names/service";
import { createAgentDirectory } from "../identity-names/testing";
import { expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Contribution } from "../../plugins/contributions";
import type { ComposerDefault } from "../conversation/contracts";
import { localAgentsFixture } from "../agents/local-testing";
import { requestScheduledEdit } from "./ScheduleSend";
import type { OutgoingEvent } from "../relay/outbox";
import { createRelaySession, type RelaySession } from "../relay/session";
import { keypair, metadata, roster, signed } from "../relay/testing";
import type { EventTemplate } from "nostr-tools";
import type { Profile } from "../relay/contracts";
import { readView, viewRevision, writeView } from "../../shared/view-state";
import { followupDraft } from "./mention-draft";
import { setRememberAgentsPreference } from "./mention-preferences";
import * as modelStorage from "./solo-model-picks-storage";
import {
  first,
  noArchives,
  second,
  soloList,
  emptied,
  startedSeed,
  localAgent,
  choicesLoaded,
  mount,
  pick,
  outsideNotice,
  addSwitch,
  attachmentFile,
  attachByPaste,
  mountUploadComposer,
  editableMessage,
  mountSoloChat,
  pillNamed,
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

// The production composer must perform enrollment, not a pre-populated test roster.
for (const threadRootId of [undefined, "f".repeat(64)])
  it(`adds a selected local agent on Send without asking, then sends after membership confirmation (thread=${!!threadRootId})`, async () => {
    const control = localAgentsFixture([
      { ...localAgent, pubkey: first.pubkey, owner: "d".repeat(64) },
    ]);
    const h = mount(
      {
        scope: `https://relay.example.test:${"d".repeat(64)}`,
        ...(threadRootId ? { threadRootId } : {}),
      },
      control,
    );
    const channel = {
      id: "channel",
      name: "General",
      channelType: "stream" as const,
      members: ["d".repeat(64)],
    };
    const listeners = new Set<() => void>();
    // An acknowledged old invitation does not replace this explicit addition.
    const invitation: OutgoingEvent = {
      acknowledged: true,
      delivery: "failed",
      event: {
        id: "c".repeat(64),
        pubkey: "d".repeat(64),
        kind: 9000,
        content: "",
        created_at: Math.floor(Date.now() / 1000) - 16 * 60,
        tags: [
          ["h", "channel"],
          ["p", first.pubkey],
        ],
      },
    };
    let operations: readonly OutgoingEvent[] = [invitation];
    const retry = vi.fn();
    const add = vi.fn((input) => {
      operations = [
        {
          event: {
            ...input,
            pubkey: "d".repeat(64),
            id: "e".repeat(64),
            created_at: Math.floor(Date.now() / 1000),
          },
          delivery: "sending",
        },
      ];
      return "e".repeat(64);
    });
    const list = { status: "ready", channels: [channel] };
    Object.assign(h.session, {
      channels: { list: () => list, subscribeList: () => () => {} },
      viewer: "d".repeat(64),
      archives: {
        state: () => "not-archived",
        snapshot: () => noArchives,
      },
      channelWrites: {
        refreshMembership: vi.fn(async () => {
          if (operations[0]?.delivery === "accepted")
            channel.members = [...channel.members, first.pubkey];
          return channel;
        }),
      },
      outbox: {
        supports: () => true,
        send: add,
        retry,
        ready: async () => {},
        recover: async (
          _id: string,
          _recovery: unknown,
          consume?: () => void,
        ) => {
          consume?.();
        },
        acknowledge: async () => {},
        snapshot: () => operations,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    });
    Object.assign(h.session, {
      // The owner window's member roles, which make an addition undoable.
      memberAdministration: {},
      memberAdditions: createMemberAdditions(
        new AbortController().signal,
        (channelId, key, intent) =>
          addChannelMember(
            h.session,
            channelId,
            key,
            new AbortController().signal,
            intent,
          ),
      ),
    });
    pick(h, first);
    expect(add).not.toHaveBeenCalled();
    // The viewer's own agent, picked in this draft, needs no choice: it is
    // not in the strip.
    expect(
      screen.queryByRole("group", { name: "People outside this channel" }),
    ).toBeNull();
    fireEvent.submit(screen.getByRole("form"));
    // A fresh roster read first: Undo only takes back what this send adds.
    await act(async () => {});
    await act(async () => {});
    expect(add).toHaveBeenCalledWith(
      {
        kind: 9000,
        content: "",
        tags: [
          ["h", "channel"],
          ["p", first.pubkey],
          ["role", "bot"],
        ],
      },
      { key: `member-add:channel:${first.pubkey}`, value: "1" },
    );
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(h.messages.reply).not.toHaveBeenCalled();
    await act(async () => {
      operations = operations.map((item) => ({
        ...item,
        delivery: "accepted",
      }));
      for (const listener of listeners) listener();
    });
    const send = threadRootId ? h.messages.reply : h.messages.send;
    expect(send).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[threadRootId ? 3 : 2]).toEqual([first.pubkey]);
    // Native evidence now shares the ordinary remember-agent classification.
    // The follow-up stays in memory under the draft's own name; the started
    // thread seeds the agent under its current known name: with no profile,
    // the native inventory's.
    expect(h.input().value).toBe("@Honey ");
    if (!threadRootId) {
      h.retarget({
        threadRootId: "channel-id",
        threadSeed: startedSeed([first.pubkey]),
      });
      expect(h.input().value).toBe("@Fixture agent ");
    }
  });

it("adds and notifies an own agent named twice once, even when only one span was picked", async () => {
  const control = localAgentsFixture([
    { ...localAgent, pubkey: first.pubkey, owner: "d".repeat(64) },
  ]);
  const h = mount(
    { scope: `https://relay.example.test:${"d".repeat(64)}` },
    control,
  );
  const list = {
    status: "ready",
    channels: [
      { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
    ],
  };
  const add = vi.fn(async (_channel: string, pubkey: string) => {
    list.channels[0]?.members.push(pubkey);
  });
  Object.assign(h.session, {
    viewer: "d".repeat(64),
    channels: { list: () => list, subscribeList: () => () => {} },
    channelWrites: {
      ...h.session.channelWrites,
      refreshMembership: async () => list.channels[0],
    },
    memberAdministration: {},
    memberAdditions: { add },
  });
  // A plugin's mention, then the sender's own pick of the same agent.
  act(() => h.commands().insertMention(first));
  pick(h, first);
  fireEvent.submit(screen.getByRole("form"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add.mock.calls).toEqual([["channel", first.pubkey]]);
  // Notified, not sent as a reference.
  expect(h.messages.send.mock.calls[0]?.[2]).toContain(first.pubkey);
  expect(h.messages.send.mock.calls[0]?.[5] ?? []).not.toContain(first.pubkey);
});

it("decides an own agent the sender didn't pick in this draft with a switch, like a person", async () => {
  const control = localAgentsFixture([
    { ...localAgent, pubkey: first.pubkey, owner: "d".repeat(64) },
  ]);
  const h = mount(
    { scope: `https://relay.example.test:${"d".repeat(64)}` },
    control,
  );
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
    memberAdministration: {},
    memberAdditions: { add },
  });
  // A plugin's mention (like a prefilled follow-up) is no pick: after Undo,
  // Enter on the follow-up must not add the agent again.
  act(() => h.commands().insertMention(first));
  expect(addSwitch("Honey")).not.toBeChecked();
  fireEvent.submit(screen.getByRole("form"));
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(add).not.toHaveBeenCalled();
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
});

it.each([false, true])(
  "keeps the selected draft on an enrollment error (expired=%s) without sending the message",
  async (expired) => {
    const control = localAgentsFixture([
      { ...localAgent, pubkey: first.pubkey, owner: "d".repeat(64) },
    ]);
    const h = mount(
      { scope: `https://relay.example.test:${"d".repeat(64)}` },
      control,
    );
    const add = vi.fn(() => {
      throw new Error("Cannot add agent");
    });
    const list = {
      status: "ready",
      channels: [
        { id: "channel", channelType: "stream", members: ["d".repeat(64)] },
      ],
    };
    const operations: unknown[] = expired
      ? [
          {
            delivery: "failed",
            event: {
              id: "e".repeat(64),
              kind: 9000,
              created_at: Math.floor(Date.now() / 1000) - 16 * 60,
              tags: [
                ["h", "channel"],
                ["p", first.pubkey],
                ["role", "bot"],
              ],
            },
          },
        ]
      : [];
    Object.assign(h.session, {
      channels: { list: () => list, subscribeList: () => () => {} },
      viewer: "d".repeat(64),
      archives: {
        state: () => "not-archived",
        snapshot: () => noArchives,
      },
      channelWrites: { refreshMembership: async () => list.channels[0] },
      outbox: {
        supports: () => true,
        send: add,
        snapshot: () => operations,
        ready: async () => {},
        recover: async (
          _id: string,
          _recovery: unknown,
          consume?: () => void,
        ) => {
          consume?.();
        },
        acknowledge: async () => {},
        dismiss: async () => {
          operations.length = 0;
        },
      },
    });
    Object.assign(h.session, {
      // The owner window's member roles, which make an addition undoable.
      memberAdministration: {},
      memberAdditions: createMemberAdditions(
        new AbortController().signal,
        (channelId, key, intent) =>
          addChannelMember(
            h.session,
            channelId,
            key,
            new AbortController().signal,
            intent,
          ),
      ),
    });
    pick(h, first);
    fireEvent.submit(screen.getByRole("form"));
    await act(async () => {});
    await act(async () => {});
    // An expired failed addition is replaced, so both reach the new send.
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't add Honey: Cannot add agent. Your draft is kept.",
    );
    expect(
      (screen.getByRole("textbox", { hidden: true }) as HTMLInputElement).value,
    ).toBe("@Honey ");
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledOnce();
    expect(operations).toEqual([]);
    expect(h.input()).not.toHaveAttribute("aria-disabled", "true");
  },
);

it.each([
  { outcome: "send", visibility: "private" },
  { outcome: "unmount", visibility: "public" },
  { outcome: "disabled", visibility: "private" },
  { outcome: "denied", visibility: "public" },
])(
  "waits for agent admission before saved $visibility Solo chat messages with a Guest default: $outcome",
  async ({ outcome, visibility }) => {
    const view = mount();
    const list = {
      status: "ready",
      channels: [
        {
          id: "channel",
          channelType: "solo",
          visibility,
          joinRole: "guest",
          members: [] as string[],
        },
      ],
    };
    const library = { status: "ready", definitions: [], identities: [first] };
    let release = () => {};
    const addAgents = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          release = () => {
            if (outcome === "denied") reject(new Error("Cannot add agents"));
            else {
              list.channels[0]?.members.push(first.pubkey);
              resolve();
            }
          };
        }),
    );
    const session = {
      ...view.session,
      channels: { list: () => list, subscribeList: () => () => {} },
      agentLibrary: {
        snapshot: () => library,
        subscribe: () => () => {},
        refresh: async () => {},
        retain: () => () => {},
      },
      channelWrites: {
        addAgents,
        refreshMembership: vi.fn(async () => list.channels[0]),
      },
    } as unknown as RelaySession;
    view.retarget({ session, soloConversation: true });
    expect(view.commands().inviteAgents).toBe(true);
    await view.user.click(screen.getByRole("button", { name: "First Honey" }));
    expect(addAgents).not.toHaveBeenCalled();
    expect(session.channelWrites.refreshMembership).not.toHaveBeenCalled();
    expect(view.messages.send).not.toHaveBeenCalled();
    view.submit();
    await waitFor(() =>
      expect(addAgents).toHaveBeenCalledWith(
        "channel",
        [first.pubkey],
        expect.any(Function),
      ),
    );
    expect(view.messages.send).not.toHaveBeenCalled();
    if (outcome === "unmount") view.unmount();
    if (outcome === "disabled") view.retarget({ disabled: true });
    await act(async () => release());
    if (outcome === "send") {
      await waitFor(() => expect(view.messages.send).toHaveBeenCalledOnce());
      expect(addAgents).toHaveBeenCalledOnce();
    } else expect(view.messages.send).not.toHaveBeenCalled();
    if (outcome === "denied") {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Cannot add agents",
      );
      expect(view.input()).toHaveTextContent("Honey");
    }
  },
);

it.each([
  { root: undefined, removeMention: true },
  { root: "root", removeMention: true },
])(
  "seeds a Solo chat's only agent into the pill and sends to it untagged:  root=$root, removed=$removeMention",
  async ({ root, removeMention }) => {
    const view = mount();
    const channel = {
      id: "channel",
      channelType: "solo" as const,
      members: [first.pubkey],
    };
    const list = { status: "ready" as const, channels: [channel] };
    const library = {
      status: "ready" as const,
      definitions: [],
      identities: [first],
    };
    const session = {
      ...view.session,
      viewer: "viewer",
      channels: {
        ...view.session.channels,
        list: () => list,
        subscribeList: () => () => {},
      },
      agentLibrary: {
        snapshot: () => library,
        subscribe: () => () => {},
        refresh: vi.fn(async () => {}),
      },
      channelWrites: {
        refreshMembership: vi.fn(async () => channel),
        addAgents: vi.fn(async () => {}),
      },
    } as unknown as RelaySession;
    view.retarget({
      session,
      soloConversation: true,
      ...(root ? { threadRootId: root } : {}),
    });
    view.fill("Keep going ");
    // The chat's only agent seeds the pill, so no tag is needed. A thread
    // reply is never seeded: it starts empty until an agent is picked or named.
    const sendingTo = () =>
      screen.getByRole("status", {
        name: `Sending to ${root ? "" : "Honey"}. Change agents`,
      });
    expect(sendingTo()).toBeInTheDocument();
    if (removeMention) {
      // A mention is inline text, not an explicit-mentions chip row.
      await view.user.click(
        screen.getByRole("button", { name: "First Honey" }),
      );
      expect(view.input().querySelector(".inline-chip")).not.toBeNull();
      expect(
        screen.queryByRole("region", { name: "Explicit mentions" }),
      ).not.toBeInTheDocument();
      // Deleting it brings the fallback back (nobody, in a thread).
      view.fill("Keep going ");
      expect(view.input().querySelector(".inline-chip")).toBeNull();
      expect(sendingTo()).toBeInTheDocument();
    }
    view.submit();
    const sent = root ? view.messages.reply : view.messages.send;
    if (root) {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Choose an agent to send",
      );
      expect(view.messages.reply).not.toHaveBeenCalled();
      expect(view.messages.send).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(sent).toHaveBeenCalled());
      expect(sent.mock.calls.at(-1)?.[2]).toEqual([first.pubkey]);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }
    expect(session.channelWrites.addAgents).not.toHaveBeenCalled();
  },
);

it("requires explicit recipients when an ordinary Solo chat has multiple agents", async () => {
  const view = mount();
  const list = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "solo",
        members: [first.pubkey, second.pubkey],
      },
    ],
  };
  const session = {
    ...view.session,
    channels: { list: () => list, subscribeList: () => () => {} },
    channelWrites: {
      refreshMembership: vi.fn(async () => list.channels[0]),
      addAgents: vi.fn(async () => {}),
    },
  } as unknown as RelaySession;
  view.retarget({ session, soloConversation: true });
  expect(screen.queryByRole("button", { name: "Choose an agent" })).toBeNull();
  await view.user.click(screen.getByRole("button", { name: "First Honey" }));
  view.submit();
  await waitFor(() =>
    expect(view.messages.send).toHaveBeenLastCalledWith(
      "channel",
      expect.any(String),
      [first.pubkey],
      [],
    ),
  );
  expect(session.channelWrites.addAgents).not.toHaveBeenCalled();
});

it.each(["ready", "failed", "unmounted"])(
  "refreshes cached membership before sending an existing mention: %s",
  async (outcome) => {
    const view = mount();
    const channel = {
      id: "channel",
      channelType: "solo",
      members: [first.pubkey],
    };
    const list = { status: "ready", channels: [channel] };
    const library = { status: "ready", identities: [first] };
    let release = () => {};
    const refreshMembership = vi.fn(
      () =>
        new Promise<typeof channel>((resolve, reject) => {
          release = () =>
            outcome === "failed"
              ? reject(new Error("Could not refresh channel membership"))
              : resolve(channel);
        }),
    );
    const addAgents = vi.fn();
    const session = {
      ...view.session,
      channels: { list: () => list, subscribeList: () => () => {} },
      agentLibrary: { snapshot: () => library, subscribe: () => () => {} },
      channelWrites: { refreshMembership, addAgents },
    } as unknown as RelaySession;
    view.retarget({ session, soloConversation: true });
    await view.user.click(screen.getByRole("button", { name: "First Honey" }));
    view.submit();
    await waitFor(() =>
      expect(refreshMembership).toHaveBeenCalledWith("channel"),
    );
    expect(view.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    if (outcome === "unmounted") view.unmount();
    await act(async () => release());
    expect(addAgents).not.toHaveBeenCalled();
    if (outcome === "ready") expect(view.messages.send).toHaveBeenCalledOnce();
    else expect(view.messages.send).not.toHaveBeenCalled();
    if (outcome === "failed") {
      expect(screen.getByRole("alert")).toHaveTextContent("Could not refresh");
      expect(view.input()).toHaveTextContent("Honey");
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeEnabled();
    }
  },
);

it("keeps retry submission available while a new Solo draft is locked", () => {
  const submit = vi.fn();
  const h = mount({
    submission: {
      draftKey: "solo-retry",
      initialDraft: "Keep this operation",
      locked: true,
      disabled: false,
      submit,
    },
  });
  expect(document.querySelector("[data-reserve-typing]")).toBeNull();
  expect(h.input()).toHaveAttribute("aria-disabled", "true");
  const send = screen.getByRole("button", { name: "Send message" });
  expect(send).toBeEnabled();
  fireEvent.click(send);
  expect(submit).toHaveBeenCalledWith(
    {
      text: "Keep this operation",
      recipients: [],
    },
    expect.objectContaining({ prepareForSend: expect.any(Function) }),
    // Outside Solo-with-agents no recipients are held apart from the text.
    undefined,
    undefined,
    undefined,
    undefined,
  );
  expect(h.messages.send).not.toHaveBeenCalled();
});

it.each([undefined, "root"])(
  "prefills only exact selected agents after an accepted send in %s",
  (threadRootId) => {
    const viewer = "e".repeat(64);
    const h = mount(threadRootId ? { threadRootId } : {}, undefined, viewer);
    vi.spyOn(h.session.profiles, "snapshot").mockReturnValue(
      new Map([[second.pubkey, { name: "Honey", isAgent: true }]]),
    );
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertMention(second);
      h.commands().insertMention(second);
      h.commands().insertText("hello");
    });
    const send = threadRootId ? h.messages.reply : h.messages.send;
    send.mockImplementationOnce(() => {
      throw new Error("outbox full");
    });
    h.submit();
    expect(h.input()).toHaveValue("@Honey @Honey @Honey hello");
    h.submit();
    expect(send.mock.calls.at(-1)?.[threadRootId ? 3 : 2]).toEqual([
      first.pubkey,
      second.pubkey,
      second.pubkey,
    ]);
    expect(h.input()).toHaveValue("@Honey ");
    const recipients = screen.getByRole("region", {
      name: "Explicit mentions",
    });
    expect(within(recipients).getAllByRole("button")).toHaveLength(1);
    expect(
      within(recipients).getByRole("button", {
        name: `Remove mention Honey ${second.pubkey}`,
      }),
    ).toBeVisible();
    expect(
      within(h.input()).getAllByRole("img", { name: "Agent Honey" }),
    ).toHaveLength(1);
    expect(
      h.input().querySelector("button, a, [tabindex], [title]"),
    ).toBeNull();
    h.retarget({ channelId: "other" });
    expect(h.input()).toHaveValue("");
    // Nothing was saved: on return the composer seeds from the sent message
    // once it lands, in the thread (ThreadPanel) or the channel window.
    const sent = editableMessage({
      id: "5".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey, second.pubkey, second.pubkey],
    });
    h.retarget({
      channelId: "channel",
      ...(threadRootId ? { threadSeed: sent } : {}),
    });
    if (!threadRootId) {
      expect(h.input()).toHaveValue("");
      h.setRows([sent]);
    }
    expect(h.input()).toHaveValue("@Honey ");
    h.submit();
    expect(send.mock.calls.at(-1)?.[threadRootId ? 3 : 2]).toEqual([
      second.pubkey,
    ]);
    h.input().setSelectionRange(0, 6);
    act(() => {
      h.commands().insertText("Honey");
    });
    expect(h.input()).toHaveValue("Honey ");
    expect(within(h.input()).queryByRole("img")).not.toBeInTheDocument();
    h.submit();
    expect(send.mock.calls.at(-1)?.[threadRootId ? 3 : 2]).toEqual([]);
    expect(h.input()).toHaveValue("");
  },
);

it("remembers agents in memory at the root and in the thread the send started, saving neither", () => {
  const h = mount();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertText("hello");
  });
  h.submit();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  // The root keeps the follow-up in memory; the send saves only the empty stub.
  expect(h.input()).toHaveValue("@Honey ");
  expect(readView("scope", "draft:channel", "")).toEqual(emptied);
  // The thread has no draft until the user acts there.
  expect(viewRevision("scope", "draft:channel:thread:channel-id")).toBeNull();
  h.retarget({
    threadRootId: "channel-id",
    threadSeed: startedSeed([first.pubkey]),
  });
  expect(h.input()).toHaveValue("@Honey ");
  expect(
    within(screen.getByRole("region", { name: "Explicit mentions" })).getByRole(
      "button",
      { name: `Remove mention Honey ${first.pubkey}` },
    ),
  ).toBeVisible();
  expect(viewRevision("scope", "draft:channel:thread:channel-id")).toBeNull();
  // A reply there keeps its follow-up in memory too, and saves only the stub.
  h.submit();
  expect(h.messages.reply.mock.calls[0]?.[3]).toEqual([first.pubkey]);
  expect(h.input()).toHaveValue("@Honey ");
  expect(readView("scope", "draft:channel:thread:channel-id", "")).toEqual(
    emptied,
  );
});

it("seeds a channel composer from the viewer's latest top-level message once its window is ready, without saving", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const own = (id: string, mentions: readonly string[], extra = {}) =>
    editableMessage({
      id: id.repeat(64),
      authorId: viewer,
      mentions,
      ...extra,
    });
  expect(h.input()).toHaveValue("");
  h.setRows([
    own("1", [second.pubkey]),
    own("2", [first.pubkey]),
    // Neither another author's message nor the viewer's thread reply counts,
    // nor the Huddle and membership rows the viewer signs.
    editableMessage({ id: "3".repeat(64), mentions: [second.pubkey] }),
    own("4", [second.pubkey], { threadRootId: "1".repeat(64) }),
    own("5", [], { huddle: { room: "room", state: "started" } }),
    own("6", [], {
      membership: { type: "member_joined", actor: viewer, target: viewer },
    }),
  ]);
  expect(h.input()).toHaveValue("@Honey ");
  expect(viewRevision("scope", "draft:channel")).toBeNull();
  // Typing saves an ordinary draft with the seeded recipient.
  h.fill("@Honey please");
  act(() => h.input().blur());
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: "@Honey please",
  });
});

it("ends the remembered chain at the root when the viewer's latest message tagged no agent, replacing its own prefill", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const own = (id: string, mentions: readonly string[]) =>
    editableMessage({ id: id.repeat(64), authorId: viewer, mentions });
  h.setRows([own("1", [first.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  // An untagged later message of the viewer's lands, e.g. sent elsewhere.
  h.setRows([own("1", [first.pubkey]), own("2", [])]);
  expect(h.input()).toHaveValue("");
  expect(viewRevision("scope", "draft:channel")).toBeNull();
  // A removed chip stays removed until the composer is shown again.
  h.setRows([own("1", [first.pubkey]), own("2", []), own("3", [first.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  act(() => h.input().removeRecipient(first.pubkey));
  h.fill("");
  expect(h.input()).toHaveValue("");
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("@Honey ");
});

/** A plugin default that answers `lead` for the "channel" conversation. */
function pluginDefault(initial?: string) {
  let lead = initial;
  const listeners = new Set<() => void>();
  const entry: Contribution<ComposerDefault> = {
    id: "lead",
    key: "test/lead",
    pluginId: "test",
    revision: "1",
    recipient: (channelId) => (channelId === "channel" ? lead : undefined),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const none: readonly never[] = [];
  const entries = [entry];
  return {
    extensions: {
      tools: { snapshot: () => none, subscribe: () => () => {} },
      inline: { snapshot: () => none, subscribe: () => () => {} },
      composerDefaults: { snapshot: () => entries, subscribe: () => () => {} },
    },
    answer(next: string | undefined) {
      act(() => {
        lead = next;
        for (const listener of listeners) listener();
      });
    },
  };
}

it("starts a channel composer addressed to a plugin's default, whoever the viewer's latest message tagged", () => {
  const viewer = "e".repeat(64);
  const lead = pluginDefault();
  const h = mount({ extensions: lead.extensions }, undefined, viewer);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const own = (id: string, mentions: readonly string[]) =>
    editableMessage({ id: id.repeat(64), authorId: viewer, mentions });
  // Before the plugin answers, the history seeds as before.
  h.setRows([own("1", [first.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  // Its answer, arriving later (its records load), replaces that prefill.
  lead.answer(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
  // The viewer's latest top-level message tagged no one: the default stays.
  h.setRows([own("1", [first.pubkey]), own("2", [])]);
  expect(h.input()).toHaveValue("@Bea ");
  expect(viewRevision("scope", "draft:channel")).toBeNull();
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("@Bea ");
  // A send that tagged no one leaves the next message addressed to it again.
  act(() => h.input().removeRecipient(second.pubkey));
  h.fill("FYI pushed back the sync");
  h.submit();
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([]);
  expect(h.input()).toHaveValue("@Bea ");
  // A saved draft keeps its own recipients, even with no tag.
  act(() => h.input().removeRecipient(second.pubkey));
  h.fill("Just for people");
  act(() => h.input().blur());
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("Just for people");
  // Thread replies seed from their thread, never from the default.
  h.retarget({
    threadRootId: "channel-id",
    threadSeed: startedSeed([first.pubkey]),
  });
  expect(h.input()).toHaveValue("@Honey ");
});

it("tags a plugin's default only once it is a member with a known name", () => {
  const outsider = "f".repeat(64);
  const lead = pluginDefault(outsider);
  const h = mount({ extensions: lead.extensions });
  h.setProfiles(
    new Map([
      [outsider, { name: "Outsider", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("");
  lead.answer(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
});

it("tags a plugin's default only into a draft holding nothing the viewer put in or edited", () => {
  const viewer = "e".repeat(64);
  const lead = pluginDefault();
  const h = mount({ extensions: lead.extensions }, undefined, viewer);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  h.setRows([
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
    }),
  ]);
  expect(h.input()).toHaveValue("@Honey ");
  // The viewer clears the history seed before the plugin answers.
  h.fill("");
  lead.answer(second.pubkey);
  expect(h.input()).toHaveValue("");
  // Shown again, the empty draft takes the default.
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("@Bea ");
});

it("keeps a plugin's default out of a draft holding only a GIF", () => {
  writeView("scope", "draft:channel", {
    text: "",
    recipients: [],
    gifs: ["![Party](https://example.org/party.gif)"],
  });
  const lead = pluginDefault(second.pubkey);
  const h = mount({ extensions: lead.extensions });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("");
  lead.answer(first.pubkey);
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("");
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    recipients: [],
  });
});

it("keeps a plugin's default out of a draft holding only an attachment", async () => {
  const key = keypair();
  const lead = pluginDefault(key.pubkey);
  const h = await mountUploadComposer({
    members: [key.pubkey],
    profiles: [
      signed(key, {
        kind: 0,
        content: JSON.stringify({ name: "Honey", is_agent: true }),
        tags: [],
      }),
    ],
    extensions: lead.extensions,
  });
  await act(() => h.owner.session.profiles.ensure([key.pubkey]));
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  act(() => h.input().removeRecipient(key.pubkey));
  h.fill("");
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() =>
    expect(within(h.form()).getByText("notes.txt")).toBeVisible(),
  );
  h.present(false);
  h.present(true);
  lead.answer(key.pubkey);
  expect(h.input()).toHaveValue("");
});

it("follows a plugin's later answers in its own untouched prefill", () => {
  const lead = pluginDefault(second.pubkey);
  const h = mount({ extensions: lead.extensions });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("@Bea ");
  // The Lead changes while the channel stays open.
  lead.answer(first.pubkey);
  expect(h.input()).toHaveValue("@Honey ");
  // The plugin no longer answers: its prefill is withdrawn.
  lead.answer(undefined);
  expect(h.input()).toHaveValue("");
  lead.answer(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
  expect(viewRevision("scope", "draft:channel")).toBeNull();
  // Once the viewer edits the draft, it is theirs.
  h.fill("@Bea thanks");
  lead.answer(first.pubkey);
  expect(h.input()).toHaveValue("@Bea thanks");
});

it("starts a workspace's thread composer addressed to its composerDefault, whoever the viewer's latest reply tagged", () => {
  const h = mount({
    threadRootId: "channel-id",
    threadSeed: startedSeed([first.pubkey]),
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  // Outside a workspace, a thread seeds from the viewer's latest reply.
  expect(h.input()).toHaveValue("@Honey ");
  h.setWorkspaceDefault(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
  expect(viewRevision("scope", "draft:channel:thread:channel-id")).toBeNull();
  // The viewer's latest reply tagged no one: the default stays.
  h.retarget({ threadSeed: startedSeed([]) });
  expect(h.input()).toHaveValue("@Bea ");
  // The page's task gets another agent while the page stays open.
  h.setWorkspaceDefault(first.pubkey);
  expect(h.input()).toHaveValue("@Honey ");
  // The page clears its default while the workspace stays: the untouched
  // prefill is withdrawn, and a later default tags again.
  h.holdReplies(false);
  h.setWorkspaceDefault(undefined);
  expect(h.input()).toHaveValue("");
  h.setWorkspaceDefault(first.pubkey);
  expect(h.input()).toHaveValue("@Honey ");
  // A reply that tagged no one leaves the next one addressed to it again.
  act(() => h.input().removeRecipient(first.pubkey));
  h.fill("FYI for people");
  h.submit();
  expect(h.messages.reply.mock.calls.at(-1)?.[3]).toEqual([]);
  expect(h.input()).toHaveValue("@Honey ");
  // Once the viewer edits the draft, it is theirs.
  h.fill("@Honey thanks");
  h.setWorkspaceDefault(second.pubkey);
  expect(h.input()).toHaveValue("@Honey thanks");
});

it("tags a workspace's composerDefault only once it is a member with a known name", () => {
  const outsider = "f".repeat(64);
  const h = mount({ threadRootId: "channel-id" });
  h.setProfiles(
    new Map([
      [outsider, { name: "Outsider", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  h.setWorkspaceDefault(outsider);
  expect(h.input()).toHaveValue("");
  h.setWorkspaceDefault(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
});

it("puts a workspace's composerDefault in its own Solo chat's pill", () => {
  const { h } = mountSoloChat([first.pubkey, second.pubkey]);
  // Outside a workspace, the pill takes the chat's usable agents.
  expect(pillNamed("Ada, Bea")).toBeInTheDocument();
  h.setWorkspaceDefault(second.pubkey);
  expect(pillNamed("Bea")).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
});

it("prefers a workspace's composerDefault to a plugin's in its channel composer", () => {
  const lead = pluginDefault(first.pubkey);
  const h = mount({ extensions: lead.extensions });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("@Honey ");
  h.setWorkspaceDefault(second.pubkey);
  expect(h.input()).toHaveValue("@Bea ");
});

it("keeps a plugin's later answers out of a scheduled message being edited", () => {
  const lead = pluginDefault(second.pubkey);
  const h = mount({ extensions: lead.extensions });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("@Bea ");
  // The scheduled message reads exactly as the plugin's prefill did.
  const at = Math.floor(Date.now() / 1000) + 3600;
  act(() =>
    requestScheduledEdit({
      id: "a".repeat(32),
      eventId: "e",
      createdAt: at - 3600,
      generation: 1,
      state: "pending",
      sendAt: at,
      channelId: "channel",
      message: {
        id: "m",
        pubkey: "p",
        created_at: at,
        kind: 9,
        tags: [
          ["h", "channel"],
          ["p", second.pubkey],
        ],
        content: "@Bea ",
      },
    }),
  );
  expect(screen.getByText(/Editing message scheduled for/)).toBeInTheDocument();
  const scheduled = h.input().value;
  lead.answer(first.pubkey);
  expect(h.input()).toHaveValue(scheduled);
  lead.answer(undefined);
  expect(h.input()).toHaveValue(scheduled);
});

it.each([
  ["the default first", [first.pubkey, second.pubkey]],
  ["the default second", [second.pubkey, first.pubkey]],
])(
  "replaces a history seed that tags others too with a plugin's default (%s)",
  (_order, mentions) => {
    const viewer = "e".repeat(64);
    const lead = pluginDefault();
    const h = mount({ extensions: lead.extensions }, undefined, viewer);
    h.setProfiles(
      new Map([
        [first.pubkey, { name: "Honey", isAgent: true }],
        [second.pubkey, { name: "Bea", isAgent: true }],
      ]),
    );
    h.setRows([
      editableMessage({ id: "1".repeat(64), authorId: viewer, mentions }),
    ]);
    expect(h.input().value).toMatch(/^@(Honey @Bea|Bea @Honey) $/);
    lead.answer(first.pubkey);
    expect(h.input()).toHaveValue("@Honey ");
  },
);

it("ends the remembered chain when the viewer's latest message tagged only people, once their profiles are known", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const own = (id: string, mentions: readonly string[]) =>
    editableMessage({ id: id.repeat(64), authorId: viewer, mentions });
  h.setRows([own("1", [first.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  // A later message tagging an unknown key waits for its profile.
  h.setRows([own("1", [first.pubkey]), own("2", [second.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Pat" }],
    ]),
  );
  expect(h.input()).toHaveValue("");
  expect(viewRevision("scope", "draft:channel")).toBeNull();
});

it("completes a seed taken from partial agent evidence as the other agents' names arrive", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  h.setRows([
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey, second.pubkey],
    }),
  ]);
  expect(h.input()).toHaveValue("@Honey ");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("@Honey @Bea ");
  // Settled evidence seeds once: the user's edit is kept afterwards.
  h.fill("@Honey @Bea hi");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("@Honey @Bea hi");
});

it("keeps a partial-evidence seed the user cleared, and seeds from a newer message", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  const both = new Map<string, Profile>([
    [first.pubkey, { name: "Honey", isAgent: true }],
    [second.pubkey, { name: "Bea", isAgent: true }],
  ]);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const sent = editableMessage({
    id: "1".repeat(64),
    authorId: viewer,
    mentions: [first.pubkey, second.pubkey],
  });
  h.setRows([sent]);
  expect(h.input()).toHaveValue("@Honey ");
  // One edit to empty (Select All → Delete) settles this message's seed.
  h.fill("");
  expect(h.input()).toHaveValue("");
  h.setProfiles(both);
  expect(h.input()).toHaveValue("");
  // A newer message of the viewer's, sent from another device, still seeds.
  h.setRows([
    sent,
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
    }),
  ]);
  expect(h.input()).toHaveValue("@Bea ");
});

it("seeds over the follow-up a send leaves once a newer message of the viewer's lands", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const own = (id: string, mentions: readonly string[]) =>
    editableMessage({ id: id.repeat(64), authorId: viewer, mentions });
  h.setRows([own("1", [first.pubkey])]);
  expect(h.input()).toHaveValue("@Honey ");
  // Typing closes seeding for this showing, including for a message of the
  // viewer's that lands from another device meanwhile.
  act(() => {
    h.input().setSelectionRange(7, 7);
    h.commands().insertText("hello");
  });
  expect(h.input()).toHaveValue("@Honey hello");
  h.setRows([own("1", [first.pubkey]), own("2", [second.pubkey])]);
  expect(h.input()).toHaveValue("@Honey hello");
  // The send replaces the typed draft with the composer's own follow-up,
  // which holds over that message until the sent one lands.
  h.submit();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  expect(h.input()).toHaveValue("@Honey ");
  h.setRows([
    own("1", [first.pubkey]),
    own("2", [second.pubkey]),
    own("3", [first.pubkey]),
  ]);
  expect(h.input()).toHaveValue("@Honey ");
  // A newer message of the viewer's, sent elsewhere, seeds over that follow-up.
  h.setRows([
    own("1", [first.pubkey]),
    own("2", [second.pubkey]),
    own("3", [first.pubkey]),
    own("4", [second.pubkey]),
  ]);
  expect(h.input()).toHaveValue("@Bea ");
  expect(readView("scope", "draft:channel", "")).toEqual(emptied);
});

it("seeds from history over a follow-up an earlier release saved as the draft, until the first save replaces it", () => {
  const viewer = "e".repeat(64);
  const legacy = followupDraft([{ pubkey: first.pubkey, name: "Honey" }]);
  writeView("scope", "draft:channel", legacy);
  const h = mount({}, undefined, viewer);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const own = (id: string, mentions: readonly string[]) =>
    editableMessage({ id: id.repeat(64), authorId: viewer, mentions });
  // The chain ended on another device: the saved follow-up is not restored.
  h.setRows([own("1", [])]);
  expect(h.input()).toHaveValue("");
  h.setRows([own("1", []), own("2", [second.pubkey])]);
  expect(h.input()).toHaveValue("@Bea ");
  expect(readView("scope", "draft:channel", "")).toEqual(legacy);
  act(() => {
    h.input().setSelectionRange(5, 5);
    h.commands().insertText("hello");
  });
  expect(h.input()).toHaveValue("@Bea hello");
  act(() => h.input().blur());
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: "@Bea hello",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 0, end: 4 }],
  });
  // A tag the user typed, saved with its editor snapshot, is their draft.
  h.unmount();
  writeView("scope", "draft:channel", typedDraft(legacy));
  const typed = mount({}, undefined, viewer);
  typed.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  typed.setRows([own("1", []), own("2", [second.pubkey])]);
  expect(typed.input()).toHaveValue("@Honey ");
});

it("places the caret after a seed that lands while the composer is unfocused", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  // The composer was focused once, so a later focus request keeps its caret.
  act(() => h.input().focus());
  act(() => h.input().blur());
  h.setRows([
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
    }),
  ]);
  expect(h.input()).toHaveValue("@Honey ");
  expect(h.input()).not.toHaveFocus();
  h.retarget({ focusRequest: 1 });
  expect(h.input()).toHaveFocus();
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([7, 7]);
});

it("does not seed a channel composer until its window is ready", () => {
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const rows = [
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
    }),
  ];
  const withStatus = (status: "loading" | "ready") =>
    h.retarget({
      session: {
        ...h.session,
        channels: {
          ...h.session.channels,
          window: () => ({ status, rows }),
        },
      } as unknown as RelaySession,
    });
  withStatus("loading");
  expect(h.input()).toHaveValue("");
  withStatus("ready");
  expect(h.input()).toHaveValue("@Honey ");
});

const honeyAgent: ReadonlyMap<string, Profile> = new Map([
  [first.pubkey, { name: "Honey", isAgent: true }],
]);
const removeHoney = () =>
  fireEvent.click(
    screen.getByRole("button", {
      name: `Remove mention Honey ${first.pubkey}`,
    }),
  );

it("seeds an untouched thread composer from the viewer's latest message without saving", () => {
  const stored = localStorage.length;
  const h = mount({
    threadRootId: "root",
    threadSeed: editableMessage({ mentions: [first.pubkey, second.pubkey] }),
  });
  h.setProfiles(
    new Map<string, Profile>([...honeyAgent, [second.pubkey, { name: "Pat" }]]),
  );
  expect(h.input()).toHaveValue("@Honey ");
  const recipients = screen.getByRole("region", { name: "Explicit mentions" });
  expect(within(recipients).getAllByRole("button")).toHaveLength(1);
  expect(
    within(recipients).getByRole("button", {
      name: `Remove mention Honey ${first.pubkey}`,
    }),
  ).toBeVisible();
  expect(viewRevision("scope", "draft:channel:thread:root")).toBeNull();
  expect(localStorage.length).toBe(stored);
  const editor = h.input();
  act(() => {
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
    h.commands().insertText("hi");
  });
  expect(h.input()).toHaveValue("@Honey hi");
  act(() => editor.blur());
  expect(readView("scope", "draft:channel:thread:root", "")).toMatchObject({
    text: "@Honey hi",
    recipients: [{ pubkey: first.pubkey, name: "Honey", start: 0, end: 6 }],
  });
});

it("removing the seeded mention saves an untagged draft so reopening the thread does not reseed", () => {
  const threadSeed = editableMessage({ mentions: [first.pubkey] });
  const h = mount({ threadRootId: "root", threadSeed });
  h.setProfiles(honeyAgent);
  expect(h.input()).toHaveValue("@Honey ");
  // Removing the chip leaves its plain text; the saved draft is what sticks.
  removeHoney();
  expect(h.input()).toHaveValue("@Honey ");
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
  h.retarget({ threadRootId: "other", threadSeed: undefined });
  expect(readView("scope", "draft:channel:thread:root", "")).toMatchObject({
    text: "@Honey ",
    recipients: [],
  });
  h.retarget({ threadRootId: "root", threadSeed });
  expect(h.input()).toHaveValue("@Honey ");
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
});

it("keeps a saved thread draft over the viewer's latest mentions", () => {
  writeView("scope", "draft:channel:thread:root", "Already typed");
  const h = mount({
    threadRootId: "root",
    threadSeed: editableMessage({ mentions: [first.pubkey] }),
  });
  h.setProfiles(honeyAgent);
  expect(h.input()).toHaveValue("Already typed");
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
});

it("does not seed a thread when Remember mentioned agents is off", () => {
  setRememberAgentsPreference(false);
  try {
    const h = mount({
      threadRootId: "root",
      threadSeed: editableMessage({ mentions: [first.pubkey] }),
    });
    h.setProfiles(honeyAgent);
    expect(h.input()).toHaveValue("");
  } finally {
    setRememberAgentsPreference(true);
  }
});

it("seeds when the thread finishes loading after the composer mounted", () => {
  const h = mount({ threadRootId: "root" });
  h.setProfiles(honeyAgent);
  expect(h.input()).toHaveValue("");
  h.retarget({ threadSeed: editableMessage({ mentions: [first.pubkey] }) });
  expect(h.input()).toHaveValue("@Honey ");
  expect(viewRevision("scope", "draft:channel:thread:root")).toBeNull();
});

it("seeds when the profiles arrive after the thread loaded into a mounted composer", async () => {
  // The profile subscription goes live with `threadSeed`, not at mount.
  const h = mount({ threadRootId: "root" });
  h.retarget({ threadSeed: editableMessage({ mentions: [first.pubkey] }) });
  expect(h.input()).toHaveValue("");
  h.setProfiles(honeyAgent);
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  expect(viewRevision("scope", "draft:channel:thread:root")).toBeNull();
});

it("keeps a partial-evidence thread seed the user cleared as the names arrive", () => {
  const h = mount({
    threadRootId: "root",
    threadSeed: editableMessage({ mentions: [first.pubkey, second.pubkey] }),
  });
  h.setProfiles(honeyAgent);
  expect(h.input()).toHaveValue("@Honey ");
  h.fill("");
  expect(h.input()).toHaveValue("");
  h.setProfiles(
    new Map<string, Profile>([
      ...honeyAgent,
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  expect(h.input()).toHaveValue("");
});

it("does not seed a thread whose message notified only people", () => {
  const h = mount({
    threadRootId: "root",
    threadSeed: editableMessage({ mentions: [second.pubkey] }),
  });
  h.setProfiles(new Map([[second.pubkey, { name: "Pat" }]]));
  expect(h.input()).toHaveValue("");
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
});

it("seeds once the agent inventory classifies the agent, and never after the composer is touched", async () => {
  const h = mount({
    threadRootId: "root",
    threadSeed: editableMessage({ mentions: [first.pubkey] }),
  });
  h.setLibrary([], "idle");
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  expect(h.input()).toHaveValue("");
  h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  expect(viewRevision("scope", "draft:channel:thread:root")).toBeNull();
  removeHoney();
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
  h.setLibrary([], "idle");
  h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
  expect(h.input()).toHaveValue("@Honey ");
  expect(screen.queryByRole("button", { name: /^Remove mention/ })).toBeNull();
});

it("opt-out changes future prefills, not the current draft, and re-enable revives nothing", () => {
  const h = mount();
  vi.spyOn(h.session.profiles, "snapshot").mockReturnValue(
    new Map([[second.pubkey, { name: "Honey", isAgent: true }]]),
  );
  act(() => {
    h.commands().insertMention(second);
  });
  h.submit();
  expect(h.input()).toHaveValue("@Honey ");
  setRememberAgentsPreference(false);
  expect(h.input()).toHaveValue("@Honey ");
  h.submit();
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
  expect(h.input()).toHaveValue("");
  setRememberAgentsPreference(true);
  expect(h.input()).toHaveValue("");
});

function mountBerdDraft(defaultMention?: { pubkey: string; name: string }) {
  const submit = vi.fn();
  const h = mount({
    submission: {
      draftKey: "new-chat",
      locked: false,
      disabled: false,
      submit,
    },
    ownSoloConversation: true,
    soloConversation: true,
    requireMention: true,
    ...(defaultMention ? { defaultMention } : {}),
  });
  h.setLibrary([
    { pubkey: first.pubkey, name: "Explicit" },
    { pubkey: second.pubkey, name: "Selected" },
  ]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Explicit", isAgent: true }],
      [second.pubkey, { name: "Selected", isAgent: true }],
    ]),
  );
  // A Solo chat: personal sends are admitted while its label holds.
  Object.assign(h.session, {
    channels: {
      ...h.session.channels,
      list: () => soloList,
    },
  });
  return { h, submit };
}

it("seeds a Berd draft's pill with the default agent once, never its text", async () => {
  const { h, submit } = mountBerdDraft({
    pubkey: second.pubkey,
    name: "Selected",
  });
  // The default agent arrives in the pill; the draft text stays empty.
  expect(
    await screen.findByRole("status", {
      name: "Sending to Selected. Change agents",
    }),
  ).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
  expect(h.commands().recipients).toEqual([]);
  // Typing and clearing leaves it alone: it was seeded once and stays held.
  h.fill("hello");
  h.fill("");
  expect(h.input()).toHaveValue("");
  expect(
    screen.getByRole("status", { name: "Sending to Selected. Change agents" }),
  ).toBeInTheDocument();
  h.fill("hello");
  await choicesLoaded();
  h.submit();
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "hello", recipients: [] }),
    expect.objectContaining({ prepareForSend: expect.any(Function) }),
    [{ pubkey: second.pubkey, name: "Selected" }],
    {},
    {},
    await modelStorage.transactModelPicks(
      "scope",
      ["solo:model-picks:channel"],
      (tx) => tx.version("solo:model-picks:channel"),
    ),
  );
});

it("a Berd draft with nobody addressed needs a tag to send", async () => {
  const { h, submit } = mountBerdDraft();
  const send = screen.getByRole("button", { name: "Send message" });
  // Nothing seeds the pill, and Enter explains even an empty draft.
  expect(h.input()).toHaveValue("");
  fireEvent.keyDown(h.input(), { key: "Enter" });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Choose an agent to send",
  );
  h.fill("no agent here");
  expect(h.input()).toHaveValue("no agent here");
  // Enter and native form submission obey the same rule, not just the button.
  fireEvent.keyDown(h.input(), { key: "Enter" });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Choose an agent to send",
  );
  h.submit();
  expect(submit).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("no agent here");
  // Still focusable, so its tooltip explains why.
  expect(send).toHaveAttribute("aria-disabled", "true");
  await userEvent.hover(send);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Choose an agent to send",
  );
  await userEvent.unhover(send);
  // An inline mention addresses the agent and enables sending.
  act(() => {
    h.commands().insertMention(first);
  });
  expect(send).not.toHaveAttribute("aria-disabled");
  // Picking an agent in the pill does too, once the mention is gone.
  h.fill("no agent here");
  expect(send).toHaveAttribute("aria-disabled", "true");
  act(() => h.commands().audience?.only([second]));
  expect(send).not.toHaveAttribute("aria-disabled");
});

const pillSendingTo = (names: string) =>
  screen.getByRole("status", { name: `Sending to ${names}. Change agents` });

function mountNewSoloChat(name: string, pubkey: string) {
  const h = mount({
    submission: {
      draftKey: "new-chat",
      locked: false,
      disabled: false,
      submit: vi.fn(),
    },
    ownSoloConversation: true,
    soloConversation: true,
    requireMention: true,
    defaultMention: { pubkey, name },
  });
  h.setLibrary([
    { pubkey: first.pubkey, name: "Cached" },
    { pubkey: second.pubkey, name: "Saved" },
  ]);
  Object.assign(h.session, {
    channels: { ...h.session.channels, list: () => soloList },
  });
  return h;
}

it("puts the default agent in a new chat's pill, never the text or a saved draft", async () => {
  const h = mountNewSoloChat("Cached", first.pubkey);
  await waitFor(() => expect(pillSendingTo("Cached")).toBeInTheDocument());
  expect(h.input()).toHaveValue("");
  expect(readView("scope", "new-chat", null)).toBeNull();
  // A new default doesn't swap the pill on screen.
  h.retarget({ defaultMention: { pubkey: second.pubkey, name: "Saved" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pillSendingTo("Cached")).toBeInTheDocument();
  // Shown again untouched, it holds the current default.
  h.retarget({ shown: false });
  h.retarget({ shown: true });
  await waitFor(() => expect(pillSendingTo("Saved")).toBeInTheDocument());
  expect(readView("scope", "new-chat", null)).toBeNull();
});

it("keeps an agent the viewer picked in a new chat's pill across showing again and remounting", async () => {
  const h = mountNewSoloChat("Cached", first.pubkey);
  await waitFor(() => expect(pillSendingTo("Cached")).toBeInTheDocument());
  act(() =>
    h.commands().audience?.only([{ pubkey: second.pubkey, name: "Saved" }]),
  );
  h.retarget({ defaultMention: { pubkey: first.pubkey, name: "Cached" } });
  h.retarget({ shown: false });
  h.retarget({ shown: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pillSendingTo("Saved")).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
  h.unmount();
  mountNewSoloChat("Cached", first.pubkey);
  await waitFor(() => expect(pillSendingTo("Saved")).toBeInTheDocument());
});

it("an untouched new chat's pill holds the current default after a remount", async () => {
  const before = mountNewSoloChat("Cached", first.pubkey);
  await waitFor(() => expect(pillSendingTo("Cached")).toBeInTheDocument());
  // The viewer leaves before the account's main agent arrives.
  before.unmount();
  mountNewSoloChat("Saved", second.pubkey);
  await waitFor(() => expect(pillSendingTo("Saved")).toBeInTheDocument());
});

it.each([{}])(
  "disables a nonmember channel composer and follows membership changes: %j",
  (destination) => {
    const h = mount(destination);
    const rows: readonly never[] = [];
    const listeners = new Set<() => void>();
    let list: ReturnType<RelaySession["channels"]["list"]> = {
      status: "ready",
      channels: [],
    };
    h.retarget({
      session: {
        ...h.session,
        channels: {
          window: () => ({
            channelId: "channel",
            status: "idle",
            rows,
            hasMore: true,
            loadingOlder: false,
            error: undefined,
          }),
          subscribeWindow: () => () => {},
          ensureList() {},
          ensure() {},
          loadOlder() {},
          list: () => list,
          get: () => ({ id: "channel", name: "Public", readOnly: true }),
          subscribeList: (listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        } as RelaySession["channels"],
      },
    });
    expect(h.input()).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(h.input(), { key: "Enter" });
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(h.messages.reply).not.toHaveBeenCalled();
    act(() => {
      list = { status: "ready", channels: [{ id: "channel", name: "Joined" }] };
      for (const listener of listeners) listener();
    });
    expect(h.input()).not.toHaveAttribute("aria-disabled", "true");
    act(() => {
      list = { status: "ready", channels: [] };
      for (const listener of listeners) listener();
    });
    expect(h.input()).toHaveAttribute("aria-disabled", "true");
  },
);

it("keeps inline recipient identity and source stable through directory collision changes", async () => {
  const h = mount();
  const listeners = new Set<() => void>();
  let identities = [first, second];
  const provider = createAgentDirectory();
  const names = bindNames(
    {
      profiles: h.session.profiles,
      agentLibrary: {
        snapshot: () => ({ status: "ready", definitions: [], identities }),
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        refresh: async () => {},
        retain: () => () => {},
      },
    },
    { snapshot: () => [provider], subscribe: () => () => {} },
  );
  h.retarget({ session: { ...h.session, names } });
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  const chips = () => within(h.input()).getAllByRole("img");
  const labels = () => chips().map((chip) => chip.textContent);
  expect(labels()).toEqual(["@Honey · rcaj", "@Honey · 04hu"]);
  const source = h.input().value;
  act(() => {
    identities = [first, { ...second, name: "Renamed Honey" }];
    for (const notify of listeners) notify();
  });
  // Labels follow live facts; authored source and recipients do not change.
  expect(names.resolve(second.pubkey)).toBe("Renamed Honey");
  expect(labels()).toEqual(["@Honey", "@Renamed Honey"]);
  expect(h.input()).toHaveValue(source);
  act(() => {
    identities = [first, second];
    for (const notify of listeners) notify();
  });
  expect(names.lookup(first.pubkey)?.qualifier).toBeTruthy();
  expect(labels()).toEqual(["@Honey · rcaj", "@Honey · 04hu"]);
  h.input().setSelectionRange(7, 13);
  act(() => h.commands().insertText(""));
  // Removing a selected chip does not remove the other channel member from naming scope.
  expect(labels()).toEqual(["@Honey · rcaj"]);
  h.submit();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  h.unmount();
  names.dispose();
});

it.each([false, true])(
  "names a removed person outside an untyped channel without enrolling anyone (mixed native=%s)",
  async (mixed) => {
    const viewer = keypair(),
      relay = keypair();
    const scope = `https://relay.example.test:${viewer.pubkey}`;
    const native = localAgentsFixture([
      { ...localAgent, pubkey: second.pubkey, owner: viewer.pubkey },
    ]);
    let members = [viewer.pubkey, first.pubkey];
    let time = 1700000000;
    const sign = vi.fn(async (template: EventTemplate) =>
      signed(viewer, template),
    );
    const publish = vi.fn(async () => {});
    const readLibrary = vi.fn(async () => ({
      definitions: [],
      identities: [],
    }));
    const owner = createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        scope: "https://relay.example.test",
        media: () => undefined,
        query: async (filters) =>
          filters.flatMap((filter) =>
            filter.kinds?.includes(39002)
              ? [roster(relay, "channel", members, time)]
              : filter.kinds?.includes(39000)
                ? [metadata(relay, "channel", "General")]
                : [],
          ),
        readAgentLibrary: readLibrary,
        writer: { kinds: [9, 9000], sign, publish },
      },
      { outboxStorage: { load: () => [], save() {} }, agentChoices: native },
    );
    const refresh = () =>
      owner.session.read(
        [
          { kinds: [39002], "#d": ["channel"], limit: 1 },
          { kinds: [39000], "#d": ["channel"], limit: 1 },
        ],
        { fresh: true },
      );
    await refresh();
    const h = mount({ session: owner.session, scope }, native);
    try {
      fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
      if (mixed)
        fireEvent.click(screen.getByRole("button", { name: "Second Honey" }));
      const draft = h.input().value;
      members = [viewer.pubkey];
      time++;
      await act(refresh);
      // An untyped channel is an ordinary channel: a removed recipient is now
      // outside it, and the strip says so. This viewer can't add members, so
      // the agent is named there too. Nothing enrolls or sends meanwhile.
      expect(
        [
          ...outsideNotice().querySelectorAll<HTMLElement>(
            "[data-outside-person]",
          ),
        ].map((row) => row.dataset.outsidePerson),
      ).toEqual(mixed ? [first.pubkey, second.pubkey] : [first.pubkey]);
      expect(h.input()).toHaveValue(draft);
      expect(sign).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(readLibrary).not.toHaveBeenCalled();
    } finally {
      h.unmount();
      owner.dispose();
    }
  },
);

it("retargets within a thread without losing its draft and sends the selected parent", () => {
  const h = mount({ threadRootId: "root" });
  h.fill("keep this draft");
  const input = h.input();
  h.retarget({ threadRootId: "root", replyParentId: "parent" });
  expect(h.input()).toBe(input);
  expect(h.input()).toHaveValue("keep this draft");
  fireEvent.keyDown(h.input(), { key: "Enter" });
  expect(h.messages.reply).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "root",
    "keep this draft",
    [],
    [],
    "parent",
  );
});
