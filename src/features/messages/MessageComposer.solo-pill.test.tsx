// @vitest-environment jsdom
import { MESSAGE_TOKENS_TAG, signedMessageTokenTags } from "./message-tokens";
import { Context } from "@deepseek-ai/cordis";
import { PluginRuntime } from "../../plugins/runtime";
import { ConversationService } from "../conversation/service";
import * as emojiPlugin from "../../bundled/emoji";
import { File as NodeFile } from "node:buffer";
import "@testing-library/jest-dom/vitest";
import { mentionHistory } from "./mention-history";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerAccessory,
  ComposerAccessoryProps,
  ComposerTool,
} from "../conversation/contracts";
import type { MentionRecipient } from "./mention-draft";
import { localAgentsFixture } from "../agents/local-testing";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { Agents } from "../agents/service";
import { MessageComposer } from "./MessageComposer";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { readView, writeView } from "../../shared/view-state";
import type { ComposerInputElement } from "./composer-dom";
import { setRememberAgentsPreference } from "./mention-preferences";
import { setDefaultAgent } from "../solo/default-agent";
import {
  first,
  noArchives,
  firstArchived,
  second,
  soloList,
  localAgent,
  choicesLoaded,
  mount,
  uploadDescriptor,
  deferred,
  attachmentFile,
  attachByPaste,
  mountUploadComposer,
  sessionAgents,
  editableMessage,
  mountSoloChat,
  pillNamed,
  folderChips,
  mountPendingMention,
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

it("waits for complete agent choices before seeding the pill with the agent last tagged in a Solo chat", () => {
  const viewer = "e".repeat(64);
  // The local agent is usable before the library holding the latest agent loads.
  const control = localAgentsFixture([
    { ...localAgent, pubkey: first.pubkey, name: "Ada" },
  ]);
  const h = mount(
    { scope: `https://relay.example.test:${"d".repeat(64)}` },
    control,
    viewer,
  );
  h.setLibrary([], "loading");
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => soloList },
    } as unknown as RelaySession,
  });
  h.setRows([
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
    }),
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
    }),
  ]);
  expect(h.input()).toHaveValue("");
  // Until the choices are complete the members aren't known as agents, so
  // there is no pill and nothing is seeded.
  expect(screen.queryByRole("status", { name: /Change agents/ })).toBeNull();
  h.setLibrary([{ pubkey: second.pubkey, name: "Bea" }]);
  expect(h.input()).toHaveValue("");
  expect(
    screen.getByRole("status", { name: "Sending to Bea. Change agents" }),
  ).toBeInTheDocument();
  expect(h.commands().recipients).toEqual([]);
  expect(h.commands().audience?.recipients).toEqual([
    { pubkey: second.pubkey, name: "Bea" },
  ]);
});

it("keeps remembered agents while typing during upload without taking focus when publication finishes", async () => {
  const key = keypair();
  const agent = { pubkey: key.pubkey, name: "Honey" };
  const h = await mountUploadComposer({
    members: [agent.pubkey],
    profiles: [
      signed(key, {
        kind: 0,
        content: JSON.stringify({ name: "Honey", is_agent: true }),
        tags: [],
      }),
    ],
    defaultMention: agent,
    requireMention: true,
  });
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  await act(() => h.owner.session.profiles.ensure([agent.pubkey]));
  attachByPaste(h.input(), attachmentFile());
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  const editor = screen.getByRole<ComposerInputElement>("textbox");
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
  await userEvent.type(editor, "next", { skipClick: true });
  const outside = document.createElement("input");
  document.body.append(outside);
  outside.focus();
  try {
    await act(async () => {
      h.uploadCalls[0]?.result.resolve(uploadDescriptor());
    });
    await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
    expect(outside).toHaveFocus();
    expect(h.input()).toHaveValue("@Honey next");
    fireEvent.click(h.send());
    await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
    expect(h.publish.mock.calls[1]?.[0].tags).toContainEqual([
      "p",
      agent.pubkey,
    ]);
  } finally {
    outside.remove();
  }
});

it("thread follow-ups retain every selected agent, honor removal and share the opt-out", async () => {
  const h = mount({}, undefined, first.pubkey);
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: first.name, isAgent: true }],
      [second.pubkey, { name: second.name, isAgent: true }],
    ]),
  );
  h.retarget({
    threadRootId: "root",
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        list: () => soloList,
      },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          members: [first.pubkey, second.pubkey],
        }),
        addAgents: vi.fn(),
      },
    } as unknown as RelaySession,
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
    h.commands().insertText("hello");
  });
  h.submit();
  const send = h.messages.reply;
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  await waitFor(() => expect(h.input()).toHaveValue("@Honey @Honey "));
  // Keep only the second agent for the next send.
  act(() => {
    h.input().removeRecipient(first.pubkey);
    h.commands().insertText("next");
  });
  h.submit();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
  expect(send.mock.calls.at(-1)?.[3]).toEqual([second.pubkey]);
  setRememberAgentsPreference(false);
  h.submit();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(h.input()).toHaveValue(""));
  setRememberAgentsPreference(true);
  expect(h.input()).toHaveValue("");
});

it("solo follow-ups keep every selected agent in the pill, never the text", async () => {
  const h = mount({}, undefined, first.pubkey);
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: first.name, isAgent: true }],
      [second.pubkey, { name: second.name, isAgent: true }],
    ]),
  );
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        list: () => soloList,
      },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          members: [first.pubkey, second.pubkey],
        }),
        addAgents: vi.fn(),
      },
    } as unknown as RelaySession,
  });
  const sendingTo = (names: string) =>
    screen.getByRole("status", { name: `Sending to ${names}. Change agents` });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
    h.commands().insertText("hello");
  });
  expect(sendingTo("Honey, Honey")).toBeInTheDocument();
  await choicesLoaded();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([
    first.pubkey,
    second.pubkey,
  ]);
  // Both agents stay selected in the pill for the next message; the text is empty.
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(sendingTo("Honey, Honey")).toBeInTheDocument();
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveAccessibleName("Edit message");
  fireEvent.keyDown(h.input(), { key: "Escape" });
  expect(h.input()).toHaveValue("");
  expect(sendingTo("Honey, Honey")).toBeInTheDocument();
  // A pick keeps only that agent for the next send.
  act(() => {
    h.commands().audience?.only([second]);
    h.commands().insertText("next");
  });
  expect(sendingTo("Honey")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(sendingTo("Honey")).toBeInTheDocument();
  // The pill is never emptied: an empty pick is ignored.
  act(() => h.commands().audience?.only([]));
  expect(sendingTo("Honey")).toBeInTheDocument();
  h.fill("again");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(3));
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
});

function mountSoloAgents(
  options: {
    main?: string;
    members?: readonly string[];
    archived?: () => boolean;
    agents?: Agents;
    refreshed?: readonly string[];
    /** Leave the pill to its own seed instead of picking Ada. */
    unpicked?: boolean;
  } = {},
) {
  if (options.main) setDefaultAgent("scope", options.main);
  const members = options.members ?? [first.pubkey, second.pubkey];
  const list = {
    ...soloList,
    channels: [{ ...soloList.channels[0], members }],
  };
  const h = mount({}, undefined, "viewer", options.agents);
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  h.retarget({
    soloConversation: true,
    session: {
      ...h.session,
      viewer: "viewer",
      channels: { ...h.session.channels, list: () => list },
      ...(options.archived && {
        archives: {
          snapshot: () => (options.archived?.() ? firstArchived : noArchives),
          subscribe: () => () => {},
          ensure: async () => {},
          refresh: async () => {},
          writable: false,
          supported: true,
          consent: vi.fn(),
          request: vi.fn(),
        },
      }),
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          channelType: "solo",
          members: options.refreshed ?? members,
        }),
        addAgents: vi.fn(),
      },
    } as unknown as RelaySession,
  });
  const ada = { pubkey: first.pubkey, name: "Ada" };
  const bea = { pubkey: second.pubkey, name: "Bea" };
  if (!options.unpicked) act(() => h.commands().audience?.only([ada]));
  const sendingTo = (names: string) =>
    screen.getByRole("status", { name: `Sending to ${names}. Change agents` });
  return { h, ada, bea, sendingTo };
}

it("a draft that opens with a tag is for that agent alone, and deleting the tag brings the pill's agents back", async () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents({ main: first.pubkey });
  act(() => h.commands().audience?.only([ada, bea]));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hello");
  });
  // The mentioned agent is the recipient; the pill's pair steps aside.
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.commands().recipients).toEqual([bea]);
  expect(h.commands().audience?.named).toBe(true);
  // Deleting the mention gives the pair back, as the pill showed it.
  h.fill("hello");
  expect(h.commands().recipients).toEqual([]);
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([
    ada.pubkey,
    bea.pubkey,
  ]);
});

