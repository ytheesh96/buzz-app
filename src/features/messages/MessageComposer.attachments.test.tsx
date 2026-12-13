// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UploadError, UPLOAD_FAILURES } from "../relay/attachments";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { AgentsContext } from "../agents/react";
import type { Agents } from "../agents/service";
import { MessageComposer } from "./MessageComposer";
import { readView } from "../../shared/view-state";
import type { ComposerInputElement } from "./composer-dom";
import {
  first,
  mount,
  uploadDescriptor,
  deferred,
  attachmentFile,
  attachByPaste,
  mountUploadComposer,
  firstMentionTool,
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

function attachByDrop(target: HTMLElement, file = attachmentFile()) {
  dropFiles(target, [file]);
}
/** `folders` are the dropped files whose entries are directories. */
function dropFiles(
  target: HTMLElement,
  files: readonly File[],
  folders: readonly File[] = [],
) {
  const transfer = {
    types: ["Files"],
    files,
    items: files.map((file) => ({
      kind: "file",
      webkitGetAsEntry: () => ({ isDirectory: folders.includes(file) }),
    })),
    dropEffect: "uninitialized",
  };
  const over = new Event("dragover", { bubbles: true, cancelable: true });
  Object.defineProperty(over, "dataTransfer", { value: transfer });
  fireEvent(target, over);
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: transfer });
  fireEvent(target, drop);
}

function pickAttachments(container: HTMLElement, files: readonly File[]) {
  const picker =
    container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("Missing attachment picker");
  fireEvent.change(picker, { target: { files } });
}

it("focuses the composer only after the whole picker batch succeeds", async () => {
  const h = await mountUploadComposer();
  const trigger = screen.getByRole("button", { name: "Attach files" });
  trigger.focus();
  pickAttachments(h.container, [
    attachmentFile("one.txt"),
    attachmentFile("two.txt"),
  ]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(trigger).toHaveFocus();
  await act(() =>
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("one.txt")),
  );
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  expect(trigger).toHaveFocus();
  await act(() =>
    h.uploadCalls[1]?.result.resolve(uploadDescriptor("two.txt")),
  );
  expect(h.input()).toHaveFocus();
});

it.each(["before", "after"])(
  "keeps the picker handoff when focus returns to Attach %s change",
  async (order) => {
    const h = await mountUploadComposer();
    const trigger = screen.getByRole("button", { name: "Attach files" });
    trigger.focus();
    if (order === "before") fireEvent.focusIn(trigger);
    pickAttachments(h.container, [attachmentFile()]);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    if (order === "after") fireEvent.focusIn(trigger);
    await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
    expect(h.input()).toHaveFocus();
  },
);

it("leaves focus alone on picker cancellation or rejected files", async () => {
  const h = await mountUploadComposer();
  const trigger = screen.getByRole("button", { name: "Attach files" });
  trigger.focus();
  pickAttachments(h.container, []);
  pickAttachments(h.container, [attachmentFile("empty.txt", "")]);
  expect(
    await screen.findByText("Could not attach file", { exact: true }),
  ).toBeVisible();
  expect(screen.getByText("empty.txt is empty.")).toBeVisible();
  expect(h.uploadCalls).toHaveLength(0);
  expect(trigger).toHaveFocus();
});

it("attaches the picked files that fit and names an empty one", async () => {
  const h = await mountUploadComposer();
  const names = ["one.txt", "two.txt", "three.txt", "four.txt"];
  pickAttachments(h.container, [
    ...names.slice(0, 2).map((name) => attachmentFile(name)),
    attachmentFile("cloud-placeholder.png", ""),
    ...names.slice(2).map((name) => attachmentFile(name)),
  ]);
  // The title counts what was left out, so it reads true beside the rest.
  const notice = await screen.findByRole("dialog", {
    name: "Could not attach 1 of 5 files",
  });
  expect(notice).toHaveAccessibleDescription("cloud-placeholder.png is empty.");
  // The chips fade in.
  for (const name of names)
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: `Remove ${name}` }),
      ).toBeVisible(),
    );
  expect(
    screen.queryByRole("button", { name: "Remove cloud-placeholder.png" }),
  ).toBeNull();
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
});

it("counts every picked file when none of several can be attached", async () => {
  const h = await mountUploadComposer();
  pickAttachments(h.container, [
    attachmentFile("a.png", ""),
    attachmentFile("b.png", ""),
  ]);
  const notice = await screen.findByRole("dialog", {
    name: "Could not attach 2 files",
  });
  expect(notice).toHaveAccessibleDescription("a.png, b.png are empty.");
  expect(h.uploadCalls).toHaveLength(0);
});

it.each([
  {
    folders: ["top-recipes"],
    empty: [],
    title: "Could not attach folder",
    description: "top-recipes is a folder. Folders can’t be attached.",
  },
  {
    folders: ["photos", "drafts"],
    empty: [],
    title: "Could not attach 2 folders",
    description: "photos, drafts are folders. Folders can’t be attached.",
  },
  {
    folders: ["top-recipes"],
    empty: ["empty.txt"],
    title: "Could not attach 2 items",
    description:
      "top-recipes is a folder. Folders can’t be attached. empty.txt is empty.",
  },
  // An empty file is still an empty file, however it arrives.
  {
    folders: [],
    empty: ["empty.txt"],
    title: "Could not attach file",
    description: "empty.txt is empty.",
  },
])(
  "reports dropped folders $folders and empty files $empty as $title",
  async ({ folders, empty, title, description }) => {
    const h = await mountUploadComposer();
    const dropped = folders.map((name) => attachmentFile(name, ""));
    dropFiles(
      h.form(),
      [...dropped, ...empty.map((name) => attachmentFile(name, ""))],
      dropped,
    );
    const notice = await screen.findByRole("dialog", { name: title });
    expect(notice).toHaveAccessibleDescription(description);
    expect(h.uploadCalls).toHaveLength(0);
  },
);

it("attaches the files dropped beside a folder and names the folder in one notice", async () => {
  const h = await mountUploadComposer();
  const folder = attachmentFile("top-recipes", "");
  dropFiles(
    h.form(),
    [attachmentFile("one.txt"), folder, attachmentFile("two.txt")],
    [folder],
  );
  const notice = await screen.findByRole("dialog", {
    name: "Could not attach 1 of 3 items",
  });
  expect(notice).toHaveAccessibleDescription(
    "top-recipes is a folder. Folders can’t be attached.",
  );
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  // The chips fade in.
  for (const name of ["one.txt", "two.txt"])
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: `Remove ${name}` }),
      ).toBeVisible(),
    );
  expect(
    screen.queryByRole("button", { name: "Remove top-recipes" }),
  ).toBeNull();
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
});

const executable = (name: string) =>
  new File(["MZ"], name, { type: "application/x-msdownload" });
const chipErrors = () =>
  screen.getAllByRole("alert").map((node) => node.textContent);

