// @vitest-environment jsdom
import { createNavigationController } from "../navigation/controller";
import { createMemoryHistory } from "../navigation/history";
import { createShortcutBindings } from "../shortcuts/preferences";
import { ShortcutsService } from "../shortcuts/service";
import { registerNavigationShortcuts } from "../../app/shortcuts";
import { MESSAGE_TOKENS_TAG, signedMessageTokenTags } from "./message-tokens";
import { Context } from "@deepseek-ai/cordis";
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComponentType,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerAccessory,
  ComposerAccessoryProps,
  ComposerAnnotator,
  ComposerAnnotatorProps,
} from "../conversation/contracts";
import { publishOutgoing, type OutgoingMessage } from "./outgoing-message";
import type { RelaySession } from "../relay/session";
import type { RelayEvent } from "../relay/events";
import { readView, writeView } from "../../shared/view-state";
import type { ComposerInputElement } from "./composer-dom";
import {
  first,
  second,
  mount,
  uploadDescriptor,
  deferred,
  mountUploadComposer,
  firstMentionTool,
  editableMessage,
  folderChips,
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

describe("oversized paste feedback", () => {
  const pasteText = (input: ComposerInputElement, text: string) => {
    act(() => {
      input.focus();
      fireEvent.paste(input, {
        clipboardData: {
          items: [],
          getData: (type: string) => (type === "text/plain" ? text : ""),
        },
      });
    });
  };

  it("announces rejection, keeps the saved draft and clears feedback on recovery", () => {
    const h = mount();
    h.fill("Keep this draft.");
    act(() => h.input().blur());
    pasteText(h.input(), "x".repeat(16001));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This paste would make your message too long. Shorten the text and try again.",
    );
    expect(h.input()).toHaveAccessibleDescription(
      /This paste would make your message too long/,
    );
    expect(h.input()).toHaveValue("Keep this draft.");
    expect(readView("scope", "draft:channel", null)).toMatchObject({
      text: "Keep this draft.",
    });
    expect(h.messages.send).not.toHaveBeenCalled();
    pasteText(h.input(), " OK");
    expect(h.input()).toHaveValue("Keep this draft. OK");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.input()).not.toHaveAttribute("aria-describedby");
    pasteText(h.input(), "x".repeat(16001));
    h.retarget({ channelId: "other-channel" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retires feedback when an edit replaces the draft", () => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    pasteText(h.input(), "x".repeat(16001));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /This paste would make your message too long/,
    );
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    expect(h.input()).toHaveValue("Original message");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers a file only when the composer supports attachments", () => {
    const h = mount();
    h.retarget({ session: { ...h.session, attachments: { upload: vi.fn() } } });
    pasteText(h.input(), "x".repeat(16001));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Shorten it or attach the text as a file.",
    );
  });

  it("counts restored chat links against the ordinary editor paste budget", () => {
    const link = "[Session: PR 45 fixes](buzz://channel/session-id)";
    writeView("scope", "draft:channel", {
      text: "",
      recipients: [],
      chatCards: [link],
    });
    const h = mount();
    const initial = h.input().value;
    act(() => {
      h.input().focus();
      h.input().setSelectionRange(initial.length, initial.length);
    });
    const available = 16000 - initial.length;
    pasteText(h.input(), "x".repeat(available + 1));
    expect(h.input()).toHaveValue(initial);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This paste would make your message too long.",
    );
    pasteText(h.input(), "x".repeat(available));
    expect(h.input()).toHaveValue(initial + "x".repeat(available));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Chat attachments" }),
    ).toBeNull();
  });
});

