// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { bindNames } from "../identity-names/service";
import { createAgentDirectory } from "../identity-names/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { MessageComposer } from "./MessageComposer";
import { MessageEditScope, useMessageEditScope } from "./MessageEditScope";
import { registerMessageList } from "./message-selection";
import { setEditWithUpArrowPreference } from "./edit-key-preference";
import type {
  ChannelMessage,
  ChannelSummary,
  Profile,
} from "../relay/contracts";
import { readView } from "../../shared/view-state";
import type { ComposerInputElement } from "./composer-dom";
import { profileTarget } from "../profiles/target";
import { fromMarkdown } from "mdast-util-from-markdown";
import * as modelStorage from "./solo-model-picks-storage";
import {
  first,
  second,
  mount,
  outsideNotice,
  deferred,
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

it("toggles the whole draft spoiler with a collapsed caret and preserves selection/history", () => {
  const h = mount();
  h.fill("secret");
  act(() => h.input().toggleFormat("spoiler"));
  expect(h.input().querySelector("[data-spoiler]")).toHaveTextContent("secret");
  expect(h.input().selectionStart).toBe(6);
  expect(h.input().selectionEnd).toBe(6);
  act(() => h.input().undo(false));
  expect(h.input().querySelector("[data-spoiler]")).toBeNull();
  act(() => h.input().undo(true));
  h.submit();
  expect(h.messages.send).toHaveBeenCalledWith("channel", "||secret||", [], []);
});

it("edits in the same composer, cancels without persisting edit text, and restores draft undo history", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  h.fill("Unsent draft");
  h.fill("");
  const input = h.input();
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(h.input()).toBe(input);
  expect(input).toHaveAccessibleName("Edit message");
  expect(input).toHaveValue("Original message");
  h.fill("Temporary edit");
  expect(readView("scope", "draft:channel", null)).toMatchObject({ text: "" });
  fireEvent.keyDown(input, { key: "Escape", keyCode: 27 });
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(input).toHaveValue("Unsent draft");
  expect(h.messages.edit).not.toHaveBeenCalled();
});

it.each([
  { enabled: false, metaKey: false, eligible: true },
  { enabled: false, metaKey: true, eligible: true },
  { enabled: true, metaKey: false, eligible: true },
  { enabled: true, metaKey: false, eligible: false },
])(
  "uses the Up Arrow preference with a message list: %j",
  ({ enabled, metaKey, eligible }) => {
    setEditWithUpArrowPreference(enabled);
    const base = mount({}, undefined, first.pubkey);
    base.unmount();
    const row = editableMessage();
    let scope: ReturnType<typeof useMessageEditScope>;
    function Probe() {
      scope = useMessageEditScope();
      return null;
    }
    const list = document.createElement("ol");
    list.innerHTML =
      '<li data-message-id="older"><div data-layout="timeline">Older</div></li>' +
      '<li data-message-id="newest"><div data-layout="timeline">Newest</div></li>';
    document.body.append(list);
    const unregister = registerMessageList(list, {
      row: (id) => ({ id }) as ChannelMessage,
      newest: () => "newest",
      canEdit: () => false,
      edit: () => {},
      canDelete: () => false,
      remove: () => {},
      canMarkUnread: () => false,
      markUnread: () => {},
      composer: () => null,
      canQuote: () => false,
      quote: () => false,
    });
    try {
      render(
        <MessageEditScope>
          <Probe />
          <MessageComposer
            session={base.session}
            scope="scope"
            channelId="channel"
            channelName="General"
            editMessages={eligible ? [row] : []}
          />
        </MessageEditScope>,
        { wrapper: ToastProvider },
      );
      if (scope) scope.list.current = list;
      const input = screen.getByRole("textbox");
      act(() => input.focus());
      fireEvent.keyDown(input, { key: "ArrowUp", metaKey });
      if (enabled || metaKey) {
        expect(input).toHaveFocus();
        expect(input).toHaveAccessibleName(
          eligible ? "Edit message" : "Message #General",
        );
        expect(input).toHaveValue(eligible ? row.content : "");
        return;
      }
      expect(
        list.querySelector('[data-message-id="newest"] > div'),
      ).toHaveFocus();
      expect(input).not.toHaveAccessibleName("Edit message");
      // Without a connected list, Up keeps editing the last own message.
      list.remove();
      act(() => input.focus());
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(input).toHaveAccessibleName("Edit message");
    } finally {
      unregister();
      list.remove();
    }
  },
);