it.each(["drop", "picker", "paste"])(
  "admits a file of any type by %s and, when the relay refuses its type, says so in a notice and on its chip",
  async (intake) => {
    // No file type is refused on the way in; only the relay knows what it takes.
    const h = await mountUploadComposer();
    const file = executable("setup.exe");
    if (intake === "drop") dropFiles(h.form(), [file]);
    else if (intake === "picker") pickAttachments(h.container, [file]);
    else attachByPaste(h.input(), file);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      h.uploadCalls[0]?.result.reject(new UploadError("type"));
    });
    expect(
      await screen.findByRole("dialog", { name: "Could not attach file" }),
    ).toHaveAccessibleDescription("setup.exe isn’t a supported file type.");
    expect(chipErrors()).toEqual([
      `setup.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
    ]);
    // The same bytes would be refused again, so the chip offers only Remove.
    expect(
      screen.queryByRole("button", { name: "Retry setup.exe" }),
    ).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Remove setup.exe" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
);

it("names every file of a drop the relay refuses for its type in one notice, apart from the drop's folder notice", async () => {
  const h = await mountUploadComposer();
  const folder = attachmentFile("top-recipes", "");
  dropFiles(
    h.form(),
    [folder, executable("a.exe"), executable("b.exe"), attachmentFile()],
    [folder],
  );
  const folderNotice = await screen.findByRole("dialog", {
    name: "Could not attach 1 of 4 items",
  });
  // Files upload one at a time, so the refusals arrive one at a time.
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.reject(new UploadError("type"));
  });
  expect(
    await screen.findByRole("dialog", { name: "Could not attach file" }),
  ).toHaveAccessibleDescription("a.exe isn’t a supported file type.");
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  await act(async () => {
    h.uploadCalls[1]?.result.reject(new UploadError("type"));
  });
  const notice = await screen.findByRole("dialog", {
    name: "Could not attach 2 files",
  });
  expect(notice).toHaveAccessibleDescription(
    "a.exe, b.exe aren’t supported file types.",
  );
  expect(screen.getAllByRole("dialog")).toHaveLength(2);
  expect(folderNotice).toHaveAccessibleDescription(
    "top-recipes is a folder. Folders can’t be attached.",
  );
  // The file the relay takes still attaches.
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  await act(async () => h.uploadCalls[2]?.result.resolve(uploadDescriptor()));
  expect(chipErrors()).toEqual([
    `a.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
    `b.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
  ]);
  // Dismissing the notice leaves the chips, and does not bring it back.
  // A click event: jsdom has no pointer capture for the stack's swipe handler.
  fireEvent.click(
    within(notice).getByRole("button", { name: "Dismiss notification" }),
  );
  await waitFor(() =>
    expect(screen.getAllByRole("dialog")).toEqual([folderNotice]),
  );
  expect(chipErrors()).toHaveLength(2);
});

it.each([new UploadError("size"), new TypeError("Failed to fetch")])(
  "keeps an upload that fails for another reason on its chip with Retry, without the type notice: $message",
  async (failure) => {
    const h = await mountUploadComposer();
    dropFiles(h.form(), [executable("setup.exe")]);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    await act(async () => {
      h.uploadCalls[0]?.result.reject(failure);
    });
    // The chip's error and the notice come from the same draft update.
    await waitFor(() =>
      expect(chipErrors()).toEqual([`setup.exe: ${failure.message}`]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    // The chips fade in.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Retry setup.exe" }),
      ).toBeVisible(),
    );
  },
);

it("names only the newly refused file once the type notice was dismissed", async () => {
  const h = await mountUploadComposer();
  dropFiles(h.form(), [executable("a.exe"), executable("b.exe")]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.reject(new UploadError("type"));
  });
  // A click event: jsdom has no pointer capture for the stack's swipe handler.
  fireEvent.click(
    within(
      await screen.findByRole("dialog", { name: "Could not attach file" }),
    ).getByRole("button", { name: "Dismiss notification" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  await act(async () => {
    h.uploadCalls[1]?.result.reject(new UploadError("type"));
  });
  expect(
    await screen.findByRole("dialog", { name: "Could not attach file" }),
  ).toHaveAccessibleDescription("b.exe isn’t a supported file type.");
  expect(chipErrors()).toHaveLength(2);
});

it.each([
  ["another tab is selected", true, false],
  ["its conversation is not presented", false, true],
])(
  "holds the type notice of a composer that stays mounted while %s, until it is shown",
  async (_, presented, shown) => {
    const h = await mountUploadComposer();
    dropFiles(h.form(), [executable("setup.exe")]);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    // The upload continues there, and the shared notice stack would show its
    // refusal over whichever conversation is on screen.
    h.present(presented, shown);
    await act(async () => {
      h.uploadCalls[0]?.result.reject(new UploadError("type"));
    });
    await waitFor(() =>
      expect(chipErrors()).toEqual([
        `setup.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
      ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    h.present(true);
    expect(
      await screen.findByRole("dialog", { name: "Could not attach file" }),
    ).toHaveAccessibleDescription("setup.exe isn’t a supported file type.");
    // Covered again before it is dismissed, it returns once more.
    h.present(presented, shown);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    h.present(true);
    expect(
      await screen.findByRole("dialog", { name: "Could not attach file" }),
    ).toBeVisible();
  },
);