it("a tag further in the draft joins the pill's agent", async () => {
  writeView("scope", "draft:channel", {
    text: "Plan this, then ask @Bea to build it",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 20, end: 24 }],
  });
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  expect(h.commands().audience?.named).toBe(false);
  // Both show as avatars: Ada from the pill, Bea from the text.
  expect(
    screen.getByRole("button", { name: `Remove agent Ada ${ada.pubkey}` }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: `Remove mention Bea ${bea.pubkey}` }),
  ).toBeVisible();
  expect(screen.getByRole("region", { name: "Sending to" })).toBeVisible();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([
    ada.pubkey,
    bea.pubkey,
  ]);
  // The pill keeps both for the follow-up.
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
});

it("with a tag further in, removing the pill's last agent sends to the tag alone, and removing the tag too brings the main agent", async () => {
  writeView("scope", "draft:channel", {
    text: "Only @Bea this time",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 5, end: 9 }],
  });
  const { h, ada, bea, sendingTo } = mountSoloAgents({ main: first.pubkey });
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  await h.user.click(
    screen.getByRole("button", { name: `Remove agent Ada ${ada.pubkey}` }),
  );
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.commands().recipients).toEqual([bea]);
  expect(h.input()).toHaveFocus();
  // Not refilled while the tag addresses the draft.
  expect(sendingTo("Bea")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(bea));
  expect(h.commands().recipients).toEqual([]);
  await waitFor(() => expect(sendingTo("Ada")).toBeInTheDocument());
});

it("a pill emptied for a later tag stays empty when the draft reopens, until the tag goes", async () => {
  writeView("scope", "draft:channel", {
    text: "Ask @Bea",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 4, end: 8 }],
  });
  const before = mountSoloAgents({ main: first.pubkey, unpicked: true });
  expect(before.sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => before.h.commands().audience?.toggle(before.ada));
  expect(before.sendingTo("Bea")).toBeInTheDocument();
  before.h.unmount();
  const { h, bea, sendingTo } = mountSoloAgents({
    main: first.pubkey,
    unpicked: true,
  });
  expect(h.commands().recipients).toEqual([bea]);
  expect(sendingTo("Bea")).toBeInTheDocument();
  // Without the tag, the main agent stands in again.
  act(() => h.commands().audience?.toggle(bea));
  await waitFor(() => expect(sendingTo("Ada")).toBeInTheDocument());
  expect(readView("scope", "draft:channel:agents", null)).toBeNull();
});

it("a reopened draft whose emptied pill still has its tag sends to the tag alone", async () => {
  writeView("scope", "draft:channel", {
    text: "Ask @Bea",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 4, end: 8 }],
  });
  writeView("scope", "draft:channel:agents", []);
  const { h, bea, sendingTo } = mountSoloAgents({
    main: first.pubkey,
    unpicked: true,
  });
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([bea.pubkey]);
});

it("removing an agent both the pill and a tag hold, while another tag remains, leaves only that tag", async () => {
  writeView("scope", "draft:channel", {
    text: "Ask @Ada and @Bea",
    recipients: [
      { pubkey: first.pubkey, name: "Ada", start: 4, end: 8 },
      { pubkey: second.pubkey, name: "Bea", start: 13, end: 17 },
    ],
  });
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  await h.user.click(
    screen.getByRole("button", { name: `Remove mention Ada ${ada.pubkey}` }),
  );
  expect(h.commands().recipients).toEqual([bea]);
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([bea.pubkey]);
});

it("with a tag further in that the pill also holds, removing its avatar removes it from both", () => {
  writeView("scope", "draft:channel", {
    text: "Then @Bea again",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 5, end: 9 }],
  });
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  act(() => h.commands().audience?.only([ada, bea]));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(bea));
  expect(h.commands().recipients).toEqual([]);
  expect(sendingTo("Ada")).toBeInTheDocument();
});

it("with a tag further in, the pill's last agent can go and the send reaches the tag alone", async () => {
  writeView("scope", "draft:channel", {
    text: "Only @Bea this time",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 5, end: 9 }],
  });
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  act(() => h.commands().audience?.toggle(ada));
  expect(sendingTo("Bea")).toBeInTheDocument();
  // A menu pick adds to the pill again, and the tag still joins.
  act(() => h.commands().audience?.toggle(ada));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(ada));
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([bea.pubkey]);
});

it("with Ada in the pill and the draft opening with Bea, a team of a later-tagged Cam reaches Cam alone", async () => {
  const third = "f".repeat(64);
  const cam = { pubkey: third, name: "Cam" };
  writeView("scope", "draft:channel", {
    text: "@Bea please ask @Cam",
    recipients: [
      { pubkey: second.pubkey, name: "Bea", start: 0, end: 4 },
      { ...cam, start: 16, end: 20 },
    ],
  });
  writeView("scope", "draft:channel:agents", [
    { pubkey: first.pubkey, name: "Ada" },
  ]);
  const { h, sendingTo } = mountSoloAgents({
    members: [first.pubkey, second.pubkey, third],
    unpicked: true,
  });
  h.setLibrary([first, second, cam]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
      [third, { name: "Cam", isAgent: true }],
    ]),
  );
  expect(sendingTo("Bea, Cam")).toBeInTheDocument();
  act(() => h.commands().audience?.only([cam]));
  // Bea's tag goes; Cam's stays further in, and Ada stays out.
  expect(h.input()).toHaveValue("please ask @Cam");
  expect(sendingTo("Cam")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([third]);
});

it("a tag further in can't take a full pill past 32 recipients", () => {
  const many = Array.from({ length: 33 }, (_, index) => ({
    pubkey: index.toString(16).padStart(64, "c"),
    name: `Agent ${index}`,
  }));
  writeView("scope", "draft:channel", {
    text: "Ask @Agent 32",
    recipients: [{ ...many[32], start: 4, end: 13 }],
  });
  writeView("scope", "draft:channel:agents", many.slice(0, 32));
  const { h } = mountSoloAgents({
    members: many.map((agent) => agent.pubkey),
    unpicked: true,
  });
  h.setLibrary(many);
  h.setProfiles(
    new Map(
      many.map((agent) => [agent.pubkey, { name: agent.name, isAgent: true }]),
    ),
  );
  expect(h.commands().audience?.recipients).toHaveLength(33);
  h.submit();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Choose at most 32 recipients",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
});

for (const [title, pill] of [
  ["the pill's only agent", ["Bea"]],
  ["one of the pill's agents", ["Bea", "Ada"]],
] as const)
  it(`removing ${title} from the tag opening the draft leaves only the other tag`, async () => {
    const third = "f".repeat(64);
    const cam = { pubkey: third, name: "Cam" };
    const agentsByName = {
      Ada: { pubkey: first.pubkey, name: "Ada" },
      Bea: { pubkey: second.pubkey, name: "Bea" },
    };
    writeView("scope", "draft:channel", {
      text: "@Bea please ask @Cam",
      recipients: [
        { pubkey: second.pubkey, name: "Bea", start: 0, end: 4 },
        { ...cam, start: 16, end: 20 },
      ],
    });
    writeView(
      "scope",
      "draft:channel:agents",
      pill.map((name) => agentsByName[name]),
    );
    const { h, bea, sendingTo } = mountSoloAgents({
      members: [first.pubkey, second.pubkey, third],
      unpicked: true,
    });
    h.setLibrary([first, second, cam]);
    h.setProfiles(
      new Map([
        [first.pubkey, { name: "Ada", isAgent: true }],
        [second.pubkey, { name: "Bea", isAgent: true }],
        [third, { name: "Cam", isAgent: true }],
      ]),
    );
    expect(sendingTo("Bea, Cam")).toBeInTheDocument();
    act(() => h.commands().audience?.toggle(bea));
    expect(h.input()).toHaveValue("please ask @Cam");
    // Bea leaves the pill too, and no agent the pill kept out comes back.
    expect(sendingTo("Cam")).toBeInTheDocument();
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([third]);
  });

it("unchecking the pill's only agent, which the text also tags, changes nothing", async () => {
  writeView("scope", "draft:channel", {
    text: "Ask @Ada now",
    recipients: [{ pubkey: first.pubkey, name: "Ada", start: 4, end: 8 }],
  });
  const { h, ada, sendingTo } = mountSoloAgents();
  expect(sendingTo("Ada")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(ada));
  // The pill keeps its last agent, so the tag stays with it.
  expect(h.input()).toHaveValue("Ask @Ada now");
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[1]).toBe("Ask @Ada now");
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([ada.pubkey]);
});

it("unchecking the pill's only agent, which the opening tag also names, changes nothing", async () => {
  writeView("scope", "draft:channel", {
    text: "@Ada hi",
    recipients: [{ pubkey: first.pubkey, name: "Ada", start: 0, end: 4 }],
  });
  writeView("scope", "draft:channel:agents", [
    { pubkey: first.pubkey, name: "Ada" },
  ]);
  const { h, ada, sendingTo } = mountSoloAgents({ unpicked: true });
  expect(sendingTo("Ada")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(ada));
  expect(h.input()).toHaveValue("@Ada hi");
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[1]).toBe("@Ada hi");
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([ada.pubkey]);
});

