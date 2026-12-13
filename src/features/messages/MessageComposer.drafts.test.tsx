// @vitest-environment jsdom
import { File as NodeFile } from "node:buffer";
import "@testing-library/jest-dom/vitest";
import { typedDraft } from "./composer-testing";
import { expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerTool,
  LinkPreviewRenderer,
} from "../conversation/contracts";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { SETTLE_MS } from "./ComposerLinkPreviews";
import { MessageComposer } from "./MessageComposer";
import { MessageEditScope, useMessageEditScope } from "./MessageEditScope";
import type { RelaySession } from "../relay/session";
import {
  clearViewScope,
  conflictDraftKey,
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import { clearDraft } from "../drafts-sent/drafts";
import type { ComposerInputElement } from "./composer-dom";
import { setRememberAgentsPreference } from "./mention-preferences";
import {
  first,
  second,
  soloList,
  emptied,
  fillComposer,
  saveInFocus,
  mount,
  deferred,
  attachmentFile,
  attachByPaste,
  mountUploadComposer,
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

it("adds an HTTP link in the dialog and reports unsafe destinations accurately", () => {
  const h = mount();
  h.fill("docs");
  const editor = h.input();
  act(() => editor.setSelectionRange(0, 4));
  fireEvent.click(screen.getByRole("button", { name: "Toggle formatting" }));
  fireEvent.click(screen.getByRole("button", { name: /^Link/ }));
  expect(screen.getByRole("dialog", { name: "Add link" })).toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
    target: { value: "http://user:pw@example.com" },
  });
  // A stray outside click keeps the dialog and the typed URL.
  const backdrop = document.querySelector(".buzz-dialog-backdrop") as Element;
  fireEvent.pointerDown(backdrop);
  fireEvent.mouseDown(backdrop);
  fireEvent.click(backdrop);
  expect(screen.getByRole("textbox", { name: "URL" })).toHaveValue(
    "http://user:pw@example.com",
  );
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Use an HTTP(S) URL or a valid buzz:// link.",
  );
  fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
    target: { value: "http://example.com/docs" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(editor).toHaveValue("docs");
  expect(h.input().innerHTML).toContain("http://example.com/docs");
});

it("restores the retained editor when the Link dialog closes normally", async () => {
  const h = mount();
  const editor = h.input();
  fireEvent.click(screen.getByRole("button", { name: "Toggle formatting" }));
  fireEvent.click(screen.getByRole("button", { name: /^Link/ }));
  await waitFor(() =>
    expect(screen.getByRole("dialog")).toContainElement(
      document.activeElement as HTMLElement,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(editor).toHaveFocus());
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps a local attachment and its editor alive while presentation is suspended", async () => {
  const h = mount();
  let finish!: (value: {
    name: string;
    url: string;
    type: string;
    size: number;
    sha256: string;
  }) => void;
  const gate = new Promise<{
    name: string;
    url: string;
    type: string;
    size: number;
    sha256: string;
  }>((resolve) => {
    finish = resolve;
  });
  let signal!: AbortSignal;
  const upload = vi.fn(
    (_file: File, _channel: string, current: AbortSignal) => {
      signal = current;
      return gate;
    },
  );
  h.retarget({ session: { ...h.session, attachments: { upload } } });
  const editor = h.input();
  h.fill("kept with upload");
  fireEvent.change(screen.getByLabelText("Choose attachments"), {
    target: { files: [new NodeFile(["notes"], "notes.txt")] },
  });
  h.present(false);
  expect(upload).not.toHaveBeenCalled();
  expect(editor.isConnected).toBe(true);
  expect(editor).toHaveValue("kept with upload");

  h.present(true);
  expect(h.input()).toBe(editor);
  fireEvent.submit(
    screen.getByRole("form", { name: "Send a message to General" }),
  );
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  try {
    expect(signal.aborted).toBe(false);
  } finally {
    await act(async () =>
      finish({
        name: "notes.txt",
        url: "https://relay.test/media/notes.txt",
        type: "text/plain",
        size: 5,
        sha256: "a".repeat(64),
      }),
    );
  }
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "kept with upload",
    [],
    [
      {
        name: "notes.txt",
        url: "https://relay.test/media/notes.txt",
        type: "text/plain",
        size: 5,
        sha256: "a".repeat(64),
      },
    ],
  );
  expect(signal.aborted).toBe(false);
  expect(upload).toHaveBeenCalledOnce();
});

it("dismisses completion observations without reopening them on recovery", async () => {
  const h = mount();
  act(() => h.input().focus());
  h.fill("!query");
  h.publish(h.completionRequests.length - 1, "Completed choice");
  expect(screen.getByText("Completed choice")).toBeInTheDocument();
  const editor = h.input();
  h.present(false);
  expect(document.body.textContent).not.toContain("Completed choice");
  h.present(true);
  expect(h.input()).toBe(editor);
  expect(editor).toHaveValue("!query");
  expect(document.body.textContent).not.toContain("Completed choice");
});

it.each([undefined, "root"])(
  "notifies draft retirement only after accepted %s cleanup persists, retrying without Send",
  async (threadRootId) => {
    const retired = vi.fn();
    const h = mount({
      ...(threadRootId ? { threadRootId } : {}),
      onDraftSaved: retired,
    });
    h.fill("Accepted once");
    act(() => h.input().blur());
    const key = threadRootId
      ? `draft:channel:thread:${threadRootId}`
      : "draft:channel";
    const stored = `buzz-view.v1:${JSON.stringify(["scope", key])}`;
    const setItem = Storage.prototype.setItem;
    const fail = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (key === stored) throw Error("no space");
        setItem.call(this, key, value);
      });
    try {
      await h.user.click(screen.getByRole("button", { name: "Send message" }));
      expect(h.onSend).toHaveBeenCalledOnce();
      expect(retired).not.toHaveBeenCalled();
      expect(h.input()).toHaveValue("");
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled();
      fireEvent.submit(screen.getByRole("form"));
      expect(
        threadRootId ? h.messages.reply : h.messages.send,
      ).toHaveBeenCalledOnce();
    } finally {
      fail.mockRestore();
    }
    await h.user.click(
      screen.getByRole("button", { name: "Retry draft cleanup" }),
    );
    expect(retired).toHaveBeenCalledExactlyOnceWith();
    expect(h.onSend).toHaveBeenCalledOnce();
    expect(readView("scope", key, "")).toMatchObject({ text: "" });
  },
);

it.each([false, true])(
  "allows successive sends with no saved revision while writes fail (remembered agent: %s)",
  async (remembered) => {
    const retired = vi.fn();
    const h = mount({ onDraftSaved: retired });
    h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
    const key = 'buzz-view.v1:["scope","draft:channel"]';
    const original = Storage.prototype.setItem;
    const fail = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, name, value) {
        if (name === key) throw Error("full");
        original.call(this, name, value);
      });
    try {
      h.fill("First message");
      if (remembered)
        await h.user.click(screen.getByRole("button", { name: "First Honey" }));
      await h.user.click(screen.getByRole("button", { name: "Send message" }));
      expect(h.messages.send).toHaveBeenCalledOnce();
      expect(h.input()).toHaveValue(remembered ? "@Honey " : "");
      expect(h.input()).not.toHaveAttribute("contenteditable", "false");
      expect(
        screen.queryByRole("button", { name: "Retry draft cleanup" }),
      ).not.toBeInTheDocument();
      expect(localStorage.getItem(key)).toBeNull();
      // Remembered agents are in memory, not a draft, so the failed
      // absence-only cleanup is tolerated either way.
      expect(retired).toHaveBeenCalledTimes(1);
      // Keep the actual inline recipient while appending new work.
      if (remembered) await h.user.keyboard("Second message");
      else h.fill("Second message");
      await h.user.click(screen.getByRole("button", { name: "Send message" }));
      expect(h.messages.send).toHaveBeenCalledTimes(2);
      expect(h.messages.send.mock.calls[1]?.[1]).toContain("Second message");
      expect(h.messages.send.mock.calls[1]?.[2]).toEqual(
        remembered ? [first.pubkey] : [],
      );
      expect(localStorage.getItem(key)).toBeNull();
      expect(retired).toHaveBeenCalledTimes(2);
      // Failed absence-only cleanup must not leave a Solo draft recovery lock.
      h.retarget({ channelId: "other" });
      h.retarget({ channelId: "channel" });
      h.fill("After remount");
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeEnabled();
      expect(
        screen.queryByRole("button", { name: "Retry draft cleanup" }),
      ).not.toBeInTheDocument();
    } finally {
      fail.mockRestore();
    }
  },
);