it("does not raise the type notice again for a draft that returns with a refused file", async () => {
  const h = await mountUploadComposer();
  dropFiles(h.form(), [executable("setup.exe")]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.reject(new UploadError("type"));
  });
  await screen.findByRole("dialog", { name: "Could not attach file" });
  h.unmount();
  expect(screen.queryByRole("dialog")).toBeNull();
  render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
    />,
    { reactStrictMode: true, wrapper: ToastProvider },
  );
  // The chip still says why the draft cannot send.
  await waitFor(() =>
    expect(chipErrors()).toEqual([
      `setup.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
    ]),
  );
  // A notice would be mounted by the render that shows the chip.
  await act(async () => {});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry setup.exe" })).toBeNull();
});

it.each(["mounted", "returned to after the failure"])(
  "leaves a type refused during a background send to that send's notice (composer %s)",
  async (composer) => {
    const h = await mountUploadComposer();
    attachByPaste(h.input(), executable("setup.exe"));
    await waitFor(() => expect(h.send()).toBeEnabled());
    fireEvent.click(h.send());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    const away = composer !== "mounted";
    if (away) h.unmount();
    await act(async () => {
      h.uploadCalls[0]?.result.reject(new UploadError("type"));
    });
    if (away)
      render(
        <MessageComposer
          session={h.owner.session}
          scope={h.scope}
          channelId="channel"
          channelName="General"
        />,
        { reactStrictMode: true, wrapper: ToastProvider },
      );
    // The restored file's chip says why, without Retry.
    await waitFor(() =>
      expect(chipErrors()).toEqual([
        `setup.exe: ${UPLOAD_FAILURES.type} Remove it to send.`,
      ]),
    );
    expect(
      screen.queryByRole("button", { name: "Retry setup.exe" }),
    ).toBeNull();
    // One notice for the one failure: the send's, which names the conversation.
    const notice = await screen.findByRole("dialog", {
      name: "Upload to #General failed",
    });
    // It is the only notice, so it names the file as the composer's would.
    expect(notice).toHaveAccessibleDescription(
      "setup.exe isn’t a supported file type.",
    );
    await act(async () => {});
    expect(screen.getAllByRole("dialog")).toEqual([notice]);
  },
);

it("does not focus after a picker upload fails or is later retried", async () => {
  const h = await mountUploadComposer();
  const trigger = screen.getByRole("button", { name: "Attach files" });
  trigger.focus();
  pickAttachments(h.container, [attachmentFile()]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(() => h.uploadCalls[0]?.result.reject(new Error("offline")));
  expect(trigger).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Retry notes.txt" }));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  await act(() => h.uploadCalls[1]?.result.resolve(uploadDescriptor()));
  expect(trigger).toHaveFocus();
});

it("starts no queued upload while its workspace is held", async () => {
  const h = await mountUploadComposer();
  pickAttachments(h.container, [
    attachmentFile("one.txt"),
    attachmentFile("two.txt"),
  ]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.hold(true);
  await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
  expect(h.uploadCalls).toHaveLength(1);
  h.hold(false);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
});

it("holds queued uploads from the commit that holds Send", async () => {
  const h = await mountUploadComposer();
  pickAttachments(h.container, [
    attachmentFile("one.txt"),
    attachmentFile("two.txt"),
  ]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  // The queue moves on in the commit that holds Send, before passive effects.
  let next: string | undefined;
  h.hold(true, () => {
    h.files().remove(h.files().snapshot()[0]?.id ?? "");
    next = h.files().snapshot()[0]?.status;
  });
  expect(next).toBe("queued");
  await act(async () => {});
  expect(h.uploadCalls).toHaveLength(1);
  h.hold(false);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  expect(h.uploadCalls[1]?.file.name).toBe("two.txt");
});

it("starts no queued upload when the only held composer closes", async () => {
  const h = await mountUploadComposer();
  pickAttachments(h.container, [attachmentFile("one.txt")]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  let closing: string | undefined;
  // The file's state as the composer closes, before its passive cleanup.
  h.hold(true, () => () => {
    closing = h.files().snapshot()[0]?.status;
  });
  expect(h.uploadCalls[0]?.signal.aborted).toBe(true);
  h.unmount();
  expect(closing).toBe("queued");
  await act(async () => {});
  expect(h.uploadCalls).toHaveLength(1);
});

it.each([
  ["a held composer, then a confirmed one", true],
  ["a confirmed composer, then a held one", false],
])(
  "uploads a shared draft's files only once no composer holds them: %s",
  async (_, heldFirst) => {
    const h = await mountUploadComposer();
    pickAttachments(h.container, [attachmentFile("one.txt")]);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    if (heldFirst) {
      h.hold(true);
      h.twin(false);
    } else h.twin(true);
    await act(async () => {});
    expect(h.uploadCalls[0]?.signal.aborted).toBe(true);
    expect(h.uploadCalls).toHaveLength(1);
    if (heldFirst) h.hold(false);
    else h.twin(undefined);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
    expect(h.uploadCalls[1]?.file.name).toBe("one.txt");
  },
);

it("retries no upload while its workspace is held", async () => {
  const h = await mountUploadComposer();
  pickAttachments(h.container, [attachmentFile()]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(() => h.uploadCalls[0]?.result.reject(new Error("offline")));
  h.hold(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry notes.txt" }));
  h.hold(false);
  expect(h.uploadCalls).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Retry notes.txt" }));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
});

it.each(["inactive", "hidden"])(
  "cancels picker focus when the conversation becomes %s, including a warm return",
  async (state) => {
    const h = await mountUploadComposer();
    const trigger = screen.getByRole("button", { name: "Attach files" });
    trigger.focus();
    pickAttachments(h.container, [attachmentFile()]);
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    h.present(state !== "inactive", state !== "hidden");
    h.present(true);
    screen.getByRole("button", { name: "Attach files" }).focus();
    await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
    expect(screen.getByRole("button", { name: "Attach files" })).toHaveFocus();
  },
);

it("preserves deliberate focus changes even when focus returns to the picker trigger", async () => {
  const h = await mountUploadComposer();
  const trigger = screen.getByRole("button", { name: "Attach files" });
  trigger.focus();
  pickAttachments(h.container, [attachmentFile()]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.input().focus();
  trigger.focus();
  await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
  expect(trigger).toHaveFocus();
});

it("does not focus a replacement composer after a late picker completion", async () => {
  const h = await mountUploadComposer();
  screen.getByRole("button", { name: "Attach files" }).focus();
  pickAttachments(h.container, [attachmentFile()]);
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.unmount();
  const next = await mountUploadComposer();
  const trigger = within(next.container).getByRole("button", {
    name: "Attach files",
  });
  trigger.focus();
  await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
  expect(trigger).toHaveFocus();
});

it.each([attachByPaste, attachByDrop])(
  "keeps existing focus behavior for %s uploads",
  async (attach) => {
    const h = await mountUploadComposer();
    const trigger = screen.getByRole("button", { name: "Attach files" });
    trigger.focus();
    attach(h.form());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    await act(() => h.uploadCalls[0]?.result.resolve(uploadDescriptor()));
    expect(trigger).toHaveFocus();
  },
);

it("pauses while disabled and resumes attachment Send without Retry when re-enabled", async () => {
  const h = await mountUploadComposer();
  fireEvent.change(h.input(), { target: { value: "Keep my files" } });
  attachByPaste(h.input(), attachmentFile("paused.txt"));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const tree = (disabled: boolean) => (
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      disabled={disabled}
    />
  );
  h.rerender(tree(true));
  expect(h.uploadCalls[0]?.signal.aborted).toBe(true);
  expect(screen.queryByRole("button", { name: "Retry paused.txt" })).toBeNull();
  expect(h.send()).toBeDisabled();
  h.rerender(tree(false));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  expect(h.send()).toBeEnabled();
  fireEvent.click(h.send());
  await act(async () =>
    h.uploadCalls[1]?.result.resolve(uploadDescriptor("paused.txt")),
  );
  await waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  expect(h.uploadCalls).toHaveLength(2);
});

it.each([
  [
    "an empty image file",
    ["Files"],
    [
      {
        kind: "file",
        getAsFile: () => new File([], "image.png", { type: "image/png" }),
      },
    ],
    "",
  ],
  ["nothing", [], [], ""],
  // A browser's Copy Image: an <img> beside the picture, and no file.
  [
    "only a browser's image markup",
    ["Files", "text/html"],
    [],
    '<img src="https://example.com/a.png" alt="Image">',
  ],
])(
  "attaches the app's clipboard image when WebKitGTK pastes %s",
  async (_, types, items, html) => {
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    ).buffer;
    const invoke = vi.fn(async (command: string) =>
      command === "clipboard_read_image" ? png : undefined,
    );
    vi.stubGlobal("isTauri", true);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    const reads = () =>
      invoke.mock.calls.filter(
        ([command]) => command === "clipboard_read_image",
      ).length;
    const h = await mountUploadComposer();
    fireEvent.paste(h.input(), {
      clipboardData: {
        types: ["text/plain"],
        items: [],
        getData: (type: string) => (type === "text/plain" ? "words" : ""),
      },
    });
    // Markup with text is a text paste even when WebKitGTK hides plain text.
    fireEvent.paste(h.input(), {
      clipboardData: {
        types: ["Files", "text/html"],
        items: [],
        getData: (type: string) =>
          type === "text/html" ? "<p>Hello <img src=a.png></p>" : "",
      },
    });
    expect(reads()).toBe(0);
    fireEvent.paste(h.input(), {
      clipboardData: {
        types,
        items,
        getData: (type: string) => (type === "text/html" ? html : ""),
      },
    });
    // WebKit's own empty file would be refused, so the chip is the app's image.
    expect(await within(h.form()).findByText("image.png")).toBeInTheDocument();
    expect(reads()).toBe(1);
  },
);

it("starts picker, paste and drop uploads eagerly and publishes only after Send", async () => {
  const h = await mountUploadComposer();
  const picker =
    h.container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error("Missing attachment picker");
  const picked = attachmentFile("picker.txt");
  Object.defineProperty(picker, "files", {
    value: [picked],
    configurable: true,
  });
  fireEvent.change(picker);
  attachByPaste(h.input(), attachmentFile("pasted.txt"));
  attachByDrop(h.form(), attachmentFile("dropped.txt"));
  await waitFor(() =>
    expect(within(h.form()).getAllByText(/\.txt$/)).toHaveLength(3),
  );
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(h.sign).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();

  fireEvent.click(h.send());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(h.uploadCalls[0]?.file.name).toBe("picker.txt");
  expect(screen.queryByText("Adding agent to this channel…")).toBeNull();
  // Send hands the files to the background upload and frees the composer.
  await waitFor(() =>
    expect(within(h.form()).queryAllByText(/\.txt$/)).toHaveLength(0),
  );
  expect(screen.getByText("Uploading to #General")).toHaveAttribute(
    "role",
    "status",
  );
  const bar = screen.getByRole("progressbar", {
    name: "Uploading to #General",
  });
  expect(h.input()).toBeEnabled();
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("picker.txt"));
  });
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  // Without byte reports, a finished file does not step the bar to 33%.
  expect(bar).not.toHaveAttribute("aria-valuenow");
  act(() => h.uploadCalls[1]?.progress?.(4, 5));
  // The third file is not prepared yet; its transfer total is unknown.
  expect(bar).not.toHaveAttribute("aria-valuenow");
  expect(screen.queryByText(/%|\d/)).toBeNull();
  await act(async () => {
    h.uploadCalls[1]?.result.resolve(uploadDescriptor("pasted.txt"));
  });
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  await act(async () => {
    h.uploadCalls[2]?.result.resolve(uploadDescriptor("dropped.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(h.sign).toHaveBeenCalledTimes(1);
  expect(h.publish.mock.calls[0]?.[0].content).toContain(
    "[picker.txt](<https://relay.example.test/media/",
  );
  expect(h.publish.mock.calls[0]?.[0].content).toContain("[pasted.txt](<");
  expect(h.publish.mock.calls[0]?.[0].content).toContain("[dropped.txt](<");
  expect(screen.queryByText(/^Uploading/)).toBeNull();
});

it.each([false, true])(
  "restores failed background upload before inserting any next-draft default (default=%s)",
  async (tagged) => {
    const agent = { pubkey: "b".repeat(64), name: "Honey" };
    const h = await mountUploadComposer(
      tagged
        ? {
            members: [agent.pubkey],
            defaultMention: agent,
            requireMention: true,
          }
        : {},
    );
    if (tagged) await waitFor(() => expect(h.input()).toHaveValue("@Honey "));
    attachByPaste(h.input(), attachmentFile("metadata.txt"));
    await waitFor(() =>
      expect(within(h.form()).getByText("metadata.txt")).toBeVisible(),
    );
    // jsdom cannot place a pointer caret around the inserted chip. Exercise
    // keyboard continuation at the editor's own end without a synthetic click.
    const editor = screen.getByRole<ComposerInputElement>("textbox");
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
    await userEvent.type(h.input(), "caption", { skipClick: true });

    fireEvent.click(h.send());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    await act(async () => {
      h.uploadCalls[0]?.result.reject(new UploadError("metadata"));
    });
    await waitFor(() =>
      expect(
        screen.getAllByRole("alert").map((node) => node.textContent),
      ).toEqual([`metadata.txt: ${UPLOAD_FAILURES.metadata}`]),
    );
    expect(
      screen.getByRole("dialog", { name: "Upload to #General failed" }),
    ).toHaveAccessibleDescription(UPLOAD_FAILURES.metadata);
    expect(h.input()).toHaveValue(tagged ? "@Honey caption" : "caption");
    expect(h.publish).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole("button", { name: "Remove metadata.txt" }),
    );
    expect(h.input()).toHaveFocus();

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(h.form()).queryByText("metadata.txt"),
      ).not.toBeInTheDocument(),
    );
  },
);

// Remounting after the failure covers the usual leave-and-return case: the
// recovery lands with no mounted listener and must wait for the composer.
it.each(["never", "before the failure", "after the failure"])(
  "restores the model and effort picks of a failed background upload (remounted: %s)",
  async (remounted) => {
    // Snapshots are stable, as the service's are.
    const snapshot = {
      status: "ready",
      agents: [
        {
          key: first.pubkey,
          pubkey: first.pubkey,
          name: "Honey",
          type: "test/agent",
        },
      ],
    };
    const models = {
      current: "fast",
      models: [
        {
          id: "fast",
          label: "Fast",
          efforts: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
      ],
    };
    const types = [{ key: "test/agent", models: () => models }];
    const agents = {
      find: (pubkey: string) =>
        snapshot.agents.find((agent) => agent.pubkey === pubkey),
      joinable: () => [],
      sessionState: () => "unavailable" as const,
      subscribe: () => () => {},
      snapshot: () => snapshot,
      types: () => types,
    } as unknown as Agents;
    const extensions = {
      tools: firstMentionTool,
      inline: { snapshot: () => [], subscribe: () => () => {} },
    };
    const h = await mountUploadComposer({
      agents,
      members: [first.pubkey],
      extensions,
    });
    const picker = () =>
      screen.findByRole("button", {
        name: /Model.*effort/,
      });
    attachByPaste(h.input(), attachmentFile("tuned.txt"));
    await userEvent.type(h.input(), "think hard");
    await userEvent.click(screen.getByRole("button", { name: "First Honey" }));
    await userEvent.click(await picker());
    const slider = await screen.findByLabelText("Effort for Honey's next run");
    slider.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(slider).toHaveAttribute("aria-valuetext", "High");
    await userEvent.keyboard("{Escape}");
    fireEvent.click(h.send());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));

    let container = h.container;
    if (remounted !== "never") h.unmount();
    const remount = () => {
      container = render(
        <AgentsContext.Provider value={agents}>
          <MessageComposer
            session={h.owner.session}
            scope={h.scope}
            channelId="channel"
            channelName="General"
            extensions={extensions}
          />
        </AgentsContext.Provider>,
        { wrapper: ToastProvider },
      ).container;
    };
    if (remounted === "before the failure") remount();
    await act(async () => {
      h.uploadCalls[0]?.result.reject(new Error("offline"));
    });
    if (remounted === "after the failure") remount();
    const input = () => within(container).getByRole("textbox");
    await waitFor(() => expect(input()).toHaveValue("think hard@Honey "));
    await waitFor(() =>
      expect(within(container).getByText("tuned.txt")).toBeVisible(),
    );
    // The restored draft brings its pick back with it, not the default run.
    const button = await picker();
    expect(button).toHaveAttribute("data-selected");
    await userEvent.hover(button);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "next run: High",
    );
    await userEvent.unhover(button);
    expect(h.publish).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole("button", { name: "Retry tuned.txt" }),
    );
    fireEvent.click(
      within(container).getByRole("button", { name: "Send message" }),
    );
    await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
    await act(async () => {
      h.uploadCalls[1]?.result.resolve(uploadDescriptor("tuned.txt"));
    });
    await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
    expect(h.publish.mock.calls[0]?.[0].tags).toEqual(
      expect.arrayContaining([
        ["p", first.pubkey],
        ["effort", first.pubkey, "high"],
      ]),
    );
  },
);

it.each(["cleanup", "restore"] as const)(
  "retains a failed attachment send until %s storage recovers",
  async (phase) => {
    const h = await mountUploadComposer();
    attachByPaste(h.input(), attachmentFile("retained.txt"));
    await userEvent.type(h.input(), "recover this caption");
    act(() => h.input().blur());
    const key = `buzz-view.v1:${JSON.stringify([h.scope, "draft:channel"])}`;
    const original = Storage.prototype.setItem;
    let failWrites = phase === "cleanup";
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, name, value) {
        if (name === key && failWrites) throw Error("storage full");
        return original.call(this, name, value);
      });
    try {
      fireEvent.click(h.send());
      await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
      if (phase === "cleanup") {
        expect(h.input()).toHaveAttribute("contenteditable", "false");
        expect(readView(h.scope, "draft:channel", null)).toMatchObject({
          text: "recover this caption",
        });
      }
      if (phase === "restore") {
        expect(readView(h.scope, "draft:channel", null)).toMatchObject({
          text: "",
        });
        failWrites = true;
      }
      await act(async () =>
        h.uploadCalls[0]?.result.reject(new Error("upload unavailable")),
      );
      if (phase === "restore") {
        await screen.findByRole("button", {
          name: "Retry failed send recovery",
        });
        expect(
          screen.getByText(/^Could not restore the failed send to #General\./),
        ).toBeVisible();
        expect(h.input()).toHaveValue("");
        failWrites = false;
        await userEvent.click(
          screen.getByRole("button", { name: "Retry failed send recovery" }),
        );
      } else {
        await waitFor(() =>
          expect(h.input()).toHaveValue("recover this caption"),
        );
      }
      await waitFor(() =>
        expect(h.input()).toHaveValue("recover this caption"),
      );
      await waitFor(() =>
        expect(within(h.form()).getByText("retained.txt")).toBeVisible(),
      );
      expect(
        screen.queryByRole("button", { name: "Retry draft cleanup" }),
      ).toBeNull();
      expect(h.publish).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  },
);

it("offers emoji catalog refresh after an attachment publication fails preparation", async () => {
  let available = false;
  const h = await mountUploadComposer({
    emojiRead: async () => {
      if (!available) throw Error("catalog offline");
      return [];
    },
  });
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("error"),
  );
  attachByPaste(h.input(), attachmentFile("emoji.txt"));
  await userEvent.type(h.input(), "caption :party:");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () =>
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("emoji.txt")),
  );
  await waitFor(() => expect(h.input()).toHaveValue("caption :party:"));
  expect(within(h.form()).getByRole("alert")).toHaveTextContent(
    "Community emoji isn't ready",
  );
  // The refused send retried the catalog; recovery is offered once that fails.
  expect(
    await screen.findByRole("button", { name: "Retry message preparation" }),
  ).toBeVisible();
  // The retained refusal stays accurate once that retry has failed.
  expect(h.owner.session.emoji.snapshot().status).toBe("error");
  expect(within(h.form()).getByRole("alert")).toHaveTextContent(
    "Community emoji isn't ready. Your draft is kept; try sending again shortly.",
  );
  available = true;
  fireEvent.click(
    screen.getByRole("button", { name: "Retry message preparation" }),
  );
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("ready"),
  );
  expect(h.input()).toHaveValue("caption :party:");
  await waitFor(() =>
    expect(within(h.form()).getByText("emoji.txt")).toBeVisible(),
  );
  expect(h.publish).not.toHaveBeenCalled();
});

it("sends once the catalog retry started by a refused emoji send loads", async () => {
  let available = false;
  const h = await mountUploadComposer({
    emojiRead: async () => {
      if (!available) throw Error("catalog offline");
      return [];
    },
  });
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("error"),
  );
  available = true;
  await userEvent.type(h.input(), ":party:");
  fireEvent.click(h.send());
  expect(within(h.form()).getByRole("alert")).toHaveTextContent(
    "Community emoji isn't ready. Your draft is kept; try sending again shortly.",
  );
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("ready"),
  );
  expect(
    screen.queryByRole("button", { name: "Retry message preparation" }),
  ).toBeNull();
  expect(h.input()).toHaveValue(":party:");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(within(h.form()).queryByRole("alert")).toBeNull();
});

it("does not overwrite a later local edit when a background upload fails", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("original.txt"));
  await userEvent.type(h.input(), "original caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await userEvent.type(h.input(), "later work");
  await act(async () => h.uploadCalls[0]?.result.reject(new Error("offline")));
  expect(h.input()).toHaveValue("later work");
  expect(readView(h.scope, "draft:channel", null)).toMatchObject({
    text: "later work",
  });
  expect(
    await screen.findByText(
      /^Failed send to #General was kept because its draft changed\./,
    ),
  ).toBeVisible();
  const retry = await screen.findByRole("button", {
    name: "Retry failed send recovery",
  });
  await userEvent.click(retry);
  expect(h.input()).toHaveValue("later work");
  await userEvent.clear(h.input());
  await userEvent.click(retry);
  await waitFor(() => expect(h.input()).toHaveValue("original caption"));
  await waitFor(() =>
    expect(within(h.form()).getByText("original.txt")).toBeVisible(),
  );
  expect(
    screen.queryByRole("button", { name: "Retry failed send recovery" }),
  ).toBeNull();
  expect(h.publish).not.toHaveBeenCalled();
});

it("reconciles failed-cleanup recovery after remount before stale cleanup can overwrite the caption", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("retained.txt"));
  await userEvent.type(h.input(), "recover this caption");
  act(() => h.input().blur());
  const key = `buzz-view.v1:${JSON.stringify([h.scope, "draft:channel"])}`;
  const original = Storage.prototype.setItem;
  let failCleanup = true;
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, name, value) {
      if (name === key && failCleanup) throw Error("storage full");
      return original.call(this, name, value);
    });
  try {
    fireEvent.click(h.send());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    expect(h.input()).toHaveAttribute("contenteditable", "false");
    h.unmount();
    const again = render(
      <MessageComposer
        session={h.owner.session}
        scope={h.scope}
        channelId="channel"
        channelName="General"
      />,
      { wrapper: ToastProvider },
    );
    const replacement = within(again.container).getByRole("textbox");
    expect(replacement).toHaveAttribute("contenteditable", "false");
    failCleanup = false;
    await act(async () =>
      h.uploadCalls[0]?.result.reject(new Error("offline")),
    );
    await waitFor(() =>
      expect(replacement).toHaveValue("recover this caption"),
    );
    expect(replacement).toHaveAttribute("contenteditable", "true");
    await waitFor(() =>
      expect(within(again.container).getByText("retained.txt")).toBeVisible(),
    );
    expect(
      within(again.container).queryByRole("button", {
        name: "Retry draft cleanup",
      }),
    ).toBeNull();
    await userEvent.type(replacement, " again");
    expect(replacement).toHaveValue(" againrecover this caption");
    act(() => replacement.blur());
    expect(readView(h.scope, "draft:channel", null)).toMatchObject({
      text: " againrecover this caption",
    });
    expect(h.publish).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }
});

it("retains a remounted later edit conflict until clearing it and explicitly retrying recovery", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("original.txt"));
  await userEvent.type(h.input(), "original caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.unmount();
  const again = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
    />,
    { wrapper: ToastProvider },
  );
  const replacement = within(again.container).getByRole("textbox");
  await userEvent.type(replacement, "later edit");
  await act(async () => h.uploadCalls[0]?.result.reject(new Error("offline")));
  const retry = await screen.findByRole("button", {
    name: "Retry failed send recovery",
  });
  expect(replacement).toHaveValue("later edit");
  await userEvent.click(retry);
  expect(replacement).toHaveValue("later edit");
  expect(within(again.container).queryByText("original.txt")).toBeNull();
  await userEvent.clear(replacement);
  // Retrying must respect the clear even if its save is still pending.
  await userEvent.click(retry);
  await waitFor(() => expect(replacement).toHaveValue("original caption"));
  expect(replacement).toHaveAttribute("contenteditable", "true");
  await waitFor(() =>
    expect(within(again.container).getByText("original.txt")).toBeVisible(),
  );
  expect(
    screen.queryByRole("button", { name: "Retry failed send recovery" }),
  ).toBeNull();
  expect(h.publish).not.toHaveBeenCalled();
});

it("does not replace an active message edit when a remounted upload recovers", async () => {
  const h = await mountUploadComposer({ editable: true });
  attachByPaste(h.input(), attachmentFile("original.txt"));
  await userEvent.type(h.input(), "original caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.unmount();
  const viewer = h.owner.session.viewer;
  if (!viewer) throw new Error("Expected upload viewer");
  const row = editableMessage({ authorId: viewer });
  const again = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      editMessages={[row]}
    />,
    { wrapper: ToastProvider },
  );
  const replacement = within(again.container).getByRole("textbox");
  fireEvent.keyDown(replacement, { key: "ArrowUp" });
  expect(replacement).toHaveAccessibleName("Edit message");
  expect(replacement).toHaveValue("Original message");
  await act(async () => h.uploadCalls[0]?.result.reject(new Error("offline")));
  expect(replacement).toHaveAccessibleName("Edit message");
  expect(replacement).toHaveValue("Original message");
  expect(readView(h.scope, "draft:channel", null)).toMatchObject({
    text: "original caption",
  });
  fireEvent.click(
    within(again.container).getByRole("button", { name: "Cancel edit" }),
  );
  await waitFor(() => expect(replacement).toHaveValue("original caption"));
  await waitFor(() =>
    expect(within(again.container).getByText("original.txt")).toBeVisible(),
  );
  expect(h.publish).not.toHaveBeenCalled();
});

it("defers a failed upload recovery until an empty active message edit ends", async () => {
  const h = await mountUploadComposer({ editable: true });
  attachByPaste(h.input(), attachmentFile("original.txt"));
  await userEvent.type(h.input(), "original caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const viewer = h.owner.session.viewer;
  if (!viewer) throw new Error("Expected upload viewer");
  const row = editableMessage({ authorId: viewer });
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      editMessages={[row]}
    />,
  );
  const editor = h.input();
  fireEvent.keyDown(editor, { key: "ArrowUp" });
  expect(editor).toHaveAccessibleName("Edit message");
  await userEvent.clear(editor);
  expect(editor).toHaveValue("");
  await act(async () => h.uploadCalls[0]?.result.reject(new Error("offline")));
  expect(editor).toHaveAccessibleName("Edit message");
  expect(editor).toHaveValue("");
  expect(within(h.form()).queryByText("original.txt")).toBeNull();
  expect(readView(h.scope, "draft:channel", null)).toMatchObject({
    text: "original caption",
  });
  fireEvent.click(
    within(h.form()).getByRole("button", { name: "Save changes" }),
  );
  expect(h.publish).not.toHaveBeenCalled();
  fireEvent.click(
    within(h.form()).getByRole("button", { name: "Cancel edit" }),
  );
  await waitFor(() => expect(editor).toHaveValue("original caption"));
  await waitFor(() =>
    expect(within(h.form()).getByText("original.txt")).toBeVisible(),
  );
});

it("retains preparation retry when recovery is deferred by an edit then unmounted", async () => {
  const h = await mountUploadComposer({
    editable: true,
    emojiRead: async () => {
      throw Error("catalog offline");
    },
  });
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("error"),
  );
  attachByPaste(h.input(), attachmentFile("edit-remount.txt"));
  await userEvent.type(h.input(), "caption :party:");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const viewer = h.owner.session.viewer;
  if (!viewer) throw new Error("Expected upload viewer");
  const row = editableMessage({ authorId: viewer });
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      editMessages={[row]}
    />,
  );
  fireEvent.keyDown(h.input(), { key: "ArrowUp" });
  await userEvent.clear(h.input());
  await act(async () =>
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("edit-remount.txt")),
  );
  expect(h.input()).toHaveAccessibleName("Edit message");
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("error"),
  );
  expect(
    within(h.form()).queryByRole("button", {
      name: "Retry message preparation",
    }),
  ).toBeNull();
  h.unmount();
  const returned = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      editMessages={[row]}
    />,
    { wrapper: ToastProvider },
  );
  const composer = within(returned.container);
  expect(composer.getByRole("textbox")).toHaveValue("caption :party:");
  await waitFor(() =>
    expect(composer.getByText("edit-remount.txt")).toBeVisible(),
  );
  expect(composer.getByRole("alert")).toHaveTextContent(
    "Community emoji isn't ready",
  );
  // The refused send retried the catalog; recovery is offered once that fails.
  expect(
    await composer.findByRole("button", { name: "Retry message preparation" }),
  ).toBeVisible();
});

it("offers message preparation retry after a failed attachment send remounts", async () => {
  let available = false;
  const h = await mountUploadComposer({
    emojiRead: async () => {
      if (!available) throw Error("catalog offline");
      return [];
    },
  });
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("error"),
  );
  attachByPaste(h.input(), attachmentFile("emoji-remount.txt"));
  await userEvent.type(h.input(), "caption :party:");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.unmount();
  await act(async () =>
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("emoji-remount.txt")),
  );
  const again = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
    />,
    { wrapper: ToastProvider },
  );
  const composer = within(again.container);
  await waitFor(() =>
    expect(composer.getByRole("textbox")).toHaveValue("caption :party:"),
  );
  await waitFor(() =>
    expect(composer.getByText("emoji-remount.txt")).toBeVisible(),
  );
  expect(composer.getByRole("alert")).toHaveTextContent(
    "Community emoji isn't ready",
  );
  // The refused send retried the catalog; recovery is offered once that fails.
  const retry = await composer.findByRole("button", {
    name: "Retry message preparation",
  });
  available = true;
  fireEvent.click(retry);
  await waitFor(() =>
    expect(h.owner.session.emoji.snapshot().status).toBe("ready"),
  );
  expect(composer.getByRole("textbox")).toHaveValue("caption :party:");
  await waitFor(() =>
    expect(composer.getByText("emoji-remount.txt")).toBeVisible(),
  );
  expect(h.publish).not.toHaveBeenCalled();
  again.unmount();
  const returned = render(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
    />,
    { wrapper: ToastProvider },
  );
  expect(
    within(returned.container).queryByRole("button", {
      name: "Retry message preparation",
    }),
  ).toBeNull();
  expect(within(returned.container).getByRole("textbox")).toHaveValue(
    "caption :party:",
  );
});

it("identifies failed filenames through retry and removal when service errors match", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("one.txt"));
  attachByPaste(h.input(), attachmentFile("two.txt"));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.reject(new Error("HTTP 503"));
  });
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  await act(async () => {
    h.uploadCalls[1]?.result.reject(new Error("HTTP 503"));
  });
  await waitFor(() =>
    expect(
      screen.getAllByRole("alert").map((node) => node.textContent),
    ).toEqual(["one.txt: HTTP 503", "two.txt: HTTP 503"]),
  );
  await userEvent.click(screen.getByRole("button", { name: "Retry one.txt" }));
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  await act(async () => {
    h.uploadCalls[2]?.result.reject(new Error("first failed again"));
  });
  await waitFor(() =>
    expect(
      screen.getAllByRole("alert").map((node) => node.textContent),
    ).toEqual(["one.txt: first failed again", "two.txt: HTTP 503"]),
  );
  await userEvent.click(screen.getByRole("button", { name: "Remove one.txt" }));
  expect(h.input()).toHaveFocus();
  expect(screen.getAllByRole("alert").map((node) => node.textContent)).toEqual([
    "two.txt: HTTP 503",
  ]);
  await waitFor(() =>
    expect(within(h.form()).queryByText("one.txt")).not.toBeInTheDocument(),
  );
  await waitFor(() =>
    expect(within(h.form()).getByText("two.txt")).toBeVisible(),
  );
  expect(h.publish).not.toHaveBeenCalled();
});

it("retains successful attachment uploads after a later file fails and retries only failed bytes", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("ready.txt"));
  attachByPaste(h.input(), attachmentFile("retry.txt"));
  await waitFor(() =>
    expect(within(h.form()).getAllByText(/\.txt$/)).toHaveLength(2),
  );
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("ready.txt"));
  });
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  await act(async () => {
    h.uploadCalls[1]?.result.reject(new Error("relay down"));
  });
  await screen.findAllByRole("alert");
  expect(screen.getAllByRole("alert").map((node) => node.textContent)).toEqual([
    "retry.txt: relay down",
  ]);
  expect(
    screen.getByRole("dialog", { name: "Upload to #General failed" }),
  ).toHaveAccessibleDescription("relay down");
  expect(h.input()).toHaveValue("caption");
  expect(h.publish).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: /Retry/ }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  await waitFor(() =>
    expect(within(h.form()).getByText(/Uploading/)).toBeVisible(),
  );
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  expect(h.uploadCalls[2]?.file.name).toBe("retry.txt");
  await act(async () => {
    h.uploadCalls[2]?.result.resolve(uploadDescriptor("retry.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(h.publish.mock.calls[0]?.[0].content).toContain("caption");
  expect(h.publish.mock.calls[0]?.[0].content).toContain("[ready.txt](<");
  expect(h.publish.mock.calls[0]?.[0].content).toContain("[retry.txt](<");
});

it("finishes a background send in its original channel after the composer unmounts", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("ready.txt"));
  attachByPaste(h.input(), attachmentFile("late.txt"));
  await waitFor(() =>
    expect(within(h.form()).getAllByText(/\.txt$/)).toHaveLength(2),
  );
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("ready.txt"));
  });
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));

  h.unmount();
  expect(h.uploadCalls[1]?.signal.aborted).toBe(false);
  await act(async () => {
    h.uploadCalls[1]?.result.resolve(uploadDescriptor("late.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  const event = h.publish.mock.calls[0]?.[0];
  expect(event?.tags).toContainEqual(["h", "channel"]);
  expect(event?.content).toContain("caption");
  expect(event?.content).toContain("[ready.txt](<");
  expect(event?.content).toContain("[late.txt](<");
  expect(h.sign).toHaveBeenCalledTimes(1);
});

it("names a failed background send's channel in another conversation and opens it", async () => {
  const h = await mountUploadComposer();
  await h.otherMembership(true);
  attachByPaste(h.input(), attachmentFile("mockup.txt"));
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const onOpenLink = vi.fn(() => true);
  const random = (
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="other"
      channelName="Random"
      onOpenLink={onOpenLink}
    />
  );
  h.rerender(random);
  expect(screen.getByText("Uploading to #General")).toHaveAttribute(
    "role",
    "status",
  );
  expect(
    screen.getByRole("button", { name: "Cancel upload to #General" }),
  ).toBeVisible();

  // A failure while no composer is mounted waits for the next one, named.
  h.rerender(null);
  await act(async () =>
    h.uploadCalls[0]?.result.reject(new Error("relay down")),
  );
  h.rerender(random);
  const notice = await screen.findByRole("dialog", {
    name: "Upload to #General failed",
  });
  expect(notice).toHaveAccessibleDescription("relay down");
  fireEvent.click(
    within(notice).getByRole("button", { name: "Open #General" }),
  );
  expect(onOpenLink).toHaveBeenCalledWith("buzz://channel/channel");
  await waitFor(() => expect(notice).not.toBeInTheDocument());

  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
    />,
  );
  await waitFor(() => expect(h.input()).toHaveValue("caption"));
  expect(within(h.form()).getByText("mockup.txt")).toBeVisible();
  expect(h.publish).not.toHaveBeenCalled();
});

it("keeps a background send on its original thread when the composer moves", async () => {
  const root = "b".repeat(64);
  const h = await mountUploadComposer({ threadRootId: root });
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={`https://relay.example.test:${h.owner.session.viewer}`}
      channelId="channel"
      channelName="General"
      threadRootId={"c".repeat(64)}
    />,
  );
  expect(h.uploadCalls[0]?.signal.aborted).toBe(false);
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  const tags = h.publish.mock.calls[0]?.[0].tags ?? [];
  expect(tags).toContainEqual(["e", root, "", "reply"]);
  expect(tags.flat()).not.toContain("c".repeat(64));
});