it("removing an agent from opening tags that still open the draft takes it out of the pill for good", async () => {
  const third = "f".repeat(64);
  const cam = { pubkey: third, name: "Cam" };
  writeView("scope", "draft:channel", {
    text: "@Bea @Cam hi",
    recipients: [
      { pubkey: second.pubkey, name: "Bea", start: 0, end: 4 },
      { ...cam, start: 5, end: 9 },
    ],
  });
  writeView("scope", "draft:channel:agents", [
    { pubkey: first.pubkey, name: "Ada" },
    { pubkey: second.pubkey, name: "Bea" },
  ]);
  const { h, ada, bea, sendingTo } = mountSoloAgents({
    members: [first.pubkey, second.pubkey, third],
    unpicked: true,
  });
  h.setLibrary([first, second, cam]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
      [third, { name: "Cam", isAgent: true }],
    ]),
  );
  expect(sendingTo("Bea, Cam")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(bea));
  expect(h.input()).toHaveValue("@Cam hi");
  expect(sendingTo("Cam")).toBeInTheDocument();
  // With the tags gone, the pill's agents come back without Bea.
  h.fill("hi");
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([ada.pubkey]);
});

it("removing the pill's only agent from opening tags that still open the draft keeps it out once a word comes first", async () => {
  const third = "f".repeat(64);
  const cam = { pubkey: third, name: "Cam" };
  writeView("scope", "draft:channel", {
    text: "@Bea @Cam hi",
    recipients: [
      { pubkey: second.pubkey, name: "Bea", start: 0, end: 4 },
      { ...cam, start: 5, end: 9 },
    ],
  });
  writeView("scope", "draft:channel:agents", [
    { pubkey: second.pubkey, name: "Bea" },
  ]);
  const { h, bea, sendingTo } = mountSoloAgents({
    members: [first.pubkey, second.pubkey, third],
    unpicked: true,
  });
  h.setLibrary([first, second, cam]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
      [third, { name: "Cam", isAgent: true }],
    ]),
  );
  expect(sendingTo("Bea, Cam")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(bea));
  expect(h.input()).toHaveValue("@Cam hi");
  expect(sendingTo("Cam")).toBeInTheDocument();
  // A word before the tag must not bring Bea back from the pill.
  act(() => {
    h.input().focus();
    h.input().setSelectionRange(0, 0);
    h.commands().insertText("Ask ");
  });
  expect(h.input()).toHaveValue("Ask @Cam hi");
  expect(sendingTo("Cam")).toBeInTheDocument();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([third]);
});

it("a person who joins before Send stops the pill's agents from going along with a later tag", async () => {
  const person = "e".repeat(64);
  writeView("scope", "draft:channel", {
    text: "hi @Bea",
    recipients: [{ pubkey: second.pubkey, name: "Bea", start: 3, end: 7 }],
  });
  const { h, sendingTo } = mountSoloAgents({
    refreshed: [first.pubkey, second.pubkey, person],
  });
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  h.submit();
  expect(
    await screen.findByText("Someone joined this chat. Tag an agent to send."),
  ).toBeInTheDocument();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("an outside agent that joins before Send can't take a full pill past 32 recipients", async () => {
  const many = Array.from({ length: 33 }, (_, index) => ({
    pubkey: index.toString(16).padStart(64, "c"),
    name: `Agent ${index}`,
  }));
  writeView("scope", "draft:channel", {
    text: "Ask @Agent 32",
    recipients: [{ ...many[32], start: 4, end: 13 }],
  });
  writeView("scope", "draft:channel:agents", many.slice(0, 32));
  const { h } = mountSoloAgents({
    members: many.slice(0, 32).map((agent) => agent.pubkey),
    // The outside agent has joined by the time Send refreshes membership.
    refreshed: many.map((agent) => agent.pubkey),
    unpicked: true,
  });
  h.setLibrary(many.slice(0, 32));
  h.setProfiles(
    new Map(
      many.map((agent) => [agent.pubkey, { name: agent.name, isAgent: true }]),
    ),
  );
  // Rendered, the outside agent is a reference, so the first check passes.
  expect(h.commands().audience?.recipients).toHaveLength(32);
  h.submit();
  expect(
    await screen.findByText("Choose at most 32 recipients"),
  ).toBeInTheDocument();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("a pill-only agent that is compacting holds the send", () => {
  const agents = sessionAgents("channel");
  const { h } = mountSoloAgents({ agents });
  act(() => agents.setSessionState("compacting"));
  h.fill("hello");
  expect(screen.getByText("Compacting session…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Send message" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  h.submit();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("a member who joined with no loaded profile also stops the untagged send", async () => {
  const { h } = mountSoloAgents({
    refreshed: [first.pubkey, second.pubkey, "f".repeat(64)],
  });
  h.fill("hello");
  h.submit();
  expect(
    await screen.findByText("Someone joined this chat. Tag an agent to send."),
  ).toBeVisible();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("removing an avatar resumes typing in the draft", async () => {
  const { h, ada, bea } = mountSoloAgents();
  act(() => h.commands().audience?.only([ada, bea]));
  h.fill("hello");
  const remove = screen.getByRole("button", {
    name: `Remove agent Ada ${ada.pubkey}`,
  });
  remove.focus();
  await h.user.keyboard("{Enter}");
  expect(h.input()).toHaveFocus();
  expect(h.commands().audience?.recipients).toEqual([bea]);
});

it("a menu toggle removes a typed tag while another tagged agent is archived", () => {
  let archived = false;
  const { h, ada, bea } = mountSoloAgents({ archived: () => archived });
  act(() => {
    h.commands().insertMention(ada);
    h.commands().insertMention(bea);
    h.commands().insertText("hello");
  });
  archived = true;
  act(() => h.commands().audience?.toggle(bea));
  expect(h.commands().recipients.map(({ pubkey }) => pubkey)).toEqual([
    ada.pubkey,
  ]);
  expect(h.input()).toHaveValue("@Ada hello");
});

it("a mention typed before the chat's agents were known gives way to the remembered agent once deleted", () => {
  setDefaultAgent("scope", first.pubkey);
  const viewer = "e".repeat(64);
  const third = "f".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setLibrary([first, second]);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        channelType: "solo" as const,
        members: [first.pubkey, second.pubkey, third],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  // The viewer last sent to Bea.
  h.setRows([editableMessage({ authorId: viewer, mentions: [second.pubkey] })]);
  // A member's profile hasn't loaded: the text decides.
  expect(screen.queryByRole("status", { name: /Change agents/ })).toBeNull();
  act(() => {
    h.commands().insertMention({ pubkey: first.pubkey, name: "Ada" });
    h.commands().insertText("hello");
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
      [third, { name: "Cal", isAgent: true }],
    ]),
  );
  // Deleting the typed tag gives the agent the viewer last sent to.
  act(() => h.input().removeRecipient(first.pubkey));
  h.fill("hello");
  expect(
    screen.getByRole("status", { name: "Sending to Bea. Change agents" }),
  ).toBeInTheDocument();
});

it("an archived agent in the pill blocks the send and asks for another agent", () => {
  let archived = false;
  const { h } = mountSoloAgents({ archived: () => archived });
  h.fill("hello");
  archived = true;
  h.submit();
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("hello");
  expect(
    screen.getByText(
      "An agent you're sending to is archived or being deleted. Choose another agent to send.",
    ),
  ).toBeVisible();
});

it("choosing another agent replaces an archived one the menu cannot uncheck", async () => {
  let archived = false;
  const { h, bea, sendingTo } = mountSoloAgents({ archived: () => archived });
  archived = true;
  act(() => h.commands().audience?.toggle(bea));
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.fill("hello");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
});

it("a deleted typed mention falls back to the chat's own agent when the main agent isn't in it", async () => {
  const { h, ada, sendingTo } = mountSoloAgents({
    main: second.pubkey,
    members: [first.pubkey],
  });
  act(() => {
    h.commands().insertMention(ada);
    h.commands().insertText("hello");
  });
  h.fill("hello");
  expect(h.commands().recipients).toEqual([]);
  await waitFor(() => expect(sendingTo("Ada")).toBeInTheDocument());
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([first.pubkey]);
});

it("after sending to two agents, an opening tag deleted again gives the pair back, and a menu pick sets the pill", async () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents({ main: first.pubkey });
  act(() => h.commands().audience?.only([ada, bea]));
  h.fill("both");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([
    ada.pubkey,
    bea.pubkey,
  ]);
  // The pill keeps both recipients for the next draft.
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hello");
  });
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.fill("hello");
  await waitFor(() => expect(sendingTo("Ada, Bea")).toBeInTheDocument());
  // A menu pick sets the pill directly.
  act(() => h.commands().audience?.only([bea]));
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.commands().audience?.named).toBe(false);
});

it("a Solo pill pick replaces the fallback, a team pick sets several, and it is never emptied", () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  act(() => h.commands().audience?.only([bea]));
  expect(sendingTo("Bea")).toBeInTheDocument();
  act(() => h.commands().audience?.only([bea, ada]));
  expect(sendingTo("Bea, Ada")).toBeInTheDocument();
  // An empty pick is ignored.
  act(() => h.commands().audience?.only([]));
  expect(sendingTo("Bea, Ada")).toBeInTheDocument();
  // Picking one agent drops the rest.
  act(() => h.commands().audience?.only([ada]));
  expect(sendingTo("Ada")).toBeInTheDocument();
  // None of it touches the text, and typing resumes at the caret.
  expect(h.input()).toHaveValue("");
  expect(h.commands().recipients).toEqual([]);
  expect(h.input()).toHaveFocus();
});

it("a Solo menu toggle adds and removes agents but never the last one", () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  act(() => h.commands().audience?.toggle(bea));
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  act(() => h.commands().audience?.toggle(ada));
  expect(sendingTo("Bea")).toBeInTheDocument();
  // The last agent stays: a message always goes to someone.
  act(() => h.commands().audience?.toggle(bea));
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
  expect(h.commands().recipients).toEqual([]);
});

it("while a typed tag decides, a Solo menu toggle edits the tags, not a hidden list", () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents({ main: first.pubkey });
  act(() => {
    h.commands().insertMention(ada);
    h.commands().insertText("hello");
  });
  act(() => h.commands().audience?.toggle(bea));
  expect(h.commands().recipients.map(({ pubkey }) => pubkey)).toEqual([
    ada.pubkey,
    bea.pubkey,
  ]);
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  expect(h.input()).toHaveValue("@Ada @Bea hello");
  act(() => h.commands().audience?.toggle(ada));
  expect(h.commands().recipients.map(({ pubkey }) => pubkey)).toEqual([
    bea.pubkey,
  ]);
  expect(h.input()).toHaveValue("@Bea hello");
  // Deleting the last tag gives back the pill's Ada, untouched by picks.
  h.fill("hello");
  expect(sendingTo("Ada")).toBeInTheDocument();
});

it("while a typed tag decides, a Solo team pick replaces the tags", () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents({ main: first.pubkey });
  act(() => {
    h.commands().insertMention(ada);
    h.commands().insertText("hello");
  });
  act(() => h.commands().audience?.only([bea]));
  expect(h.commands().recipients.map(({ pubkey }) => pubkey)).toEqual([
    bea.pubkey,
  ]);
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.input()).toHaveValue("@Bea hello");
  // Deleting the tag gives back the pill's Ada, not a hidden pick.
  h.fill("hello");
  expect(sendingTo("Ada")).toBeInTheDocument();
});