it.each([false, true])(
  "still saves the replacement of an absent draft when writes recover (remembered: %s)",
  async (remembered) => {
    const retired = vi.fn();
    const h = mount({ onDraftSaved: retired });
    h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
    const fail = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw Error("full");
      });
    try {
      h.fill("Previously unsaved text");
      if (remembered)
        await h.user.click(screen.getByRole("button", { name: "First Honey" }));
      expect(
        localStorage.getItem('buzz-view.v1:["scope","draft:channel"]'),
      ).toBeNull();
      h.messages.send.mockImplementationOnce(() => {
        fail.mockRestore();
        return "accepted";
      });
      await h.user.click(screen.getByRole("button", { name: "Send message" }));
      expect(readView("scope", "draft:channel", "missing")).toMatchObject({
        text: "",
      });
      expect(h.input()).toHaveValue(remembered ? "@Honey " : "");
      expect(retired).toHaveBeenCalledExactlyOnceWith();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      fail.mockRestore();
    }
  },
);

it.each(["captured", "cleanup"])(
  "retains accepted recovery when the %s saved revision is unreadable",
  async (unreadable) => {
    const key = 'buzz-view.v1:["scope","draft:channel"]';
    let blocked = unreadable === "captured";
    const getItem = Storage.prototype.getItem;
    const read = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name) {
        if (name === key && blocked) throw Error("unreadable");
        return getItem.call(this, name);
      });
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw Error("full");
      });
    try {
      const retired = vi.fn();
      const h = mount({ onDraftSaved: retired });
      h.fill("Accepted but storage cannot be verified");
      h.messages.send.mockImplementationOnce(() => {
        blocked = true;
        return "accepted";
      });
      await h.user.click(screen.getByRole("button", { name: "Send message" }));
      expect(h.messages.send).toHaveBeenCalledOnce();
      expect(retired).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled();
      await h.user.click(
        screen.getByRole("button", { name: "Retry draft cleanup" }),
      );
      expect(
        screen.getByRole("button", { name: "Retry draft cleanup" }),
      ).toBeVisible();
      expect(h.messages.send).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  },
);

it.each([false, true])(
  "preserves a newer saved revision when accepted cleanup races a replacement (event: %s)",
  async (notify) => {
    const retired = vi.fn();
    const h = mount({ onDraftSaved: retired });
    h.fill("Send this body");
    h.messages.send.mockImplementationOnce(() => {
      const key = 'buzz-view.v1:["scope","draft:channel"]';
      localStorage.setItem(key, JSON.stringify("Newer saved work"));
      if (notify)
        window.dispatchEvent(
          new StorageEvent("storage", { storageArea: localStorage, key }),
        );
      return "accepted";
    });
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.messages.send).toHaveBeenCalledOnce();
    expect(h.onSend).toHaveBeenCalledExactlyOnceWith("accepted");
    expect(retired).not.toHaveBeenCalled();
    expect(readView("scope", "draft:channel", "")).toBe("Newer saved work");
    expect(h.input()).toHaveValue("Newer saved work");
  },
);

it("saves a burst of 20 keystrokes once after 300 ms of quiet", () => {
  const h = mount();
  const write = vi.spyOn(Storage.prototype, "setItem");
  const sidebar = vi.fn();
  const otherDraft = vi.fn();
  const ownDraft = vi.fn();
  const stops = [
    subscribeView("scope", sidebar, "channel-sidebar"),
    subscribeView("scope", otherDraft, "draft:other"),
    subscribeView("scope", ownDraft, "draft:channel"),
  ];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const text = "abcdefghijklmnopqrst";
    for (let length = 1; length <= text.length; length++) {
      h.fill(text.slice(0, length));
      if (length < text.length) act(() => vi.advanceTimersByTime(25));
    }
    expect(h.input()).toHaveValue(text);
    act(() => vi.advanceTimersByTime(299));
    expect(write).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(write).toHaveBeenCalledTimes(1);
    expect(ownDraft).toHaveBeenCalledExactlyOnceWith("draft:channel");
    expect(sidebar).not.toHaveBeenCalled();
    expect(otherDraft).not.toHaveBeenCalled();
    expect(readView("scope", "draft:channel", "")).toMatchObject({ text });
  } finally {
    for (const stop of stops) stop();
    vi.useRealTimers();
    write.mockRestore();
  }
});

it.each(["blur", "hide", "visibilitychange", "pagehide", "unmount", "send"])(
  "flushes a draft before %s",
  (boundary) => {
    const h = mount();
    h.fill("Recover this draft");
    const saved = () => readView("scope", "draft:channel", null);
    expect(saved()).toBeNull();

    if (boundary === "blur") act(() => h.input().blur());
    else if (boundary === "hide") h.present(false);
    else if (boundary === "visibilitychange") {
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("hidden");
      try {
        fireEvent(document, new Event("visibilitychange"));
      } finally {
        visibility.mockRestore();
      }
    } else if (boundary === "pagehide")
      act(() => window.dispatchEvent(new Event("pagehide")));
    else if (boundary === "unmount") h.unmount();
    else {
      h.messages.send.mockImplementationOnce(() => {
        expect(saved()).toMatchObject({ text: "Recover this draft" });
        throw new Error("Outbox rejected the send");
      });
      h.submit();
      expect(h.messages.send).toHaveBeenCalledOnce();
    }

    expect(saved()).toMatchObject({ text: "Recover this draft" });
  },
);