it("reports a background reply in the task that publishes it", async () => {
  const order: string[] = [];
  const h = await mountUploadComposer({
    threadRootId: "b".repeat(64),
    onSend: () => order.push("onSend"),
  });
  const outbox = h.owner.session.outbox;
  if (!outbox) throw new Error("Missing outbox");
  let queued = false;
  outbox.subscribe(() => {
    if (queued || !outbox.snapshot().length) return;
    queued = true;
    // React renders an external store's subscribers in a microtask.
    queueMicrotask(() => order.push("microtask"));
  });
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() => expect(order).toHaveLength(2));
  expect(order).toEqual(["onSend", "microtask"]);
});

it("names a failed background reply's thread and opens that thread", async () => {
  const root = "b".repeat(64);
  const h = await mountUploadComposer({ threadRootId: root });
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const onOpenLink = vi.fn(() => true);
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      onOpenLink={onOpenLink}
    />,
  );
  expect(screen.getByText("Uploading to thread in #General")).toHaveAttribute(
    "role",
    "status",
  );
  await act(async () =>
    h.uploadCalls[0]?.result.reject(new Error("relay down")),
  );
  const notice = await screen.findByRole("dialog", {
    name: "Upload to thread in #General failed",
  });
  fireEvent.click(
    within(notice).getByRole("button", { name: "Open thread in #General" }),
  );
  expect(onOpenLink).toHaveBeenCalledWith(
    `buzz://message?channel=channel&id=${root}&thread=${root}`,
  );
});

