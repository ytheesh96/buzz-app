// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { createRecovery, RECOVERY_NOTICE_DELAY_MS } from "../relay/recovery";
import type { RelaySession } from "../relay/session";
import type { ChannelSummary } from "../relay/contracts";
import { setSendWithModEnterPreference } from "./send-key-preference";
import { first, second, resource, mount } from "./MessageComposer.test-helpers";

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

it("sends an emoticon that ends the message as its emoji", async () => {
  const h = mount();
  await h.user.type(h.input(), "first :D{Shift>}{Enter}{/Shift}nice <3");
  expect(h.input()).toHaveValue("first 😄\nnice <3");
  await h.user.keyboard("{Enter}");
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "first 😄\nnice ❤️",
    [],
    [],
  );
});

it("sends with Ctrl+Enter and adds lines with Enter once that is chosen", async () => {
  const h = mount();
  try {
    act(() => {
      setSendWithModEnterPreference(true);
    });
    await h.user.type(h.input(), "first{Enter}second");
    expect(h.input()).toHaveValue("first\nsecond");
    fireEvent.keyDown(h.input(), { key: "Enter", ctrlKey: true, repeat: true });
    expect(h.messages.send).not.toHaveBeenCalled();
    await h.user.keyboard("{Control>}{Enter}{/Control}");
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      "first\nsecond",
      [],
      [],
    );
    expect(h.input()).toHaveValue("");
    // In a list, Enter still continues it and Ctrl+Enter still sends.
    await h.user.type(h.input(), "- one{Enter}two");
    expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
    await h.user.keyboard("{Control>}{Enter}{/Control}");
    expect(h.messages.send).toHaveBeenLastCalledWith(
      "channel",
      "- one\n- two",
      [],
      [],
    );
    act(() => {
      setSendWithModEnterPreference(false);
    });
    await h.user.type(h.input(), "back{Enter}");
    expect(h.messages.send).toHaveBeenLastCalledWith("channel", "back", [], []);
  } finally {
    setSendWithModEnterPreference(false);
    localStorage.clear();
  }
});

it.each([
  ["- ", "ul", "- first\n- second"],
  ["3. ", "ol", "3. first\n4. second"],
])(
  "continues a typed %s list on Enter and sends with the button",
  async (marker, tag, markdown) => {
    const h = mount();
    await h.user.type(h.input(), `${marker}first`);
    expect(h.input().querySelector(`${tag} > li`)).toHaveTextContent("first");
    // Composition confirmation must neither split nor send the list.
    fireEvent.keyDown(h.input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(h.input(), { key: "Enter", keyCode: 229 });
    expect(h.input().querySelectorAll(`${tag} > li`)).toHaveLength(1);
    await h.user.keyboard("{Enter}second");
    expect(h.input().querySelectorAll(`${tag} > li`)).toHaveLength(2);
    expect(h.messages.send).not.toHaveBeenCalled();
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
      "channel",
      markdown,
      [],
      [],
    );
    expect(h.input()).toHaveValue("");
  },
);

it("sends with Ctrl+Enter by default, from prose and from inside a list", async () => {
  const h = mount();
  await h.user.type(h.input(), "prose");
  await h.user.keyboard("{Control>}{Enter}{/Control}");
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "prose",
    [],
    [],
  );
  await h.user.type(h.input(), "- one{Enter}two");
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
  // A held Ctrl+Enter neither sends nor splits the item.
  fireEvent.keyDown(h.input(), { key: "Enter", ctrlKey: true, repeat: true });
  expect(h.messages.send).toHaveBeenCalledTimes(1);
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
  await h.user.keyboard("{Control>}{Enter}{/Control}");
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    "- one\n- two",
    [],
    [],
  );
  expect(h.input()).toHaveValue("");
});

it("exits an empty list item on Enter, then sends from ordinary prose", async () => {
  const h = mount();
  await h.user.type(h.input(), "- first");
  await h.user.keyboard("{Shift>}{Enter}{/Shift}second{Enter}{Enter}");
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
  expect(h.input().querySelector(":scope > p")).not.toBeNull();
  fireEvent.keyDown(h.input(), { key: "Enter", repeat: true });
  expect(h.messages.send).not.toHaveBeenCalled();
  await h.user.keyboard("outside{Enter}");
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "- first\n- second\n\noutside",
    [],
    [],
  );
});