it.each(["cancel", "submitted"])(
  "restores rich draft history and mention provenance after an edit is %s",
  async (finish) => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    act(() => h.commands().insertMention(second));
    act(() => {
      h.input().setSelectionRange(0, 6);
      h.input().toggleFormat("bold");
    });
    const formatted = h.input().innerHTML;
    h.fill("");
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    // The temporary editor must not inherit the unsent draft's undo stack.
    act(() => h.input().undo(false));
    expect(h.input()).toHaveValue("Original message");
    h.fill("Temporary edit");
    if (finish === "cancel") fireEvent.keyDown(h.input(), { key: "Escape" });
    else {
      h.submit();
      await waitFor(() =>
        expect(screen.queryByText("Editing message")).not.toBeInTheDocument(),
      );
    }
    act(() => h.input().undo(false));
    expect(h.input().innerHTML).toBe(formatted);
    expect(
      screen.getByRole("region", { name: "Explicit mentions" }),
    ).toBeVisible();
    h.submit();
    expect(h.messages.send).toHaveBeenCalledWith(
      "channel",
      "**@Honey** ",
      [second.pubkey],
      [],
    );
  },
);

it.each([["bold", "**Revised**"]] as const)(
  "serializes %s formatting when saving an edit",
  (format, markdown) => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    h.fill("Revised");
    act(() => {
      h.input().setSelectionRange(0, 7);
      h.input().toggleFormat(format);
    });
    h.submit();
    expect(h.messages.edit).toHaveBeenCalledExactlyOnceWith(
      "c".repeat(64),
      markdown,
      "c".repeat(64),
    );
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(readView("scope", "draft:channel", "")).toBe("");
  },
);

it("continues a list while editing and saves through Save changes", async () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  h.fill("Revised");
  act(() => {
    h.input().setSelectionRange(7, 7);
    h.input().toggleFormat("bullet_list");
  });
  await h.user.keyboard("{Enter}Added");
  expect(h.input().querySelectorAll("ul > li")).toHaveLength(2);
  expect(h.messages.edit).not.toHaveBeenCalled();
  await h.user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(h.messages.edit).toHaveBeenCalledExactlyOnceWith(
    "c".repeat(64),
    "- Revised\n- Added",
    "c".repeat(64),
  );
});

it.each(["bullet_list", "ordered_list", "code_block"] as const)(
  "does not save a whitespace-only %s edit through Enter",
  (format) => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    h.fill(" ");
    act(() => h.input().toggleFormat(format));
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.keyDown(h.input(), { key: "Enter", keyCode: 13 });
    expect(h.messages.edit).not.toHaveBeenCalled();
    expect(screen.getByText("Editing message")).toBeVisible();
  },
);

it("saves an edited fenced message on Enter instead of opening a block from its closing fence", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage({ content: "```js\ncode\n```" })]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("```js\ncode\n```");
  act(() => {
    h.input().setSelectionRange(10, 10);
    h.input().insertText("!");
    const end = h.input().value.length;
    h.input().setSelectionRange(end, end);
  });
  fireEvent.keyDown(h.input(), { key: "Enter", keyCode: 13 });
  expect(h.input().querySelector("pre")).toBeNull();
  expect(h.messages.edit).toHaveBeenCalledExactlyOnceWith(
    "c".repeat(64),
    "```js\ncode!\n```",
    "c".repeat(64),
  );
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("saves only once and restores the new-message composer without waiting for delivery", async () => {
  const h = mount({}, undefined, first.pubkey);
  const row = editableMessage();
  h.setRows([row]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  h.fill("Revised message");
  act(() => {
    h.submit();
    h.submit();
  });
  expect(h.messages.edit).toHaveBeenCalledExactlyOnceWith(
    row.id,
    "Revised message",
    row.id,
  );
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(h.input()).toHaveAttribute("contenteditable", "false");
  expect(screen.getByRole("button", { name: "Close edit" })).toBeDisabled();
  // The row shows the edit already; the editor closes a frame later.
  await waitFor(() =>
    expect(screen.queryByText("Editing message")).not.toBeInTheDocument(),
  );
  expect(h.input()).toHaveValue("");
  expect(h.input()).toHaveFocus();
  expect(h.onSend).not.toHaveBeenCalled();
});

it.each(["failed", "unknown"] as const)(
  "keeps a %s edit and retries the same operation, not a new message",
  async (delivery) => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    h.fill("Revised");
    h.submit();
    // A failure before the editor closes keeps it open with Retry.
    h.setDelivery(delivery);
    expect(h.input()).toHaveValue("Revised");
    expect(h.input()).toHaveAttribute("contenteditable", "false");
    fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
    expect(h.session.outbox?.retry).toHaveBeenCalledExactlyOnceWith("edit-id");
    expect(h.messages.edit).toHaveBeenCalledTimes(1);
    h.setDelivery("seen");
    await waitFor(() => expect(h.input()).toHaveValue(""));
  },
);