it("with several Solo agents, each shows as an avatar that removes it, down to one", async () => {
  const { h, ada, bea, sendingTo } = mountSoloAgents();
  expect(
    screen.queryByRole("button", { name: `Remove agent Ada ${ada.pubkey}` }),
  ).toBeNull();
  act(() => h.commands().audience?.toggle(bea));
  await h.user.click(
    screen.getByRole("button", { name: `Remove agent Ada ${ada.pubkey}` }),
  );
  expect(sendingTo("Bea")).toBeInTheDocument();
  // One agent left: no removable avatars.
  expect(
    screen.queryByRole("button", { name: `Remove agent Bea ${bea.pubkey}` }),
  ).toBeNull();
});

it("a Solo pill pick returns focus to the draft without moving its caret", () => {
  const { h, bea } = mountSoloAgents();
  h.fill("hello there");
  act(() => {
    h.input().setSelectionRange(5, 5);
    h.input().blur();
  });
  act(() => h.commands().audience?.only([bea]));
  expect(h.input()).toHaveFocus();
  expect(h.input().selectionStart).toBe(5);
  expect(h.input()).toHaveValue("hello there");
});

it("after a Solo send the pill keeps whoever received it, and a mention-addressed send replaces the fallback", async () => {
  const { h, bea, sendingTo } = mountSoloAgents();
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hello");
  });
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
  // The next draft is empty and the fallback is now Bea, not Ada.
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(h.commands().recipients).toEqual([]);
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.fill("again");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
});

function mountSoloHistory(options: { remember?: boolean } = {}) {
  const viewer = "e".repeat(64);
  if (options.remember === false) setRememberAgentsPreference(false);
  const h = mount({}, undefined, viewer);
  h.setHistory("loading");
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => soloList },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          members: [first.pubkey, second.pubkey],
        }),
        addAgents: vi.fn(),
      },
    } as unknown as RelaySession,
  });
  h.setRows([
    editableMessage({
      id: "1".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
    }),
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey, second.pubkey],
    }),
    // A reply in a thread never chooses the audience.
    editableMessage({
      id: "3".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
      threadRootId: "1".repeat(64),
    }),
  ]);
  h.setHistory("ready");
  return h;
}

it("a multi-agent pill survives a remount: it is seeded from every agent of the latest message", () => {
  const h = mountSoloHistory();
  const sendingTo = (names: string) =>
    screen.getByRole("status", { name: `Sending to ${names}. Change agents` });
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
  h.unmount();
  mountSoloHistory();
  expect(sendingTo("Ada, Bea")).toBeInTheDocument();
});

it("seeding the pill from the latest message ignores the remember-agents preference", () => {
  try {
    mountSoloHistory({ remember: false });
    expect(
      screen.getByRole("status", {
        name: "Sending to Ada, Bea. Change agents",
      }),
    ).toBeInTheDocument();
  } finally {
    setRememberAgentsPreference(true);
  }
});

it("an inline mention that opens the text replaces the pill's remembered agents", async () => {
  const h = mountSoloHistory();
  act(() => {
    h.commands().insertMention({ pubkey: second.pubkey, name: "Bea" });
    h.commands().insertText("about it");
  });
  expect(
    screen.getByRole("status", { name: "Sending to Bea. Change agents" }),
  ).toBeInTheDocument();
  expect(h.commands().recipients).toEqual([
    { pubkey: second.pubkey, name: "Bea" },
  ]);
  await choicesLoaded();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([second.pubkey]);
});

it("with none of your messages loaded and no main or local agent among them, the pill takes all the chat's usable agents", () => {
  mountSoloChat([first.pubkey, second.pubkey]);
  expect(pillNamed("Ada, Bea")).toBeInTheDocument();
});

it("with none of your messages loaded, the main agent is chosen over the chat's other agents when it is a member", () => {
  setDefaultAgent("scope", second.pubkey);
  mountSoloChat([first.pubkey, second.pubkey]);
  expect(pillNamed("Bea")).toBeInTheDocument();
});

it("with none of your messages loaded, the first member agent that runs on this computer is chosen", () => {
  const control = localAgentsFixture([
    { ...localAgent, pubkey: second.pubkey, name: "Bea" },
  ]);
  const h = mount(
    { scope: `https://relay.example.test:${"d".repeat(64)}` },
    control,
    "e".repeat(64),
  );
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        channelType: "solo" as const,
        members: [first.pubkey, second.pubkey],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  expect(pillNamed("Bea")).toBeInTheDocument();
});

it("with no usable agent in the chat, the pill falls back to your main agent", () => {
  localStorage.clear();
  setDefaultAgent("scope", second.pubkey);
  mountSoloChat(["f".repeat(64)]);
  // The chat's only other member is unknown, so routing is off until it loads.
  expect(screen.queryByRole("status", { name: /Change agents/ })).toBeNull();
  cleanup();
  const { h } = mountSoloChat(["e".repeat(64)]);
  expect(pillNamed("Bea")).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
});

it("a Solo chat with a person tags the agent the viewer last tagged in the text, honoring the preference", () => {
  const person = "f".repeat(64);
  const viewer = "e".repeat(64);
  const open = () => {
    const opened = mountSoloChat([first.pubkey, person], { viewer });
    opened.h.setProfiles(
      new Map([
        [first.pubkey, { name: "Ada", isAgent: true }],
        [second.pubkey, { name: "Bea", isAgent: true }],
        [person, { name: "Pat" }],
      ]),
    );
    opened.h.setRows([
      editableMessage({ authorId: viewer, mentions: [first.pubkey] }),
    ]);
    return opened.h;
  };
  const h = open();
  expect(screen.queryByRole("status", { name: /Change agents/ })).toBeNull();
  expect(h.input()).toHaveValue("@Ada ");
  h.unmount();
  setRememberAgentsPreference(false);
  const off = open();
  expect(off.input()).toHaveValue("");
  setRememberAgentsPreference(true);
});

it("a Solo chat with a person that opens on ready history tags the agent at mount", () => {
  const person = "f".repeat(64);
  const viewer = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setHistory("ready");
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [person, { name: "Pat" }],
    ]),
  );
  h.setRows([editableMessage({ authorId: viewer, mentions: [first.pubkey] })]);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        channelType: "solo" as const,
        members: [first.pubkey, person],
      },
    ],
  };
  // Switching to an own Solo chat mounts its composer afresh.
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  expect(h.input()).toHaveValue("@Ada ");
});