it.each([
  ["channel", undefined],
  ["thread", "b".repeat(64)],
])(
  "offers no Open for a failed send to the %s its composer shows",
  async (_case, threadRootId) => {
    const h = await mountUploadComposer(threadRootId ? { threadRootId } : {});
    attachByPaste(h.input(), attachmentFile());
    await waitFor(() => expect(h.send()).toBeEnabled());
    fireEvent.click(h.send());
    await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
    h.rerender(
      <MessageComposer
        session={h.owner.session}
        scope={h.scope}
        channelId="channel"
        channelName="General"
        {...(threadRootId ? { threadRootId } : {})}
        onOpenLink={() => true}
      />,
    );
    await act(async () =>
      h.uploadCalls[0]?.result.reject(new Error("relay down")),
    );
    const notice = await screen.findByRole("dialog", {
      name: `Upload to ${threadRootId ? "thread in " : ""}#General failed`,
    });
    // The restored chip is already in view; dismissing is all that is left.
    await waitFor(() =>
      expect(within(h.form()).getByText("notes.txt")).toBeVisible(),
    );
    expect(within(notice).queryByRole("button", { name: /^Open/ })).toBeNull();
    expect(
      within(notice).getByRole("button", { name: "Dismiss notification" }),
    ).toBeVisible();
  },
);