it.each(["changed", "deleted"])(
  "preserves text and refuses to overwrite a %s target",
  (state) => {
    const h = mount({}, undefined, first.pubkey);
    const row = editableMessage();
    h.setRows([row]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    h.fill("My changes");
    h.setRows(
      state === "deleted"
        ? []
        : [{ ...row, content: "Another client edited this" }],
    );
    h.submit();
    expect(screen.getByRole("alert")).toHaveTextContent(
      state === "deleted"
        ? "no longer available"
        : "changed while you were editing",
    );
    expect(h.input()).toHaveValue("My changes");
    expect(h.messages.edit).not.toHaveBeenCalled();
  },
);

it("keeps edit errors visible when saved Solo choices cannot be read", async () => {
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockRejectedValue(new Error("IDB unavailable"));
  onTestFinished(() => storage.mockRestore());
  const h = mount({ ownSoloConversation: true }, undefined, first.pubkey);
  expect(
    await screen.findByText(/Could not read saved model and effort/),
  ).toBeVisible();
  const row = editableMessage();
  h.setRows([row]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  h.fill("My changes");
  h.setRows([{ ...row, content: "Another client edited this" }]);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  h.submit();
  expect(
    screen.getByText(/This message changed while you were editing/),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Retry saved choices" }),
  ).toBeEnabled();
  expect(h.input()).toHaveValue("My changes");
  expect(h.messages.edit).not.toHaveBeenCalled();
});

it.each([false, true])(
  "does not publish blank or unchanged content and preserves attachment source (mention: %s)",
  (mention) => {
    const h = mount({}, undefined, first.pubkey);
    h.setProfiles(
      new Map([[second.pubkey, { id: second.pubkey, name: "Honey" }]]),
    );
    const caption = mention ? "@Honey Caption" : "Caption";
    const sourceContent = `${caption}\n\n[report.pdf](https://files.test/report.pdf)`;
    h.setRows([
      editableMessage({
        content: caption,
        sourceContent,
        mentions: mention ? [second.pubkey] : [],
      }),
    ]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    const seed = h.input().value;
    expect(seed).toBe(
      mention
        ? sourceContent.replace(
            "@Honey",
            `[@Honey](${profileTarget(second.pubkey)})`,
          )
        : sourceContent,
    );
    h.fill(" ");
    h.submit();
    expect(screen.getByText("Editing message")).toBeVisible();
    h.fill(seed);
    fireEvent.keyDown(h.input(), { key: "Enter", keyCode: 13 });
    expect(screen.queryByText("Editing message")).not.toBeInTheDocument();
    expect(h.input()).toHaveValue("");
    expect(h.messages.edit).not.toHaveBeenCalled();
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it.each(["changed", "deleted"])(
  "keeps an unchanged mention edit open when the target is %s",
  (state) => {
    const h = mount({}, undefined, first.pubkey);
    h.setProfiles(
      new Map([[second.pubkey, { id: second.pubkey, name: "Honey" }]]),
    );
    const row = editableMessage({
      content: "@Honey hello",
      mentions: [second.pubkey],
    });
    h.setRows([row]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    const seed = h.input().value;
    h.setRows(
      state === "deleted"
        ? []
        : [{ ...row, content: "Another client edited this" }],
    );
    h.submit();
    expect(screen.getByRole("alert")).toHaveTextContent(
      state === "deleted"
        ? "no longer available"
        : "changed while you were editing",
    );
    expect(screen.getByText("Editing message")).toBeVisible();
    expect(h.input()).toHaveValue(seed);
    expect(h.messages.edit).not.toHaveBeenCalled();
  },
);

it.each([
  { shiftKey: true },
  { altKey: true },
  { ctrlKey: true },
  { repeat: true },
  { isComposing: true },
  { keyCode: 229 },
])("does not take over modified/repeated/composing ArrowUp: %j", (keys) => {
  setEditWithUpArrowPreference(true);
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp", ...keys });
  expect(h.input()).toHaveValue("");
  expect(screen.queryByText("Editing message")).not.toBeInTheDocument();
});

it("does not replace a nonempty draft and confines channel/thread targets to their owner", () => {
  setEditWithUpArrowPreference(true);
  const h = mount({}, undefined, first.pubkey);
  const channelRow = editableMessage();
  const reply = editableMessage({
    id: "d".repeat(64),
    content: "Thread reply",
    threadRootId: channelRow.id,
  });
  h.setRows([channelRow, reply]);
  h.fill("Draft");
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("Draft");
  h.fill("");
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue(channelRow.content);
  h.retarget({
    threadRootId: channelRow.id,
    editMessages: [channelRow, reply],
  });
  expect(h.input()).toHaveValue("");
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue(reply.content);
  h.fill("Unsubmitted edit");
  h.retarget({ channelId: "other", threadRootId: "another", editMessages: [] });
  expect(h.input()).toHaveValue("");
  expect(h.messages.edit).not.toHaveBeenCalled();
});

describe.each([true])(
  "empty rich drafts with Up Arrow editing enabled: %s",
  (enabled) => {
    it.each(["code_block", "bullet_list", "blockquote"] as const)(
      "preserves an empty-looking rich %s draft on Up Arrow",
      (format) => {
        setEditWithUpArrowPreference(enabled);
        const h = mount({}, undefined, first.pubkey);
        h.setRows([editableMessage()]);
        act(() => h.input().toggleFormat(format));
        expect(h.input()).toHaveValue("");
        for (const metaKey of [false, true]) {
          fireEvent.keyDown(h.input(), { key: "ArrowUp", metaKey });
          expect(screen.queryByText("Editing message")).not.toBeInTheDocument();
        }
      },
    );
  },
);

it.each([false, true])(
  "renders preserved mention links as chips when editing (already edited: %s)",
  (edited) => {
    const h = mount({}, undefined, first.pubkey);
    h.setProfiles(
      new Map([[second.pubkey, { id: second.pubkey, name: "Honey" }]]),
    );
    const link = `[@Honey](${profileTarget(second.pubkey)})`;
    const content = `${edited ? link : "@Honey"} whats your name`;
    h.setRows([
      editableMessage({
        content,
        mentions: [second.pubkey],
        ...(edited ? { edited: true as const } : {}),
      }),
    ]);
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    expect(h.input()).toHaveTextContent("Honey whats your name");
    expect(h.input().textContent).not.toContain("nostr:");
    expect(h.input().value).toBe(`${link} whats your name`);
    expect(
      screen.queryByRole("region", { name: "Explicit mentions" }),
    ).not.toBeInTheDocument();
    act(() => h.commands().insertText("?"));
    h.submit();
    expect(h.messages.edit).toHaveBeenCalledWith(
      "c".repeat(64),
      `${link} whats your name?`,
      "c".repeat(64),
    );
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it.each([
  (link: string) => `\`${link}\``,
  (link: string) => `\`\`\`\n${link}\n\`\`\``,
  () => "[@Honey](nostr:npub1invalid)",
])("keeps literal or unbound edit text unchanged", (source) => {
  const h = mount({}, undefined, first.pubkey);
  const content = source(`[@Honey](${profileTarget(second.pubkey)})`);
  h.setRows([editableMessage({ content })]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input().textContent).toBe(content);
  expect(h.input().querySelector(".inline-chip")).toBeNull();
});

it("inserts readable literal mention links without new notification recipients during edits", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  const target = profileTarget(second.pubkey);
  const names = [
    "Bee [x]",
    "A *B*",
    "A `B`",
    "A &amp; B",
    "Sam\n[Details](https://example.test/)",
  ];
  act(() => {
    h.commands().insertMention(second);
  });
  act(() => {
    h.commands().insertMentions(
      names.map((name, index) => ({ pubkey: `${index}`.repeat(64), name })),
    );
  });
  const labels = ["@Honey", ...names.map((name) => `@${name}`)].map((label) =>
    label.replace(/[\r\n]+/g, " "),
  );
  // Each selection stays one literal label on its own exact identity link.
  const readable = (body: string) => {
    expect(h.input().textContent).toBe(`Original message${labels.join(" ")} `);
    expect(h.input().querySelectorAll(".inline-chip")).toHaveLength(6);
    type Node = {
      type: string;
      url?: string;
      value?: string;
      children?: Node[];
    };
    const text = (node: Node): string =>
      node.value ?? node.children?.map(text).join("") ?? "";
    const links: { url: string | undefined; label: string }[] = [];
    const visit = (node: Node) => {
      if (node.type === "link")
        links.push({ url: node.url, label: text(node) });
      node.children?.forEach(visit);
    };
    visit(fromMarkdown(body));
    expect(links).toEqual([
      { url: target, label: "@Honey" },
      ...labels.slice(1).map((label, index) => ({
        url: profileTarget(`${index}`.repeat(64)),
        label,
      })),
    ]);
  };
  readable(h.input().value);
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).not.toBeInTheDocument();
  h.submit();
  expect(h.messages.edit).toHaveBeenCalledOnce();
  const saved = h.messages.edit.mock.calls[0]?.[1] as string;
  expect(saved).toBe(h.input().value);
  expect(saved).not.toContain("\n");
  readable(saved);
  expect(h.messages.send).not.toHaveBeenCalled();
  // Reopening the saved edit keeps the same readable identity links.
  h.setRows([editableMessage({ content: saved, edited: true })]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input().value).toBe(saved);
  readable(saved);
});

const pasteText = (input: ComposerInputElement, text: string, html = "") =>
  act(() => {
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        items: [],
        getData: (type: string) =>
          type === "text/plain" ? text : type === "text/html" ? html : "",
      },
    });
  });

it("notifies a pasted identity link for a member under their current name, not an unknown key", () => {
  const h = mount();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey Bee" }]]));
  const eve = `[@Eve](${profileTarget("e".repeat(64))})`;
  pasteText(
    h.input(),
    `Ask [@Honey](${profileTarget(first.pubkey)}) and ${eve} `,
  );
  expect(h.input()).toHaveValue(`Ask @Honey Bee and ${eve} `);
  expect(
    within(
      screen.getByRole("region", { name: "Explicit mentions" }),
    ).getAllByRole("button"),
  ).toHaveLength(1);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    `Ask @Honey Bee and ${eve} `,
    [first.pubkey],
    [],
  );
});

it("turns pasted release-note handles into member mentions, with one undo step", async () => {
  const h = mount();
  h.setProfiles(
    new Map([
      [
        first.pubkey,
        {
          name: "Honey Bee",
          verified: {
            username: "honey",
            fullName: "Honey Bee",
            displayName: "Honey Bee",
            issuerLabel: "Example",
            verifiedAt: 1,
            status: "checked",
            multipleIssuers: false,
          },
        },
      ],
      [second.pubkey, { name: "Robin" }],
    ]),
  );
  const text =
    "**Changes**\n+++ [abc123](https://example.com/commit/abc123) Fix search @honey (Tuesday)\n+++ Fix layout @Robin\nAgain @honey; unknown @nobody\n`@Robin` user@Robin.test https://example.com/@Robin example.com/search?authors=(@Robin)\n> @Robin";
  pasteText(h.input(), text);
  await waitFor(() => expect(h.input().value).toContain("@Honey Bee"));
  const promoted = text.replaceAll("@honey", "@Honey Bee");
  expect(h.input()).toHaveValue(promoted);
  expect(h.input().querySelectorAll(".inline-chip")).toHaveLength(3);
  act(() => h.input().undo(false));
  expect(h.input()).toHaveValue("");
  act(() => h.input().undo(true));
  await waitFor(() => expect(h.input()).toHaveValue(promoted));
  expect(h.input().selectionStart).toBe(promoted.length);
  expect(h.input().selectionEnd).toBe(promoted.length);
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  const sent = h.messages.send.mock.calls[0];
  expect(sent?.[1]).toBe(promoted);
  expect(new Set(sent?.[2])).toEqual(new Set([first.pubkey, second.pubkey]));
});

it.each(["namesake", "missing profile", "outside"])(
  "does not guess a pasted handle with %s evidence",
  async (reason) => {
    const h = mount();
    const profiles = new Map<string, Profile>([
      [first.pubkey, { name: "Honey" }],
    ]);
    if (reason !== "missing profile")
      profiles.set(second.pubkey, {
        name: reason === "namesake" ? "Honey" : "Robin",
      });
    if (reason === "outside") profiles.set("e".repeat(64), { name: "Outside" });
    h.setProfiles(profiles);
    const text = reason === "outside" ? "Hi @Outside" : "Hi @Honey";
    pasteText(h.input(), text);
    await act(async () => {});
    expect(h.input()).toHaveValue(text);
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  },
);

it.each(["resolved", "unknown", "member left"])(
  "waits for pasted member names before sending (%s)",
  async (outcome) => {
    const h = mount();
    const lookup = deferred<void>();
    vi.mocked(h.session.profiles.ensure).mockReturnValue(lookup.promise);
    pasteText(h.input(), "Hi @Honey");
    try {
      h.submit();
      expect(h.messages.send).not.toHaveBeenCalled();
      h.setProfiles(
        new Map([
          [first.pubkey, { name: outcome === "unknown" ? "Other" : "Honey" }],
          [second.pubkey, { name: "Robin" }],
        ]),
      );
      if (outcome === "member left") {
        const list = h.session.channels.list();
        vi.spyOn(h.session.channels, "list").mockReturnValue({
          ...list,
          channels: list.channels.map((channel) => ({
            ...channel,
            members: (channel.members ?? []).filter(
              (key) => key !== first.pubkey,
            ),
          })),
        });
      }
    } finally {
      await act(async () => lookup.resolve());
    }
    if (outcome === "resolved") {
      await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
      expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
    } else {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "@Honey could not be confirmed",
      );
      expect(h.messages.send).not.toHaveBeenCalled();
      expect(h.input()).toHaveValue("Hi @Honey");
      h.submit();
      await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
      expect(h.messages.send.mock.calls[0]?.[1]).toBe("Hi @Honey");
      expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
    }
  },
);

it.each(["namesake", "no verified alias"])(
  "waits for verified aliases before resolving pasted handles (%s)",
  async (outcome) => {
    const h = mount();
    let checked: ReadonlySet<string> = new Set();
    h.session.profiles.verifiedAuthority = () => ({
      pubkey: "f".repeat(64),
      multipleIssuers: false,
    });
    h.session.profiles.verifiedChecked = () => checked;
    h.session.profiles.verifiedEvidence = () => ({
      authority: h.session.profiles.verifiedAuthority?.(),
      checked,
    });
    const profiles = new Map<string, Profile>([
      [first.pubkey, { name: "Honey" }],
      [second.pubkey, { name: "Robin" }],
    ]);
    h.setProfiles(profiles);
    pasteText(h.input(), "Hi @Honey");
    await act(async () => {});
    expect(
      within(h.input()).getByRole("img", { name: "Resolving mention Honey" }),
    ).toBeInTheDocument();
    h.submit();
    expect(h.messages.send).not.toHaveBeenCalled();
    checked = new Set([first.pubkey, second.pubkey]);
    if (outcome === "namesake")
      profiles.set(second.pubkey, {
        name: "Robin",
        verified: {
          username: "honey",
          displayName: "Robin",
          issuerLabel: "Example",
          verifiedAt: 1,
          status: "checked",
          multipleIssuers: false,
        },
      });
    h.setProfiles(new Map(profiles));
    if (outcome === "namesake") {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "@Honey could not be confirmed",
      );
      expect(h.messages.send).not.toHaveBeenCalled();
      h.submit();
    }
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual(
      outcome === "namesake" ? [] : [first.pubkey],
    );
  },
);