it("a hidden tab keeps the pill of a draft with prose when the history changes", () => {
  const viewer = "e".repeat(64);
  const { h } = mountSoloChat([first.pubkey, second.pubkey], {
    viewer,
    history: "loading",
  });
  h.setRows([editableMessage({ authorId: viewer, mentions: [first.pubkey] })]);
  h.setHistory("ready");
  const pill = (name: string) =>
    screen.getByRole("status", { name: `Sending to ${name}. Change agents` });
  expect(pill("Ada")).toBeInTheDocument();
  h.fill("for Ada");
  // Another device sends to Bea while this tab is hidden.
  h.retarget({ shown: false });
  h.setRows([
    editableMessage({ authorId: viewer, mentions: [first.pubkey] }),
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
    }),
  ]);
  h.retarget({ shown: true });
  expect(h.input()).toHaveValue("for Ada");
  expect(pill("Ada")).toBeInTheDocument();
});

it("a saved chat's pick is restored whole while agent discovery is incomplete", () => {
  const viewer = "e".repeat(64);
  const ada = { pubkey: first.pubkey, name: "Ada" };
  const bea = { pubkey: second.pubkey, name: "Bea" };
  const pill = (name: string) =>
    screen.getByRole("status", { name: `Sending to ${name}. Change agents` });
  const before = mountSoloChat([first.pubkey, second.pubkey], { viewer });
  act(() => before.h.commands().audience?.only([ada, bea]));
  expect(pill("Ada, Bea")).toBeInTheDocument();
  before.h.unmount();
  // Bea's profile says agent, but her library hasn't loaded yet.
  const h = mount({}, undefined, viewer);
  h.setHistory("ready");
  h.setLibrary([first], "loading");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        channelType: "solo" as const,
        members: [first.pubkey, second.pubkey],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  expect(pill("Ada, Bea")).toBeInTheDocument();
  h.setLibrary([first, second]);
  expect(pill("Ada, Bea")).toBeInTheDocument();
});

it("a pill that takes over from mount-time text seeding keeps the history's agent", () => {
  setDefaultAgent("scope", second.pubkey);
  const viewer = "e".repeat(64);
  const third = "f".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setHistory("ready");
  h.setLibrary([first, second]);
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  h.setRows([editableMessage({ authorId: viewer, mentions: [first.pubkey] })]);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        channelType: "solo" as const,
        members: [first.pubkey, second.pubkey, third],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  // A member's profile is loading: the text is seeded.
  expect(h.input()).toHaveValue("@Ada ");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
      [third, { name: "Cal", isAgent: true }],
    ]),
  );
  // Alone with agents, the history's agent moves to the pill.
  expect(h.input()).toHaveValue("");
  expect(
    screen.getByRole("status", { name: "Sending to Ada. Change agents" }),
  ).toBeInTheDocument();
});

it("the pill waits for the chat's history before any stand-in seeds it", () => {
  const { h, viewer } = mountSoloChat([first.pubkey, second.pubkey], {
    history: "loading",
  });
  expect(pillNamed("")).toBeInTheDocument();
  h.setRows([
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
    }),
  ]);
  expect(pillNamed("")).toBeInTheDocument();
  h.setHistory("ready");
  // The latest message wins over the chat's members.
  expect(pillNamed("Bea")).toBeInTheDocument();
});

it("a member whose profile has not loaded turns pill routing off", async () => {
  const unknown = "f".repeat(64);
  const { h } = mountSoloChat([first.pubkey, unknown]);
  expect(screen.queryByRole("status", { name: /Change agents/ })).toBeNull();
  expect(h.commands().audience).toBeUndefined();
  // The old mention rules apply: tag someone to send.
  h.fill("hello");
  h.submit();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Tag a person or agent to send",
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  act(() => h.commands().insertMention(first));
  expect(h.commands().recipients).toEqual([first]);
  // Once the member is known as an agent, the pill takes over.
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [unknown, { name: "Cy", isAgent: true }],
    ]),
  );
  expect(h.commands().audience).toBeDefined();
});

it("sends now a shared Solo chat message whose only tag is a reference, like untagged conversation", async () => {
  localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
  const h = mount();
  const guest = { pubkey: "d".repeat(64), name: "Guest" };
  const outside = { pubkey: "e".repeat(64), name: "Teammate" };
  h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
  h.setProfiles(
    new Map([
      [guest.pubkey, { name: "Guest" }],
      [outside.pubkey, { name: "Teammate" }],
    ]),
  );
  const activity = {
    status: "unavailable",
    records: [],
    turns: [],
    typing: [],
    local: [
      {
        agent: first.pubkey,
        channelId: "channel",
        messageId: "previous",
        state: "working",
        scope: "scope",
        threadRootId: "",
        startedAt: 1,
      },
    ],
  };
  const channelList = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "solo",
        creator: "viewer",
        members: ["viewer", first.pubkey, guest.pubkey],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      viewer: "viewer",
      channels: { ...h.session.channels, list: () => channelList },
      channelWrites: {
        refreshMembership: async () => channelList.channels[0],
        addAgents: vi.fn(),
      },
      agentActivity: {
        activate: () => () => {},
        snapshot: () => activity,
        subscribe: () => () => {},
      },
    } as unknown as RelaySession,
  });
  act(() => {
    h.commands().insertMention(outside);
    h.commands().insertText("what did they say?");
  });
  await choicesLoaded();
  // The draft shows the reference before it sends.
  expect(
    within(h.input()).getByRole("img", {
      name: "Person Teammate, not in this chat, won't be notified",
    }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("status", { name: "People outside this chat" }),
  ).toHaveTextContent("Teammate isn't in this chat and won't be notified.");
  h.submit();
  // A reference addresses nobody: with a person in the chat this is
  // conversation, which goes out now, not a queued agent follow-up.
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  expect(h.messages.send.mock.calls[0]?.[5]).toEqual([outside.pubkey]);
  expect(
    screen.queryByRole("region", { name: "Queued follow-ups" }),
  ).toBeNull();
});

it.each(["joined", "left"] as const)(
  "decides a follow-up's queue from the fresh roster when the named person %s",
  async (change) => {
    localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
    const h = mount();
    const pat = { pubkey: "e".repeat(64), name: "Pat" };
    h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
    h.setProfiles(new Map([[pat.pubkey, { name: "Pat" }]]));
    const activity = {
      status: "unavailable",
      records: [],
      turns: [],
      typing: [],
      local: [
        {
          agent: first.pubkey,
          channelId: "channel",
          messageId: "previous",
          state: "working",
          scope: "scope",
          threadRootId: "",
          startedAt: 1,
        },
      ],
    };
    // The rendered roster and the send's fresh read disagree about Pat.
    const before = ["viewer", first.pubkey];
    const after = [...before, pat.pubkey];
    const channel = (members: string[]) => ({
      id: "channel",
      channelType: "solo",
      creator: "viewer",
      members,
    });
    const channelList = {
      status: "ready",
      channels: [channel(change === "joined" ? before : after)],
    };
    h.retarget({
      ownSoloConversation: true,
      requireMention: true,
      session: {
        ...h.session,
        viewer: "viewer",
        channels: { ...h.session.channels, list: () => channelList },
        channelWrites: {
          refreshMembership: async () =>
            channel(change === "joined" ? after : before),
          addAgents: vi.fn(),
        },
        agentActivity: {
          activate: () => () => {},
          snapshot: () => activity,
          subscribe: () => () => {},
        },
      } as unknown as RelaySession,
    });
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertMention(pat);
      h.commands().insertText("Follow up");
    });
    await choicesLoaded();
    h.submit();
    if (change === "joined") {
      // Pat is in the chat now, so the message addresses a person: it goes
      // out at once instead of waiting in a queue it could not leave.
      await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
      expect(h.messages.send.mock.calls[0]?.[2]).toEqual([
        first.pubkey,
        pat.pubkey,
      ]);
      expect(
        screen.queryByRole("region", { name: "Queued follow-ups" }),
      ).toBeNull();
    } else {
      // Pat left, so Pat is only named and the agent follow-up is queued.
      await screen.findByRole("region", { name: "Queued follow-ups" });
      expect(h.messages.send).not.toHaveBeenCalled();
    }
  },
);