it("offers Open for a failed send to the conversation its covered tab hides", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const onOpenLink = vi.fn(() => true);
  // A retained tab keeps its composer mounted while another tab covers it.
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="channel"
      channelName="General"
      shown={false}
      onOpenLink={onOpenLink}
    />,
  );
  await act(async () =>
    h.uploadCalls[0]?.result.reject(new Error("relay down")),
  );
  const notice = await screen.findByRole("dialog", {
    name: "Upload to #General failed",
  });
  fireEvent.click(
    within(notice).getByRole("button", { name: "Open #General" }),
  );
  expect(onOpenLink).toHaveBeenCalledWith("buzz://channel/channel");
  await waitFor(() => expect(notice).not.toBeInTheDocument());
});

it("offers no Open for a failed send to a huddle, which opens only from its entry point", async () => {
  const h = await mountUploadComposer({ huddle: true });
  await h.otherMembership(true);
  attachByPaste(h.input(), attachmentFile());
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const onOpenLink = vi.fn(() => true);
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={h.scope}
      channelId="other"
      channelName="Random"
      onOpenLink={onOpenLink}
    />,
  );
  // A private room's name has no hash.
  expect(screen.getByText("Uploading to General")).toHaveAttribute(
    "role",
    "status",
  );
  await act(async () =>
    h.uploadCalls[0]?.result.reject(new Error("relay down")),
  );
  const notice = await screen.findByRole("dialog", {
    name: "Upload to General failed",
  });
  expect(within(notice).queryByRole("button", { name: /^Open/ })).toBeNull();
  expect(onOpenLink).not.toHaveBeenCalled();
});