it.each(["completion"])(
  "keeps pasted handles literal when verified-read %s evidence is unavailable",
  async () => {
    const h = mount();
    h.session.profiles.verifiedAuthority = () => ({
      pubkey: "f".repeat(64),
      multipleIssuers: false,
    });
    delete h.session.profiles.verifiedEvidence;
    h.setProfiles(
      new Map([
        [first.pubkey, { name: "Honey" }],
        [second.pubkey, { name: "Robin" }],
      ]),
    );
    pasteText(h.input(), "Hi @Honey");
    await act(async () => {});
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  },
);

it.each(["member joins", "alias changes"])(
  "rechecks pasted handles after undo and redo (%s)",
  async (change) => {
    const h = mount();
    const lookup = deferred<void>();
    vi.mocked(h.session.profiles.ensure).mockReturnValueOnce(lookup.promise);
    const profiles = new Map<string, Profile>([
      [first.pubkey, { name: "Honey" }],
      [second.pubkey, { name: "Robin" }],
    ]);
    h.setProfiles(profiles);
    pasteText(h.input(), "Hi @Honey");
    act(() => h.input().undo(false));
    await act(async () => lookup.resolve());
    if (change === "member joins") {
      const newcomer = "e".repeat(64);
      const list = h.session.channels.list();
      vi.spyOn(h.session.channels, "list").mockReturnValue({
        ...list,
        channels: list.channels.map((channel) => ({
          ...channel,
          members: [...(channel.members ?? []), newcomer],
        })),
      });
      profiles.set(newcomer, { name: "Honey" });
    } else profiles.set(second.pubkey, { name: "Honey" });
    h.setProfiles(new Map(profiles));
    act(() => h.input().undo(true));
    await waitFor(() =>
      expect(
        within(h.input()).queryByRole("img", { name: /^Resolving mention / }),
      ).toBeNull(),
    );
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[1]).toBe("Hi @Honey");
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
  },
);