it("shows an annotator's marks in the composer and retires them with the destination", async () => {
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  // A headless annotator that marks "teh" in channel drafts; in a thread it
  // publishes nothing, so marks there could only be left over.
  function Fixture({
    observation,
    publish,
    threadRootId,
  }: ComposerAnnotatorProps) {
    useEffect(() => {
      if (threadRootId) return;
      const start = observation.text.indexOf("teh");
      publish(
        start < 0
          ? []
          : [
              {
                start,
                end: start + 3,
                text: "teh",
                label: "Possible misspelling",
                kind: "spelling",
                replacements: [{ text: "the" }],
              },
            ],
      );
    }, [observation, publish, threadRootId]);
    return null;
  }
  const annotators: readonly Contribution<ComposerAnnotator>[] = [
    {
      id: "fixture",
      key: "example.annotator/fixture",
      pluginId: "example.annotator",
      revision: "1",
      title: "Fixture annotator",
      component: Fixture,
    },
  ];
  const h = mount({
    extensions: {
      tools: none,
      inline: none,
      completions: none,
      annotators: { snapshot: () => annotators, subscribe: () => () => {} },
    },
  });
  h.fill("teh cat");
  await waitFor(() =>
    expect(
      h.input().querySelector('[aria-invalid="spelling"]'),
    ).toHaveTextContent("teh"),
  );
  act(() => h.input().setSelectionRange(1, 1));
  fireEvent.keyDown(h.input(), { key: ".", ctrlKey: true });
  fireEvent.click(await screen.findByRole("menuitem", { name: "the" }));
  expect(h.input()).toHaveValue("the cat");
  h.fill("teh dog");
  await waitFor(() =>
    expect(h.input().querySelector('[aria-invalid="spelling"]')).not.toBeNull(),
  );
  h.retarget({ threadRootId: "root" });
  await waitFor(() =>
    expect(h.input().querySelector('[aria-invalid="spelling"]')).toBeNull(),
  );
});