it("keeps a background reply on the parent captured at Send", async () => {
  const root = "a".repeat(64);
  const child = "b".repeat(64);
  const h = await mountUploadComposer({
    threadRootId: root,
    replyParentId: child,
  });
  attachByPaste(h.input(), attachmentFile("reply.txt"));
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={`https://relay.example.test:${h.owner.session.viewer}`}
      channelId="channel"
      channelName="General"
      threadRootId={root}
    />,
  );
  expect(h.uploadCalls[0]?.signal.aborted).toBe(false);
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("reply.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(h.publish.mock.calls[0]?.[0].tags).toContainEqual([
    "e",
    child,
    "",
    "reply",
  ]);
});

it("blocks Send in a conversation until its background send settles", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("one.txt"));
  await userEvent.type(h.input(), "look at this");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(h.input()).toHaveValue("");

  // Composition stays open; only Send waits, so the text cannot overtake.
  await userEvent.type(h.input(), "thoughts?");
  expect(h.input()).toHaveValue("thoughts?");
  expect(h.send()).toBeDisabled();
  fireEvent.submit(h.form());
  await act(async () => {});
  expect(h.publish).not.toHaveBeenCalled();

  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("one.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
  expect(h.publish.mock.calls[0]?.[0].content).toContain("look at this");
  expect(h.publish.mock.calls[1]?.[0].content).toBe("thoughts?");
});

