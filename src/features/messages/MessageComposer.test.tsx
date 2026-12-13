// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  longMentionDraft,
  longRichDraft,
  pasteRichDraft,
  placeholderPeople,
} from "./composer-testing";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useLayoutEffect } from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerCompletion,
  ComposerCompletionProps,
  CompletionResult,
} from "../conversation/contracts";
import { mentionQuery } from "../../bundled/mentions/mention-query";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { MessageComposer } from "./MessageComposer";
import { MessageMarkdown } from "./MessageMarkdown";
import { InlineChip } from "../../shared/design-system/ui/InlineChip";
import { MessageEditScope, useMessageEditScope } from "./MessageEditScope";
import { createRelaySession } from "../relay/session";
import { cachedRoster, keypair, metadata, roster } from "../relay/testing";
import type { ChannelSummary } from "../relay/contracts";
import { writeView } from "../../shared/view-state";
import type { ComposerInputElement } from "./composer-dom";
import { profileTarget } from "../profiles/target";
import { setMarkdownAsTypedPreference } from "./markdown-input-preference";
import { MENTION_END_KEYS } from "./mention-draft";
import {
  first,
  second,
  fillComposer,
  saveInFocus,
  mount,
  editableMessage,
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

it.each([undefined, "thread-root"])(
  "shows only human typing above the composer in scope %s",
  (threadRootId) => {
    const scope = threadRootId ? { threadRootId } : {};
    const h = mount(scope);
    const human = "c".repeat(64);
    h.setProfiles(
      new Map([
        [human, { name: "Sam" }],
        [first.pubkey, { name: "Assistant", isAgent: true }],
      ]),
    );
    const entries = [
      { pubkey: human, channelId: "channel", ...scope },
      { pubkey: first.pubkey, channelId: "channel", ...scope },
      {
        pubkey: second.pubkey,
        channelId: "channel",
        threadRootId: "another-thread",
      },
    ];
    h.retarget({
      session: {
        ...h.session,
        typing: { ...h.session.typing, snapshot: () => entries },
      },
    });
    const status = within(h.container).getByRole("status", {
      name: "Conversation activity",
    });
    expect(status).toHaveTextContent(/^Assistant is working\. Sam is typing$/);
    expect(
      within(h.container).getByText("Sam is typing", {
        selector: "span[aria-hidden] span",
      }),
    ).toBeVisible();
    expect(
      within(h.container).queryByRole("button", { name: /Activity:/ }),
    ).toBeNull();
  },
);

it("consumes a handled slash command without publishing it", async () => {
  const onCommand = vi.fn((command: string) =>
    command === "/leave" ? Promise.resolve(true) : false,
  );
  const h = mount({ onCommand });
  h.fill("  /leave  ");
  h.submit();
  await waitFor(() => expect(h.input()).toHaveValue(""));
  expect(onCommand).toHaveBeenCalledExactlyOnceWith(
    "/leave",
    expect.any(AbortSignal),
  );
  expect(h.messages.send).not.toHaveBeenCalled();

  h.fill("/shrug");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send).toHaveBeenCalledWith("channel", "/shrug", [], []);
});