it.each(["channel", "thread", "task"])(
  "pastes a source locator, preserves the card while typing, and forwards into a %s, past a send gate",
  async (target) => {
    const root = "b".repeat(64);
    const invocation = "c".repeat(64);
    const empty: [] = [];
    const none = { snapshot: () => empty, subscribe: () => () => {} };
    const gate = { id: "g", key: "t/g", pluginId: "t", revision: "1" };
    const hold = vi.fn(() => true);
    const kept = [{ ...gate, hold }];
    const gates = { ...none, snapshot: () => kept };
    const h = await mountUploadComposer({
      sourceMessages: true,
      ...(target === "thread" ? { threadRootId: root } : {}),
      ...(target === "task"
        ? {
            threadRootId: invocation,
            sourceRootId: root,
            replyParentId: invocation,
          }
        : {}),
      extensions: {
        tools: none,
        inline: none,
        completions: none,
        sendGates: gates,
      },
    });
    const id = h.owner.session.messages.send("channel", "Original **message**");
    await waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    const { forwardClipboard } = await import("./forward-clipboard");
    const { readForward } = await import("../relay/forwarded-message");
    const payload = forwardClipboard(
      {
        version: 1,
        origin: "https://relay.example.test",
        channelId: "channel",
        id,
      },
      "Untrusted clipboard text",
    );
    const paste = () =>
      fireEvent.paste(h.input(), {
        clipboardData: {
          getData: (type: string) =>
            type === "text/html" ? payload.html : payload.text,
          items: [],
        },
      });
    paste();
    await screen.findByRole("button", { name: "Remove forwarded message" });
    await waitFor(() => expect(h.send()).toBeEnabled());
    expect(
      screen.queryByText("Untrusted clipboard text"),
    ).not.toBeInTheDocument();
    fireEvent.change(h.input(), { target: { value: "My note" } });
    paste();
    expect(
      await screen.findByText(/Only one forwarded message can be attached/),
    ).toBeVisible();
    fireEvent.click(h.send());
    await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
    const event = h.publish.mock.calls[1]?.[0];
    expect(event && readForward(event)?.snapshot.content).toBe(
      "Original **message**",
    );
    expect(event && readForward(event)?.note).toBe("My note");
    if (target === "thread")
      expect(event?.tags).toContainEqual(["e", root, "", "reply"]);
    if (target === "task")
      expect(event?.tags.filter(([name]) => name === "e")).toEqual([
        ["e", root, "", "root"],
        ["e", invocation, "", "reply"],
      ]);
    expect(hold).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Remove forwarded message" }),
      ).not.toBeInTheDocument(),
    );
  },
);
it("holds a reply typed in a task subthread under the thread's root and publishes it there", async () => {
  const root = "b".repeat(64);
  const invocation = "c".repeat(64);
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const held = deferred<{ message: OutgoingMessage; session: RelaySession }>();
  const published = deferred<RelayEvent>();
  const gate = {
    id: "g",
    key: "t/g",
    pluginId: "t",
    revision: "1",
    hold: (message: OutgoingMessage, session: RelaySession) => {
      held.resolve({ message, session });
      return true;
    },
  };
  const h = await mountUploadComposer({
    threadRootId: invocation,
    sourceRootId: root,
    replyParentId: invocation,
    publish: async (event) => published.resolve(event),
    extensions: {
      tools: none,
      inline: none,
      completions: none,
      sendGates: { ...none, snapshot: () => [gate] },
    },
  });
  fireEvent.change(h.input(), { target: { value: "Held reply" } });
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  const { message, session } = await held.promise;
  expect(message).toMatchObject({
    channelId: "channel",
    threadRootId: root,
    parentId: invocation,
    text: "Held reply",
  });
  expect(h.publish).not.toHaveBeenCalled();
  await publishOutgoing(session, message);
  const event = await published.promise;
  expect(event.tags.filter(([name]) => name === "e")).toEqual([
    ["e", root, "", "root"],
    ["e", invocation, "", "reply"],
  ]);
});
it("gives a later send gate the recipients and chips the composer prepared, whatever an earlier gate tried to change", async () => {
  const chips = folderChips();
  const { folder } = chips;
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const held = deferred<{ message: OutgoingMessage; session: RelaySession }>();
  const published = deferred<RelayEvent>();
  const contribution = { pluginId: "t", revision: "1" };
  const gates = [
    {
      ...contribution,
      id: "b",
      key: "t/b",
      hold: (message: OutgoingMessage, session: RelaySession) => {
        held.resolve({ message, session });
        return true;
      },
    },
    {
      ...contribution,
      id: "a",
      key: "t/a",
      hold: (message: OutgoingMessage) => {
        Reflect.set(message.recipients, 1, second.pubkey);
        Reflect.set(message.picks, first.pubkey, { effort: "high" });
        Reflect.set(message.tokens?.[0] as object, "id", "/other");
        return false;
      },
    },
  ];
  const h = await mountUploadComposer({
    members: [first.pubkey, second.pubkey],
    publish: async (event) => published.resolve(event),
    extensions: {
      tools: firstMentionTool,
      inline: none,
      completions: chips.completions,
      sendGates: { ...none, snapshot: () => gates },
    },
  });
  chips.type(h, "Hold @no");
  fireEvent.click(screen.getByRole("button", { name: "First Honey" }));
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  const { message, session } = await held.promise;
  expect(message).toMatchObject({
    recipients: [first.pubkey],
    tokens: [folder],
  });
  expect(message.picks).toEqual({});
  await publishOutgoing(session, message);
  const event = await published.promise;
  expect(event.tags.filter(([name]) => name === "p")).toEqual([
    ["p", first.pubkey],
  ]);
  expect(event.tags.filter(([name]) => name === MESSAGE_TOKENS_TAG)).toEqual([
    [MESSAGE_TOKENS_TAG, JSON.stringify([folder])],
  ]);
});
it("keeps the note and disables Send for an inaccessible pasted forward until removed", async () => {
  const h = await mountUploadComposer();
  fireEvent.change(h.input(), { target: { value: "Keep this note" } });
  const { forwardClipboard } = await import("./forward-clipboard");
  const payload = forwardClipboard(
    {
      version: 1,
      origin: "https://another.example",
      channelId: "private",
      id: "c".repeat(64),
    },
    "fake text",
  );
  fireEvent.paste(h.input(), {
    clipboardData: {
      getData: (type: string) =>
        type === "text/html" ? payload.html : payload.text,
      items: [],
    },
  });
  expect(await screen.findByText(/belongs to another community/)).toBeVisible();
  expect(h.send()).toBeDisabled();
  expect(h.input()).toHaveValue("Keep this note");
  const remove = screen.getByRole("button", {
    name: "Remove forwarded message",
  });
  remove.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(h.input()).toHaveFocus();
  expect(h.send()).toBeEnabled();
  expect(h.input()).toHaveValue("Keep this note");
});