it("queues a tagged agent follow-up while agent choices no longer list it", async () => {
  localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
  const h = mount();
  h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
  const activity = {
    status: "unavailable",
    records: [],
    turns: [],
    typing: [],
    local: [
      {
        agent: first.pubkey,
        channelId: "channel",
        messageId: "previous",
        state: "working",
        scope: "scope",
        threadRootId: "",
        startedAt: 1,
      },
    ],
  };
  // A store snapshot keeps its identity until the store changes. The
  // working agent is a member, so it is never taken for a reference.
  const channelList = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "solo",
        creator: "viewer",
        members: [first.pubkey],
      },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      viewer: "viewer",
      channels: { ...h.session.channels, list: () => channelList },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          members: [first.pubkey],
        }),
        addAgents: vi.fn(),
      },
      agentActivity: {
        activate: () => () => {},
        snapshot: () => activity,
        subscribe: () => () => {},
      },
    } as unknown as RelaySession,
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertText("Follow up");
  });
  // The library reloads and, for now, no longer lists the tagged agent.
  h.setLibrary([]);
  await choicesLoaded();
  h.submit();
  await screen.findByRole("region", { name: "Queued follow-ups" });
  expect(h.messages.send).not.toHaveBeenCalled();
});

it.each([
  "available",
  "archived",
  "readOnly",
  "removed",
  "converted",
  "compacting",
] as const)(
  "revalidates a queued Solo follow-up when the chat is %s at completion",
  async (mode) => {
    localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
    const agents = mode === "compacting" ? sessionAgents("channel") : undefined;
    const h = mount({}, undefined, undefined, agents);
    h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
    const listeners = new Set<() => void>();
    let state = "working";
    let members = [first.pubkey];
    let activity = snapshot();
    const channel = {
      id: "channel",
      channelType: "solo",
      creator: "viewer",
      archived: false,
      readOnly: false,
    };
    // A store snapshot keeps its identity until the store changes.
    const channelList = { status: "ready", channels: [channel] };
    h.retarget({
      ownSoloConversation: true,
      requireMention: true,
      session: {
        ...h.session,
        viewer: "viewer",
        channels: {
          ...h.session.channels,
          list: () => channelList,
        },
        channelWrites: {
          refreshMembership: async () => ({
            id: "channel",
            members,
          }),
          addAgents: vi.fn(),
        },
        agentActivity: {
          activate: () => () => {},
          snapshot: () => activity,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      } as unknown as RelaySession,
    });
    function snapshot() {
      return {
        status: "unavailable",
        records: [],
        turns: [],
        typing: [],
        local: [
          {
            agent: first.pubkey,
            channelId: "channel",
            messageId: "previous",
            state,
            scope: "scope",
            threadRootId: "",
            startedAt: 1,
          },
        ],
      };
    }
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertText("Follow up");
    });
    await choicesLoaded();
    h.submit();
    await screen.findByRole("region", { name: "Queued follow-ups" });
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" })).toBeVisible();
    h.fill("Keep typing");
    if (mode === "compacting") {
      act(() => agents?.setSessionState("compacting"));
      expect(screen.getByRole("button", { name: "Send" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    }
    if (mode === "removed") members = [];
    else if (mode === "converted") {
      channel.channelType = "group";
      h.retarget({ ownSoloConversation: false });
    } else if (mode !== "available" && mode !== "compacting")
      channel[mode] = true;
    act(() => {
      state = "done";
      activity = snapshot();
      for (const listener of listeners) listener();
    });
    if (mode !== "available") {
      await screen.findByText(
        mode === "compacting"
          ? "Wait for compaction to finish, or interrupt it."
          : mode === "removed"
            ? "A queued recipient is no longer a member of this chat."
            : mode === "converted"
              ? "This Solo chat or its recipients are no longer available."
              : "This chat is no longer available for sending.",
      );
      expect(h.messages.send).not.toHaveBeenCalled();
      expect(
        screen.getByRole("region", { name: "Queued follow-ups" }),
      ).toContainElement(
        screen.getByRole("button", { name: "@Honey Follow up" }),
      );
      if (mode === "compacting") {
        act(() => agents?.setSessionState("idle"));
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
        await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
        expect(h.input()).toHaveValue("Keep typing");
        return;
      }
      fireEvent.click(
        screen.getByRole("button", { name: "Remove queued message" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("region", { name: "Queued follow-ups" }),
        ).toBeNull(),
      );
      expect(h.messages.send).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() =>
      expect(h.messages.send).toHaveBeenCalledWith(
        "channel",
        "@Honey Follow up",
        [first.pubkey],
        [],
        expect.objectContaining({ key: expect.stringMatching(/^follow-up:/) }),
        [],
        {},
      ),
    );
    expect(h.input()).toHaveValue("Keep typing");
    expect(
      screen.queryByRole("region", { name: "Queued follow-ups" }),
    ).toBeNull();
  },
);

it("withholds recording tools while a message edit cannot take attachments", async () => {
  const empty: readonly never[] = [];
  const tools: readonly Contribution<ComposerTool>[] = [
    {
      id: "capture",
      key: "test/capture",
      pluginId: "test",
      revision: "1",
      title: "Capture",
      component: ({ capture }) =>
        capture ? <button type="button">Start recording</button> : null,
    },
  ];
  const extensions = {
    tools: { snapshot: () => tools, subscribe: () => () => {} },
    inline: { snapshot: () => empty, subscribe: () => () => {} },
    completions: { snapshot: () => empty, subscribe: () => () => {} },
  };
  const h = await mountUploadComposer({ editable: true, extensions });
  h.unmount();
  const viewer = h.owner.session.viewer;
  if (!viewer) throw new Error("Expected upload viewer");
  const view = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      extensions={extensions}
      editMessages={[editableMessage({ authorId: viewer })]}
    />,
    { wrapper: ToastProvider },
  );
  const input = within(view.container).getByRole("textbox");
  expect(screen.getByRole("button", { name: "Start recording" })).toBeVisible();
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input).toHaveAccessibleName("Edit message");
  expect(screen.queryByRole("button", { name: "Start recording" })).toBeNull();
  fireEvent.click(
    within(view.container).getByRole("button", { name: "Cancel edit" }),
  );
  expect(screen.getByRole("button", { name: "Start recording" })).toBeVisible();
});

it.each([true, false])(
  "Solo human addressing is explicit for owner=%s and only references outsiders",
  async (owner) => {
    const h = mount();
    const human = { pubkey: "e".repeat(64), name: "Teammate" };
    const channel = {
      id: "channel",
      name: "Work",
      channelType: "solo" as const,
      members: [first.pubkey, human.pubkey],
    };
    const list = { status: "ready" as const, channels: [channel] };
    const refreshMembership = vi.fn(async () => channel);
    const addAgents = vi.fn();
    const session = {
      ...h.session,
      channels: { list: () => list, subscribeList: () => () => {} },
      channelWrites: { refreshMembership, addAgents },
    } as unknown as RelaySession;
    h.setLibrary([first]);
    h.retarget({ session, soloConversation: true, ownSoloConversation: owner });
    act(() => h.commands().insertMention(human));
    await choicesLoaded();
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([human.pubkey]);
    expect(addAgents).not.toHaveBeenCalled();
    // A selected human loses membership before the fresh send check: they
    // become a reference, which addresses nobody.
    act(() => h.commands().insertMention(human));
    channel.members = [first.pubkey];
    h.submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Tag an agent to send.",
    );
    expect(h.messages.send).toHaveBeenCalledOnce();
    // With an agent tagged, the outside human goes out as a reference.
    act(() => h.commands().insertMention(first));
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
    expect(h.messages.send.mock.calls[1]?.[2]).toEqual([first.pubkey]);
    expect(h.messages.send.mock.calls[1]?.[5]).toEqual([human.pubkey]);
    expect(addAgents).not.toHaveBeenCalled();
  },
);

it("adds a known agent while one agent source failed, but refuses a name it cannot tell from a reference", async () => {
  const h = mount();
  const stranger = { pubkey: "e".repeat(64), name: "Stranger" };
  const channel = {
    id: "channel",
    name: "Work",
    channelType: "solo" as const,
    members: ["viewer"],
  };
  const list = { status: "ready" as const, channels: [channel] };
  const addAgents = vi.fn();
  h.retarget({
    soloConversation: true,
    ownSoloConversation: true,
    session: {
      ...h.session,
      viewer: "viewer",
      channels: { list: () => list, subscribeList: () => () => {} },
      channelWrites: { refreshMembership: async () => channel, addAgents },
    } as unknown as RelaySession,
  });
  // One source failed; the other still lists the viewer's agent.
  h.setLibrary([first], "ready", "Relay inventory unavailable");
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertText("hi");
  });
  await choicesLoaded();
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  expect(addAgents).toHaveBeenCalledOnce();
  // A key the partial list lacks may be an agent it failed to read, so the
  // composer does not take it as a reference.
  h.fill("");
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(stranger);
  });
  expect(
    screen.getByText(
      "This recipient is no longer available. Remove it or refresh choices.",
    ),
  ).toBeVisible();
  expect(h.commands().recipients.map((p) => p.pubkey)).not.toContain(
    stranger.pubkey,
  );
  // One picked while the read was complete is refused if the send's read is not.
  h.setLibrary([first]);
  act(() => {
    h.commands().insertMention(stranger);
    h.commands().insertText("ask her");
  });
  h.setLibrary([first], "ready", "Relay inventory unavailable");
  h.submit();
  expect(
    await screen.findByText("Could not load your agents. Retry."),
  ).toBeVisible();
  expect(h.messages.send).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "a reference in an agents-only Solo chat never joins the pill's agents (agent tagged=%s)",
  async (tagged) => {
    const { h, ada, sendingTo } = mountSoloAgents();
    const carol = { pubkey: "e".repeat(64), name: "Carol" };
    act(() => {
      if (tagged) h.commands().insertMention(ada);
      h.commands().insertMention(carol);
      h.commands().insertText("what did she say?");
    });
    // A reference addresses nobody, so it does not replace the pill's agent.
    expect(sendingTo("Ada")).toBeInTheDocument();
    expect(h.commands().audience?.named).toBe(tagged);
    // The agent menu cannot route to a reference either.
    act(() => h.commands().audience?.toggle(carol));
    expect(sendingTo("Ada")).toBeInTheDocument();
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([ada.pubkey]);
    expect(h.messages.send.mock.calls[0]?.[5]).toEqual([carol.pubkey]);
    // The next message keeps the agent, not the person this one named.
    await waitFor(() => expect(h.input()).toHaveValue(""));
    expect(sendingTo("Ada")).toBeInTheDocument();
    h.fill("thanks");
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
    expect(h.messages.send.mock.calls[1]?.[2]).toEqual([ada.pubkey]);
    expect(h.messages.send.mock.calls[1]?.[5] ?? []).toEqual([]);
  },
);