it("keeps a slash command draft when its handler refuses", async () => {
  const h = mount({
    onCommand: async () => {
      throw new Error("Transfer ownership before leaving the channel.");
    },
  });
  h.fill("/leave");
  h.submit();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Transfer ownership before leaving the channel.",
  );
  expect(h.input()).toHaveValue("/leave");
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("carries a held edit not yet saved to the target confirmed in the same render", () => {
  const c = mount();
  c.holdReplies(true);
  fillComposer(c.input(), "Quick words");
  // A tool inside the composer, and any composer it opens, sees only the hold.
  const tool = () => screen.getByTestId("tool-hold");
  expect(tool()).toHaveAttribute("data-held", "true");
  expect(tool()).not.toHaveAttribute("data-draft");
  c.holdReplies(false, { threadRootId: "root" });
  expect(c.input()).toHaveAccessibleName("Reply to thread");
  expect(c.input()).toHaveProperty("value", "Quick words");
  // Typing continues after the carried text, also once effects replay.
  expect(c.input()).toHaveFocus();
  expect(c.input()).toHaveProperty("selectionStart", "Quick words".length);
  expect(tool()).toHaveAttribute("data-held", "false");
  expect(tool()).not.toHaveAttribute("data-draft");
  expect(tool()).not.toHaveAttribute("data-release");
  // A later visit shows the draft while the reader looks for the target.
  c.remount(true);
  expect(c.input()).toHaveProperty("value", "Quick words");
  expect(tool()).toHaveAttribute("data-held", "false");
});

it("keeps held text in its editor until the release can move it", () => {
  const c = mount();
  c.holdReplies(true);
  fillComposer(c.input(), "Quick words");
  const setItem = Storage.prototype.setItem;
  const full = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (
        key.startsWith('buzz-view.v1:["scope"') &&
        !key.includes("reply-hold:")
      )
        throw new DOMException("Storage is full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
  const tool = () => screen.getByTestId("tool-hold");
  c.holdReplies(false, { threadRootId: "root" });
  expect(c.input()).toHaveProperty("value", "Quick words");
  expect(tool()).toHaveAttribute("data-held", "true");
  full.mockRestore();
  fillComposer(c.input(), "Quick words, more");
  saveInFocus(c.input());
  expect(c.input()).toHaveProperty("value", "Quick words, more");
  expect(tool()).toHaveAttribute("data-held", "false");
});

it("publishes typing for text edits but not caret-driven token expansion", () => {
  const text = `[Honey](${profileTarget(first.pubkey)})`;
  writeView("scope", "draft:channel", text);
  const h = mount();
  const send = vi.fn(async () => {});
  h.retarget({
    session: { ...h.session, typing: { ...h.session.typing, send } },
  });
  expect(h.input().querySelector("[data-source]")).not.toBeNull();
  act(() => h.input().setSelectionRange(text.length, text.length));
  fireEvent.keyDown(h.input(), { key: "ArrowLeft" });
  expect(h.input().querySelector("[data-source]")).toBeNull();
  expect(h.input()).toHaveValue(text);
  expect(send).not.toHaveBeenCalled();
  h.fill(`${text}x`);
  expect(send).toHaveBeenCalledTimes(1);
});

it("hides the formatting toggle while this device keeps Markdown as typed, live", () => {
  try {
    mount();
    const toggle = () =>
      screen.queryByRole("button", { name: "Toggle formatting" });
    expect(toggle()).toBeVisible();
    act(() => setMarkdownAsTypedPreference(true));
    expect(toggle()).toBeNull();
    act(() => setMarkdownAsTypedPreference(false));
    expect(toggle()).toBeVisible();
  } finally {
    act(() => setMarkdownAsTypedPreference(false));
    localStorage.removeItem("buzz-message-markdown-as-typed.v1");
  }
});

it("types into a long chip-heavy draft without redrawing its link chips", async () => {
  const h = mount();
  const renders = vi.mocked(MessageMarkdown);
  renders.mockClear();
  pasteRichDraft(h.input(), longRichDraft());
  expect(h.input().querySelectorAll("[data-source]")).toHaveLength(45);
  // The paste drew the chips, each as its link label.
  expect(renders).toHaveBeenCalled();
  const chip = h.input().querySelector<HTMLElement>("[data-source]");
  expect(chip?.textContent).toBe(
    chip?.dataset.source?.match(/^\[(.*)\]\(/)?.[1],
  );
  const text = h.input().value;
  const middle = text.indexOf(" bravo", text.length / 2) + 1;
  act(() => h.input().setSelectionRange(middle, middle));
  renders.mockClear();
  await h.user.keyboard("xyz");
  // The composer re-renders per keystroke to save the draft; the chips'
  // props (emoji, extensions, directory, members) must hold across it.
  expect(renders).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue(
    `${text.slice(0, middle)}xyz${text.slice(middle)}`,
  );
  expect(h.input().querySelectorAll("[data-source]")).toHaveLength(45);
});

it("types into a mention-heavy draft without redrawing its recipient chips", async () => {
  const people = placeholderPeople(20);
  writeView("scope", "draft:channel", longMentionDraft(people));
  const h = mount();
  const chips = () =>
    [...h.input().querySelectorAll("[data-source] .inline-chip")].map(
      (chip) => chip.getAttribute("aria-label")?.split(",")[0],
    );
  expect(chips()).toEqual(people.map((person) => `Person ${person.name}`));
  const text = h.input().value;
  act(() => {
    h.input().focus();
    h.input().setSelectionRange(text.length, text.length);
  });
  const renders = vi.mocked(InlineChip);
  renders.mockClear();
  await h.user.keyboard("xyz");
  // Members, roster and archives feed the chip names; typing must not
  // rebuild them.
  expect(renders).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue(`${text}xyz`);
  expect(chips()).toHaveLength(20);
});

it("retires reply controls immediately and preserves the draft when replying again", () => {
  const h = mount({
    replyContext: <button type="button">Cancel reply to Honey</button>,
  });
  fireEvent.change(h.input(), { target: { value: "Draft in progress" } });
  const previous = screen.getByRole("button", {
    name: "Cancel reply to Honey",
  });

  h.retarget({ replyContext: undefined });
  expect(previous.closest("[inert]")).not.toBeNull();
  expect(
    screen.queryByRole("button", { name: "Cancel reply to Honey" }),
  ).toBeNull();
  expect(h.input()).toHaveValue("Draft in progress");

  h.retarget({
    replyContext: <button type="button">Cancel reply to Wes</button>,
  });
  const current = screen.getByRole("button", { name: "Cancel reply to Wes" });
  expect(current.closest("[inert]")).toBeNull();
  expect(screen.queryByText("Cancel reply to Honey")).toBeNull();
  expect(h.input()).toHaveValue("Draft in progress");
});

it("shows a local draft in the cached composer without completion, typing or transport reads", async () => {
  const viewer = keypair(),
    relay = keypair();
  const query = vi.fn(async () => []);
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      query,
      media: () => undefined,
    },
    {
      cachedOnly: true,
      prepared: true,
      persistence: {
        roster: cachedRoster(relay.pubkey, [
          roster(relay, "channel", [viewer.pubkey]),
          metadata(relay, "channel", "General"),
        ]),
        read: async () => [],
        write: async () => {},
        remove: async () => {},
        retain: async () => {},
        clear: async () => {},
        close() {},
      },
    },
  );
  await owner.restore();
  writeView("cached-composer", "draft:channel", "!Saved draft");
  const typing = vi.fn(owner.session.typing.subscribe);
  const h = mount({
    session: {
      ...owner.session,
      typing: { ...owner.session.typing, subscribe: typing },
    },
    scope: "cached-composer",
  });
  try {
    expect(h.input()).toHaveValue("!Saved draft");
    expect(h.input()).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.queryByText(/does not support sending/),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.focus(h.input());
    fireEvent(document, new Event("selectionchange"));
    h.submit();
    await act(async () => {}); // Flush mounted effects before the negative assertions.
    expect(h.completionRequests).toEqual([]);
    expect(typing).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(h.input()).toHaveValue("!Saved draft");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    h.unmount();
    owner.dispose();
  }
});

it.each([true, false])(
  "reports focused form removal only while it owns focus (focused=%s)",
  (focused) => {
    const initial = vi.fn();
    const latest = vi.fn();
    const h = mount({ autoFocus: false, onFocusedRemoval: initial });
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      if (focused) h.input().focus();
      else outside.focus();
      h.retarget({ channelName: "Renamed", onFocusedRemoval: latest });
      expect(initial).not.toHaveBeenCalled();
      expect(latest).not.toHaveBeenCalled();
      h.unmount();
      expect(initial).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledTimes(focused ? 1 : 0);
      if (!focused) expect(outside).toHaveFocus();
    } finally {
      h.unmount();
      outside.remove();
    }
  },
);