it.each([
  "code",
  "pre",
  "blockquote",
  "a",
  "unaligned flavors",
  "partial handle",
  "removed code",
])("keeps external clipboard %s handles literal", async (tag) => {
  const h = mount();
  h.setProfiles(
    new Map([
      [
        first.pubkey,
        { name: tag === "partial handle" ? "release-owner" : "Honey" },
      ],
      [second.pubkey, { name: "Robin" }],
    ]),
  );
  const examples: Record<string, [string, string]> = {
    "unaligned flavors": ["Label\n@Honey", "<blockquote>Label</blockquote>"],
    "partial handle": ["Ask @release-owner", "Ask <code>@release</code>-owner"],
    "removed code": ["Ask @Honey", "Ask <button><code>@Honey</code></button>"],
  };
  const [plain, html] = examples[tag] ?? [
    "Hi @Honey",
    `Hi <${tag}>@Honey</${tag}>`,
  ];
  pasteText(h.input(), plain, html);
  await act(async () => {});
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[1]).toBe(plain);
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([]);
});

it.each([
  [
    "a quote containing a matching email fragment",
    "support@example.com\n\nAsk @Example",
    "<blockquote>support@example.com</blockquote><p>Ask @Example</p>",
    "Example",
    "support@example.com\n\nAsk @Example",
  ],
  [
    "an emoji image and a link",
    "Ship 🚀 guide Ask @Honey",
    'Ship <img data-stringify-type="emoji" alt="🚀"> <a href="https://example.com">guide</a> Ask @Honey',
    "Honey",
    "Ship 🚀 [guide](https://example.com/) Ask @Honey",
  ],
  [
    "a Slack emoji shortcode and a link",
    "Ship :rocket: guide Ask @Honey",
    'Ship <img alt="🚀" data-stringify-emoji=":rocket:"> <a href="https://example.com">guide</a> Ask @Honey',
    "Honey",
    "Ship :rocket: [guide](https://example.com/) Ask @Honey",
  ],
])(
  "resolves a pasted prose handle beside %s",
  async (_context, plain, html, name, sent) => {
    const h = mount();
    h.setProfiles(
      new Map([
        [first.pubkey, { name }],
        [second.pubkey, { name: "Robin" }],
      ]),
    );
    pasteText(h.input(), plain, html);
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.[1]).toBe(sent);
    expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  },
);