it("keeps an owned agent's chip on the pill while the agent read refreshes", () => {
  // Bea is the viewer's agent but not yet in the chat.
  const { h, bea, sendingTo } = mountSoloAgents({ members: [first.pubkey] });
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hi");
  });
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  // A refresh drops the agents until it completes; the chip is still an
  // agent, not a reference, and the send keeps its recipient.
  h.setLibrary([first, second], "loading");
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  h.setLibrary([first, second]);
  expect(sendingTo("Bea")).toBeInTheDocument();
});

it("keeps an owned agent's chip on the pill when its composer remounts during a refresh", () => {
  const { h, bea, sendingTo } = mountSoloAgents({ members: [first.pubkey] });
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hi");
  });
  expect(sendingTo("Bea")).toBeInTheDocument();
  h.setLibrary([first, second], "loading");
  // Away and back before the read completes: the restored draft's chip is
  // still classified by the last complete read, not lost with the composer.
  h.remount();
  expect(h.input()).toHaveTextContent("@Bea hi");
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  h.setLibrary([first, second]);
  expect(sendingTo("Bea")).toBeInTheDocument();
});

it("takes an agent a partial read lists as an agent, even when an older complete read lacks it", async () => {
  const { h, bea, sendingTo } = mountSoloAgents({ members: [first.pubkey] });
  // The last complete read predates Bea; a newer partial read lists her. A
  // reference chip, removed again, classified names under the older read.
  h.setLibrary([first]);
  act(() =>
    h.commands().insertMention({ pubkey: "e".repeat(64), name: "Carol" }),
  );
  h.fill("");
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.setLibrary([first, second], "ready", "Relay inventory unavailable");
  act(() => {
    h.commands().insertMention(bea);
    h.commands().insertText("hi");
  });
  // Tagging Bea replaces the pill's Ada, as for any agent.
  expect(sendingTo("Bea")).toBeInTheDocument();
  expect(h.commands().audience?.recipients).toEqual([bea]);
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([bea.pubkey]);
  expect(h.messages.send.mock.calls[0]?.[5] ?? []).toEqual([]);
});

it("sends only to a restored agent chip a cold partial read has not listed yet", async () => {
  // An earlier session saved a draft tagging Bea, the viewer's agent outside
  // the chat.
  const before = mountSoloAgents({ members: [first.pubkey] });
  act(() => {
    before.h.commands().insertMention(before.bea);
    before.h.commands().insertText("hi");
  });
  before.h.unmount();
  // The draft's saved pick is Ada.
  writeView("scope", "draft:channel:agents", [before.ada]);
  // A fresh session: its first read lists Ada but not Bea, and no read has
  // completed.
  const h = mount({}, undefined, "viewer");
  h.setLibrary([first], "ready", "Relay inventory unavailable");
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [second.pubkey, { name: "Bea", isAgent: true }],
    ]),
  );
  const list = {
    ...soloList,
    channels: [{ ...soloList.channels[0], members: [first.pubkey] }],
  };
  h.retarget({
    soloConversation: true,
    session: {
      ...h.session,
      viewer: "viewer",
      channels: { ...h.session.channels, list: () => list },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          channelType: "solo",
          members: [first.pubkey],
        }),
        addAgents: vi.fn(),
      },
    } as unknown as RelaySession,
  });
  expect(h.input()).toHaveTextContent("@Bea hi");
  // The send's refresh completes the read, and it lists Bea.
  vi.mocked(h.session.agentLibrary.refresh).mockImplementation(async () =>
    h.setLibrary([first, second]),
  );
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  // Bea is the only recipient: the pill's Ada does not join her.
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([second.pubkey]);
  expect(h.messages.send.mock.calls[0]?.[5] ?? []).toEqual([]);
});

it("does not seed the pill with another person's agent outside the Solo chat", () => {
  setDefaultAgent("scope", first.pubkey);
  const viewer = "f".repeat(64);
  const theirs = "e".repeat(64);
  const h = mount({}, undefined, viewer);
  h.setLibrary([], "loading");
  const list = {
    status: "ready" as const,
    channels: [
      { id: "channel", channelType: "solo" as const, members: [first.pubkey] },
    ],
  };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      channels: { ...h.session.channels, list: () => list },
    } as unknown as RelaySession,
  });
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Ada", isAgent: true }],
      [theirs, { name: "Otto", isAgent: true }],
    ]),
  );
  // The viewer last sent to an agent that has since left the chat.
  h.setRows([editableMessage({ authorId: viewer, mentions: [theirs] })]);
  h.setLibrary([first]);
  // The main agent stands in instead.
  expect(
    screen.getByRole("status", { name: "Sending to Ada. Change agents" }),
  ).toBeInTheDocument();
});

it("recovers an uploaded follow-up instead of queuing it after its chat disappeared", async () => {
  localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
  const h = mount();
  h.setLibrary([{ pubkey: first.pubkey, name: "Honey" }]);
  const gate = deferred<ReturnType<typeof uploadDescriptor>>();
  const upload = vi.fn(() => gate.promise);
  let present = true;
  const activity = { status: "unavailable", local: [], turns: [], typing: [] };
  // Store snapshots keep their identity until the store changes.
  const presentList = {
    status: "ready",
    channels: [{ id: "channel", channelType: "solo", creator: "viewer" }],
  };
  const absentList = { status: "ready", channels: [] };
  h.retarget({
    ownSoloConversation: true,
    requireMention: true,
    session: {
      ...h.session,
      viewer: "viewer",
      attachments: { upload },
      channels: {
        ...h.session.channels,
        list: () => (present ? presentList : absentList),
      },
      channelWrites: {
        refreshMembership: async () => ({
          id: "channel",
          members: [first.pubkey],
        }),
        addAgents: vi.fn(),
      },
      agentActivity: {
        activate: () => () => {},
        subscribe: () => () => {},
        snapshot: () => activity,
      },
    } as unknown as RelaySession,
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertText("Follow up with attachment");
  });
  fireEvent.change(screen.getByLabelText("Choose attachments"), {
    target: {
      files: [new NodeFile(["notes"], "notes.txt", { type: "text/plain" })],
    },
  });
  h.submit();
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  // Removal has already happened when background publication reaches the queue.
  present = false;
  await act(async () => gate.resolve(uploadDescriptor()));
  await waitFor(() =>
    expect(h.input()).toHaveValue("@Honey Follow up with attachment"),
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("region", { name: "Queued follow-ups" }),
  ).toBeNull();
  expect(h.input()).toHaveValue("@Honey Follow up with attachment");
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Remove notes.txt" }),
    ).toBeVisible(),
  );
});

it("replaces recipients atomically while preserving prose, selection and undo", async () => {
  const h = mount();
  const replacement = { ...second, name: "Mary Jane" };
  h.fill("Before prose after");
  act(() => {
    h.input().setSelectionRange(7, 7);
    h.commands().insertMention(first);
  });
  expect(h.input()).toHaveValue("Before @Honey prose after");
  act(() => {
    h.input().setSelectionRange(16, 21);
    expect(h.commands().replaceRecipients([replacement, replacement])).toBe(
      true,
    );
  });
  expect(h.input()).toHaveValue("@Mary Jane Before prose after");
  expect(h.commands().recipients.map((person) => person.pubkey)).toEqual([
    second.pubkey,
  ]);
  const selected = h
    .input()
    .value.slice(h.input().selectionStart, h.input().selectionEnd);
  expect(selected).toBe("ose a");
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("Before @Honey prose after");
  expect(h.commands().recipients.map((person) => person.pubkey)).toEqual([
    first.pubkey,
  ]);
  act(() => expect(h.commands().replaceRecipients([])).toBe(true));
  expect(h.input()).toHaveValue("Before prose after");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalled());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
});