function archiveToastFixture() {
  const base = mount({}, undefined, first.pubkey);
  base.unmount();
  const summary = (archived = false): ChannelSummary => ({
    id: "channel",
    name: "General",
    channelType: "stream",
    members: [first.pubkey, second.pubkey],
    ...(archived ? { archived: true } : {}),
  });
  let channel = summary();
  let list = { status: "ready" as const, channels: [channel] };
  const session = {
    ...base.session,
    channels: {
      ...base.session.channels,
      get: () => channel,
      list: () => list,
    },
  };
  const row = editableMessage();
  let editScope: ReturnType<typeof useMessageEditScope>;
  function Probe() {
    editScope = useMessageEditScope();
    return null;
  }
  const tree = (shown = true) => (
    <ToastProvider>
      <MessageEditScope>
        <Probe />
        <button type="button">Outside composer</button>
        {shown && (
          <MessageComposer
            session={session}
            scope="archive-toast"
            channelId="channel"
            channelName="General"
            editMessages={[row]}
          />
        )}
      </MessageEditScope>
    </ToastProvider>
  );
  userEvent.setup();
  const view = render(tree(), { reactStrictMode: true });
  const input = () => screen.getByRole("textbox") as ComposerInputElement;
  return {
    input,
    edit() {
      act(() => editScope?.current?.(row));
    },
    fill(text: string) {
      act(() => {
        input().focus();
        input().value = text;
      });
      fireEvent.input(input());
    },
    remove(archived = true) {
      channel = summary(archived);
      list = { ...list, channels: [channel] };
      view.rerender(tree(false));
    },
    restore() {
      channel = summary();
      list = { ...list, channels: [channel] };
      view.rerender(tree());
    },
  };
}