it.each(["@Robin @unknown", "@unknown @Robin @Honey"])(
  "applies the pasted recipient cap after resolving %s",
  async (text) => {
    const h = mount();
    h.setProfiles(
      new Map([
        [first.pubkey, { name: "Honey" }],
        [second.pubkey, { name: "Robin" }],
      ]),
    );
    act(() => {
      for (let i = 0; i < 31; i++) h.commands().insertMention(first);
    });
    pasteText(h.input(), text);
    await waitFor(() =>
      expect(
        within(h.input()).queryByRole("img", { name: /^Resolving mention / }),
      ).toBeNull(),
    );
    expect(h.input().querySelectorAll(".inline-chip")).toHaveLength(32);
    h.submit();
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(new Set(h.messages.send.mock.calls[0]?.[2])).toEqual(
      new Set([first.pubkey, second.pubkey]),
    );
  },
);

for (const channelType of ["stream"] as const)
  it(`offers a pasted nonmember with a known profile like the picker in ${channelType}`, async () => {
    const h = mount();
    const list = {
      status: "ready",
      channels: [{ id: "channel", channelType, members: ["d".repeat(64)] }],
    };
    Object.assign(h.session, {
      viewer: "d".repeat(64),
      channels: { list: () => list, subscribeList: () => () => {} },
      memberAdditions: { add: vi.fn() },
    });
    h.setProfiles(new Map([[first.pubkey, { name: "Honey Bee" }]]));
    // The pasted label never names the recipient; an uncached key stays display-only.
    const eve = `[@Eve](${profileTarget("e".repeat(64))})`;
    pasteText(
      h.input(),
      `Ask [@Jane](${profileTarget(first.pubkey)}) and ${eve} `,
    );
    expect(h.input()).toHaveValue(`Ask @Honey Bee and ${eve} `);
    expect(
      within(
        screen.getByRole("region", { name: "Explicit mentions" }),
      ).getAllByRole("button"),
    ).toHaveLength(1);
    expect(outsideNotice()).toHaveTextContent(
      "Honey Bee isn't in this channel and won't be notified.",
    );
    fireEvent.submit(screen.getByRole("form"));
    await act(async () => {});
    expect(h.messages.send).toHaveBeenCalledOnce();
    expect(h.messages.send.mock.calls[0]?.slice(0, 3)).toEqual([
      "channel",
      `Ask @Honey Bee and ${eve} `,
      [],
    ]);
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  });