it("uses Enter to leave a nested empty item without sending", async () => {
  const h = mount();
  await h.user.type(h.input(), "- first{Enter}nested{Tab}{Enter}{Enter}");
  expect(h.input().querySelector("ul ul > li")).toHaveTextContent("nested");
  expect(h.input().querySelectorAll(":scope > ul > li")).toHaveLength(2);
  expect(h.messages.send).not.toHaveBeenCalled();
  await h.user.keyboard("{Enter}");
  expect(h.input().querySelector(":scope > p")).not.toBeNull();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("accepts a completion before handling list Enter", async () => {
  const h = mount();
  await h.user.type(h.input(), "- !search");
  expect(h.publish(h.completionRequests.length - 1)).not.toBe(false);
  await h.user.keyboard("{Enter}");
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(1);
  expect(h.input()).toHaveValue("chosen ");
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("sends a pasted fenced block verbatim on Enter instead of opening a block from its closing fence", async () => {
  const h = mount();
  act(() => {
    h.input().focus();
    fireEvent.paste(h.input(), {
      clipboardData: {
        items: [],
        getData: (type: string) =>
          type === "text/plain" ? "```\ncode\n```" : "",
      },
    });
  });
  expect(h.input()).toHaveValue("```\ncode\n```");
  await h.user.keyboard("{Enter}");
  expect(h.input().querySelector("pre")).toBeNull();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "```\ncode\n```",
    [],
    [],
  );
  expect(h.input()).toHaveValue("");
});

it("opens a link from a thread draft in the source thread", async () => {
  const onOpenLink = vi.fn(() => true);
  const h = mount({
    threadRootId: "task-anchor",
    sourceRootId: "source-thread",
    onOpenLink,
  });
  const url = "buzz://channel/alpha";
  await h.user.click(h.input());
  fireEvent.paste(h.input(), {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === "text/plain" ? `[Alpha](${url})` : "",
    },
  });
  fireEvent.contextMenu(within(h.input()).getByText("Alpha"));
  await h.user.click(
    await screen.findByRole("menuitem", { name: "Open link" }),
  );
  await waitFor(() =>
    expect(onOpenLink).toHaveBeenCalledWith(url, { rootId: "source-thread" }),
  );
});

it("keeps a composed message unchanged through caret keys at its end and refuses a Right Arrow committed as text in either form", async () => {
  const h = mount();
  await h.user.type(h.input(), "```");
  expect(h.input().querySelector("pre")).not.toBeNull();
  await h.user.keyboard(
    "Hello!{Shift>}{Enter}{Enter}{/Shift}acascac{Shift>}{Enter}{/Shift}a**a** _a_{Shift>}{Enter}{/Shift}- acacs{Shift>}{Enter}{Enter}{/Shift}",
  );
  expect(h.input().querySelector("pre code")).toHaveTextContent("Hello!");
  expect(h.input().querySelector("strong")).toHaveTextContent("a");
  expect(h.input().querySelector("em")).toHaveTextContent("a");
  expect(h.input().querySelector("ul > li")).toHaveTextContent("acacs");
  expect(h.input()).toHaveValue("Hello!\nacascac\naa a\nacacs\n");
  const html = h.input().innerHTML;
  for (let i = 0; i < 11; i++) await h.user.keyboard("{ArrowRight}");
  for (const key of [
    "ArrowLeft",
    "ArrowUp",
    "ArrowDown",
    "Shift",
    "Meta",
    "Escape",
  ])
    await h.user.keyboard(`{${key}}`);
  // jsdom does not model Home and End on a contenteditable element.
  for (const key of ["Home", "End"]) {
    fireEvent.keyDown(h.input(), { key, code: key });
    fireEvent.keyUp(h.input(), { key, code: key });
  }
  expect(h.input()).toHaveValue("Hello!\nacascac\naa a\nacacs\n");
  expect(h.input().innerHTML).toBe(html);
  expect(h.messages.send).not.toHaveBeenCalled();
  // The desktop build committed Right Arrow's raw keyboard-layout translation
  // U+001D; AppKit's function-key character for the key is U+F703. Neither
  // has a glyph, so each assertion names its form rather than the character.
  for (const [label, character] of [
    ["Right Arrow's layout translation U+001D", "\u001D"],
    ["Right Arrow's function-key character U+F703", "\uF703"],
  ] as const) {
    let prevented = false;
    act(() => {
      h.input().focus();
      prevented = !h.input().dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: character,
        }),
      );
    });
    expect(prevented, label).toBe(true);
    expect(h.input(), label).toHaveValue("Hello!\nacascac\naa a\nacacs\n");
    expect(h.input().innerHTML, label).toBe(html);
    expect(h.messages.send, label).not.toHaveBeenCalled();
  }
  // The keydown such a press arrives as: `key` is the control character while
  // `code` and the legacy key code still name Right Arrow. It is claimed before
  // the native path can type it, and neither sends nor edits the message.
  let prevented = false;
  act(() => {
    prevented = !fireEvent.keyDown(h.input(), {
      key: "\u001D",
      code: "ArrowRight",
      keyCode: 39,
    });
  });
  expect(prevented).toBe(true);
  expect(h.input()).toHaveValue("Hello!\nacascac\naa a\nacacs\n");
  expect(h.input().innerHTML).toBe(html);
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("prefixes thread replies with the selected media time and clears it after send", async () => {
  const clearMediaTime = vi.fn();
  const h = mount({
    threadRootId: "root",
    mediaTimeSeconds: 72.8,
    clearMediaTime,
  });
  expect(screen.getByText("Commenting at 1:12")).toBeVisible();
  await h.user.type(h.input(), "trim this ");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.reply).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "root",
    "⏱ 1:12 — trim this",
    [],
    [],
  );
  expect(clearMediaTime).toHaveBeenCalledOnce();
  expect(h.input()).toHaveValue("");
});