it.each(["draft", "edit"])(
  "offers the focused archived %s text for copying and restores the saved draft",
  async (mode) => {
    const h = archiveToastFixture();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    onTestFinished(() => write.mockRestore());
    h.fill("Saved draft");
    if (mode === "edit") {
      h.edit();
      expect(h.input()).toHaveAccessibleName("Edit message");
      h.fill("Unsent **edit**");
    }
    const text = h.input().value;
    h.remove();
    fireEvent.click(await screen.findByRole("button", { name: "Copy text" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith(text));
    expect(
      await screen.findByText("Text copied", { exact: true }),
    ).toBeVisible();
    h.restore();
    expect(h.input()).toHaveValue("Saved draft");
  },
);

it.each([
  { text: "  \n ", focused: true, archived: true },
  { text: "Saved draft", focused: false, archived: true },
  { text: "Saved draft", focused: true, archived: false },
])(
  "does not offer text for unrelated or empty removal: %j",
  async ({ text, focused, archived }) => {
    const h = archiveToastFixture();
    h.fill(text);
    if (!focused)
      screen.getByRole("button", { name: "Outside composer" }).focus();
    h.remove(archived);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Copy text" })).toBeNull();
  },
);

it("keeps the captured text retryable when clipboard copying fails", async () => {
  const h = archiveToastFixture();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Clipboard unavailable"))
    .mockResolvedValue(undefined);
  onTestFinished(() => write.mockRestore());
  h.fill("Keep this text");
  h.remove();
  fireEvent.click(await screen.findByRole("button", { name: "Copy text" }));
  expect(
    await screen.findByText("Couldn’t copy text", { exact: true }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(write).toHaveBeenLastCalledWith("Keep this text");
  expect(await screen.findByText("Text copied", { exact: true })).toBeVisible();
});

it("a first focus request starts after the retained mention and later requests preserve selection", () => {
  writeView("scope", "draft:channel", {
    text: "@Honey existing prose",
    recipients: [{ ...first, start: 0, end: 6 }],
  });
  const h = mount({ autoFocus: false });
  act(() => h.input().setSelectionRange(0, 0));
  h.retarget({ focusRequest: 1 });
  expect(h.input()).toHaveFocus();
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([21, 21]);
  act(() => h.input().setSelectionRange(7, 7));
  h.retarget({ channelName: "Renamed" });
  expect(h.input().selectionStart).toBe(7);
  h.retarget({ focusRequest: 2 });
  expect(h.input().selectionStart).toBe(7);
  act(() => h.input().setSelectionRange(0, 6));
  h.retarget({ focusRequest: 3 });
  expect([h.input().selectionStart, h.input().selectionEnd]).toEqual([0, 6]);
});

it("autofocuses each selected conversation once without stealing focus on updates", () => {
  const h = mount({ autoFocus: true });
  expect(h.input()).toHaveFocus();
  const other = document.createElement("button");
  document.body.append(other);
  try {
    other.focus();
    h.retarget({ channelName: "Renamed", autoFocus: false });
    h.retarget({ autoFocus: true });
    expect(other).toHaveFocus();
    h.retarget({ channelId: "another-channel" });
    expect(h.input()).toHaveFocus();
    h.retarget({ channelId: "keyboard-navigation" });
    expect(h.input()).toHaveFocus();
  } finally {
    other.remove();
  }
});

it("defers initial focus until a loading conversation enables its composer", () => {
  const h = mount({ autoFocus: true, disabled: true });
  expect(h.input()).not.toHaveFocus();
  h.retarget({ disabled: false });
  expect(h.input()).toHaveFocus();
});

it("cancels a deferred draft handoff when another control takes focus and disappears", () => {
  const row = document.createElement("button");
  const later = document.createElement("button");
  document.body.append(row, later);
  try {
    row.focus();
    const h = mount({ autoFocus: { current: row }, disabled: true });
    later.focus();
    later.remove();
    h.retarget({ disabled: false });
    expect(document.activeElement).toBe(document.body);
    expect(h.input()).not.toHaveFocus();
  } finally {
    row.remove();
    later.remove();
  }
});

it("hands the live draft target to its editor through StrictMode replay", () => {
  const row = document.createElement("button");
  document.body.append(row);
  const origin: { current: HTMLElement | null } = { current: row };
  const moved = (event: FocusEvent) => {
    if (event.target !== origin.current) origin.current = null;
  };
  document.addEventListener("focusin", moved, true);
  try {
    row.focus();
    writeView("scope", "draft:channel", "Saved draft");
    const h = mount({ autoFocus: origin });
    expect(h.input()).toHaveFocus();
    expect(origin.current).toBe(h.input());
    expect(h.input().selectionEnd).toBe("Saved draft".length);
  } finally {
    document.removeEventListener("focusin", moved, true);
    row.remove();
  }
});

it("does not redo initial focus when a focused composer is disabled and enabled again", () => {
  writeView("scope", "draft:channel", "Saved draft");
  const h = mount({ autoFocus: true });
  act(() => h.input().setSelectionRange(1, 4));
  h.retarget({ disabled: true });
  h.retarget({ disabled: false });
  expect(h.input().selectionStart).toBe(1);
  expect(h.input().selectionEnd).toBe(4);
});

it("does not take focus when the composer is enabled after another control takes it", () => {
  const other = document.createElement("button");
  document.body.append(other);
  try {
    const h = mount({ autoFocus: true, disabled: true });
    other.focus();
    h.retarget({ disabled: false });
    expect(other).toHaveFocus();
  } finally {
    other.remove();
  }
});

it("defers initial focus until an inert startup ancestor is revealed", async () => {
  document.body.setAttribute("inert", "");
  try {
    const h = mount({ autoFocus: true });
    expect(h.input()).not.toHaveFocus();
    document.body.removeAttribute("inert");
    await waitFor(() => expect(h.input()).toHaveFocus());
  } finally {
    document.body.removeAttribute("inert");
  }
});

it("does not reclaim startup focus after a control that took focus unmounts", async () => {
  document.body.setAttribute("inert", "");
  try {
    const h = mount({ autoFocus: true });
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    other.remove();
    expect(document.activeElement).toBe(document.body);
    document.body.removeAttribute("inert");
    await act(async () => {}); // Observer callback runs as a microtask.
    expect(h.input()).not.toHaveFocus();
  } finally {
    document.body.removeAttribute("inert");
  }
});

it("does not take focus from a modal when the conversation mounts behind it", () => {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const search = document.createElement("input");
  dialog.append(search);
  document.body.append(dialog);
  try {
    search.focus();
    mount({ autoFocus: true });
    expect(search).toHaveFocus();
  } finally {
    dialog.remove();
  }
});

it.each([
  ["an open popup trigger", { "data-popup-open": "" }],
  ["a menu", { role: "menu" }],
])("does not take focus from %s when the conversation mounts", (_, attrs) => {
  const owner = document.createElement("button");
  for (const [name, value] of Object.entries(attrs))
    owner.setAttribute(name, value);
  document.body.append(owner);
  try {
    owner.focus();
    mount({ autoFocus: true });
    expect(owner).toHaveFocus();
  } finally {
    owner.remove();
  }
});

it("takes focus from a row whose hover preview is open when the conversation mounts", () => {
  const row = document.createElement("button");
  row.setAttribute("data-popup-open", "");
  row.setAttribute("data-popup-preview", "");
  document.body.append(row);
  try {
    row.focus();
    const h = mount({ autoFocus: true });
    expect(h.input()).toHaveFocus();
  } finally {
    row.remove();
  }
});

it("restores the draft end through StrictMode replay without resetting a deliberate selection on updates", () => {
  writeView("scope", "draft:channel", "Saved draft");
  const h = mount({ autoFocus: true });
  expect(h.input()).toHaveFocus();
  expect(h.input().selectionStart).toBe("Saved draft".length);
  expect(h.input().selectionEnd).toBe("Saved draft".length);
  act(() => h.input().setSelectionRange(1, 4));
  h.retarget({ channelName: "Renamed" });
  expect(h.input().selectionStart).toBe(1);
  expect(h.input().selectionEnd).toBe(4);
  h.retarget({ channelId: "other" });
  h.retarget({ channelId: "channel" });
  expect(h.input()).toHaveFocus();
  expect(h.input().selectionStart).toBe("Saved draft".length);
});

it("lets an explicit focus restoration in the mount commit win", () => {
  const h = mount();
  h.unmount();
  const target = document.createElement("button");
  document.body.append(target);
  function RestoreFocus() {
    useLayoutEffect(() => target.focus(), []);
    return null;
  }
  try {
    render(
      <>
        <MessageComposer
          session={h.session}
          scope="scope"
          channelId="channel"
          channelName="General"
          autoFocus
        />
        <RestoreFocus />
      </>,
      { reactStrictMode: true },
    );
    expect(target).toHaveFocus();
  } finally {
    target.remove();
  }
});

it("leaves focus alone unless an enabled composer opts into mount focus", () => {
  const h = mount();
  expect(h.input()).not.toHaveFocus();
  h.retarget({
    channelId: "disabled-channel",
    disabled: true,
    autoFocus: true,
  });
  expect(h.input()).not.toHaveFocus();
});

it("keeps unpublished completions invisible but lets Escape revoke pending work", () => {
  const h = mount();
  const input = h.input();
  input.focus();
  h.fill("!pending");
  const pending = h.completionRequests.length - 1;
  expect(pending).toBeGreaterThanOrEqual(0);
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "" })).not.toBeInTheDocument();
  expect(input).not.toHaveAttribute("aria-controls");
  expect(input).not.toHaveAttribute("aria-haspopup");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(h.publish(pending, "late result")).toBe(false);
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(input).toHaveValue("!pending");

  h.fill("!fresh");
  expect(h.publish(h.completionRequests.length - 1)).not.toBe(false);
  expect(screen.getByRole("option", { name: "chosen" })).toBeVisible();
  expect(input).toHaveAttribute("aria-controls");
});

it("shows provider-owned pending and retry states and hides an empty publication", () => {
  const h = mount();
  const input = h.input();
  input.focus();
  h.fill("!search");
  const publish = h.completionRequests.at(-1);
  if (!publish) throw new Error("No observed completion request");
  act(() => {
    publish({ items: [], status: "Searching fixture…" });
  });
  expect(screen.getByRole("status", { name: "" })).toHaveTextContent(
    "Searching fixture…",
  );
  const retry = vi.fn(() =>
    publish({
      items: [
        { id: "recovered", label: "Recovered", edit: { text: "recovered" } },
      ],
    }),
  );
  act(() => {
    publish({ items: [], status: "Unavailable", retry });
  });
  expect(
    screen.getByRole("option", { name: "Retry suggestions" }),
  ).toBeVisible();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("option", { name: "Recovered" })).toBeVisible();
  expect(h.messages.send).not.toHaveBeenCalled();
  act(() => {
    publish({ items: [] });
  });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(input).not.toHaveAttribute("aria-controls");
});