it("keeps pasted identity links display-only during edits", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  const link = `[@Honey](${profileTarget(second.pubkey)})`;
  pasteText(h.input(), ` ${link} `);
  expect(h.input()).toHaveValue(`Original message ${link} `);
  expect(
    screen.queryByRole("region", { name: "Explicit mentions" }),
  ).not.toBeInTheDocument();
  h.submit();
  expect(h.messages.edit).toHaveBeenCalledExactlyOnceWith(
    "c".repeat(64),
    `Original message ${link} `,
    "c".repeat(64),
  );
});

it.each([
  { authorId: second.pubkey },
  { agentEnvelope: true as const },
  { diff: { filePath: "a.ts", truncated: false } },
  {
    membership: {
      type: "member_joined" as const,
      actor: first.pubkey,
      target: second.pubkey,
    },
  },
  { delivery: "sending" as const },
])("skips a newer ineligible row: %j", (overrides) => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([
    editableMessage(),
    editableMessage({
      ...overrides,
      id: "d".repeat(64),
      content: "Ineligible",
    }),
  ]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("Original message");
});

it("does not start editing without a viewer or edit capability", () => {
  const h = mount();
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("");
  const outbox = h.session.outbox;
  if (!outbox) throw new Error("Missing fixture outbox");
  h.retarget({
    session: {
      ...h.session,
      viewer: first.pubkey,
      outbox: { ...outbox, supports: (kind) => kind === 9 },
    },
  });
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("");
});

it("does not reopen a target with an unresolved edit after closing it", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  h.fill("Waiting for delivery");
  h.submit();
  h.setDelivery("unknown");
  fireEvent.click(screen.getByRole("button", { name: "Close edit" }));
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveValue("");
  expect(screen.queryByText("Editing message")).not.toBeInTheDocument();
});