it("preserves the selected video when pasting a timed forward into a two-video thread", async () => {
  const second = `https://relay.example.test/media/${"b".repeat(64)}.mp4`;
  const options = {
    sourceMessages: true,
    threadRootId: "",
    mediaTimeSeconds: 21,
    mediaTargetUrl: second,
  };
  const h = await mountUploadComposer(options);
  const source = h.owner.session.messages.send("channel", "Original message");
  const root = h.owner.session.messages.send(
    "channel",
    "Two videos",
    [],
    [
      {
        ...uploadDescriptor("first.mp4"),
        url: `https://relay.example.test/media/${"a".repeat(64)}.mp4`,
        type: "video/mp4",
      },
      {
        ...uploadDescriptor("second.mp4"),
        url: second,
        sha256: "b".repeat(64),
        type: "video/mp4",
      },
    ],
  );
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
  options.threadRootId = root;
  h.present(true);
  const { forwardClipboard } = await import("./forward-clipboard");
  const { readForward } = await import("../relay/forwarded-message");
  const { foldMessages } = await import("../relay/fold");
  const payload = forwardClipboard(
    {
      version: 1,
      origin: "https://relay.example.test",
      channelId: "channel",
      id: source,
    },
    "fallback",
  );
  fireEvent.paste(h.input(), {
    clipboardData: {
      getData: (type: string) =>
        type === "text/html" ? payload.html : payload.text,
      items: [],
    },
  });
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.change(h.input(), { target: { value: "Review this cut" } });
  fireEvent.click(h.send());
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(3));
  const event = h.publish.mock.calls[2]?.[0];
  expect(event?.tags).toContainEqual(["e", root, "", "reply"]);
  expect(event?.tags).toContainEqual(["buzz:media", second]);
  expect(event && readForward(event)?.note).toBe("⏱ 0:21 — Review this cut");
  const rows = foldMessages(
    "channel",
    h.owner.session.viewer ?? "",
    h.publish.mock.calls.map(([value]) => value),
    { includeReplies: true },
  );
  expect(
    rows
      .find((row) => row.id === root)
      ?.attachments.filter((item) => item.kind === "video"),
  ).toHaveLength(2);
  expect(rows.find((row) => row.id === event?.id)?.mediaTargetUrl).toBe(second);
});

it.each([
  ["private", "other", true],
  ["dm", "other", true],
  ["solo", "other", true],
  ["private", "channel", false],
  ["public", "other", false],
] as const)(
  "discloses pasted %s source in %s only when privacy requires it",
  async (sourcePrivacy, destination, expected) => {
    const h = await mountUploadComposer({
      sourceMessages: true,
      sourcePrivacy,
      destination,
    });
    const id = h.owner.session.messages.send("channel", "Source message");
    await waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    const { forwardClipboard } = await import("./forward-clipboard");
    const payload = forwardClipboard(
      {
        version: 1,
        origin: "https://relay.example.test",
        channelId: "channel",
        id,
      },
      "Untrusted clipboard text",
    );
    fireEvent.paste(h.input(), {
      clipboardData: {
        getData: (type: string) =>
          type === "text/html" ? payload.html : payload.text,
        items: [],
      },
    });
    await waitFor(() => expect(h.send()).toBeEnabled());
    const composer = within(screen.getByRole("form"));
    const disclosure = composer.queryByText(
      /will be able to read this message, even if they can’t see where it came from/,
    );
    expect(Boolean(disclosure)).toBe(expected);
    if (expected) {
      expect(disclosure).toHaveTextContent("Everyone in #Random");
      expect(
        document.getElementById(`${h.input().id}-forward-announcement`),
      ).toHaveTextContent(/Everyone in #Random will be able to read/);
      expect(
        document.getElementById(`${h.input().id}-forward-announcement`),
      ).toHaveAttribute("aria-live", "polite");
      expect(
        document.getElementById(`${h.input().id}-forward-announcement`),
      ).toHaveAttribute("aria-atomic", "true");
      expect(h.send()).toHaveAccessibleDescription(
        /Everyone in #Random will be able to read/,
      );
      // Reopen the same saved forward in its source conversation: destination is
      // derived from the live composer, not persisted alongside the locator.
      await waitFor(() =>
        expect(readView(h.scope, "draft:other", null)).toHaveProperty(
          "forward",
        ),
      );
      writeView(
        h.scope,
        "draft:channel",
        readView(h.scope, "draft:other", null),
      );
      h.retargetChannel("channel");
      await waitFor(() => expect(h.send()).toBeEnabled());
      expect(
        within(screen.getByRole("form")).queryByText(
          /will be able to read this message/,
        ),
      ).not.toBeInTheDocument();
      h.retargetChannel("other");
      await waitFor(() =>
        expect(h.send()).toHaveAccessibleDescription(
          /Everyone in #Random will be able to read/,
        ),
      );
      const region = document.getElementById(
        `${h.input().id}-forward-announcement`,
      );
      for (const [active, shown] of [
        [false, true],
        [true, false],
      ] as const) {
        h.present(active, shown);
        expect(region).toBeInTheDocument();
        expect(region).toBeEmptyDOMElement();
        h.present(true);
        await waitFor(() =>
          expect(region).toHaveTextContent(
            /Everyone in #Random will be able to read/,
          ),
        );
      }

      fireEvent.click(
        screen.getByRole("button", { name: "Remove forwarded message" }),
      );
      expect(
        within(screen.getByRole("form")).queryByText(
          /will be able to read this message/,
        ),
      ).not.toBeInTheDocument();
      expect(region).toBeInTheDocument();
      expect(region?.parentElement).toBe(document.body);
      expect(region).toBeEmptyDOMElement();
      // The source is warm: repasting must update the existing live region.
      fireEvent.paste(h.input(), {
        clipboardData: {
          getData: (type: string) =>
            type === "text/html" ? payload.html : payload.text,
          items: [],
        },
      });
      await waitFor(() => expect(h.send()).toBeEnabled());
      expect(
        document.getElementById(`${h.input().id}-forward-announcement`),
      ).toBe(region);
      expect(region).toHaveTextContent(
        /Everyone in #Random will be able to read/,
      );
      expect(h.send()).toHaveAccessibleDescription(
        /Everyone in #Random will be able to read/,
      );
    }
  },
);

it("pastes a copied forward literally inside a code block", async () => {
  const h = mount();
  await h.user.type(h.input(), "```");
  expect(h.input().querySelector("pre")).not.toBeNull();
  const { forwardClipboard } = await import("./forward-clipboard");
  const payload = forwardClipboard(
    {
      version: 1,
      origin: "https://relay.example.test",
      channelId: "source",
      id: "ab".repeat(32),
    },
    "Literal copied text",
  );
  fireEvent.paste(h.input(), {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === "text/html" ? payload.html : payload.text,
    },
  });
  expect(h.input().querySelector("pre code")).toHaveTextContent(payload.text);
  expect(
    screen.queryByRole("button", { name: "Remove forwarded message" }),
  ).not.toBeInTheDocument();
});