it("cancels the newest background send, restores its draft and leaves older sends running", async () => {
  const root = "b".repeat(64);
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile("one.txt"));
  await userEvent.type(h.input(), "first");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));

  h.rerender(
    <MessageComposer
      session={h.owner.session}
      scope={`https://relay.example.test:${h.owner.session.viewer}`}
      channelId="channel"
      channelName="General"
      threadRootId={root}
    />,
  );
  attachByPaste(h.input(), attachmentFile("two.txt"));
  await userEvent.type(h.input(), "second");
  await waitFor(() => expect(h.send()).toBeEnabled());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  expect(h.input()).toHaveValue("");

  // The pill and Cancel name the send Cancel stops.
  expect(
    screen.getByText("Uploading to thread in #General and 1 more"),
  ).toHaveAttribute("role", "status");
  await userEvent.click(
    screen.getByRole("button", { name: "Cancel upload to thread in #General" }),
  );
  expect(h.uploadCalls[1]?.signal.aborted).toBe(true);
  expect(h.uploadCalls[0]?.signal.aborted).toBe(false);
  await waitFor(() => expect(h.input()).toHaveValue("second"));
  await waitFor(() =>
    expect(within(h.form()).getByText("two.txt")).toBeVisible(),
  );
  expect(
    screen.getByRole("button", { name: "Cancel upload to #General" }),
  ).toBeVisible();
  expect(screen.queryByRole("dialog", { name: /failed/ })).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Upload paused. Retry to continue.",
  );

  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor("one.txt"));
    h.uploadCalls[1]?.result.resolve(uploadDescriptor("two.txt"));
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(h.publish.mock.calls[0]?.[0].content).toContain("first");
  expect(h.publish.mock.calls[0]?.[0].content).toContain("[one.txt](<");
  expect(h.publish.mock.calls[0]?.[0].tags).not.toContainEqual([
    "e",
    root,
    "",
    "root",
  ]);
  expect(screen.queryByText(/^Uploading/)).toBeNull();
});

it.each([
  ["an unrelated channel's access is revoked", "revoke"],
  ["the cache is cleared", "clear"],
] as const)("restores a background send when %s", async (_case, trigger) => {
  const h = await mountUploadComposer();
  if (trigger === "revoke") await h.otherMembership(true);
  attachByPaste(h.input(), attachmentFile());
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(h.input()).toHaveValue("");

  if (trigger === "revoke") await h.otherMembership(false);
  else await act(() => h.owner.clearCache());
  expect(h.uploadCalls[0]?.signal.aborted).toBe(true);
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() => expect(h.input()).toHaveValue("caption"));
  await waitFor(() =>
    expect(within(h.form()).getByText("notes.txt")).toBeVisible(),
  );
  expect(
    screen.getByRole("dialog", { name: "Upload to #General failed" }),
  ).toBeVisible();
  expect(screen.queryByText(/^Uploading/)).toBeNull();
  expect(h.publish).not.toHaveBeenCalled();
});

it("uses transferred sizes after image preparation and resets unknown totals on retry", async () => {
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:photo"),
      revokeObjectURL: vi.fn(),
    }),
  );
  const h = await mountUploadComposer();
  // A GIF comment is metadata: preparation strips it before transfer.
  const gif = new File(
    [
      new Uint8Array([
        ...new TextEncoder().encode("GIF89a"),
        1,
        0,
        1,
        0,
        0,
        0,
        0,
        0x21,
        0xfe,
        4,
        1,
        2,
        3,
        4,
        0,
        0x3b,
      ]),
    ],
    "photo.gif",
    { type: "image/gif" },
  );
  attachByPaste(h.input(), gif);
  attachByPaste(h.input(), attachmentFile("note.txt", "1234567890"));
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const first = h.uploadCalls[0];
  expect(first?.file.size).toBeLessThan(gif.size);
  const bar = screen.getByRole("progressbar", {
    name: "Uploading to #General",
  });
  act(() => first?.progress?.(first.file.size, first.file.size));
  // The next file has not been prepared: its transfer size is still unknown.
  expect(bar).not.toHaveAttribute("aria-valuenow");
  await act(async () =>
    first?.result.resolve({
      ...uploadDescriptor("photo.gif"),
      size: first.file.size,
    }),
  );
  await waitFor(() => expect(h.uploadCalls).toHaveLength(2));
  act(() => h.uploadCalls[1]?.progress?.(5, 10));
  const expected = Math.round(
    (((first?.file.size ?? 0) + 5) / ((first?.file.size ?? 0) + 10)) * 100,
  );
  expect(bar).toHaveAttribute("aria-valuenow", String(expected));
  expect(h.publish).not.toHaveBeenCalled();
  await act(async () =>
    h.uploadCalls[1]?.result.reject(new Error("relay down")),
  );
  await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: /Retry/ }));
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(3));
  const retryBar = screen.getByRole("progressbar", {
    name: "Uploading to #General",
  });
  expect(retryBar).not.toHaveAttribute("aria-valuenow");
  act(() => h.uploadCalls[2]?.progress?.(2, 20));
  expect(retryBar).toHaveAttribute(
    "aria-valuenow",
    String(
      Math.round(
        (((first?.file.size ?? 0) + 2) / ((first?.file.size ?? 0) + 20)) * 100,
      ),
    ),
  );
  await act(async () =>
    h.uploadCalls[2]?.result.resolve({
      ...uploadDescriptor("note.txt"),
      size: 10,
    }),
  );
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
});

it("fills the bar for a single-chunk upload while its response is held", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  const bar = screen.getByRole("progressbar", {
    name: "Uploading to #General",
  });
  expect(bar).not.toHaveAttribute("aria-valuenow");
  // The host's only report for a body within one chunk is the whole body.
  act(() => h.uploadCalls[0]?.progress?.(5, 5));
  expect(bar).toHaveAttribute("aria-valuenow", "100");
  expect(screen.getByText("Uploading to #General")).toBeVisible();
  expect(h.publish).not.toHaveBeenCalled();
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("never publishes a background send after its session closes", async () => {
  const h = await mountUploadComposer();
  attachByPaste(h.input(), attachmentFile());
  await userEvent.type(h.input(), "caption");
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  expect(screen.getByText("Uploading to #General")).toBeVisible();

  act(() => h.owner.dispose());
  expect(h.uploadCalls[0]?.signal.aborted).toBe(true);
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() => expect(screen.queryByText(/^Uploading/)).toBeNull());
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.sign).not.toHaveBeenCalled();
});

it("retries publish-unknown attachment sends with the same signed event and no re-upload", async () => {
  let attempts = 0;
  const h = await mountUploadComposer({
    publish: async () => {
      attempts++;
      if (attempts === 1) throw new Error("lost acknowledgement");
    },
  });
  attachByPaste(h.input(), attachmentFile());
  fireEvent.click(h.send());
  await waitFor(() => expect(h.uploadCalls).toHaveLength(1));
  await act(async () => {
    h.uploadCalls[0]?.result.resolve(uploadDescriptor());
  });
  await waitFor(() =>
    expect(h.owner.session.outbox?.snapshot()[0]?.delivery).toBe("unknown"),
  );
  const firstEvent = h.publish.mock.calls[0]?.[0];
  if (!firstEvent) throw new Error("Missing first publish");
  h.owner.session.messages.retry(firstEvent.id);
  await waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
  expect(h.publish.mock.calls[1]?.[0]).toEqual(firstEvent);
  expect(h.sign).toHaveBeenCalledTimes(1);
  expect(h.uploadCalls).toHaveLength(1);
});

it("opens the model picker while discovery is pending, then fills its controls", async () => {
  const models = {
    current: "fast",
    models: [
      {
        id: "fast",
        label: "Fast",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  const pending = deferred<typeof models>();
  const snapshot = {
    status: "ready",
    agents: [
      {
        key: first.pubkey,
        pubkey: first.pubkey,
        name: "Honey",
        type: "test/agent",
      },
    ],
  };
  const types = [{ key: "test/agent", models: () => pending.promise }];
  const agents = {
    find: (pubkey: string) =>
      snapshot.agents.find((agent) => agent.pubkey === pubkey),
    joinable: () => [],
    sessionState: () => "unavailable" as const,
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const h = mount({}, undefined, undefined, agents);
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(screen.getByRole("button", { name: /Model.*effort/ }));
  expect(
    screen.getByText("Loading model and effort…").closest("[role=status]"),
  ).toHaveAttribute("aria-busy", "true");
  await act(async () => {
    pending.resolve(models);
  });
  expect(
    await screen.findByLabelText("Effort for Honey's next run"),
  ).toBeInTheDocument();
  expect(
    screen.queryByText("Loading model and effort…"),
  ).not.toBeInTheDocument();
});