it("binds a timed thread reply to its selected media attachment", async () => {
  const mediaTargetUrl = "https://fixture.test/second.mp4";
  const h = mount({
    threadRootId: "root",
    replyParentId: "parent",
    mediaTimeSeconds: 21,
    mediaTargetUrl,
  });
  await h.user.type(h.input(), "love this cut");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.reply).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "root",
    "⏱ 0:21 — love this cut",
    [],
    [],
    "parent",
    [],
    {},
    mediaTargetUrl,
  );
});

it("lets the visible media time indicator dismiss without sending", async () => {
  const clearMediaTime = vi.fn();
  const h = mount({
    threadRootId: "root",
    mediaTimeSeconds: 12,
    clearMediaTime,
  });
  await h.user.click(screen.getByRole("button", { name: "Remove video time" }));
  expect(clearMediaTime).toHaveBeenCalledOnce();
  expect(h.messages.reply).not.toHaveBeenCalled();
});

it("hides the media time indicator while keeping the send prefix", async () => {
  const clearMediaTime = vi.fn();
  const h = mount({
    threadRootId: "root",
    mediaTimeSeconds: 12,
    clearMediaTime,
    hideMediaTimeIndicator: true,
  });
  expect(screen.queryByText("Commenting at 0:12")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Remove video time" }),
  ).not.toBeInTheDocument();
  await h.user.type(h.input(), "hidden frame");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.reply).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "root",
    "⏱ 0:12 — hidden frame",
    [],
    [],
  );
  expect(clearMediaTime).toHaveBeenCalledOnce();
});

it("isolates channel, thread and identity drafts through retargeting and remounting", () => {
  const h = mount();
  h.fill("channel draft");
  h.retarget({ threadRootId: "one" });
  expect(h.input()).toHaveValue("");
  h.fill("first thread");
  h.retarget({ threadRootId: "two" });
  h.fill("second thread");
  h.retarget({ threadRootId: "one", scope: "other identity" });
  expect(h.input()).toHaveValue("");
  h.fill("other identity");
  h.retarget({ threadRootId: "one", scope: "scope" });
  expect(h.input()).toHaveValue("first thread");
  h.retarget({ threadRootId: "two" });
  expect(h.input()).toHaveValue("second thread");
  h.unmount();
  const restored = mount();
  expect(restored.input()).toHaveValue("channel draft");
  restored.retarget({ threadRootId: "one", scope: "other identity" });
  expect(restored.input()).toHaveValue("other identity");
});