it("keeps the draft but blocks new messages while archived, then re-enables it on restore", async () => {
  const h = mount();
  let channel: ChannelSummary = { id: "channel", name: "General" };
  let list = { status: "ready" as const, channels: [channel] };
  const listeners = new Set<() => void>();
  h.retarget({
    session: {
      ...h.session,
      channels: {
        ...h.session.channels,
        get: () => channel,
        list: () => list,
        subscribeList: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    },
  });
  h.fill("Draft survives archive");
  const archive = (archived: true | undefined) =>
    act(() => {
      channel = {
        id: "channel",
        name: "General",
        ...(archived ? { archived } : {}),
      };
      list = { ...list, channels: [channel] };
      for (const listener of listeners) listener();
    });
  archive(true);
  expect(h.input()).toHaveAttribute("aria-disabled", "true");
  expect(h.input()).toHaveValue("Draft survives archive");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  h.submit();
  expect(h.messages.send).not.toHaveBeenCalled();
  archive(undefined);
  expect(h.input()).not.toHaveAttribute("aria-disabled", "true");
  expect(h.input()).toHaveValue("Draft survives archive");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
});

it.each(["archived", "readOnly"] as const)(
  "blocks edit entry and save when channel becomes %s",
  (flag) => {
    const h = mount({}, undefined, first.pubkey);
    h.setRows([editableMessage()]);
    let channel = {
      id: "channel",
      name: "General",
      members: [first.pubkey],
      [flag]: true,
    };
    let list = { status: "ready" as const, channels: [channel] };
    const listeners = new Set<() => void>();
    h.retarget({
      session: {
        ...h.session,
        channels: {
          ...h.session.channels,
          get: () => channel,
          list: () => list,
          subscribeList: (listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        },
      },
    });
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    expect(h.input()).toHaveValue("");
    act(() => {
      channel = { ...channel, [flag]: false };
      list = { ...list, channels: [channel] };
      for (const listener of listeners) listener();
    });
    fireEvent.keyDown(h.input(), { key: "ArrowUp" });
    h.fill("Changes");
    act(() => {
      channel = { ...channel, [flag]: true };
      list = { ...list, channels: [channel] };
      for (const listener of listeners) listener();
    });
    h.submit();
    expect(h.messages.edit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.keyDown(h.input(), { key: "Escape" });
    expect(h.input()).toHaveValue("");
  },
);

it("uses the full channel choice set for one selected chip and follows membership and policy changes", () => {
  const h = mount();
  const profiles = new Map([
    [first.pubkey, { name: "Honey" }],
    [second.pubkey, { name: "Honey", isAgent: true as const }],
  ]);
  let list = {
    status: "ready" as const,
    channels: [
      {
        id: "channel",
        name: "General",
        members: [first.pubkey, second.pubkey],
      },
    ],
  };
  const listeners = new Set<() => void>();
  let policyChanged = () => {};
  let providers = [createAgentDirectory()];
  const session = {
    ...h.session,
    profiles: { ...h.session.profiles, snapshot: () => profiles },
    channels: {
      ...h.session.channels,
      list: () => list,
      subscribeList: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
  const names = bindNames(session, {
    snapshot: () => providers,
    subscribe: (listener) => {
      policyChanged = listener;
      return () => {};
    },
  });
  h.retarget({ session: { ...session, names } });
  act(() => h.commands().insertMention(second));
  const label = () => within(h.input()).getByRole("img").textContent;
  expect(label()).toBe("@Honey (agent)");
  const source = h.input().value;
  act(() => {
    list = {
      ...list,
      channels: [{ id: "channel", name: "General", members: [second.pubkey] }],
    };
    for (const notify of listeners) notify();
  });
  expect(label()).toBe("@Honey");
  act(() => {
    providers = [
      {
        ...createAgentDirectory(),
        scope: () => () => ({ name: "Alternative" }),
      },
    ];
    policyChanged();
  });
  expect(label()).toBe("@Alternative");
  act(() => {
    providers = [];
    policyChanged();
  });
  expect(label()).toBe("@Honey");
  expect(h.input()).toHaveValue(source);
  h.submit();
  expect(h.messages.send).toHaveBeenCalledWith(
    "channel",
    source,
    [second.pubkey],
    [],
  );
  h.unmount();
  names.dispose();
});

it("sends someone outside a DM as a reference without asking", async () => {
  const h = mount();
  const add = vi.fn();
  const list = {
    status: "ready",
    channels: [
      {
        id: "channel",
        channelType: "dm",
        members: ["d".repeat(64), second.pubkey],
        participants: [second.pubkey],
      },
    ],
  };
  Object.assign(h.session, {
    channels: { list: () => list, subscribeList: () => () => {} },
    memberAdditions: { add },
    // A writer that could add members still cannot add anyone to a DM.
    outbox: { ...h.session.outbox, supports: () => true },
  });
  act(() => {
    h.commands().insertMention(first);
    h.commands().insertMention(second);
  });
  // The draft already says who is only named: a muted chip and a notice with
  // nothing to decide. The member's chip is not muted.
  expect(
    within(h.input()).getByRole("img", {
      name: /^Person Honey, .*not in this DM, won't be notified$/,
    }),
  ).toBeInTheDocument();
  expect(
    within(h.input()).getAllByRole("img", { name: /won't be notified/ }),
  ).toHaveLength(1);
  const notice = screen.getByRole("status", { name: "People outside this DM" });
  expect(notice).toHaveTextContent(
    `${first.name} isn't in this DM and won't be notified.`,
  );
  expect(within(notice).queryByRole("switch")).toBeNull();
  fireEvent.submit(screen.getByRole("form"));
  await act(async () => {});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([second.pubkey]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual([first.pubkey]);
  expect(add).not.toHaveBeenCalled();
});