it("rejects recipient replacement atomically for invalid and unavailable identities", () => {
  const h = mount({ inviteAgents: true });
  h.fill("Keep prose");
  act(() => h.commands().insertMention(first));
  const before = h.input().value;
  for (const recipients of [
    [second, { pubkey: "c".repeat(64), name: "Missing" }],
    [{ pubkey: "bad", name: "Invalid" }],
    [{ ...second, name: "" }],
  ]) {
    act(() => expect(h.commands().replaceRecipients(recipients)).toBe(false));
    expect(h.input()).toHaveValue(before);
  }
});

it.each(["disabled", "retarget", "unmount"])(
  "revokes replacement commands after %s",
  (transition) => {
    const h = mount();
    const replace = h.commands().replaceRecipients;
    const guarded = h.commands().replaceRecipientsIfEmpty;
    if (transition === "disabled") h.retarget({ disabled: true });
    else if (transition === "retarget") h.retarget({ channelId: "other" });
    else h.unmount();
    act(() => expect(replace([second])).toBe(false));
    act(() => expect(guarded?.([second])).toBe(false));
  },
);

it("rejects replacement while editing a sent message and when the draft would exceed its length limit", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  const edit = h.input().value;
  act(() => expect(h.commands().replaceRecipients([second])).toBe(false));
  expect(h.input()).toHaveValue(edit);
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  h.fill("x".repeat(16000));
  act(() => expect(h.commands().replaceRecipients([first])).toBe(false));
  expect(h.input()).toHaveValue("x".repeat(16000));
});

it("keeps automatic recipient replacements out of recent mention ranking", () => {
  const h = mount();
  act(() => h.commands().insertMention(first));
  const before = [...(mentionHistory(h.session, "channel") ?? [])];
  expect(before).toEqual([[first.pubkey, 1]]);
  act(() => expect(h.commands().replaceRecipients([second])).toBe(true));
  expect([...(mentionHistory(h.session, "channel") ?? [])]).toEqual(before);
});

it("previews a picked GIF while preserving its source through undo and send", async () => {
  const { h, enable } = await mountGifComposer();
  const source = "![Party](https://emoji.test/party.gif)";
  h.fill(source);
  expect(within(h.input()).getByRole("img", { name: "Party" })).toHaveAttribute(
    "src",
    "https://emoji.test/party.gif",
  );
  expect(h.input()).toHaveValue(source);
  expect(h.input()).not.toHaveTextContent(source);
  await h.user.keyboard("{Control>}z{/Control}");
  expect(h.input()).toHaveValue("");
  await h.user.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  expect(within(h.input()).getByRole("img", { name: "Party" })).toBeVisible();
  await enable(false);
  expect(h.input().querySelector("[data-gif-preview]")).toBeNull();
  expect(h.input()).toHaveTextContent(source);
  expect(h.input().querySelector('[contenteditable="false"]')).toBeNull();
  expect(h.input()).toHaveValue(source);
  await enable(true);
  expect(within(h.input()).getByRole("img", { name: "Party" })).toBeVisible();
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    source,
    [],
    [],
  );
});

it("preserves source when a GIF preview adopts a custom emoji token", async () => {
  const { h } = await mountGifComposer();
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
  const source = "![:party:](https://emoji.test/party.gif)";
  h.fill(source.slice(0, -1));
  expect(within(h.input()).getByRole("img", { name: ":party:" })).toBeVisible();
  await h.user.keyboard(")");
  expect(h.input()).toHaveValue(source);
  expect(h.input().querySelector("[data-gif-preview]")).not.toBeNull();
});

it.each([
  "`![Party](https://emoji.test/party.gif)`",
  "```\n![Party](https://emoji.test/party.gif)\n```",
  "![Party](javascript:party.gif)",
])("keeps literal or unsafe GIF source as text: %s", async (source) => {
  const { h } = await mountGifComposer();
  h.fill(source);
  expect(h.input().querySelector("[data-gif-preview]")).toBeNull();
});

async function mountGifComposer() {
  const root = new Context();
  const runtime = new PluginRuntime(root, async () => emojiPlugin);
  const service = new ConversationService(root);
  onTestFinished(async () => {
    await runtime.dispose();
    await root.fiber.dispose();
  });
  const plugin = {
    manifest: { id: "buzz.emoji", name: "Emoji", apiVersion: 1 as const },
    enabled: true,
    source: "external" as const,
    revision: "one",
    previous: null,
    reloadable: true,
    error: null,
  };
  const enable = async (enabled: boolean) => {
    await act(async () => {
      runtime.reconcile(enabled ? [plugin] : []);
      await vi.waitFor(() =>
        expect(service.tools.snapshot()).toHaveLength(enabled ? 1 : 0),
      );
    });
  };
  await enable(true);
  const h = mount({ extensions: service });
  return { h, enable };
}

it("re-renders a composer accessory when panel availability changes", () => {
  function Accessory({ canOpen }: ComposerAccessoryProps) {
    return (
      <button type="button" disabled={!canOpen("panel:notes")}>
        Open notes
      </button>
    );
  }
  const accessory: Contribution<ComposerAccessory> = {
    id: "notes",
    key: "test/notes",
    pluginId: "test",
    revision: "1",
    title: "Notes",
    component: Accessory,
  };
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const accessories = [accessory];
  const extensions = {
    tools: none,
    inline: none,
    accessories: { snapshot: () => accessories, subscribe: () => () => {} },
  };
  const h = mount();
  h.retarget({ extensions, canOpenLink: () => false });
  expect(h.getByRole("button", { name: "Open notes" })).toBeDisabled();
  h.retarget({ canOpenLink: () => true });
  expect(h.getByRole("button", { name: "Open notes" })).toBeEnabled();
});

it("guards automatic recipient changes using the current draft prose", () => {
  const h = mount();
  const replace = h.commands().replaceRecipientsIfEmpty;
  act(() => h.commands().insertMention(first));
  act(() => expect(replace?.([second])).toBe(true));
  expect(h.commands().recipients.map((person) => person.pubkey)).toEqual([
    second.pubkey,
  ]);
  h.fill("Written draft");
  act(() => h.commands().insertMention(first));
  const before = h.input().value;
  act(() => expect(replace?.([second])).toBe(false));
  expect(h.input()).toHaveValue(before);
  expect(h.commands().recipients.map((person) => person.pubkey)).toEqual([
    first.pubkey,
  ]);
  act(() => expect(h.commands().replaceRecipients([second])).toBe(true));
  expect(h.input().value).toContain("Written draft");
  h.fill(" \n ");
  act(() => expect(replace?.([second])).toBe(true));
});
it("inserts a bundled provider's chip as one atom and signs it into the sent message", async () => {
  const chips = folderChips();
  const { folder } = chips;
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount();
  h.retarget({
    extensions: { tools: none, inline: none, completions: chips.completions },
  });
  chips.type(h, "Use @no");
  // The chip's text is the folder's path; the chip shows its label.
  expect(h.input()).toHaveValue("Use /notes ");
  expect(
    within(h.input()).getByRole("img", { name: "Folder @notes" }),
  ).toHaveTextContent(/^@notes$/);
  // The relay writer reads the chips the composer is signing as it sends.
  let signed: string[][] = [];
  h.messages.send.mockImplementation(() => {
    signed = signedMessageTokenTags();
    return "channel-id";
  });
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(1));
  // The chip sends its text, the folder's path, in place of its label.
  expect(h.messages.send.mock.calls[0]?.[1]).toBe("Use /notes ");
  expect(signed).toEqual([[MESSAGE_TOKENS_TAG, JSON.stringify([folder])]]);
  // Nothing is left for a later, unrelated send.
  expect(signedMessageTokenTags()).toEqual([]);
});

it("holds an undecided name on Space, then settles it into the recipient without reopening the chooser", async () => {
  const h = mountPendingMention();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey" }]]));
  const outcome = deferred<MentionRecipient | null>();
  try {
    expect(h.hold("honey", outcome.promise)).toBe(false);
    expect(h.input()).toHaveValue("@honey ");
    expect(h.chip("honey")).toHaveAttribute("aria-busy", "true");
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).toBeNull();
    expect(h.resolve).toHaveBeenCalledOnce();
    // The chip's `@` is not an open query: no provider mounts for "honey ".
    const queries = h.queries();
    await act(async () => outcome.resolve(first));
    expect(h.input()).toHaveValue("@Honey ");
    expect(h.chip("honey")).toBeNull();
    expect(
      within(
        screen.getByRole("region", { name: "Explicit mentions" }),
      ).getAllByRole("button"),
    ).toHaveLength(1);
    expect(h.queries()).toBe(queries);
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "@Honey ",
      [first.pubkey],
      [],
    );
  } finally {
    outcome.resolve(null);
  }
});