it("retains rejected intent and clears the draft only after the outbox accepts it", async () => {
  const h = mount({ threadRootId: "root" });
  h.fill("retry me");
  h.messages.reply.mockImplementationOnce(() => {
    throw new Error("outbox full");
  });
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.input()).toHaveValue("retry me");
  expect(h.onSend).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("outbox full");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.reply).toHaveBeenCalledTimes(2);
  expect(h.input()).toHaveValue("");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("leads the placeholder's channel name with its sidebar icon", () => {
  const h = mount();
  const lead = () =>
    h.input().parentElement?.querySelector(':scope > [aria-hidden="true"]');
  expect(screen.getByRole("textbox", { name: "Message #General" })).toBe(
    h.input(),
  );
  expect(lead()).toHaveTextContent(/^$/);
  expect(lead()).toHaveAttribute("data-lead", "Message");
  expect(lead()).toHaveAttribute("data-name", "General");
  expect(lead()?.querySelector("svg.tabler-icon-hash")).not.toBeNull();
  const channel: ChannelSummary = {
    id: "channel",
    name: "General",
    channelType: "stream",
    private: true,
  };
  const session = {
    ...h.session,
    channels: {
      ...h.session.channels,
      get: () => channel,
      list: () => ({ status: "ready" as const, channels: [channel] }),
    },
  };
  h.retarget({ session });
  expect(screen.getByRole("textbox", { name: "Message General" })).toBe(
    h.input(),
  );
  expect(lead()).toHaveAttribute("data-name", "General");
  expect(lead()?.querySelector("svg.tabler-icon-lock")).not.toBeNull();
  expect(lead()?.querySelector("svg.tabler-icon-hash")).toBeNull();
  h.retarget({ session, threadRootId: "root" });
  expect(screen.getByRole("textbox", { name: "Reply to thread" })).toBe(
    h.input(),
  );
  expect(lead()).toBeNull();
});

it("labels simultaneous composers independently and prevents disabled or unsupported writes", async () => {
  const channel = mount();
  const thread = mount({ threadRootId: "root" });
  expect(screen.getByLabelText("Message #General")).toBe(channel.input());
  expect(screen.getByRole("textbox", { name: "Reply to thread" })).toBe(
    thread.input(),
  );
  expect(thread.input().id).not.toBe(channel.input().id);
  thread.fill("retain me");
  thread.retarget({ disabled: true });
  expect(thread.input()).toHaveAttribute("aria-disabled", "true");
  expect(thread.input()).toHaveAttribute("contenteditable", "false");
  await thread.user.click(
    within(thread.container).getByRole("button", { name: "Send message" }),
  );
  expect(thread.messages.reply).not.toHaveBeenCalled();
  expect(thread.input()).toHaveValue("retain me");
  thread.retarget({
    session: {
      ...thread.session,
      outbox: { supports: () => false },
    } as unknown as RelaySession,
  });
  expect(
    within(thread.container).queryByRole("textbox"),
  ).not.toBeInTheDocument();
  expect(
    within(thread.container).getByText(
      "This relay connection supports reading only.",
    ),
  ).toBeVisible();
});

// A read-only connection has no composer, but its history hides its own
// failure while recovery retries, so the line shows above the footer.
it("shows the recovery line above a read-only connection's footer", () => {
  let showNotice = () => {};
  const recovery = createRecovery(
    [{ status: () => "failed", subscribe: () => () => {}, retry() {} }],
    {
      setTimeout(callback, ms) {
        if (ms === RECOVERY_NOTICE_DELAY_MS) showNotice = callback;
      },
      clearTimeout() {},
    },
  );
  const h = mount();
  h.retarget({
    session: {
      ...h.session,
      outbox: { supports: () => false },
      recovery,
    } as unknown as RelaySession,
  });
  const footer = screen.getByText(
    "This relay connection supports reading only.",
  );
  const line = () =>
    screen.queryByText(
      "Buzz is having trouble connecting. Retrying automatically.",
    );
  expect(line()).not.toBeInTheDocument();
  act(() => showNotice());
  expect(line()).toBeVisible();
  expect(
    footer.compareDocumentPosition(line() as Node) &
      Node.DOCUMENT_POSITION_PRECEDING,
  ).toBeTruthy();
  recovery.dispose();
});

it("subscribes to emoji changes and releases the subscription when unmounted", () => {
  const h = mount();
  h.fill(":party:");
  expect(h.input().querySelectorAll("img[alt=':party:']")).toHaveLength(0);
  expect(h.emojiListeners.size).toBe(1);
  expect(h.session.emoji.ensure).toHaveBeenCalled();
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
  expect(h.input().querySelectorAll("img[alt=':party:']")).toHaveLength(1);
  h.setEmoji([]);
  expect(h.input().querySelectorAll("img[alt=':party:']")).toHaveLength(0);
  h.unmount();
  expect(h.emojiListeners.size).toBe(0);
});