it("lets a send gate keep or refuse a message the composer would publish, and publishes when a gate throws", async () => {
  const kept: OutgoingMessage[] = [];
  let session: RelaySession | undefined;
  let hold: (message: OutgoingMessage) => boolean | { refuse: string } = (
    message,
  ) => {
    kept.push(message);
    return true;
  };
  const gate = {
    id: "gate",
    key: "test/gate",
    pluginId: "test",
    revision: "1",
    hold: (message: OutgoingMessage, from: RelaySession) => {
      session = from;
      return hold(message);
    },
  };
  const later: string[] = [];
  const gates = [
    {
      ...gate,
      id: "later",
      key: "test/later",
      hold: (message: OutgoingMessage) => later.push(message.text) < 0,
    },
    gate,
  ];
  const chips = folderChips();
  const { folder } = chips;
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount();
  h.retarget({
    extensions: {
      tools: none,
      inline: none,
      completions: chips.completions,
      sendGates: { snapshot: () => gates, subscribe: () => () => {} },
    },
  });
  chips.type(h, "Hold @no");
  h.submit();
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(later).toEqual([]);
  expect(kept).toEqual([
    {
      channelId: "channel",
      text: "Hold /notes ",
      recipients: [],
      references: [],
      attachments: [],
      picks: {},
      tokens: [folder],
    },
  ]);

  hold = () => ({ refuse: "The queue is full." });
  h.fill("Refuse me");
  h.submit();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The queue is full.",
  );
  expect(h.input()).toHaveValue("Refuse me");
  expect(h.messages.send).not.toHaveBeenCalled();

  hold = () => {
    throw new Error("Gate failed");
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.fill("Send me");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send).toHaveBeenCalledWith("channel", "Send me", [], []);
  expect(later).toEqual(["Send me"]);

  let signed: string[][] = [];
  h.messages.send.mockImplementation(() => {
    signed = signedMessageTokenTags();
    return "channel-id";
  });
  await expect(
    publishOutgoing(session as RelaySession, kept[0] as OutgoingMessage),
  ).resolves.toBe("channel-id");
  expect(h.messages.send.mock.calls[1]?.[1]).toBe("Hold /notes ");
  expect(signed).toEqual([[MESSAGE_TOKENS_TAG, JSON.stringify([folder])]]);
});

function mountAccessory(component: ComponentType<ComposerAccessoryProps>) {
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const accessories: readonly Contribution<ComposerAccessory>[] = [
    {
      id: "fixture",
      key: "test/fixture",
      pluginId: "test",
      revision: "1",
      title: "Fixture",
      component,
    },
  ];
  const h = mount();
  h.retarget({
    extensions: {
      tools: none,
      inline: none,
      completions: none,
      accessories: { snapshot: () => accessories, subscribe: () => () => {} },
    },
  });
  return h;
}