it.each([true, false])(
  "reopens an unflushed edit after another window wins the save (event delivered: %s)",
  (notify) => {
    const h = mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.fill("Local work");
      const key = 'buzz-view.v1:["scope","draft:channel"]';
      localStorage.setItem(key, JSON.stringify("Saved in another window"));
      if (notify) {
        fireEvent(
          window,
          new StorageEvent("storage", { storageArea: localStorage, key }),
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
          /changed elsewhere/,
        );
      }
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
      expect(h.input()).toHaveValue("Local work");
      expect(readView("scope", "draft:channel", "")).toBe(
        "Saved in another window",
      );
      h.remount();
      expect(h.input()).toHaveValue("Local work");
      expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
      h.fill("Local work, revised");
      h.remount();
      expect(h.input()).toHaveValue("Local work, revised");
      expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
      expect(readView("scope", "draft:channel", "")).toBe(
        "Saved in another window",
      );

      const choice = notify ? "Keep my draft" : "Load saved draft";
      fireEvent.click(screen.getByRole("button", { name: choice }));
      h.remount();
      expect(h.input()).toHaveValue(
        notify ? "Local work, revised" : "Saved in another window",
      );
      expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("retires a conflict backup once the same version becomes canonical", () => {
  const h = mount();
  h.fill("Local work");
  act(() => h.input().blur());
  const key = 'buzz-view.v1:["scope","draft:channel"]';
  const matching = localStorage.getItem(key);
  if (matching === null) throw new Error("Expected a saved draft");

  h.fill("Edit in progress");
  h.fill("Local work");
  localStorage.setItem(key, JSON.stringify("Saved elsewhere"));
  fireEvent(
    window,
    new StorageEvent("storage", { storageArea: localStorage, key }),
  );
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);

  localStorage.setItem(key, matching);
  h.remount();
  expect(h.input()).toHaveValue("Local work");
  expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();

  localStorage.setItem(key, JSON.stringify("Newer saved work"));
  h.remount();
  expect(h.input()).toHaveValue("Newer saved work");
  expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();
});

it.each([
  "storage event",
  "delayed storage event",
  "same-window clear",
  "after reopening a conflict",
  "while composer is closed",
])("does not restore a deleted conflict version (%s)", (path) => {
  const key = 'buzz-view.v1:["scope","draft:channel"]';
  const signal = (oldValue: string | null, newValue: string | null) =>
    fireEvent(
      window,
      new StorageEvent("storage", {
        storageArea: localStorage,
        key,
        oldValue,
        newValue,
      }),
    );
  const h = mount();
  h.fill("Local work");
  saveInFocus(h.input());
  const local = localStorage.getItem(key);
  if (local === null) throw new Error("Expected a saved draft");
  const peer = JSON.stringify("Saved elsewhere");
  localStorage.setItem(key, peer);
  signal(local, peer);
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);

  if (path === "after reopening a conflict") h.remount();
  localStorage.setItem(key, local);
  if (path === "while composer is closed") h.unmount();
  if (
    path === "same-window clear" ||
    path === "while composer is closed" ||
    path === "after reopening a conflict"
  )
    act(() => clearDraft({ scope: "scope" }, "draft:channel"));
  else {
    if (path === "storage event") signal(peer, local);
    localStorage.removeItem(key);
    if (path === "delayed storage event") signal(peer, local);
    signal(local, null);
  }

  if (path === "after reopening a conflict") {
    expect(h.input()).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Keep my draft" })).toBeNull();
  }
  if (path !== "while composer is closed") h.remount();
  const reopened = path === "while composer is closed" ? mount() : h;
  expect(reopened.input()).toHaveValue("");
  expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();
});

it.each([false, true])(
  "reopens an already saved local version after a peer save (cursor read fails: %s)",
  (cursorReadFails) => {
    const h = mount();
    h.fill("Local work");
    const getItem = Storage.prototype.getItem;
    const read = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, key: string) {
        if (cursorReadFails && key.startsWith("buzz-ret.v1:"))
          throw new Error("Retirement history unavailable");
        return getItem.call(this, key);
      });
    try {
      saveInFocus(h.input());
    } finally {
      read.mockRestore();
    }
    expect(readView("scope", "draft:channel", null)).toMatchObject({
      text: "Local work",
    });
    act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
    expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);

    h.remount();
    expect(h.input()).toHaveValue("Local work");
    expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
    expect(readView("scope", "draft:channel", "")).toBe("Saved elsewhere");
  },
);

it.each([false, true])(
  "retires a peer's sent draft while preserving a distinct pending edit (%s)",
  async (pending) => {
    const firstWindow = mount();
    firstWindow.fill("Saved to send");
    act(() => firstWindow.input().blur());
    const secondWindow = mount();
    if (pending)
      secondWindow.messages.send.mockImplementationOnce(() => {
        // Another browser window can edit without moving this window's focus.
        const field = firstWindow.input();
        field.value = "My next draft";
        fireEvent.input(field);
        return "accepted-id";
      });

    secondWindow.submit();
    await waitFor(() =>
      expect(secondWindow.messages.send).toHaveBeenCalledOnce(),
    );
    await waitFor(() => expect(secondWindow.input()).toHaveValue(""));
    expect(firstWindow.input()).toHaveValue(pending ? "My next draft" : "");
    firstWindow.remount();
    expect(firstWindow.input()).toHaveValue(pending ? "My next draft" : "");
    const choose = within(firstWindow.container).queryByRole("button", {
      name: "Keep my draft",
    });
    if (pending) expect(choose).toBeInTheDocument();
    else expect(choose).toBeNull();
  },
);

it("can recover text entered again after an earlier deletion", () => {
  const h = mount();
  h.fill("Local work");
  act(() => h.input().blur());
  act(() => clearDraft({ scope: "scope" }, "draft:channel"));
  h.remount();
  expect(h.input()).toHaveValue("");

  h.fill("Local work");
  saveInFocus(h.input());
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  h.remount();
  expect(h.input()).toHaveValue("Local work");
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
});

it.each(["storage quota", "history limit"] as const)(
  "recovers a distinct unsent edit after retirement history loses detail (%s)",
  (reason) => {
    const scope = "scope";
    const key = "draft:channel";
    const h = mount();
    h.fill("My unsent work");
    act(() => writeView(scope, key, "x"));
    expect(screen.getByRole("button", { name: "Keep my draft" })).toBeVisible();

    if (reason === "storage quota") {
      const setItem = Storage.prototype.setItem;
      const write = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (this: Storage, name, value) {
          if (
            this === localStorage &&
            value.length > JSON.stringify("x").length
          )
            throw new DOMException(
              "Storage quota exceeded",
              "QuotaExceededError",
            );
          setItem.call(this, name, value);
        });
      try {
        act(() => clearDraft({ scope }, key));
        expect(viewRevision(scope, key)).toBeNull();
      } finally {
        write.mockRestore();
      }
      expect(h.input()).toHaveValue("My unsent work");
      h.unmount();
    } else {
      h.unmount();
      for (let index = 0; index < 33; index++) {
        writeView(scope, key, `Other draft ${index}`);
        clearDraft({ scope }, key);
      }
    }

    expect(mount().input()).toHaveValue("My unsent work");
    expect(screen.getByRole("button", { name: "Keep my draft" })).toBeVisible();
  },
);

it("clears a saved draft while storage is full", () => {
  const h = mount();
  h.fill("Local work");
  act(() => h.input().blur());
  const setItem = Storage.prototype.setItem;
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (
        this === localStorage &&
        viewRevision("scope", "draft:channel") !== null
      )
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      setItem.call(this, key, value);
    });
  try {
    act(() => clearDraft({ scope: "scope" }, "draft:channel"));
    expect(viewRevision("scope", "draft:channel")).toBeNull();
  } finally {
    write.mockRestore();
  }
});

it.each([false, true])(
  "does not recover another window's conflict after leaving the community (quota blocked first write: %s)",
  (quotaLimited) => {
    const h = mount();
    h.fill("Local work");
    act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
    expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
    const key = conflictDraftKey("scope", "draft:channel");
    const backup = sessionStorage.getItem(key);
    if (backup === null) throw new Error("Expected a conflict backup");

    h.unmount();
    const setItem = Storage.prototype.setItem;
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, name, value) {
        if (
          quotaLimited &&
          this === localStorage &&
          readView("scope", "draft:channel", null)
        )
          throw new DOMException(
            "Storage quota exceeded",
            "QuotaExceededError",
          );
        setItem.call(this, name, value);
      });
    try {
      clearViewScope("scope");
    } finally {
      write.mockRestore();
    }
    // Leaving in another window cannot access this window's session storage.
    sessionStorage.setItem(key, backup);
    const reopened = mount();
    expect(reopened.input()).toHaveValue("");
    expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();
  },
);

it("reports a failed Keep my draft save and leaves both choices available", () => {
  const h = mount();
  h.fill("Local work");
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementationOnce(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/could not save/i);
    expect(h.input()).toHaveValue("Local work");
    fireEvent.click(screen.getByRole("button", { name: "Load saved draft" }));
    expect(h.input()).toHaveValue("Saved elsewhere");
    expect(screen.queryByText(/could not save/i)).toBeNull();
  } finally {
    write.mockRestore();
  }
});