it.each([undefined, "root"])(
  "persists exact namesake recipients for %s without resolving typed prose",
  async (root) => {
    const options = root ? { threadRootId: root } : {};
    let h = mount(options);
    h.fill("@Honey prose only");
    h.submit();
    expect(
      (root ? h.messages.reply : h.messages.send).mock.calls[0]?.[root ? 3 : 2],
    ).toEqual([]);
    h.fill("Please help ");
    await h.user.click(screen.getByRole("button", { name: "First Honey" }));
    await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
    h.unmount();
    h = mount(options);
    expect(h.input()).toHaveValue("Please help @Honey @Honey ");
    expect(
      within(h.input()).getAllByRole("img", {
        name: /^Person Honey, public key ending/,
      }),
    ).toHaveLength(2);
    expect(
      within(
        screen.getByRole("region", { name: "Explicit mentions" }),
      ).getAllByRole("button"),
    ).toHaveLength(2);
    h.submit();
    expect(
      (root ? h.messages.reply : h.messages.send).mock.calls[0]?.[root ? 3 : 2],
    ).toEqual([first.pubkey, second.pubkey]);
    expect(h.input()).toHaveValue("");
    h.unmount();
    h = mount(options);
    h.fill("@Honey typed after send");
    h.submit();
    expect(
      (root ? h.messages.reply : h.messages.send).mock.calls[0]?.[root ? 3 : 2],
    ).toEqual([]);
  },
);

it("restores live profile avatars with one removal control per exact recipient", async () => {
  const h = mount();
  const media = vi
    .spyOn(h.session, "media")
    .mockImplementation((url) =>
      url.replace("https://art.test", "https://media.test"),
    );
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
    h.commands().insertMention(second);
  });
  let region = screen.getByRole("region", {
    name: "Explicit mentions",
  });
  const controls = within(region).getAllByRole("button");
  expect(controls).toHaveLength(2);
  expect(controls[1]).toHaveTextContent("H");
  // Profiles can arrive after draft restoration; artwork must update without an edit.
  h.setProfiles(
    new Map([
      [first.pubkey, { name: "Honey", picture: "https://art.test/person.png" }],
      [
        second.pubkey,
        { name: "Honey", picture: "https://art.test/agent.png", isAgent: true },
      ],
    ]),
  );
  expect(controls[0]?.querySelector(".buzz-avatar")).toHaveAttribute(
    "data-avatar-shape",
    "circle",
  );
  expect(controls[1]?.querySelector(".buzz-avatar")).toHaveAttribute(
    "data-avatar-shape",
    "squircle",
  );
  expect(controls[1]?.querySelector("img")).toHaveAttribute(
    "src",
    "https://media.test/agent.png",
  );
  expect(media).toHaveBeenCalledWith("https://art.test/agent.png", "small");
  // Loaded-library hints update both artwork layers without another keystroke;
  // clearing them removes only that fallback, not self-declared agent metadata.
  for (const control of controls)
    expect(control.querySelectorAll("[data-avatar-shape]")).toHaveLength(2);
  for (const identities of [[first], []]) {
    h.setLibrary(identities);
    for (const [index, control] of controls.entries())
      for (const artwork of control.querySelectorAll("[data-avatar-shape]"))
        expect(artwork).toHaveAttribute(
          "data-avatar-shape",
          index === 1 || identities.length ? "squircle" : "circle",
        );
  }
  expect(h.session.agentLibrary.refresh).not.toHaveBeenCalled();
  h.retarget({ disabled: true });
  for (const control of controls) expect(control).toBeDisabled();
  h.retarget({ disabled: false, extensions: undefined });
  // The optional picker does not own saved intent or its removal controls.
  region = screen.getByRole("region", { name: "Explicit mentions" });
  await h.user.click(
    within(region).getByRole("button", {
      name: `Remove mention Honey ${second.pubkey}`,
    }),
  );
  expect(within(region).getAllByRole("button")).toHaveLength(1);
  expect(h.input()).toHaveValue("@Honey @Honey @Honey ");
  expect(h.input().querySelectorAll(".inline-chip")).toHaveLength(1);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledWith(
    "channel",
    "@Honey @Honey @Honey ",
    [first.pubkey],
    [],
  );
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).not.toBeInTheDocument();
});