it.each(["click", "Enter", "Tab", " "])(
  "accepts the displayed completion by stable ID during a publication refresh via %s",
  (key) => {
    const h = mount();
    const input = h.input();
    input.focus();
    h.fill("!search");
    const publish = h.completionRequests.at(-1);
    if (!publish) throw new Error("No observed completion request");
    const other = { id: "other", label: "Other", edit: { text: "other" } };
    const chosen = { id: "chosen", label: "Chosen", edit: { text: "old" } };
    act(() => {
      publish({ items: [other, chosen], spaceId: chosen.id });
    });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const option = screen.getByRole("option", { name: "Chosen" });
    expect(option).toHaveAttribute("aria-selected", "true");

    act(() => {
      publish({
        items: [
          { ...chosen, label: "Refreshed", edit: { text: "fresh" } },
          other,
        ],
        spaceId: chosen.id,
      });
      // Hold React's commit until after the event, as when a provider's
      // passive effect publishes just before an input event is dispatched.
      expect(option).toHaveTextContent("Chosen");
      if (key === "click") fireEvent.click(option);
      else fireEvent.keyDown(input, { key });
    });
    expect(input).toHaveValue("fresh ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it("selects the exact match on Space from a publication React has not rendered yet", () => {
  const h = mount();
  const input = h.input();
  input.focus();
  h.fill("!search");
  const publish = h.completionRequests.at(-1);
  if (!publish) throw new Error("No observed completion request");
  const chosen = { id: "chosen", label: "Chosen", edit: { text: "chosen" } };
  act(() => {
    publish({ items: [chosen] });
  });
  expect(screen.getByRole("option", { name: "Chosen" })).toBeVisible();
  act(() => {
    // The provider decides Space on the keystroke that completed the name,
    // and a fast Space arrives before React commits that publication.
    publish({ items: [chosen], spaceId: chosen.id });
    expect(fireEvent.keyDown(input, { key: " " })).toBe(false);
  });
  expect(input).toHaveValue("chosen ");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(h.messages.send).not.toHaveBeenCalled();
});

/** The real `@` syntax with a provider that answers each query from its mount
 * effect, as the bundled providers do: one row named by the query, the exact
 * name decided on Space, and a settled empty result once a Space is typed.
 * `mounted` runs in that effect before the publication, after the host has
 * committed what it shows for the query on its own. */
function mountTypeahead(mounted?: (query: string) => void, viewer?: string) {
  function Completion({ query, publish }: ComposerCompletionProps) {
    useEffect(() => {
      mounted?.(query.query);
      const withdraw = publish(
        query.query.includes(" ")
          ? { items: [] }
          : {
              items: [
                {
                  id: first.pubkey,
                  label: `Honey ${query.query}`,
                  edit: { mention: first },
                },
              ],
              ...(query.query === "honey" ? { spaceId: first.pubkey } : {}),
            },
      );
      return () => {
        if (withdraw) withdraw();
      };
    }, [query.query, publish]);
    return null;
  }
  const completions: readonly Contribution<ComposerCompletion>[] = [
    {
      id: "mentions",
      key: "buzz.mentions/mentions",
      pluginId: "buzz.mentions",
      endKeys: MENTION_END_KEYS,
      style: "mention",
      revision: "1",
      title: "Mention",
      match: ({ text, start }) => mentionQuery(text, start),
      component: Completion,
    },
  ];
  const empty: [] = [];
  const none = { snapshot: () => empty, subscribe: () => () => {} };
  const h = mount(
    {
      extensions: {
        tools: none,
        inline: none,
        completions: { snapshot: () => completions, subscribe: () => () => {} },
      },
    },
    undefined,
    viewer,
  );
  return {
    ...h,
    /** The popup's row labels, or null while the popup is not in the document. */
    rows() {
      const popup = document.querySelector(
        'section[aria-label="Mention suggestions"]',
      );
      return popup
        ? [...popup.querySelectorAll('[role="option"]')].map(
            (row) => row.textContent,
          )
        : null;
    },
  };
}

it("keeps the popup up through each keystroke that continues an open @ query", async () => {
  const h = mountTypeahead();
  const input = h.input();
  input.focus();
  h.fill("@h");
  expect(h.rows()).toEqual(["Honey h"]);
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  // Each delivery of DOM changes is a point at which the browser may paint.
  // The per-query owner remounts on every keystroke, so its popup section is
  // a new node each time; a delivery whose records removed a section without
  // adding its replacement left the popup absent at a paint opportunity.
  const popup = 'section[aria-label$=" suggestions"]';
  const holds = (nodes: NodeList) =>
    [...nodes].some(
      (node) =>
        node instanceof Element &&
        (node.matches(popup) || !!node.querySelector(popup)),
    );
  const deliveries: { removed: boolean; added: boolean }[] = [];
  const observer = new MutationObserver((records) =>
    deliveries.push({
      removed: records.some((record) => holds(record.removedNodes)),
      added: records.some((record) => holds(record.addedNodes)),
    }),
  );
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    env.IS_REACT_ACT_ENVIRONMENT = false;
    for (const text of ["@ho", "@hon", "@hone", "@honey"]) {
      // The draft changes during a discrete event, as under a keystroke, so
      // React commits the new observation in a microtask rather than under
      // act; the provider's rows for it must be in the document by the end
      // of that task, with no delivery in between showing no popup.
      input.addEventListener(
        "select",
        () => {
          input.value = text;
          input.setSelectionRange(text.length, text.length);
        },
        { once: true },
      );
      input.dispatchEvent(new Event("select"));
      await Promise.resolve();
      expect(h.rows()).toEqual([`Honey ${text.slice(1)}`]);
      // The observer's own microtask was queued during React's.
      await Promise.resolve();
    }
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = previous;
    observer.disconnect();
    await act(async () => {});
  }
  expect(deliveries.filter(({ removed, added }) => removed && !added)).toEqual(
    [],
  );
  expect(deliveries.filter(({ removed }) => removed)).toHaveLength(4);
  expect(h.rows()).toEqual(["Honey honey"]);
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("reopens a query at the same offset after Escape with no carried rows", () => {
  // What the host showed for each query before its provider published, once
  // per query: StrictMode runs the provider's mount effect twice.
  const shown: [string, string[] | null][] = [];
  const h = mountTypeahead((query) => {
    if (shown.at(-1)?.[0] !== query) shown.push([query, h.rows()]);
  });
  const input = h.input();
  input.focus();
  h.fill("@hon");
  h.fill("@hone");
  expect(h.rows()).toEqual(["Honey hone"]);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(h.rows()).toBeNull();
  h.fill("@honey");
  expect(h.rows()).toEqual(["Honey honey"]);
  expect(shown).toEqual([
    ["hon", null],
    // A continuing keystroke carries the previous query's rows.
    ["hone", ["Honey hon"]],
    // A query reopened after the popup closed starts empty, as a first one.
    ["honey", null],
  ]);
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("still closes the popup when the query closes, on Escape, and on a Space that selects", () => {
  const h = mountTypeahead();
  const input = h.input();
  input.focus();
  h.fill("@hon");
  expect(h.rows()).toEqual(["Honey hon"]);
  // A settled empty result for the continued query: `@hon ` is prose.
  h.fill("@hon ");
  expect(h.rows()).toBeNull();
  h.fill("@hone");
  expect(h.rows()).toEqual(["Honey hone"]);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(h.rows()).toBeNull();
  h.fill("@honey");
  expect(h.rows()).toEqual(["Honey honey"]);
  expect(fireEvent.keyDown(input, { key: " " })).toBe(false);
  expect(input).toHaveValue("@Honey ");
  expect(h.rows()).toBeNull();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it.each([
  { key: "," },
  { key: "." },
  { key: ";" },
  { key: "'" },
  { key: "!", shiftKey: true },
  { key: "?", shiftKey: true },
  { key: ":", shiftKey: true },
  { key: ")", shiftKey: true },
  { key: '"', shiftKey: true },
  // A Mac types curly quotes with Option and Shift held.
  { key: "’", altKey: true, shiftKey: true },
  { key: "”", altKey: true, shiftKey: true },
])(
  "selects the exact match on closing punctuation and keeps it after the mention: %j",
  (keys) => {
    const h = mountTypeahead();
    const input = h.input();
    input.focus();
    h.fill("@honey");
    expect(fireEvent.keyDown(input, keys)).toBe(false);
    expect(input).toHaveValue(`@Honey${keys.key}`);
    expect(input.selectionStart).toBe(7);
    expect(h.rows()).toBeNull();
    h.submit();
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      `@Honey${keys.key}`,
      [first.pubkey],
      [],
    );
  },
);

it.each([
  { key: "-" },
  { key: " ", shiftKey: true },
  { key: ",", ctrlKey: true },
  { key: ",", metaKey: true },
])(
  "leaves other keys and shortcuts to the editor after an exact match: %j",
  (keys) => {
    const h = mountTypeahead();
    const input = h.input();
    input.focus();
    h.fill("@honey");
    expect(fireEvent.keyDown(input, keys)).toBe(true);
    expect(input).toHaveValue("@honey");
    expect(h.rows()).toEqual(["Honey honey"]);
  },
);

it("keeps closing punctuation literal in code", async () => {
  const h = mountTypeahead();
  h.input().focus();
  act(() => h.input().toggleFormat("code"));
  await h.user.keyboard("@honey");
  expect(h.rows()).toEqual(["Honey honey"]);
  await h.user.keyboard(",");
  expect(h.input()).toHaveValue("@honey,");
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).toBeNull();
});

it("keeps closing punctuation after the link a typed name becomes while editing", async () => {
  // Edits add references, never recipients.
  const h = mountTypeahead(undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(screen.getByText("Editing message")).toBeVisible();
  h.fill("@honey");
  expect(fireEvent.keyDown(h.input(), { key: "," })).toBe(false);
  const link = `[@Honey](${profileTarget(first.pubkey)}),`;
  expect(h.input().value).toBe(link);
  await h.user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(h.messages.edit).toHaveBeenCalledOnce();
  expect(h.messages.edit.mock.calls[0]?.[1]).toBe(link);
});

it.each(["click", "Enter", "Tab"])(
  "rejects withdrawn or ineligible refreshed completions via %s without sending",
  (key) => {
    const h = mount();
    const input = h.input();
    input.focus();
    h.fill("!search");
    const publish = h.completionRequests.at(-1);
    if (!publish) throw new Error("No observed completion request");
    const chosen = { id: "chosen", label: "Chosen", edit: { text: "old" } };
    const canSelect = vi.fn(() => false);
    const replacements: (CompletionResult | undefined)[] = [
      undefined,
      { items: [{ id: "other", label: "Other", edit: { text: "other" } }] },
      { items: [{ ...chosen, disabled: "No longer eligible" }] },
      { items: [{ ...chosen, canSelect }] },
    ];
    for (const replacement of replacements) {
      let withdraw: ReturnType<typeof publish> = false;
      act(() => {
        withdraw = publish({ items: [chosen] });
      });
      const option = screen.getByRole("option", { name: "Chosen" });
      act(() => {
        if (replacement) publish(replacement);
        else if (withdraw) withdraw();
        if (key === "click") fireEvent.click(option);
        else expect(fireEvent.keyDown(input, { key })).toBe(false);
      });
      expect(input).toHaveValue("!search");
      expect(h.messages.send).not.toHaveBeenCalled();
    }
    expect(canSelect).toHaveBeenCalledExactlyOnceWith(key);
  },
);

it.each([
  [" ", "test", undefined],
  [" ", "test", "other"],
])(
  "leaves %s alone for %s if the latest publication's exact match is %s",
  (key, pluginId, spaceId) => {
    const h = mount();
    h.replaceCompletionProvider(pluginId);
    const input = h.input();
    input.focus();
    h.fill("!search");
    const publish = h.completionRequests.at(-1);
    if (!publish) throw new Error("No observed completion request");
    const items = [
      { id: "chosen", label: "Chosen", edit: { text: "chosen" } },
      { id: "other", label: "Other", edit: { text: "other" } },
    ];
    act(() => {
      publish({ items, spaceId: "chosen" });
    });
    act(() => {
      publish({ items, spaceId });
      expect(fireEvent.keyDown(input, { key })).toBe(true);
    });
    expect(input).toHaveValue("!search");
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it.each(["click", "Enter", "Tab"])(
  "uses only the current retry action during a publication refresh via %s",
  (key) => {
    const h = mount();
    const input = h.input();
    input.focus();
    h.fill("!search");
    const publish = h.completionRequests.at(-1);
    if (!publish) throw new Error("No observed completion request");
    const oldRetry = vi.fn();
    const retry = vi.fn();
    for (const currentRetry of [retry, undefined]) {
      act(() => {
        publish({ items: [], retry: oldRetry });
      });
      const option = screen.getByRole("option", { name: "Retry suggestions" });
      act(() => {
        // A new item at the displayed retry's index is not the user's choice.
        publish({
          items: [{ id: "other", label: "Other", edit: { text: "other" } }],
          ...(currentRetry ? { retry: currentRetry } : {}),
        });
        if (key === "click") fireEvent.click(option);
        else expect(fireEvent.keyDown(input, { key })).toBe(false);
      });
      expect(input).toHaveValue("!search");
      expect(oldRetry).not.toHaveBeenCalled();
      expect(h.messages.send).not.toHaveBeenCalled();
    }
    expect(retry).toHaveBeenCalledTimes(1);
  },
);

it("revokes stale completion publications across editor and ownership lifecycles and recovers freshly", () => {
  const h = mount();
  const input = h.input();
  input.focus();
  h.fill("!a");
  const edit = h.completionRequests.length - 1;
  h.fill("!b");
  h.fill("!a");
  expect(h.publish(edit, "stale ABA")).toBe(false);
  const afterAba = h.completionRequests.length - 1;
  expect(h.publish(afterAba)).not.toBe(false);
  expect(screen.getByRole("option", { name: "chosen" })).toBeVisible();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(h.publish(afterAba, "stale dismissal")).toBe(false);
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

  h.fill("!provider");
  const oldProvider = h.completionRequests.length - 1;
  h.replaceCompletionProvider();
  expect(h.publish(oldProvider, "stale provider")).toBe(false);
  const replacement = h.completionRequests.length - 1;
  expect(h.publish(replacement, "replacement fresh")).not.toBe(false);
  expect(
    screen.getByRole("option", { name: "replacement fresh" }),
  ).toBeVisible();

  h.fill("!destination");
  const oldDestination = h.completionRequests.length - 1;
  h.retarget({ threadRootId: "root" });
  expect(h.input()).toHaveValue("");
  expect(h.publish(oldDestination, "stale destination")).toBe(false);
  h.input().focus();
  h.fill("!fresh");
  const fresh = h.completionRequests.length - 1;
  expect(h.publish(fresh, "fresh recovery")).not.toBe(false);
  expect(screen.getByRole("option", { name: "fresh recovery" })).toBeVisible();

  h.unmount();
  expect(h.publish(fresh, "stale unmount")).toBe(false);
});

it.each(["disabled", "readOnly"] as const)(
  "rejects late and displayed completion results when the editor becomes %s",
  (state) => {
    const h = mount();
    const input = h.input();
    input.focus();
    h.fill("!late");
    const late = h.completionRequests.length - 1;
    if (state === "disabled") {
      h.retarget({ disabled: true });
      expect(input).toHaveAttribute("aria-disabled", "true");
      expect(input).toHaveAttribute("contenteditable", "false");
    } else input.readOnly = true;
    expect(h.publish(late, "late result")).toBe(false);

    if (state === "disabled") h.retarget({ disabled: false });
    else input.readOnly = false;
    expect(h.input().disabled).toBe(false);
    expect(h.input().readOnly).toBe(false);
    h.input().focus();
    h.fill("!displayed");
    const displayed = h.completionRequests.length - 1;
    expect(h.publish(displayed, "displayed choice")).not.toBe(false);
    expect(
      screen.getByRole("option", { name: "displayed choice" }),
    ).toBeVisible();
    if (state === "disabled") h.retarget({ disabled: true });
    else h.input().readOnly = true;
    fireEvent.keyDown(h.input(), { key: "Enter" });
    expect(h.input()).toHaveValue("!displayed");
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);