it("accepts another window's identical draft without an extra write or a conflict", () => {
  const key = 'buzz-view.v1:["scope","draft:channel"]';
  const first = mount();
  first.fill("Same text");
  first.unmount();
  const saved = localStorage.getItem(key);
  if (saved === null)
    throw new Error("The first composer did not save its draft");
  localStorage.removeItem(key);

  const h = mount();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    h.fill("Same text");
    localStorage.setItem(key, saved);
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      fireEvent(
        window,
        new StorageEvent("storage", { storageArea: localStorage, key }),
      );
      act(() => vi.advanceTimersByTime(300));
      expect(write).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(h.input()).toHaveValue("Same text");
    } finally {
      write.mockRestore();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("empties for a draft cleared elsewhere, and a stale composer never restores it", () => {
  writeView("scope", "draft:channel", "Saved draft");
  const h = mount();
  expect(h.input()).toHaveValue("Saved draft");
  act(() => clearDraft({ scope: "scope" }, "draft:channel"));
  expect(h.input()).toHaveValue("");

  // Typed and saved here, and the user has left the editor: nothing local is
  // left to protect.
  h.fill("Edited here");
  act(() => h.input().blur());
  act(() => clearDraft({ scope: "scope" }, "draft:channel"));
  expect(h.input()).toHaveValue("");
  h.remount();
  expect(h.input()).toHaveValue("");
  expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();

  // An edit that has not reached storage is kept behind the conflict.
  h.fill("Saved revision");
  act(() => h.input().blur());
  h.fill("Edited here, still typing");
  act(() => clearDraft({ scope: "scope" }, "draft:channel"));
  h.remount();
  expect(h.input()).toHaveValue("Edited here, still typing");
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
  expect(viewRevision("scope", "draft:channel")).toBeNull();
  // Only the user's choice puts the kept text back over the clear.
  fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(readView("scope", "draft:channel", null)).toMatchObject({
    text: "Edited here, still typing",
  });
  expect(h.input()).toHaveValue("Edited here, still typing");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("holds a conflict raised around a failed send until the user resolves it", async () => {
  const h = mount();
  h.fill("Unsent body");
  // Another composer changes the draft while this send is in flight, and the
  // send then fails: the typed text was saved, so only the conflict keeps it.
  h.messages.send.mockImplementationOnce(() => {
    writeView("scope", "draft:channel", "Changed elsewhere");
    throw Error("outbox full");
  });
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledOnce();
  expect(screen.getByText(/changed elsewhere/)).toBeVisible();
  expect(h.input()).toHaveValue("Unsent body");
  expect(h.input()).not.toHaveFocus();
  // Later notifications for the scope, an unrelated key and the late storage
  // event for this one, leave the choice with the user.
  act(() => writeView("scope", "draft:other", "Unrelated"));
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        storageArea: localStorage,
        key: 'buzz-view.v1:["scope","draft:channel"]',
      }),
    );
  });
  expect(screen.getByText(/changed elsewhere/)).toBeVisible();
  expect(h.input()).toHaveValue("Unsent body");
  expect(readView("scope", "draft:channel", "")).toBe("Changed elsewhere");
  await h.user.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(h.input()).toHaveValue("Unsent body");
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: "Unsent body",
  });
  expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
});

it("keeps the draft when a failed Solo send's storage event arrives after the failure", async () => {
  const h = mount();
  const channel = {
    id: "channel",
    channelType: "solo",
    members: [first.pubkey],
  };
  const list = { status: "ready", channels: [channel] };
  const library = { status: "ready", identities: [first] };
  let fail = () => {};
  const refreshMembership = vi.fn(
    () =>
      new Promise<typeof channel>((_resolve, reject) => {
        fail = () => reject(new Error("Membership not confirmed"));
      }),
  );
  h.retarget({
    soloConversation: true,
    session: {
      ...h.session,
      channels: { list: () => list, subscribeList: () => () => {} },
      agentLibrary: {
        snapshot: () => library,
        subscribe: () => () => {},
      },
      channelWrites: { refreshMembership, addAgents: vi.fn() },
    } as unknown as RelaySession,
  });
  h.fill("Unsent body");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  const body = h.input().value;
  expect(body).toContain("Unsent body");
  h.submit();
  await waitFor(() => expect(refreshMembership).toHaveBeenCalledOnce());
  // The user switches windows and edits the shared draft there. This window
  // has not handled the storage event when the membership refresh rejects.
  act(() => (document.activeElement as HTMLElement).blur());
  expect(document.body).toHaveFocus();
  const key = 'buzz-view.v1:["scope","draft:channel"]';
  localStorage.setItem(key, JSON.stringify("Edited in another window"));
  await act(async () => fail());
  expect(await screen.findByText("Membership not confirmed")).toBeVisible();
  expect(h.messages.send).not.toHaveBeenCalled();
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { storageArea: localStorage, key }),
    );
  });
  expect(h.input()).toHaveValue(body);
  expect(screen.getByText(/changed elsewhere/)).toBeVisible();
  expect(readView("scope", "draft:channel", "")).toBe(
    "Edited in another window",
  );
  await h.user.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(h.input()).toHaveValue(body);
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: expect.stringContaining("Unsent body"),
  });
  expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
});