// Explicit notification intent must remain visible even where Markdown previews are suppressed.
it.each([
  ["inline code", "`", " `"],
  ["fenced code", "```\n", "\n```"],
  ["indented code", "    ", ""],
  ["image", "![", "](https://example.test/image.png)"],
  [
    "image reference",
    "![",
    "][image]\n\n[image]: https://example.test/image.png",
  ],
  ["definition", '[image]: https://example.test/image.png "', '"'],
  ["HTML", "<!-- ", " -->"],
  ["link label", "[", "](https://example.test)"],
  ["deep Markdown", "> ".repeat(101), ""],
])(
  "discloses selected namesakes in %s before and after restoring a draft",
  (_kind, prefix, suffix) => {
    let h = mount();
    h.fill(`${prefix}@Honey ${suffix}`);
    expect(h.input().querySelector(".inline-chip")).toBeNull();
    h.submit();
    expect(h.messages.send.mock.calls.at(-1)?.[2]).toEqual([]);
    h.fill(`${prefix}${suffix}`);
    h.input().setSelectionRange(prefix.length, prefix.length);
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertMention(second);
    });
    const text = `${prefix}@Honey @Honey ${suffix}`;
    const labels = [
      "Person Honey, public key ending r c a j",
      "Person Honey, public key ending 0 4 h u",
    ];
    const check = () => {
      expect(h.input()).toHaveValue(text);
      for (const name of labels)
        expect(within(h.input()).getByRole("img", { name })).toBeVisible();
    };
    check();
    h.unmount();
    h = mount();
    check();
    h.submit();
    expect(h.messages.send).toHaveBeenCalledWith(
      "channel",
      text,
      [first.pubkey, second.pubkey],
      [],
    );
  },
);

it.each([undefined])(
  "keeps an untouched mention when smart punctuation replaces text behind the caret in %s",
  async (root) => {
    const h = mount(root ? { threadRootId: root } : {});
    act(() => {
      h.commands().insertMention(first);
      h.commands().insertText("can you see this is's");
    });
    const input = h.input();
    const paragraph = input.querySelector("p");
    if (!paragraph) throw new Error("Missing editor paragraph");
    const text = [...paragraph.childNodes].find(
      (node) => node instanceof Text && node.data.includes("is's"),
    );
    if (!(text instanceof Text)) throw new Error("Missing editable text");
    const quote = text.data.indexOf("'");
    expect(quote).toBeGreaterThan(0);
    const target = document.createRange();
    target.setStart(text, quote);
    target.setEnd(text, quote + 1);
    // WebKit's replacement range is behind the caret, not the selection.
    act(() => input.setSelectionRange(input.value.length, input.value.length));
    const before = new InputEvent("beforeinput", {
      bubbles: true,
      inputType: "insertReplacementText",
      data: "’",
    });
    Object.defineProperty(before, "getTargetRanges", {
      value: () => [target],
    });
    fireEvent(input, before);
    text.replaceData(quote, 1, "’");
    fireEvent.input(input, {
      inputType: "insertReplacementText",
      data: "’",
    });
    await waitFor(() =>
      expect(input).toHaveValue("@Honey can you see this is’s"),
    );
    expect(
      within(input).getByRole("img", { name: "Person Honey" }),
    ).toBeVisible();
    h.submit();
    expect(
      (root ? h.messages.reply : h.messages.send).mock.calls[0]?.[root ? 3 : 2],
    ).toEqual([first.pubkey]);
  },
);

it("qualifies both namesakes retroactively without changing source and removes qualifiers with ambiguity", () => {
  const h = mount();
  act(() => {
    h.commands().insertMention(first);
  });
  expect(
    within(h.input()).getByRole("img", { name: "Person Honey" }),
  ).toBeVisible();
  act(() => {
    h.commands().insertMention(first);
  });
  expect(h.input().textContent).not.toContain("npub");
  act(() => {
    h.commands().insertMention(second);
  });
  expect(h.input()).toHaveValue("@Honey @Honey @Honey ");
  expect(
    within(h.input()).getAllByRole("img", {
      name: "Person Honey, public key ending r c a j",
    }),
  ).toHaveLength(2);
  expect(
    within(h.input()).getByRole("img", {
      name: "Person Honey, public key ending 0 4 h u",
    }),
  ).toHaveTextContent("Honey · 04hu");
  h.input().setSelectionRange(14, 20);
  act(() => {
    h.commands().insertText("");
  });
  expect(h.input()).toHaveValue("@Honey @Honey  ");
  expect(h.input().textContent).not.toContain("npub");
  h.submit();
  expect(h.messages.send).toHaveBeenCalledWith(
    "channel",
    "@Honey @Honey  ",
    [first.pubkey, first.pubkey],
    [],
  );
});