it("returns focus to the composer when a focused accessory control goes away", () => {
  function Accessory({ onFocusedRemoval }: ComposerAccessoryProps) {
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => {
      if (!shown) onFocusedRemoval?.();
    }, [shown, onFocusedRemoval]);
    return shown ? (
      <button type="button" onClick={() => setShown(false)}>
        Dismiss
      </button>
    ) : null;
  }
  const h = mountAccessory(Accessory);
  const dismiss = screen.getByRole("button", { name: "Dismiss" });
  act(() => dismiss.focus());
  fireEvent.click(dismiss);
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(h.input()).toHaveFocus();
});

/** Mac history at home, with Back to settings and then home again. */
async function composerHistory() {
  const platform = vi
    .spyOn(navigator, "platform", "get")
    .mockReturnValue("MacIntel");
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const bindings = createShortcutBindings(window);
  const shortcuts = new ShortcutsService(ctx, window, bindings);
  const controller = createNavigationController(createMemoryHistory());
  const navigation = controller.navigation;
  const remove = registerNavigationShortcuts(shortcuts, navigation);
  onTestFinished(async () => {
    remove();
    controller.dispose();
    bindings.dispose();
    await ctx.fiber.dispose();
    platform.mockRestore();
  });
  const at = () => navigation.snapshot().attempt.entry.target.kind;
  void navigation.open({ version: 1, kind: "home" });
  void navigation.open({ version: 1, kind: "settings" });
  void navigation.open({ version: 1, kind: "home" });
  await vi.waitFor(() => {
    expect(navigation.snapshot().canGoBack).toBe(true);
    expect(at()).toBe("home");
  });
  /** False when the press was taken from the caret. */
  const press = (input: HTMLElement, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(input, {
      key: "ArrowLeft",
      code: "ArrowLeft",
      metaKey: true,
      ...init,
    });
  return {
    bindings,
    press,
    async wentBack() {
      await vi.waitFor(() => expect(at()).toBe("settings"));
    },
    async stayed(kind = "home") {
      await act(async () => {});
      expect(at()).toBe(kind);
    },
  };
}

it("counts the automatic mention as empty for Command-arrow history until the user edits", async () => {
  const history = await composerHistory();
  const h = mount({ defaultMention: second });
  expect(h.input()).toHaveValue(`@${second.name} `);
  expect(history.press(h.input())).toBe(false);
  await history.wentBack();
  h.fill("my own draft");
  expect(history.press(h.input())).toBe(true);
  await history.stayed("settings");
});

it.each(["text", "a GIF"])(
  "keeps Command arrows for the caret in a composer with %s",
  async (content) => {
    const history = await composerHistory();
    if (content === "a GIF")
      writeView("scope", "draft:channel", {
        text: "",
        recipients: [],
        gifs: ["![Party](https://example.org/party.gif)"],
      });
    const h = mount({}, undefined, first.pubkey);
    if (content === "text") h.fill("draft");
    expect(history.press(h.input())).toBe(true);
    await history.stayed();
  },
);

it("keeps Command arrows for the caret in other empty inputs", async () => {
  const history = await composerHistory();
  const input = document.body.appendChild(document.createElement("input"));
  onTestFinished(() => input.remove());
  expect(history.press(input)).toBe(true);
  await history.stayed();
});

it("runs a modified-arrow Back rebinding from a composer with text", async () => {
  const history = await composerHistory();
  const h = mount();
  h.fill("draft");
  history.bindings.set("navigation-back", {
    key: "ArrowLeft",
    mod: true,
    shift: true,
  });
  expect(history.press(h.input(), { shiftKey: true })).toBe(false);
  await history.wentBack();
});

it("goes back on the control character WebKit can report for Command-Left", async () => {
  const history = await composerHistory();
  const h = mount();
  expect(history.press(h.input(), { key: "\u001c", keyCode: 37 })).toBe(false);
  await history.wentBack();
});

it.each(["no history that way", "a rebound Back"])(
  "moves the caret, not history, on a control-character Command arrow with %s",
  async (reason) => {
    const history = await composerHistory();
    const h = mount({ defaultMention: second });
    const arrow =
      reason === "a rebound Back"
        ? { key: "\u001c", keyCode: 37 }
        : { key: "\u001d", code: "ArrowRight", keyCode: 39 };
    if (reason === "a rebound Back")
      history.bindings.set("navigation-back", { key: "u", mod: true });
    // Taken by the caret handler rather than typed as the control character.
    expect(history.press(h.input(), arrow)).toBe(false);
    await history.stayed();
    expect(h.input()).toHaveValue(`@${second.name} `);
  },
);