it("keeps an open link dialog and the draft under it when the draft changes in another window", () => {
  const h = mount();
  h.fill("docs");
  const editor = h.input();
  act(() => editor.setSelectionRange(0, 4));
  fireEvent.click(screen.getByRole("button", { name: "Toggle formatting" }));
  fireEvent.click(screen.getByRole("button", { name: /^Link/ }));
  const url = screen.getByRole("textbox", { name: "URL" });
  fireEvent.change(url, { target: { value: "http://example.com/docs" } });
  act(() => url.focus());
  expect(url).toHaveFocus();
  const key = 'buzz-view.v1:["scope","draft:channel"]';
  act(() => {
    localStorage.setItem(key, JSON.stringify("Saved in another window"));
    window.dispatchEvent(
      new StorageEvent("storage", { storageArea: localStorage, key }),
    );
  });
  expect(screen.getByRole("dialog", { name: "Add link" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "URL" })).toHaveValue(
    "http://example.com/docs",
  );
  expect(editor).toHaveValue("docs");
  // The link edit finishes on the draft it was opened for; the choice between
  // the two drafts is then the user's.
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(h.input().innerHTML).toContain("http://example.com/docs");
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
  expect(readView("scope", "draft:channel", "")).toBe(
    "Saved in another window",
  );
  fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(JSON.stringify(readView("scope", "draft:channel", null))).toContain(
    "http://example.com/docs",
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([
  ["follows", "the editor is not focused", "blurred"],
  ["follows", "its window is not focused", "background"],
  [
    "keeps its text behind the conflict for",
    "the editor is focused",
    "focused",
  ],
  [
    "keeps its text behind the conflict for",
    "one of its controls is focused",
    "control",
  ],
] as const)(
  "%s a draft saved in another window when %s",
  (_outcome, _when, focus) => {
    const h = mount();
    h.fill("first half");
    if (focus === "blurred") act(() => h.input().blur());
    else if (focus === "control") {
      // Leaving the editor for one of its controls saves the draft.
      const send = screen.getByRole("button", { name: "Send message" });
      act(() => send.focus());
      expect(send).toHaveFocus();
    } else {
      saveInFocus(h.input());
      expect(h.input()).toHaveFocus();
    }
    // Another window keeps its editor as the active element while the user
    // works elsewhere; only the window's own focus tells the two apart.
    const windowFocus = vi
      .spyOn(document, "hasFocus")
      .mockReturnValue(focus !== "background");
    try {
      const key = 'buzz-view.v1:["scope","draft:channel"]';
      act(() => {
        localStorage.setItem(key, JSON.stringify("Finished elsewhere"));
        window.dispatchEvent(
          new StorageEvent("storage", { storageArea: localStorage, key }),
        );
      });
      if (focus === "blurred" || focus === "background") {
        expect(h.input()).toHaveValue("Finished elsewhere");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        return;
      }
      expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
      expect(h.input()).toHaveValue("first half");
      // Typing on does not overwrite the other window's draft.
      h.fill("first half, still here");
      expect(readView("scope", "draft:channel", "")).toBe("Finished elsewhere");
      fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
      expect(readView("scope", "draft:channel", "")).toMatchObject({
        text: "first half, still here",
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      windowFocus.mockRestore();
    }
  },
);

it("follows a draft changed elsewhere in a focused editor that was never typed in", () => {
  writeView("scope", "draft:channel", "Saved draft");
  const h = mount();
  act(() => h.input().focus());
  expect(h.input()).toHaveFocus();
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  expect(h.input()).toHaveValue("Saved elsewhere");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("follows a draft changed elsewhere in a focused editor the user emptied", () => {
  const h = mount();
  h.fill("Typed here");
  h.fill("");
  saveInFocus(h.input());
  expect(h.input()).toHaveFocus();
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  expect(h.input()).toHaveValue("Saved elsewhere");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("keeps a staged forward in a focused composer with no typed text when the draft changes elsewhere", () => {
  writeView("scope", "draft:channel", {
    text: "",
    recipients: [],
    forward: {
      version: 1,
      origin: "https://another.example",
      channelId: "private",
      id: "c".repeat(64),
    },
  });
  const h = mount();
  const forward = () =>
    screen.queryByRole("button", { name: "Remove forwarded message" });
  expect(forward()).toBeInTheDocument();
  // Typed in and emptied again: only the forward is left.
  h.fill("note");
  h.fill("");
  saveInFocus(h.input());
  expect(h.input()).toHaveFocus();
  expect(readView("scope", "draft:channel", null)).toMatchObject({
    text: "",
    forward: { id: "c".repeat(64) },
  });
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  expect(forward()).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
  expect(screen.getByText(/changed elsewhere/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(readView("scope", "draft:channel", null)).toMatchObject({
    text: "",
    forward: { id: "c".repeat(64) },
  });
  expect(forward()).toBeInTheDocument();
});

it("follows a draft changed elsewhere in the focused follow-up a send left with remembered agents", async () => {
  const h = mount();
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  h.fill("First message");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledOnce();
  // The follow-up holds the remembered agent, which the user did not type.
  expect(h.input()).toHaveValue("@Honey ");
  expect(h.input()).toHaveFocus();
  act(() => writeView("scope", "draft:channel", "Saved elsewhere"));
  expect(h.input()).toHaveValue("Saved elsewhere");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each(["edit", "send", "clear", "clearDraft"] as const)(
  "follows a %s from another composer on the same draft without a conflict",
  async (change) => {
    const a = mount();
    const b = mount({ session: a.session });
    const save = (h: typeof a) => act(() => h.input().blur());
    a.fill("first half");
    save(a);
    expect(b.input()).toHaveValue("first half");
    if (change === "edit") {
      b.fill("first half, second half");
      save(b);
    } else if (change === "clear") {
      b.fill("");
      save(b);
    } else if (change === "clearDraft") {
      // Cleared from a list beside the composers, as Drafts & sent does.
      act(() => b.input().focus());
      act(() => clearDraft({ scope: "scope" }, "draft:channel"));
      expect(b.input()).toHaveValue("");
    } else {
      b.fill("Finished in the other composer");
      await b.user.click(
        within(b.container).getByRole("button", { name: "Send message" }),
      );
      expect(a.messages.send).toHaveBeenCalledOnce();
      expect(b.input()).toHaveValue("");
    }
    expect(a.input()).toHaveValue(
      change === "edit" ? "first half, second half" : "",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      within(a.container).queryByRole("button", { name: "Load saved draft" }),
    ).not.toBeInTheDocument();
    // Neither composer is left stale: the next edit saves and is followed.
    a.fill("Typed next");
    save(a);
    expect(readView("scope", "draft:channel", null)).toMatchObject({
      text: "Typed next",
    });
    expect(b.input()).toHaveValue("Typed next");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it("compares before local edits and Send even if the storage event has not arrived", async () => {
  const h = mount();
  h.fill("Local body");
  localStorage.setItem(
    'buzz-view.v1:["scope","draft:channel"]',
    JSON.stringify("Saved elsewhere"),
  );
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
  h.fill("Continue local edits");
  expect(readView("scope", "draft:channel", "")).toBe("Saved elsewhere");
  await h.user.click(screen.getByRole("button", { name: "Load saved draft" }));
  expect(h.input()).toHaveValue("Saved elsewhere");
});

it("holds a conflict raised by the send-start guard through an unrelated write", async () => {
  const h = mount();
  h.fill("Local body");
  localStorage.setItem(
    'buzz-view.v1:["scope","draft:channel"]',
    JSON.stringify("Saved elsewhere"),
  );
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
  // The typed text was saved before the guard ran and focus has left the
  // composer, so only the shown conflict keeps it. The conflict disabled the
  // Send button the click focused: a browser moves focus to the page then,
  // but jsdom keeps it on the button and cannot blur a disabled control.
  act(() => {
    h.input().focus();
    h.input().blur();
  });
  expect(document.body).toHaveFocus();
  act(() => writeView("scope", "draft:other", "Unrelated"));
  expect(screen.getByRole("alert")).toHaveTextContent(/changed elsewhere/);
  expect(h.input()).toHaveValue("Local body");
  expect(readView("scope", "draft:channel", "")).toBe("Saved elsewhere");
  await h.user.click(screen.getByRole("button", { name: "Keep my draft" }));
  expect(h.input()).toHaveValue("Local body");
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: "Local body",
  });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("saves a content-free conflict trace and preserves Keep my draft", async () => {
  const h = mount();
  h.fill("Private local body");
  act(() => h.input().blur());
  const invoke = vi.fn().mockRejectedValue(new Error("unavailable"));
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  try {
    localStorage.setItem(
      'buzz-view.v1:["scope","draft:channel"]',
      JSON.stringify("Private saved body"),
    );
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    const [command, payload] = invoke.mock.calls.at(-1) ?? [];
    expect(command).toBe("draft_diagnostics_save");
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/Private|scope|channel|text|recipients/);
    expect(payload).toMatchObject({
      records: expect.arrayContaining([
        expect.objectContaining({
          operation: "send-start-conflict",
          expected: "object",
          current: "string",
          sameExpected: false,
          sameNext: false,
        }),
      ]),
    });
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await h.user.click(screen.getByRole("button", { name: "Keep my draft" }));
    expect(h.input()).toHaveValue("Private local body");
    expect(readView("scope", "draft:channel", "")).toMatchObject({
      text: "Private local body",
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the original draft after synchronous outbox rejection without a persistence callback", async () => {
  const retired = vi.fn();
  const h = mount({ onDraftSaved: retired });
  h.fill("Rejected body");
  h.messages.send.mockImplementationOnce(() => {
    throw Error("outbox full");
  });
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.onSend).not.toHaveBeenCalled();
  expect(retired).not.toHaveBeenCalled();
  expect(h.input()).toHaveValue("Rejected body");
  expect(readView("scope", "draft:channel", "")).toMatchObject({
    text: "Rejected body",
  });
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
});

it("does not restore accepted cleanup over a replacement made while the composer was closed", async () => {
  const h = mount();
  h.fill("Already accepted");
  act(() => h.input().blur());
  const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("full");
  });
  try {
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(
      screen.getByRole("button", { name: "Retry draft cleanup" }),
    ).toBeVisible();
  } finally {
    fail.mockRestore();
  }
  const session = h.session;
  h.unmount();
  writeView("scope", "draft:channel", "A replacement draft");
  const reopened = mount({ session });
  expect(reopened.input()).toHaveValue("A replacement draft");
  expect(
    screen.queryByRole("button", { name: "Retry draft cleanup" }),
  ).not.toBeInTheDocument();
});

it("leaves active message-edit content alone and reconciles the draft on return", () => {
  const h = mount({}, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  h.fill("An edit, not a draft");
  act(() => writeView("scope", "draft:channel", "Draft saved elsewhere"));
  expect(h.input()).toHaveValue("An edit, not a draft");
  expect(readView("scope", "draft:channel", "")).toBe("Draft saved elsewhere");
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  expect(h.input()).toHaveValue("Draft saved elsewhere");
  expect(h.messages.send).not.toHaveBeenCalled();
});

// The draft was hidden during the edit. Leaving it returns focus to the editor,
// which does not make saved text the user's to keep; unsaved text still is.
it.each([
  ["loads", "saved"],
  ["offers", "unsaved"],
] as const)(
  "%s a draft changed elsewhere when leaving a message edit begun over a typed, %s draft",
  (_outcome, draft) => {
    const { session } = mount({}, undefined, first.pubkey);
    cleanup();
    const row = editableMessage();
    let scope: ReturnType<typeof useMessageEditScope>;
    function Probe() {
      scope = useMessageEditScope();
      return null;
    }
    render(
      <MessageEditScope>
        <Probe />
        <MessageComposer
          session={session}
          scope="scope"
          channelId="channel"
          channelName="General"
          editMessages={[row]}
        />
      </MessageEditScope>,
      { wrapper: ToastProvider },
    );
    const input = screen.getByRole<ComposerInputElement>("textbox");
    const type = (text: string) => {
      act(() => {
        input.focus();
        input.value = text;
      });
      fireEvent.input(input);
    };
    type("Typed and saved");
    act(() => input.blur());
    expect(readView("scope", "draft:channel", null)).toMatchObject({
      text: "Typed and saved",
    });
    if (draft === "unsaved") {
      const fail = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw Error("full");
        });
      try {
        type("Typed and not saved");
        act(() => input.blur());
      } finally {
        fail.mockRestore();
      }
    }
    act(() => scope?.current?.(row));
    expect(input).toHaveAccessibleName("Edit message");
    act(() => writeView("scope", "draft:channel", "Draft saved elsewhere"));
    expect(input).toHaveValue("Original message");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(input).toHaveFocus();
    if (draft === "unsaved") {
      expect(input).toHaveValue("Typed and not saved");
      fireEvent.click(screen.getByRole("button", { name: "Load saved draft" }));
    }
    expect(input).toHaveValue("Draft saved elsewhere");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it.each([
  ["without", undefined],
  ["with", vi.fn()],
])("saves a submission draft %s an unsaved listener", (_, unsaved) => {
  const h = mount({
    submission: {
      draftKey: "new-draft",
      locked: false,
      disabled: false,
      unsaved,
      submit: vi.fn(),
    },
  });
  h.fill("Not sent yet");
  expect(readView("scope", "new-draft", null)).toMatchObject({
    text: "Not sent yet",
  });
  if (unsaved) expect(unsaved).toHaveBeenLastCalledWith(false);
});

it("does not apply ordinary draft reconciliation to submission-owned recovery", () => {
  const submit = vi.fn();
  const h = mount({
    submission: {
      draftKey: "solo-retry",
      recoveredDraft: { text: "Durable operation", recipients: [] },
      locked: true,
      disabled: false,
      submit,
    },
  });
  act(() => writeView("scope", "solo-retry", "Disposable view state"));
  expect(h.input()).toHaveValue("Durable operation");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    {
      text: "Durable operation",
      recipients: [],
    },
    expect.objectContaining({ prepareForSend: expect.any(Function) }),
    // Outside Solo-with-agents no recipients are held apart from the text.
    undefined,
    undefined,
    undefined,
    undefined,
  );
  expect(
    screen.queryByRole("button", { name: "Load saved draft" }),
  ).not.toBeInTheDocument();
});

it("rechecks the saved revision after held Solo chat admission before submitting", async () => {
  const h = mount();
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
      new Promise<typeof channel>((resolve) => {
        release = () => resolve(channel);
      }),
  );
  h.retarget({
    soloConversation: true,
    session: {
      ...h.session,
      channels: { list: () => list, subscribeList: () => () => {} },
      agentLibrary: {
        snapshot: () => library,
        subscribe: () => () => {},
      },
      channelWrites: { refreshMembership, addAgents: vi.fn() },
    } as unknown as RelaySession,
  });
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  h.submit();
  await waitFor(() => expect(refreshMembership).toHaveBeenCalledOnce());
  try {
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    // Event delivery can lag a synchronous read in another page.
    localStorage.setItem(
      'buzz-view.v1:["scope","draft:channel"]',
      JSON.stringify("New work during admission"),
    );
  } finally {
    await act(async () => release());
  }
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("changed elsewhere");
  expect(readView("scope", "draft:channel", "")).toBe(
    "New work during admission",
  );
});

it("locks the composer until the sent draft's cleanup succeeds, keeping the remembered agents in memory", async () => {
  const retired = vi.fn();
  const h = mount({ onDraftSaved: retired });
  vi.spyOn(h.session.profiles, "snapshot").mockReturnValue(
    new Map([[first.pubkey, { name: "Honey", isAgent: true }]]),
  );
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  h.present(false);
  h.present(true);
  const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("full");
  });
  try {
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(h.input()).toHaveValue("@Honey ");
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form"));
    expect(h.messages.send).toHaveBeenCalledOnce();
    expect(retired).not.toHaveBeenCalled();
  } finally {
    fail.mockRestore();
  }
  await h.user.click(
    screen.getByRole("button", { name: "Retry draft cleanup" }),
  );
  expect(readView("scope", "draft:channel", "")).toEqual(emptied);
  expect(h.input()).toHaveValue("@Honey ");
  expect(retired).toHaveBeenCalledOnce();
  expect(h.messages.send).toHaveBeenCalledOnce();
});

it("batch insertion deduplicates exact keys and sends individual recipients", async () => {
  const h = mount();
  act(() =>
    expect(h.commands().insertMentions([first, second, first])).toBe(true),
  );
  expect(h.input()).toHaveValue("@Honey @Honey ");
  h.submit();
  await waitFor(() => expect(h.messages.send).toHaveBeenCalled());
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([
    first.pubkey,
    second.pubkey,
  ]);
});
it("batch insertion rejects an unavailable member atomically and does not send on rejected completion", async () => {
  const h = mount({ inviteAgents: true });
  const unavailable = { pubkey: "c".repeat(64), name: "Missing" };
  h.fill("!Court");
  act(() => {
    h.completionRequests.at(-1)?.({
      items: [
        {
          id: "team",
          label: "Court",
          edit: { mentions: [first, unavailable] },
        },
      ],
    });
  });
  await h.user.keyboard("{Enter}");
  expect(h.input()).toHaveValue("!Court");
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("no longer available");
});
it.each(["disabled", "retarget", "unmount"])(
  "revokes batch commands after %s",
  (transition) => {
    const h = mount();
    const insert = h.commands().insertMentions;
    if (transition === "disabled") h.retarget({ disabled: true });
    else if (transition === "retarget") h.retarget({ channelId: "other" });
    else h.unmount();
    act(() => expect(insert([first, second])).toBe(false));
    expect(h.messages.send).not.toHaveBeenCalled();
  },
);

it("keeps snapshot paste from taking the attachment slot reserved for a recording", async () => {
  const empty: readonly never[] = [];
  const tools: readonly Contribution<ComposerTool>[] = [
    {
      id: "capture",
      key: "test/capture",
      pluginId: "test",
      revision: "1",
      title: "Capture",
      component: ({ capture }) => (
        <button
          type="button"
          onClick={() =>
            capture?.(({ accept }) => (
              <button
                type="button"
                onClick={() =>
                  accept({
                    file: new File([new Uint8Array(100)], "voice-note.wav", {
                      type: "audio/wav",
                    }),
                    duration: 1,
                    waveform: [0.5],
                  })
                }
              >
                Finish recording
              </button>
            ))
          }
        >
          Start recording
        </button>
      ),
    },
  ];
  const h = await mountUploadComposer({
    media: (url) => `buzz-media://localhost/${encodeURIComponent(url)}`,
    extensions: {
      tools: { snapshot: () => tools, subscribe: () => () => {} },
      inline: { snapshot: () => empty, subscribe: () => () => {} },
      completions: { snapshot: () => empty, subscribe: () => () => {} },
    },
  });
  const picker =
    h.container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("Missing file picker");
  fireEvent.change(picker, {
    target: {
      files: Array.from(
        { length: 9 },
        (_, i) => new File(["draft"], `draft-${i}.txt`, { type: "text/plain" }),
      ),
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
  const finish = screen.getByRole("button", { name: "Finish recording" });
  const descriptor = {
    name: "helper.agent.png",
    url: `https://relay.example.test/media/${"a".repeat(64)}.png`,
    type: "image/png",
    size: 2048,
    sha256: "a".repeat(64),
  };
  fireEvent.paste(finish, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === "text/html"
          ? `<a href="${descriptor.url}">Helper</a>`
          : descriptor.url,
    },
  });
  expect(
    screen.queryByRole("button", { name: "Remove helper.agent.png" }),
  ).toBeNull();
  fireEvent.click(finish);
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Remove voice-note.wav" }),
    ).toBeVisible(),
  );
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(h.uploadCalls[0]?.file.name).toBe("draft-0.txt");
  expect(h.publish).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retains a companion draft until owner admission settles (reject=%s)",
  async (reject) => {
    const h = mount();
    const gate = deferred<string>();
    Reflect.deleteProperty(h.session, "unread");
    const send = vi.fn(() => gate.promise);
    Object.assign(h.session.messages, { send });
    h.fill("Keep until acknowledged");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.input()).toHaveValue("Keep until acknowledged");
    expect(h.onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await act(async () => {
      if (reject) gate.reject(new Error("Owner rejected this send"));
      else gate.resolve("admitted");
    });
    if (reject) {
      expect(h.input()).toHaveValue("Keep until acknowledged");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Owner rejected this send",
      );
      expect(h.onSend).not.toHaveBeenCalled();
    } else {
      expect(h.input()).toHaveValue("");
      expect(h.onSend).toHaveBeenCalledWith("admitted");
    }
  },
);

it("leads the attachments row with a draft's link cards, and a blank card alone takes no place", async () => {
  const web = {
    id: "web",
    key: "test/web",
    pluginId: "test",
    revision: "1",
    title: "Web",
    order: 100,
    drafts: true,
    matches: (url: string) => url.startsWith("https://"),
    component: ({ url }) =>
      url.includes("blank") ? <span hidden /> : <a href={url}>Card {url}</a>,
  } as Contribution<LinkPreviewRenderer>;
  const previews = [web];
  const none: readonly never[] = [];
  const h = await mountUploadComposer({
    extensions: {
      tools: { snapshot: () => none, subscribe: () => () => {} },
      inline: { snapshot: () => none, subscribe: () => () => {} },
      linkPreviews: { snapshot: () => previews, subscribe: () => () => {} },
    },
  });
  h.fill("see https://blank.example/1");
  const section = () =>
    within(h.container).getByRole("region", { hidden: true });
  await waitFor(() =>
    expect(
      h.container.querySelector("[data-link-preview-card]"),
    ).not.toBeNull(),
  );
  expect(section()).not.toBeVisible();
  expect(h.form()).not.toHaveAttribute("data-attachments");

  h.fill("see https://pages.example/1");
  await screen.findByRole("link", { name: "Card https://pages.example/1" });
  expect(section()).toBeVisible();
  expect(h.form()).toHaveAttribute("data-attachments");

  attachByPaste(h.input(), attachmentFile("pending.txt"));
  const rows = await within(
    within(h.container).getByRole("region", { name: "Attachments" }),
  ).findAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "Card https://pages.example/1",
    expect.stringContaining("pending.txt"),
  ]);
});

it("drops the attachments mark while a row-requested edit holds pending items, and a cancel restores the draft's own link card at once", async () => {
  // Arrow-up refuses to edit over pending items; the row's Edit action does not.
  const h = await mountUploadComposer({ editable: true });
  const viewer = h.owner.session.viewer;
  if (!viewer) throw new Error("Expected upload viewer");
  h.unmount();
  let scope: ReturnType<typeof useMessageEditScope>;
  function Probe() {
    scope = useMessageEditScope();
    return null;
  }
  const web = {
    id: "web",
    key: "test/web",
    pluginId: "test",
    revision: "1",
    title: "Web",
    order: 100,
    drafts: true,
    matches: (url: string) => url.startsWith("https://"),
    component: ({ url }) => <a href={url}>Card {url}</a>,
  } as Contribution<LinkPreviewRenderer>;
  const previews = [web];
  const none: readonly never[] = [];
  const row = editableMessage({
    authorId: viewer,
    content: "see https://edited.example/b",
  });
  const view = render(
    <MessageEditScope>
      <Probe />
      <MessageComposer
        session={h.owner.session}
        scope={h.scope}
        channelId="channel"
        channelName="General"
        editMessages={[row]}
        extensions={{
          tools: { snapshot: () => none, subscribe: () => () => {} },
          inline: { snapshot: () => none, subscribe: () => () => {} },
          linkPreviews: { snapshot: () => previews, subscribe: () => () => {} },
        }}
      />
    </MessageEditScope>,
    { wrapper: ToastProvider },
  );
  const form = within(view.container).getByRole("form");
  const input = within(view.container).getByRole<ComposerInputElement>(
    "textbox",
  );
  fillComposer(input, "see https://draft.example/a");
  await screen.findByRole("link", { name: "Card https://draft.example/a" });
  attachByPaste(input, attachmentFile("pending.txt"));
  await waitFor(() => expect(form).toHaveAttribute("data-attachments"));
  act(() => scope?.current?.(row));
  expect(form).toHaveAttribute("data-editing");
  expect(form).not.toHaveAttribute("data-attachments");
  // Long enough for the edit's own text to settle, were it read.
  await act(() => new Promise((done) => setTimeout(done, SETTLE_MS + 100)));
  fireEvent.click(
    within(view.container).getByRole("button", { name: "Cancel edit" }),
  );
  expect(form).not.toHaveAttribute("data-editing");
  expect(form).toHaveAttribute("data-attachments");
  expect(
    screen.getByRole("link", { name: "Card https://draft.example/a" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("link", { name: "Card https://edited.example/b" }),
  ).toBeNull();
  await waitFor(() =>
    expect(within(view.container).getByText("pending.txt")).toBeVisible(),
  );
});

it("keeps chat links inline with their caption, persists them, and sends them in place", async () => {
  const link = "[Session: PR 45 fixes](buzz://channel/session-id)";
  const text = `before ${link} after`;
  writeView("scope", "draft:channel", text);
  const h = mount();
  expect(h.input()).toHaveValue(text);
  expect(screen.queryByRole("region", { name: "Chat attachments" })).toBeNull();
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledWith("channel", text, [], []);
});

it("keeps pasted chat links editable and restores their position on remount", async () => {
  const link = "[Session: PR 45 fixes](buzz://channel/session-id)";
  const h = mount();
  act(() => h.input().insertText(`${link} Caption`));
  expect(h.input()).toHaveValue(`${link} Caption`);
  h.unmount();
  const restored = mount();
  expect(restored.input()).toHaveValue(`${link} Caption`);
  expect(screen.queryByRole("region", { name: "Chat attachments" })).toBeNull();
  act(() => {
    restored.input().focus();
    restored.input().setSelectionRange(0, link.length);
  });
  await restored.user.keyboard("{Backspace}");
  expect(restored.input()).toHaveValue(" Caption");
  await restored.user.click(
    screen.getByRole("button", { name: "Send message" }),
  );
  expect(restored.messages.send).toHaveBeenCalledWith(
    "channel",
    " Caption",
    [],
    [],
  );
});

it("restores and sends an older chat-link draft with its selected mention intact", async () => {
  const link = "[Session: Fix](buzz://channel/session-id)";
  writeView("scope", "draft:channel", {
    text: `@Honey ${link}`,
    recipients: [{ ...first, start: 0, end: 6 }],
  });
  const h = mount();
  expect(h.input()).toHaveValue(`@Honey ${link}`);
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledWith(
    "channel",
    `@Honey ${link}`,
    [first.pubkey],
    [],
  );
});

it.each(["saved", "recovered", "typed before the default"])(
  "adds the required submission recipient to prose %s without losing rich content",
  async (source) => {
    const draft = {
      text: "Keep this brief",
      recipients: [],
      document: {
        version: 1 as const,
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "Keep this brief",
                  marks: [{ type: "bold" }],
                },
              ],
            },
          ],
        },
      },
    };
    if (source === "saved") writeView("scope", "task-brief", draft);
    const submit = vi.fn();
    const h = mount({
      requireMention: true,
      defaultMention: source === "typed before the default" ? undefined : first,
      submission: {
        draftKey: "task-brief",
        recoveredDraft: source === "recovered" ? draft : undefined,
        locked: false,
        disabled: false,
        submit,
      },
    });
    if (source === "typed before the default") {
      h.fill("Keep this brief");
      act(() => {
        h.input().setSelectionRange(0, draft.text.length);
        h.input().toggleFormat("bold");
      });
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toHaveAttribute("aria-disabled", "true");
      h.retarget({ defaultMention: first });
    }
    expect(h.input()).toHaveValue("@Honey Keep this brief");
    expect(h.input().querySelector("strong")).toHaveTextContent(
      "Keep this brief",
    );
    expect(h.commands().recipients).toEqual([first]);
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      text: "@Honey Keep this brief",
      recipients: [{ ...first, start: 0, end: 6 }],
      document: { version: 1 },
    });
    expect(h.input().querySelector("strong")).toHaveTextContent(
      "Keep this brief",
    );
  },
);

it.each(["channel", "optional submission", "explicit recipient"])(
  "keeps a saved draft unchanged for %s when a default arrives",
  (mode) => {
    const draft = typedDraft({
      text:
        mode === "explicit recipient"
          ? "@Honey Keep this brief"
          : "Keep this brief",
      recipients:
        mode === "explicit recipient" ? [{ ...second, start: 0, end: 6 }] : [],
    });
    const submission =
      mode === "channel"
        ? undefined
        : {
            draftKey: "task-brief",
            locked: false,
            disabled: false,
            submit: vi.fn(),
          };
    writeView("scope", submission?.draftKey ?? "draft:channel", draft);
    const h = mount({
      ...(submission ? { submission } : {}),
      requireMention: mode !== "optional submission",
    });
    h.retarget({ defaultMention: first });
    expect(h.input()).toHaveValue(draft.text);
    expect(h.commands().recipients).toEqual(
      mode === "explicit recipient" ? [second] : [],
    );
  },
);

it("does not take focus when a default recipient arrives after mount", () => {
  const h = mount();
  const outside = document.createElement("input");
  document.body.append(outside);
  outside.focus();
  try {
    h.retarget({ defaultMention: second });
    expect(h.input()).toHaveValue(`@${second.name} `);
    expect(outside).toHaveFocus();
  } finally {
    outside.remove();
  }
});

it("edits the last message from an untouched automatic tag and restores that tag on cancel", () => {
  const h = mount({ defaultMention: second }, undefined, first.pubkey);
  h.setRows([editableMessage()]);
  expect(h.input()).toHaveValue(`@${second.name} `);
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).toHaveAccessibleName("Edit message");
  fireEvent.keyDown(h.input(), { key: "Escape" });
  expect(h.input()).toHaveValue(`@${second.name} `);
  h.fill("my own draft");
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  expect(h.input()).not.toHaveAccessibleName("Edit message");
});

it("seeds the pill with the agent last tagged in a Solo chat, never the text", () => {
  const viewer = "e".repeat(64);
  const mountSolo = () => {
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
      } as unknown as RelaySession,
    });
    return h;
  };
  const sendingTo = (names: string) =>
    screen.getByRole("status", { name: `Sending to ${names}. Change agents` });
  const h = mountSolo();
  expect(h.input()).toHaveValue("");
  expect(sendingTo("")).toBeInTheDocument();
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
    // Neither an agent's message nor a thread reply chooses the agent.
    editableMessage({
      id: "3".repeat(64),
      authorId: second.pubkey,
      mentions: [first.pubkey],
    }),
    editableMessage({
      id: "4".repeat(64),
      authorId: viewer,
      mentions: [first.pubkey],
      threadRootId: "1".repeat(64),
    }),
  ]);
  // The history decides before any stand-in: the pill waits while it loads.
  expect(sendingTo("")).toBeInTheDocument();
  h.setHistory("ready");
  expect(sendingTo("Bea")).toBeInTheDocument();
  // The agent is held by the pill, not tagged in the text.
  expect(h.input()).toHaveValue("");
  expect(h.commands().recipients).toEqual([]);
  expect(h.commands().audience?.recipients).toEqual([
    { pubkey: second.pubkey, name: "Bea" },
  ]);
  // The pill is never emptied: picking another agent replaces the last-tagged
  // one, and that choice stays while the chat is shown, however the draft changes.
  act(() =>
    h.commands().audience?.only([{ pubkey: first.pubkey, name: "Ada" }]),
  );
  h.fill("for Ada");
  h.fill("");
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.present(false);
  h.present(true);
  expect(sendingTo("Ada")).toBeInTheDocument();
  h.retarget({ shown: false });
  h.retarget({ shown: true });
  expect(sendingTo("Ada")).toBeInTheDocument();
  expect(h.input()).toHaveValue("");
  // Text is left as written.
  h.fill("for people");
  h.present(false);
  h.present(true);
  expect(h.input()).toHaveValue("for people");
  expect(sendingTo("Ada")).toBeInTheDocument();
  // The pick outlives a remount, over the history and whatever the
  // remember-agents preference says.
  h.unmount();
  setRememberAgentsPreference(false);
  const fresh = mountSolo();
  fresh.setRows([
    editableMessage({
      id: "2".repeat(64),
      authorId: viewer,
      mentions: [second.pubkey],
    }),
  ]);
  fresh.setHistory("ready");
  expect(sendingTo("Ada")).toBeInTheDocument();
  setRememberAgentsPreference(true);
});