it("replacing an inline mention with ordinary prose removes notification intent", async () => {
  const h = mount();
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  expect(
    screen.getByRole("region", { name: "Explicit mentions" }),
  ).toBeVisible();
  h.fill("no recipient now");
  h.submit();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  expect(
    within(h.input()).getByRole("img", { name: "Person Honey" }),
  ).toBeVisible();
  h.input().setSelectionRange(0, 6);
  act(() => {
    h.commands().insertText("Honey");
  });
  expect(within(h.input()).queryByRole("img")).not.toBeInTheDocument();
  h.submit();
  expect(h.messages.send.mock.calls[1]?.[2]).toEqual([]);
});

it("ambiguous namesake replacement cannot notify the wrong remaining identity", async () => {
  const h = mount();
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  h.fill("@Honey help");
  h.submit();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
});

it("shows tools who the draft mentions, keeping the list while only prose changes", async () => {
  const h = mount();
  expect(h.commands().recipients).toEqual([]);
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  const mentioned = h.commands().recipients;
  expect(mentioned).toEqual([first]);
  act(() => {
    h.commands().insertText("hi ");
  });
  expect(h.commands().recipients).toBe(mentioned);
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  expect(h.commands().recipients).toEqual([first, second]);
  h.fill("no recipient now");
  expect(h.commands().recipients).toEqual([]);
});

it("serializes tool commands in one React batch and rejects malformed recipients", () => {
  const h = mount();
  h.fill("Hi ");
  act(() => {
    const { insertText, insertMention } = h.commands();
    expect(insertText("there ")).toBe(true);
    expect(insertMention(first)).toBe(true);
    expect(insertText("and ")).toBe(true);
    expect(insertMention(second)).toBe(true);
    expect(insertMention({ pubkey: "wrong", name: "Honey" })).toBe(false);
    expect(insertMention({ ...first, name: "  " })).toBe(false);
    expect(insertMention(null as unknown as typeof first)).toBe(false);
  });
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    `Hi there @Honey (${first.pubkey}) and @Honey (${second.pubkey}) `,
    [first.pubkey, second.pubkey],
    [],
  );
});

it("counts namesake qualifiers against the message limit", () => {
  const h = mount();
  // Room for a second bare chip, not for both qualifiers it adds.
  const prose = "x".repeat(16000 - 30);
  h.fill(prose);
  act(() => {
    const { insertMention } = h.commands();
    expect(insertMention(first)).toBe(true);
    expect(insertMention(second)).toBe(false);
  });
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    `${prose}@Honey `,
    [first.pubkey],
    [],
  );
});

it("revokes captured tool commands after retargeting, disabling and unmounting", () => {
  const h = mount();
  h.fill("channel draft");
  const channel = h.commands();
  h.retarget({ threadRootId: "root" });
  act(() => {
    expect(channel.insertText("stale")).toBe(false);
    expect(channel.insertMention(first)).toBe(false);
    expect(channel.insertResource(resource)).not.toBe(true);
  });
  expect(h.input()).toHaveValue("");
  const thread = h.commands();
  h.retarget({ disabled: true });
  act(() => {
    expect(thread.insertText("disabled")).toBe(false);
    expect(thread.insertResource(resource)).not.toBe(true);
  });
  h.retarget({ disabled: false });
  act(() => {
    expect(h.commands().insertText("current")).toBe(true);
  });
  expect(h.input()).toHaveValue("current");
  const current = h.commands();
  h.unmount();
  act(() => {
    expect(current.insertText("unmounted")).toBe(false);
  });
});

it("keeps custom emoji text readable and sends repeated shortcodes unchanged", () => {
  const h = mount();
  h.setEmoji([{ shortcode: "party", url: "https://emoji.test/party.png" }]);
  act(() => {
    expect(h.commands().insertText(":party:")).toBe(true);
  });
  expect(h.input()).toHaveValue(":party: ");
  expect(h.input()).toHaveAttribute("data-single-emoji", "true");
  act(() => {
    expect(h.commands().insertText(":party:")).toBe(true);
  });
  expect(h.input()).toHaveValue(":party: :party: ");
  expect(h.input().querySelectorAll("img[alt=':party:']")).toHaveLength(2);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    ":party: :party: ",
    [],
    [],
  );
});
